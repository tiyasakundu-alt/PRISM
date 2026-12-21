import { getPullRequestContext, PRISM_COMMENT_MARKER } from '../integrations/bitbucket.js';
import { getJiraIssues } from '../integrations/jira.js';
import { getRelevantConfluenceDocs } from '../integrations/confluence.js';
import { getRelevantJsmContext } from '../integrations/jsm.js';

function createFinding({
  id,
  dimension,
  severity,
  title,
  explanation,
  evidence = '',
  sourceSystem,
  sourceRecordId = null,
  sourceUrl = null,
  affectedFilePaths = [],
  recommendation = '',
  confidence = 'medium',
  analysisStatus = 'evaluated',
}) {
  return {
    id,
    dimension,
    severity,
    title,
    explanation,
    evidence,
    sourceSystem,
    sourceRecordId,
    sourceUrl,
    affectedFilePaths,
    recommendation,
    confidence,
    analysisStatus,
  };
}

/**
 * 01. Specification Alignment — Jira
 */
function analyzeSpecificationAlignment(prContext, jiraResult) {
  const findings = [];
  const changedPaths = (prContext.changedFiles || []).map((f) => f.path);
  const diffText = (prContext.diff?.files || [])
    .map((f) => `${f.path}\n${(f.addedLines || []).join('\n')}`)
    .join('\n')
    .toLowerCase();

  if (jiraResult.status === 'no_keys' || jiraResult.status === 'no_valid_issues') {
    findings.push(
      createFinding({
        id: 'SPEC-NO-JIRA',
        dimension: 'specification-alignment',
        severity: 'Medium',
        title: 'No valid Jira issue linked to this Pull Request',
        explanation:
          'PRISM could not find a valid Jira issue key in the PR title, description, branches, commits, or changed file paths.',
        evidence: jiraResult.warnings.join(' '),
        sourceSystem: 'Jira',
        affectedFilePaths: changedPaths.slice(0, 10),
        recommendation: 'Link a valid Jira issue key in the PR title or branch name so requirements can be verified.',
        confidence: 'high',
        analysisStatus: 'insufficient_context',
      })
    );
    return { status: 'insufficient_context', summary: 'No valid Jira issue linked.', findings };
  }

  if (jiraResult.status === 'permission_denied' || jiraResult.status === 'unavailable') {
    findings.push(
      createFinding({
        id: 'SPEC-JIRA-UNAVAILABLE',
        dimension: 'specification-alignment',
        severity: 'Medium',
        title: `Jira integration ${jiraResult.status.replace('_', ' ')}`,
        explanation: 'PRISM could not retrieve Jira issue details. Missing information is not a pass.',
        evidence: jiraResult.errors.map((e) => e.message).join('; '),
        sourceSystem: 'Jira',
        recommendation: 'Verify Jira permissions and app installation scopes.',
        confidence: 'high',
        analysisStatus: 'unavailable',
      })
    );
    return { status: jiraResult.status, summary: 'Jira data unavailable.', findings };
  }

  if (!prContext.diff?.available || prContext.diff.files.length === 0) {
    findings.push(
      createFinding({
        id: 'SPEC-EMPTY-DIFF',
        dimension: 'specification-alignment',
        severity: 'Low',
        title: 'Insufficient diff evidence to verify Jira requirements',
        explanation: 'Jira issues were retrieved, but no code diff was available to verify implementation alignment.',
        sourceSystem: 'Bitbucket',
        sourceRecordId: String(prContext.pullRequest?.id || ''),
        sourceUrl: prContext.pullRequest?.url || null,
        recommendation: 'Ensure the PR has non-empty code changes and re-run analysis.',
        confidence: 'high',
        analysisStatus: 'insufficient_context',
      })
    );
  }

  for (const issue of jiraResult.issues) {
    if (!issue.acceptanceCriteria || issue.acceptanceCriteria.length === 0) {
      findings.push(
        createFinding({
          id: `SPEC-NO-AC-${issue.key}`,
          dimension: 'specification-alignment',
          severity: 'Low',
          title: `${issue.key} has no structured acceptance criteria`,
          explanation: `Jira issue ${issue.key} ("${issue.summary}") does not list explicit acceptance criteria in its description or custom fields.`,
          sourceSystem: 'Jira',
          sourceRecordId: issue.key,
          sourceUrl: issue.url,
          recommendation: 'Confirm expected behavior with the issue author before approving.',
          confidence: 'medium',
          analysisStatus: 'insufficient_context',
        })
      );
      continue;
    }

    for (let idx = 0; idx < issue.acceptanceCriteria.length; idx += 1) {
      const criterion = issue.acceptanceCriteria[idx];
      const keywords = criterion
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4);
      const matchedKeywords = keywords.filter((kw) => diffText.includes(kw));
      const ratio = keywords.length > 0 ? matchedKeywords.length / keywords.length : 0;

      if (ratio >= 0.4) {
        findings.push(
          createFinding({
            id: `SPEC-ALIGNED-${issue.key}-${idx + 1}`,
            dimension: 'specification-alignment',
            severity: 'Informational',
            title: `${issue.key}: Acceptance criterion appears addressed`,
            explanation: `Criterion "${criterion}" has matching implementation tokens in the PR diff.`,
            evidence: `Matched diff tokens: ${matchedKeywords.slice(0, 6).join(', ')}`,
            sourceSystem: 'Jira',
            sourceRecordId: issue.key,
            sourceUrl: issue.url,
            affectedFilePaths: changedPaths.slice(0, 5),
            recommendation: 'Verify edge cases and tests for this criterion.',
            confidence: 'medium',
            analysisStatus: 'evaluated',
          })
        );
      } else {
        findings.push(
          createFinding({
            id: `SPEC-GAP-${issue.key}-${idx + 1}`,
            dimension: 'specification-alignment',
            severity: 'Medium',
            title: `${issue.key}: Acceptance criterion may be unaddressed`,
            explanation: `Criterion "${criterion}" has little or no matching evidence in the PR diff.`,
            evidence: `Only ${matchedKeywords.length} of ${keywords.length} key terms appeared in added diff lines.`,
            sourceSystem: 'Jira',
            sourceRecordId: issue.key,
            sourceUrl: issue.url,
            affectedFilePaths: changedPaths.slice(0, 5),
            recommendation: 'Confirm whether this criterion is covered in another PR or missing from this change.',
            confidence: 'low',
            analysisStatus: 'evaluated',
          })
        );
      }
    }
  }

  return {
    status: 'evaluated',
    summary: `Evaluated ${jiraResult.issues.length} Jira issue(s).`,
    findings,
  };
}

