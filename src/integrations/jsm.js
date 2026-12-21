import { route } from '@forge/api';
import { executeRequest } from '../utils/http.js';

const STOP_WORDS = new Set([
  'src', 'app', 'lib', 'dist', 'build', 'public', 'static', 'assets',
  'index', 'main', 'utils', 'util', 'helper', 'helpers', 'common', 'shared',
  'components', 'component', 'services', 'service', 'controllers', 'controller',
  'routes', 'route', 'models', 'model', 'config', 'types', 'constants',
  'test', 'tests', 'spec', 'mock', 'mocks', 'js', 'jsx', 'ts', 'tsx',
  'json', 'css', 'scss', 'html', 'md', 'yml', 'yaml', 'the', 'and', 'for', 'fix', 'update', 'add',
]);

const PRIORITY_WEIGHTS = {
  highest: 45,
  critical: 45,
  p1: 45,
  high: 25,
  p2: 25,
  medium: 15,
  p3: 15,
  low: 8,
  lowest: 5,
};

function extractTokens(text = '') {
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !STOP_WORDS.has(token));
}

function buildIncidentRecommendation(key, priority, matchedFiles) {
  const p = (priority || '').toLowerCase();
  const scope = matchedFiles.length > 0 ? matchedFiles.slice(0, 2).join(', ') : 'affected service';

  if (p === 'highest' || p === 'critical' || p === 'p1') {
    return `Active P1/Critical incident (${key}) overlaps with ${scope}. Hold merge until mitigated or isolate behind a feature flag.`;
  }
  if (p === 'high' || p === 'p2') {
    return `Active High-priority incident (${key}) affects ${scope}. Coordinate with the incident commander before merging.`;
  }
  return `Active incident (${key}) is open in a related area (${scope}). Verify no regressions before deploying.`;
}

export function calculateOperationalRisk(relevantIncidents = []) {
  if (!Array.isArray(relevantIncidents) || relevantIncidents.length === 0) {
    return {
      riskScore: 0,
      level: 'LOW',
      summary: 'No active production incidents overlap with this PR.',
    };
  }

  let rawScore = 0;
  for (const inc of relevantIncidents) {
    const priorityKey = (inc.priority || 'medium').toLowerCase();
    const baseWeight = PRIORITY_WEIGHTS[priorityKey] ?? 15;
    const multiplier = inc.confidence === 'HIGH' ? 1.0 : 0.7;
    const extraFiles = Math.max(0, (inc.matchedFiles?.length || 0) - 1);
    const fileSpreadBonus = Math.min(extraFiles * 5, 15);
    rawScore += Math.round(baseWeight * multiplier) + fileSpreadBonus;
  }

  const riskScore = Math.min(100, rawScore);
  const level = riskScore >= 60 ? 'HIGH' : riskScore >= 25 ? 'MEDIUM' : 'LOW';

  return {
    riskScore,
    level,
    summary:
      level === 'HIGH'
        ? `${relevantIncidents.length} active incident(s) directly overlap with modified code. High deployment risk.`
        : `${relevantIncidents.length} related active incident(s) detected. Review before merging.`,
  };
}

/**
 * Retrieves relevant Jira Service Management (JSM) service desks and active incidents,
 * matches them against PR changed files, labels, components, and metadata,
 * and computes an operational risk score.
 */
