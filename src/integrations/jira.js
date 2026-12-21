
import { route } from '@forge/api';
import { executeRequest } from '../utils/http.js';

/**
 * Converts Atlassian Document Format (ADF) JSON into plain text.
 */
export function extractTextFromAdf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(extractTextFromAdf).join('');

  let text = '';

  if (node.type === 'text' && typeof node.text === 'string') {
    text += node.text;
  } else if (node.type === 'hardBreak') {
    text += '\n';
  }

  if (Array.isArray(node.content)) {
    const inner = node.content.map(extractTextFromAdf).join('');

    if (['paragraph', 'heading', 'listItem', 'blockquote', 'codeBlock'].includes(node.type)) {
      text += `${inner}\n`;
    } else {
      text += inner;
    }
  }

  return text;
}

/**
 * Extracts acceptance criteria from structured description text or custom fields.
 */
export function extractAcceptanceCriteria(fields, descriptionText) {
  const criteria = [];

  if (fields && typeof fields === 'object') {
    for (const [key, value] of Object.entries(fields)) {
      if (!key.startsWith('customfield_') || !value) continue;

      const fieldText =
        typeof value === 'string' ? value : extractTextFromAdf(value);

      if (!fieldText || !/given|when|then|acceptance|criteria|must|should/i.test(fieldText)) {
        continue;
      }

      const lines = fieldText
        .split(/\r?\n/)
        .map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim())
        .filter((line) => line.length > 5);

      criteria.push(...lines);
    }
  }

  if (descriptionText) {
    const acMatch = descriptionText.match(
      /(?:acceptance criteria|acceptance_criteria|\bAC\b)\s*:?\s*\n([\s\S]+?)(?:\n\s*\n[A-Z][a-z]+|\n#{1,3}\s|$)/i
    );

    if (acMatch?.[1]) {
      const lines = acMatch[1]
        .split(/\r?\n/)
        .map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim())
        .filter((line) => line.length > 3);

      criteria.push(...lines);
    }
  }

  return Array.from(new Set(criteria)).slice(0, 25);
}

/**
 * Retrieves and normalizes Jira issues for the extracted Jira keys.
 */
export async function getJiraIssues(apiClient, jiraKeyEntries = []) {
  if (!Array.isArray(jiraKeyEntries) || jiraKeyEntries.length === 0) {
    return {
      status: 'no_keys',
      issues: [],
      invalidKeys: [],
      warnings: [
        'No Jira issue keys were found in the PR title, description, branches, commits, or file paths.',
      ],
      errors: [],
    };
  }

  const issues = [];
  const invalidKeys = [];
  const warnings = [];
  const errors = [];
  let permissionDeniedCount = 0;

  for (const entry of jiraKeyEntries.slice(0, 10)) {
    const key = typeof entry === 'string' ? entry : entry.key;
    const sources = typeof entry === 'string' ? [] : entry.sources || [];

    try {
      const res = await executeRequest(
        () =>
          apiClient.asUser().requestJira(
            route`/rest/api/3/issue/${key}?fields=*all`,
            { headers: { Accept: 'application/json' } }
          ),
        { service: 'Jira' }
      );

      const data = res.data || {};
      const fields = data.fields || {};

      const descriptionText =
        typeof fields.description === 'string'
          ? fields.description
          : extractTextFromAdf(fields.description).trim();

      const acceptanceCriteria = extractAcceptanceCriteria(fields, descriptionText);

      const selfUrl = data.self
        ? data.self.replace(
            /\/rest\/api\/3\/issue\/.*$/,
            `/browse/${data.key || key}`
          )
        : null;

      issues.push({
        key: data.key || key,
        id: data.id || null,
        summary: fields.summary || '',
        description: descriptionText,
        acceptanceCriteria,
        status: fields.status?.name || null,
        issueType: fields.issuetype?.name || null,
        priority: fields.priority?.name || null,
        labels: Array.isArray(fields.labels) ? fields.labels : [],
        components: Array.isArray(fields.components)
          ? fields.components.map((component) => component.name).filter(Boolean)
          : [],
        url: selfUrl,
        discoveredIn: sources,
      });
    } catch (err) {
      if (err.code === 'NOT_FOUND') {
        invalidKeys.push(key);
        warnings.push(`Jira key ${key} was not found or is not a valid issue.`);
      } else if (err.code === 'FORBIDDEN' || err.code === 'UNAUTHORIZED') {
        permissionDeniedCount += 1;
        errors.push({
          key,
          code: err.code,
          message: `Access denied for Jira issue ${key}.`,
        });
      } else {
        errors.push({
          key,
          code: err.code || 'JIRA_ERROR',
          message: err.message,
        });
      }
    }
  }

  let status = 'connected';

  if (issues.length === 0 && permissionDeniedCount > 0) {
    status = 'permission_denied';
  } else if (issues.length === 0 && errors.length > 0) {
    status = 'unavailable';
  } else if (issues.length === 0 && invalidKeys.length > 0) {
    status = 'no_valid_issues';
  } else if (errors.length > 0) {
    status = 'partial';
  }

  return { status, issues, invalidKeys, warnings, errors };
}