/**
 * 02. Architecture Check — Confluence
 */
function analyzeArchitectureCheck(prContext, confluenceResult) {
  const findings = [];
  const changedPaths = (prContext.changedFiles || []).map((f) => f.path);

  if (confluenceResult.status === 'permission_denied' || confluenceResult.status === 'unavailable') {
    findings.push(
      createFinding({
        id: 'ARCH-CONFLUENCE-UNAVAILABLE',
        dimension: 'architecture-check',
        severity: 'Medium',
        title: `Confluence integration ${confluenceResult.status.replace('_', ' ')}`,
        explanation: 'PRISM could not retrieve Confluence ADRs or engineering guidelines. Missing information is not a pass.',
        evidence: confluenceResult.errors.map((e) => e.message).join('; '),
        sourceSystem: 'Confluence',
        recommendation: 'Verify Confluence permissions and app scopes.',
        confidence: 'high',
        analysisStatus: 'unavailable',
      })
    );
    return { status: confluenceResult.status, summary: 'Confluence data unavailable.', findings };
  }

  if (confluenceResult.documents.length === 0) {
    findings.push(
      createFinding({
        id: 'ARCH-NO-DOCS',
        dimension: 'architecture-check',
        severity: 'Low',
        title: 'No relevant Confluence ADRs or guidelines found',
        explanation: 'No Architecture Decision Records or engineering guidelines matched this PR context.',
        sourceSystem: 'Confluence',
        recommendation: 'Ensure relevant ADRs are tagged or titled clearly in Confluence.',
        confidence: 'medium',
        analysisStatus: 'insufficient_context',
      })
    );
    return { status: 'insufficient_context', summary: 'No matching Confluence docs.', findings };
  }

  for (const doc of confluenceResult.documents) {
    findings.push(
      createFinding({
        id: `ARCH-DOC-${doc.id}`,
        dimension: 'architecture-check',
        severity: 'Informational',
        title: `Relevant documentation: ${doc.title}`,
        explanation: `Confluence page "${doc.title}" (${doc.spaceName || doc.spaceKey || 'Confluence'}) matched this PR's context.`,
        evidence: doc.content ? doc.content.slice(0, 240) : 'No preview text available.',
        sourceSystem: 'Confluence',
        sourceRecordId: doc.id,
        sourceUrl: doc.url,
        affectedFilePaths: changedPaths.slice(0, 5),
        recommendation: 'Review this document to confirm the PR complies with documented decisions.',
        confidence: 'medium',
        analysisStatus: 'evaluated',
      })
    );
  }

  return {
    status: 'evaluated',
    summary: `Checked ${confluenceResult.documents.length} Confluence document(s).`,
    findings,
  };
}

/**
 * 03. Operational Risk — JSM
 */
