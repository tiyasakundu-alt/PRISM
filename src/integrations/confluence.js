import { route } from '@forge/api';
import { executeRequest, truncateText } from '../utils/http.js';

/**
 * Strips Confluence storage HTML tags to readable plain text.
 */
export function stripHtmlToText(html) {
  if (typeof html !== 'string' || !html) return '';
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Builds targeted search keywords from PR context and Jira issues.
 */
export function buildConfluenceKeywords(prContext, jiraIssues = []) {
  const stopWords = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'fix', 'add',
    'update', 'remove', 'feat', 'chore', 'refactor', 'test', 'src', 'index',
  ]);
  const tokens = new Set();

  const addWords = (text) => {
    if (typeof text !== 'string') return;
    for (const word of text.toLowerCase().split(/[^a-z0-9]+/)) {
      if (word.length >= 4 && !stopWords.has(word)) {
        tokens.add(word);
      }
    }
  };

  addWords(prContext?.pullRequest?.title);
  addWords(prContext?.repository?.name);
  for (const issue of jiraIssues) {
    addWords(issue.summary);
    for (const comp of issue.components || []) addWords(comp);
    for (const label of issue.labels || []) addWords(label);
  }

  return Array.from(tokens).slice(0, 6);
}

/**
 * Searches Confluence Cloud for relevant ADRs, engineering guidelines, and technical docs.
 */
export async function getRelevantConfluenceDocs(apiClient, prContext, jiraIssues = []) {
  const keywords = buildConfluenceKeywords(prContext, jiraIssues);
  const docsMap = new Map();
  const warnings = [];
  const errors = [];

  const keywordClause = keywords.length > 0
    ? keywords.map((k) => `text ~ "${k.replace(/"/g, '')}"`).join(' OR ')
    : null;

  const queries = [
    {
      label: 'adr_and_guidelines',
      cql: 'type = page AND (title ~ "ADR" OR title ~ "Architecture" OR title ~ "Guideline" OR label in ("adr", "architecture", "guidelines"))',
    },
  ];
  if (keywordClause) {
    queries.push({
      label: 'pr_context_docs',
      cql: `type = page AND (${keywordClause})`,
    });
  }

  let permissionDenied = false;

  for (const q of queries) {
    try {
      const res = await executeRequest(
        () =>
          apiClient.asUser().requestConfluence(
            route`/wiki/rest/api/content/search?cql=${q.cql}&limit=5&expand=body.storage,version,space`,
            { headers: { Accept: 'application/json' } }
          ),
        { service: 'Confluence' }
      );

      const results = res.data?.results || [];
      const baseUrl = res.data?._links?.base || '';

      for (const page of results) {
        if (!page?.id || docsMap.has(page.id)) continue;
        const webui = page._links?.webui || '';
        const url = baseUrl && webui ? `${baseUrl}${webui}` : webui || null;
        const rawBody = page.body?.storage?.value || '';

        docsMap.set(page.id, {
          id: page.id,
          title: page.title || 'Untitled Page',
          spaceKey: page.space?.key || null,
          spaceName: page.space?.name || null,
          url,
          lastUpdated: page.version?.when || null,
          content: truncateText(stripHtmlToText(rawBody), 3000),
          matchedBy: q.label,
        });
      }
    } catch (err) {
      if (err.code === 'FORBIDDEN' || err.code === 'UNAUTHORIZED') {
        permissionDenied = true;
        errors.push({ query: q.label, code: err.code, message: err.message });
      } else {
        errors.push({ query: q.label, code: err.code || 'CONFLUENCE_ERROR', message: err.message });
      }
    }
  }

  const documents = Array.from(docsMap.values());
  let status = 'connected';
  if (documents.length === 0 && permissionDenied) {
    status = 'permission_denied';
  } else if (documents.length === 0 && errors.length > 0) {
    status = 'unavailable';
  } else if (documents.length === 0) {
    status = 'no_docs_found';
    warnings.push('No relevant Confluence ADRs, guidelines, or technical pages matched this PR.');
  }

  return { status, documents, warnings, errors };
}