export async function getRelevantJsmContext(apiClient, prContext, jiraIssues = []) {
  const warnings = [];
  const errors = [];
  let serviceDesks = [];
  let activeIncidents = [];
  let permissionDenied = false;

  // 1. Check accessible JSM Service Desks
  try {
    const sdRes = await executeRequest(
      () =>
        apiClient.asUser().requestJira(
          route`/rest/servicedeskapi/servicedesk?limit=20`,
          { headers: { Accept: 'application/json' } }
        ),
      { service: 'JSM' }
    );
    serviceDesks = (sdRes.data?.values || []).map((sd) => ({
      id: sd.id,
      projectId: sd.projectId,
      projectKey: sd.projectKey,
      projectName: sd.projectName,
    }));
  } catch (err) {
    if (err.code === 'FORBIDDEN' || err.code === 'UNAUTHORIZED') {
      permissionDenied = true;
    }
    errors.push({ stage: 'servicedesk_list', code: err.code || 'JSM_ERROR', message: err.message });
  }

  // 2. Search for active/unresolved incidents in Jira/JSM
  try {
    const jql = 'issuetype in ("Incident", "[System] Incident") AND resolution is EMPTY ORDER BY priority DESC, updated DESC';
    const incRes = await executeRequest(
      () =>
        apiClient.asUser().requestJira(
          route`/rest/api/3/search/jql?jql=${jql}&maxResults=25&fields=summary,status,priority,components,labels,updated`,
          { headers: { Accept: 'application/json' } }
        ),
      { service: 'JSM' }
    );

    const rawIssues = incRes.data?.issues || [];
    const prComponents = new Set(
      jiraIssues.flatMap((i) => (i.components || []).map((c) => c.toLowerCase()))
    );
    const repoName = (prContext?.repository?.name || '').toLowerCase();
    const changedPaths = (prContext?.changedFiles || [])
      .map((f) => (typeof f === 'string' ? f : f?.path || ''))
      .filter(Boolean);

    const fileTokenMap = changedPaths.map((filePath) => ({
      path: filePath,
      lower: filePath.toLowerCase(),
      tokens: new Set(extractTokens(filePath)),
    }));

    const prMetaTokens = new Set([
      ...extractTokens(prContext?.pullRequest?.title || ''),
      ...extractTokens(prContext?.pullRequest?.description || ''),
    ]);

    activeIncidents = rawIssues.map((issue) => {
      const fields = issue.fields || {};
      const components = Array.isArray(fields.components)
        ? fields.components.map((c) => c.name).filter(Boolean)
        : [];
      const labels = Array.isArray(fields.labels)
        ? fields.labels.filter(Boolean)
        : [];
      const summary = fields.summary || '';
      const summaryLower = summary.toLowerCase();
      const priority = fields.priority?.name || null;

      const incidentTagTokens = new Set([
        ...components.flatMap((c) => extractTokens(c)),
        ...labels.flatMap((l) => extractTokens(l)),
      ]);
      const summaryTokens = new Set(extractTokens(summary));

      const matchedReasons = [];
      const matchedFiles = [];
      const matchedKeywords = new Set();

      // A. Component & repo checks (preserves existing matching behavior)
      for (const comp of components) {
        const compLower = comp.toLowerCase();
        if (prComponents.has(compLower)) {
          matchedReasons.push(`Shared component: ${comp}`);
          matchedKeywords.add(compLower);
        }
        if (repoName && repoName.includes(compLower)) {
          matchedReasons.push(`Repository matches component: ${comp}`);
          matchedKeywords.add(compLower);
        }
      }

      if (repoName && summaryLower.includes(repoName)) {
        matchedReasons.push(`Incident summary mentions repository: ${repoName}`);
      }

      // B. Tokenized file-path matching against components, labels, and summary
      for (const { path, tokens } of fileTokenMap) {
        const fileHits = [];
        for (const token of tokens) {
          if (incidentTagTokens.has(token) || summaryTokens.has(token)) {
            fileHits.push(token);
            matchedKeywords.add(token);
          }
        }
        if (fileHits.length > 0) {
          matchedFiles.push(path);
          matchedReasons.push(`Changed file ${path} overlaps with incident (${fileHits.join(', ')})`);
        }
      }

      // C. PR title/description token matching against incident components & labels
      const titleHits = [];
      for (const token of prMetaTokens) {
        if (incidentTagTokens.has(token)) {
          titleHits.push(token);
          matchedKeywords.add(token);
        }
      }
      if (titleHits.length > 0) {
        matchedReasons.push(`PR title/description mentions incident tags: ${titleHits.join(', ')}`);
      }

      const selfUrl = issue.self
        ? issue.self.replace(/\/rest\/api\/3\/issue\/.*$/, `/browse/${issue.key}`)
        : null;

      const isRelevantToPr = matchedReasons.length > 0;
      const confidence = matchedFiles.length > 0 || prComponents.size > 0 && components.some((c) => prComponents.has(c.toLowerCase()))
        ? 'HIGH'
        : 'MEDIUM';

      return {
        key: issue.key,
        summary,
        status: fields.status?.name || null,
        priority,
        components,
        labels,
        updated: fields.updated || null,
        url: selfUrl,
        isRelevantToPr,
        confidence: isRelevantToPr ? confidence : null,
        matchedFiles,
        matchedKeywords: Array.from(matchedKeywords),
        relevanceReasons: matchedReasons,
        recommendation: isRelevantToPr
          ? buildIncidentRecommendation(issue.key, priority, matchedFiles)
          : null,
      };
    });
  } catch (err) {
    if (err.code === 'FORBIDDEN' || err.code === 'UNAUTHORIZED') {
      permissionDenied = true;
    }
    errors.push({ stage: 'active_incidents', code: err.code || 'JSM_ERROR', message: err.message });
  }

  let status = 'connected';
  if (serviceDesks.length === 0 && activeIncidents.length === 0 && permissionDenied) {
    status = 'permission_denied';
  } else if (serviceDesks.length === 0 && activeIncidents.length === 0 && errors.length > 0) {
    status = 'unavailable';
  } else if (activeIncidents.length === 0) {
    warnings.push('No active unresolved incidents found in JSM.');
  }

  const relevantIncidents = activeIncidents.filter((i) => i.isRelevantToPr);
  const operationalRisk = calculateOperationalRisk(relevantIncidents);

  return {
    status,
    serviceDesks,
    activeIncidents,
    relevantIncidents,
    operationalRisk,
    warnings,
    errors,
  };
}