function analyzeOperationalRisk(prContext, jsmResult) {
  const findings = [];
  const changedPaths = (prContext.changedFiles || []).map((f) => f.path);

  if (jsmResult.status === 'permission_denied' || jsmResult.status === 'unavailable') {
    findings.push(
      createFinding({
        id: 'OPS-JSM-UNAVAILABLE',
        dimension: 'operational-risk',
        severity: 'Medium',
        title: `JSM integration ${jsmResult.status.replace('_', ' ')}`,
        explanation: 'PRISM could not retrieve JSM service desks or active incidents. Missing information is not a pass.',
        evidence: jsmResult.errors.map((e) => e.message).join('; '),
        sourceSystem: 'JSM',
        recommendation: 'Verify Jira Service Management permissions and scopes.',
        confidence: 'high',
        analysisStatus: 'unavailable',
      })
    );
    return { status: jsmResult.status, summary: 'JSM data unavailable.', findings };
  }

  const severityByPriority = {
    highest: 'High',
    critical: 'High',
    p1: 'High',
    high: 'High',
    p2: 'High',
    medium: 'Medium',
    p3: 'Medium',
    low: 'Low',
    lowest: 'Low',
  };

  if (jsmResult.relevantIncidents.length > 0) {
    for (const inc of jsmResult.relevantIncidents) {
      const priorityKey = (inc.priority || '').toLowerCase();
      const mappedSeverity = severityByPriority[priorityKey] || 'High';
      const matchedFiles =
        Array.isArray(inc.matchedFiles) && inc.matchedFiles.length > 0
          ? inc.matchedFiles
          : changedPaths.slice(0, 5);
      const matchedKeywordsText =
        Array.isArray(inc.matchedKeywords) && inc.matchedKeywords.length > 0
          ? ` | Matched keywords: ${inc.matchedKeywords.join(', ')}`
          : '';

      findings.push(
        createFinding({
          id: `OPS-INCIDENT-${inc.key}`,
          dimension: 'operational-risk',
          severity: mappedSeverity,
          title: `Active incident ${inc.key} may affect this PR`,
          explanation: `Unresolved incident "${inc.summary}" (Status: ${inc.status || 'Open'}, Priority: ${inc.priority || 'Unspecified'}) overlaps with this PR.`,
          evidence: `${(inc.relevanceReasons || []).join('; ')}${matchedKeywordsText}`,
          sourceSystem: 'JSM',
          sourceRecordId: inc.key,
          sourceUrl: inc.url,
          affectedFilePaths: matchedFiles,
          recommendation:
            inc.recommendation ||
            'Coordinate with the incident commander before merging changes to affected services.',
          confidence: (inc.confidence || 'high').toLowerCase(),
          analysisStatus: 'evaluated',
        })
      );
    }
  } else {
    findings.push(
      createFinding({
        id: 'OPS-NO-RELEVANT-INCIDENTS',
        dimension: 'operational-risk',
        severity: 'Informational',
        title: 'No active JSM incidents matched this PR',
        explanation: `Checked ${jsmResult.activeIncidents.length} active incident(s) and ${jsmResult.serviceDesks.length} service desk(s); none matched this PR's changed files, labels, components, title, or repository.`,
        sourceSystem: 'JSM',
        recommendation: 'Proceed with standard deployment checks.',
        confidence: 'medium',
        analysisStatus: 'evaluated',
      })
    );
  }

  const risk = jsmResult.operationalRisk || { riskScore: 0, level: 'LOW', summary: '' };

  return {
    status: 'evaluated',
    summary: `Checked ${jsmResult.activeIncidents.length} active incident(s) • Risk: ${risk.riskScore}/100 (${risk.level}).${risk.summary ? ` ${risk.summary}` : ''}`,
    findings,
  };
}

/**
 * Deduplicates findings by ID.
 */
function deduplicateFindings(findings) {
  const seen = new Set();
  return findings.filter((f) => {
    if (seen.has(f.id)) return false;
    seen.add(f.id);
    return true;
  });
}

/**
 * Runs the complete PRISM analysis pipeline.
 */
