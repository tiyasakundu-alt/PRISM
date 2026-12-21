import { route } from '@forge/api';
import { executeRequest } from '../utils/http.js';

/**
 * Retrieves relevant Jira Service Management (JSM) service desks and active incidents.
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
    const jql = 'issuetype in ("Incident", "[System] Incident") AND resolution is EMPTY ORDER BY updated DESC';
    const incRes = await executeRequest(
      () =>
        apiClient.asUser().requestJira(
          route`/rest/api/3/search/jql?jql=${jql}&maxResults=15&fields=summary,status,priority,components,labels,updated`,
          { headers: { Accept: 'application/json' } }
        ),
      { service: 'JSM' }
    );

    const rawIssues = incRes.data?.issues || [];
    const prComponents = new Set(
      jiraIssues.flatMap((i) => (i.components || []).map((c) => c.toLowerCase()))
    );
    const repoName = (prContext?.repository?.name || '').toLowerCase();
    const changedPaths = (prContext?.changedFiles || []).map((f) => (f.path || '').toLowerCase());

    activeIncidents = rawIssues.map((issue) => {
      const fields = issue.fields || {};
      const components = Array.isArray(fields.components)
        ? fields.components.map((c) => c.name).filter(Boolean)
        : [];
      const summaryLower = (fields.summary || '').toLowerCase();

      const matchedReasons = [];
      for (const comp of components) {
        if (prComponents.has(comp.toLowerCase())) {
          matchedReasons.push(`Shared component: ${comp}`);
        }
        if (repoName && repoName.includes(comp.toLowerCase())) {
          matchedReasons.push(`Repository matches component: ${comp}`);
        }
        if (changedPaths.some((p) => p.includes(comp.toLowerCase()))) {
          matchedReasons.push(`Changed file path references: ${comp}`);
        }
      }
      if (repoName && summaryLower.includes(repoName)) {
        matchedReasons.push(`Incident summary mentions repository: ${repoName}`);
      }

      const selfUrl = issue.self
        ? issue.self.replace(/\/rest\/api\/3\/issue\/.*$/, `/browse/${issue.key}`)
        : null;

      return {
        key: issue.key,
        summary: fields.summary || '',
        status: fields.status?.name || null,
        priority: fields.priority?.name || null,
        components,
        updated: fields.updated || null,
        url: selfUrl,
        isRelevantToPr: matchedReasons.length > 0,
        relevanceReasons: matchedReasons,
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

  return {
    status,
    serviceDesks,
    activeIncidents,
    relevantIncidents: activeIncidents.filter((i) => i.isRelevantToPr),
    warnings,
    errors,
  };
}