export async function runPrismAnalysis(apiClient, contextParams) {
  const prContext = await getPullRequestContext(apiClient, contextParams);

  if (prContext.status !== 'ok') {
    return {
      status: prContext.status,
      pullRequestContext: prContext,
      integrations: {
        jira: 'not_run',
        confluence: 'not_run',
        jsm: 'not_run',
      },
      dimensions: [],
      findings: [],
      shipConfidence: {
        level: 'insufficient_context',
        label: 'INSUFFICIENT CONTEXT',
        connectedCount: 0,
        summary: 'Pull Request metadata could not be retrieved from Bitbucket.',
        uncertainties: prContext.errors.map((e) => e.message),
      },
      analyzedAt: new Date().toISOString(),
    };
  }

  const jiraResult = await getJiraIssues(apiClient, prContext.jiraKeys);
  const [confluenceResult, jsmResult] = await Promise.all([
    getRelevantConfluenceDocs(apiClient, prContext, jiraResult.issues),
    getRelevantJsmContext(apiClient, prContext, jiraResult.issues),
  ]);

  const specAnalysis = analyzeSpecificationAlignment(prContext, jiraResult);
  const archAnalysis = analyzeArchitectureCheck(prContext, confluenceResult);
  const opsAnalysis = analyzeOperationalRisk(prContext, jsmResult);

  const findings = deduplicateFindings([
    ...specAnalysis.findings,
    ...archAnalysis.findings,
    ...opsAnalysis.findings,
  ]);

  const integrationEntries = [
    ['jira', jiraResult.status],
    ['confluence', confluenceResult.status],
    ['jsm', jsmResult.status],
  ];
  const availableIntegrations = integrationEntries
    .filter(([, s]) => s === 'connected' || s === 'partial')
    .map(([name]) => name);
  const unavailableIntegrations = integrationEntries
    .filter(([, s]) => s !== 'connected' && s !== 'partial')
    .map(([name]) => name);
  const connectedCount = availableIntegrations.length;

  const dimensions = [
    { id: 'specification-alignment', name: 'SPECIFICATION ALIGNMENT', source: 'Jira', ...specAnalysis },
    { id: 'architecture-check', name: 'ARCHITECTURE CHECK', source: 'Confluence', ...archAnalysis },
    { id: 'operational-risk', name: 'OPERATIONAL RISK', source: 'Jira Service Management', ...opsAnalysis },
  ];
  const evaluatedDimensions = dimensions
    .filter((d) => d.status === 'evaluated')
    .map((d) => d.id);
  const incompleteChecks = dimensions
    .filter((d) => d.status !== 'evaluated')
    .map((d) => ({ id: d.id, status: d.status, reason: d.summary }));

  const hasHigh = findings.some((f) => f.severity === 'High');
  const hasMedium = findings.some((f) => f.severity === 'Medium');

  let level = 'insufficient_context';
  let label = 'INSUFFICIENT CONTEXT';
  if (connectedCount === 3 && !hasHigh && !hasMedium) {
    level = 'high';
    label = 'HIGH CONFIDENCE';
  } else if (connectedCount >= 1 && !hasHigh) {
    level = 'medium';
    label = 'MODERATE CONFIDENCE';
  } else if (hasHigh) {
    level = 'low';
    label = 'LOW CONFIDENCE';
  }

  const uncertainties = [
    ...prContext.warnings,
    ...jiraResult.warnings,
    ...confluenceResult.warnings,
    ...jsmResult.warnings,
  ];

  return {
    status: 'ok',
    pullRequestContext: prContext,
    integrations: {
      jira: jiraResult.status,
      confluence: confluenceResult.status,
      jsm: jsmResult.status,
    },
    dimensions,
    findings,
    shipConfidence: {
      level,
      label,
      connectedCount,
      availableIntegrations,
      unavailableIntegrations,
      evaluatedDimensions,
      incompleteChecks,
      summary: `${connectedCount} of 3 integrations connected. ${findings.length} finding(s) surfaced. Human review is required.`,
      uncertainties,
    },
    analyzedAt: new Date().toISOString(),
  };
}

/**
 * Formats the PRISM analysis into a readable Bitbucket Pull Request Markdown comment.
 */
export function formatPrismCommentMarkdown(analysis) {
  const pr = analysis.pullRequestContext?.pullRequest || {};
  const lines = [
    PRISM_COMMENT_MARKER,
    `## PRISM Pull Request Intelligence Summary`,
    `**PR:** #${pr.id ?? 'N/A'} — ${pr.title || 'Untitled'}`,
    `**Ship Confidence:** \`${analysis.shipConfidence?.label || 'INSUFFICIENT CONTEXT'}\``,
    `**Analyzed At:** ${analysis.analyzedAt}`,
    '',
    `### Integration Status`,
    `- **Jira (Specification Alignment):** \`${analysis.integrations?.jira || 'unknown'}\``,
    `- **Confluence (Architecture Check):** \`${analysis.integrations?.confluence || 'unknown'}\``,
    `- **JSM (Operational Risk):** \`${analysis.integrations?.jsm || 'unknown'}\``,
    '',
    `### Findings (${(analysis.findings || []).length})`,
  ];

  if (!analysis.findings || analysis.findings.length === 0) {
    lines.push('_No findings generated._');
  } else {
    for (const f of analysis.findings) {
      const linkPart = f.sourceUrl ? ` ([Source](${f.sourceUrl}))` : '';
      lines.push(`- **[${f.severity}] ${f.title}**${linkPart}`);
      lines.push(`  - ${f.explanation}`);
      if (f.recommendation) {
        lines.push(`  - *Recommendation:* ${f.recommendation}`);
      }
    }
  }

  lines.push('', '_PRISM assists review. Humans make the final decision._');
  return lines.join('\n');
}
