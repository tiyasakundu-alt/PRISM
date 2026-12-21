import { routeFromAbsolute } from '@forge/api';
import { executeRequest, ApiError } from '../utils/http.js';

export const PRISM_COMMENT_MARKER = '<!-- PRISM_SUMMARY_COMMENT -->';
const MAX_DIFF_BYTES = 200 * 1024; // 200 KB safe limit for diff processing
const MAX_PAGINATION_PAGES = 10;

// Common technical acronyms that match [A-Z]{2,}-\d+ or [A-Z]+-\d+ patterns
const IGNORED_JIRA_PREFIXES = new Set([
  'HTTP', 'HTTPS', 'UUID', 'JSON', 'YAML', 'HTML', 'CSS', 'ISO', 'UTC',
  'API', 'URL', 'URI', 'REST', 'SQL', 'CSV', 'XML', 'PDF', 'PNG', 'SVG',
  'JWT', 'RSA', 'AES', 'SHA', 'MD', 'TLS', 'SSL', 'TCP', 'UDP', 'DNS',
  'SSH', 'CLI', 'SDK', 'IDE', 'DOM', 'NPM', 'GIT', 'PR', 'CI', 'CD',
  'CPU', 'RAM', 'SSD', 'OS', 'UI', 'UX', 'QA', 'DB', 'ORM', 'XSS',
  'CSRF', 'CORS', 'RBAC', 'ACL', 'SLA', 'SLO', 'KPI', 'OKR', 'ADR',
  'RFC', 'TODO', 'FIXME', 'NOTE', 'EOF', 'EOL', 'UTF', 'ASCII', 'EC',
  'FIPS', 'CVE', 'CWE', 'AWS', 'GCP', 'IAM', 'VPC', 'ARN', 'EC2', 'S3',
]);

/**
 * Extracts Jira issue keys from text, filtering out common acronyms.
 * @param {string} text
 * @returns {string[]}
 */
export function extractJiraKeysFromText(text) {
  if (typeof text !== 'string' || !text) return [];
  const matches = text.match(/\b([A-Z][A-Z0-9]{1,14})-(\d{1,7})\b/g) || [];
  const valid = new Set();
  for (const match of matches) {
    const [prefix] = match.split('-');
    if (!IGNORED_JIRA_PREFIXES.has(prefix)) {
      valid.add(match);
    }
  }
  return Array.from(valid);
}

/**
 * Extracts Jira keys across all PR sources and tracks where each key was found.
 */
export function extractAllJiraKeys({
  title = '',
  description = '',
  sourceBranch = '',
  destinationBranch = '',
  commits = [],
  changedFiles = [],
}) {
  const keyMap = new Map();

  const addKeys = (text, source) => {
    for (const key of extractJiraKeysFromText(text)) {
      if (!keyMap.has(key)) {
        keyMap.set(key, { key, sources: [] });
      }
      const entry = keyMap.get(key);
      if (!entry.sources.includes(source)) {
        entry.sources.push(source);
      }
    }
  };

  addKeys(title, 'pr_title');
  addKeys(description, 'pr_description');
  addKeys(sourceBranch, 'source_branch');
  addKeys(destinationBranch, 'destination_branch');

  for (const commit of commits) {
    addKeys(commit.message || '', 'commit_message');
  }
  for (const file of changedFiles) {
    addKeys(file.path || '', 'changed_file_path');
  }

  return Array.from(keyMap.values());
}

/**
 * Parses a unified diff string into structured per-file hunks and line stats.
 */
export function parseUnifiedDiff(rawDiff, { truncated = false, maxBytes = MAX_DIFF_BYTES } = {}) {
  if (typeof rawDiff !== 'string' || !rawDiff.trim()) {
    return {
      available: false,
      truncated,
      totalBytes: 0,
      files: [],
      summary: { filesChanged: 0, additions: 0, deletions: 0 },
    };
  }

  const totalBytes = Buffer.byteLength(rawDiff, 'utf8');
  const isTruncated = truncated || totalBytes > maxBytes;
  const diffText = totalBytes > maxBytes ? rawDiff.slice(0, maxBytes) : rawDiff;

  const files = [];
  const fileBlocks = diffText.split(/^diff --git /m).filter(Boolean);

  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const block of fileBlocks) {
    const lines = block.split(/\r?\n/);
    const headerLine = lines[0] || '';
    const pathMatch = headerLine.match(/^a\/(.+?)\s+b\/(.+)$/);
    const oldPath = pathMatch ? pathMatch[1] : null;
    const newPath = pathMatch ? pathMatch[2] : null;
    const filePath = newPath || oldPath || 'unknown';

    const isBinary = lines.some(
      (l) => l.startsWith('Binary files ') || l.includes('GIT binary patch')
    );

    const hunks = [];
    let currentHunk = null;
    let addedLines = [];
    let removedLines = [];
    let contextLines = [];

    if (!isBinary) {
      for (const line of lines.slice(1)) {
        if (line.startsWith('@@ ')) {
          if (currentHunk) hunks.push(currentHunk);
          currentHunk = { header: line, lines: [] };
        } else if (currentHunk) {
          currentHunk.lines.push(line);
          if (line.startsWith('+') && !line.startsWith('+++')) {
            addedLines.push(line.slice(1));
            totalAdditions += 1;
          } else if (line.startsWith('-') && !line.startsWith('---')) {
            removedLines.push(line.slice(1));
            totalDeletions += 1;
          } else if (line.startsWith(' ')) {
            contextLines.push(line.slice(1));
          }
        }
      }
      if (currentHunk) hunks.push(currentHunk);
    }

    files.push({
      path: filePath,
      oldPath,
      isBinary,
      hunks: hunks.slice(0, 20), // keep bounded per file
      addedLines: addedLines.slice(0, 200),
      removedLines: removedLines.slice(0, 200),
      contextLines: contextLines.slice(0, 200),
      additionsCount: addedLines.length,
      deletionsCount: removedLines.length,
    });
  }

  return {
    available: true,
    truncated: isTruncated,
    totalBytes,
    files,
    summary: {
      filesChanged: files.length,
      additions: totalAdditions,
      deletions: totalDeletions,
    },
  };
}

/**
 * Helper to call Bitbucket Cloud REST API v2 via Forge's requestBitbucket.
 */
async function bbGet(apiClient, path, { responseType = 'json' } = {}) {
  return executeRequest(
    () => apiClient.asUser().requestBitbucket(routeFromAbsolute(`https://api.bitbucket.org${path}`)),
    { service: 'Bitbucket', responseType }
  );
}

/**
 * Fetches paginated Bitbucket Cloud collection endpoints.
 */
async function bbGetPaginated(apiClient, initialPath, maxPages = MAX_PAGINATION_PAGES) {
  const values = [];
  let nextPath = initialPath;
  let page = 0;

  while (nextPath && page < maxPages) {
    page += 1;
    const res = await bbGet(apiClient, nextPath);
    const data = res.data || {};
    if (Array.isArray(data.values)) {
      values.push(...data.values);
    }
    if (data.next && typeof data.next === 'string') {
      try {
        const parsed = new URL(data.next);
        nextPath = `${parsed.pathname}${parsed.search}`;
      } catch {
        nextPath = null;
      }
    } else {
      nextPath = null;
    }
  }

  return { values, truncated: Boolean(nextPath) };
}

/**
 * Retrieves the complete, normalized Bitbucket Pull Request context.
 */
export async function getPullRequestContext(apiClient, { workspaceUuid, repositoryUuid, pullRequestId }) {
  const retrievedAt = new Date().toISOString();
  const warnings = [];
  const errors = [];

  if (!repositoryUuid || pullRequestId === null || pullRequestId === undefined) {
    return {
      status: 'insufficient_context',
      pullRequest: { available: false, id: pullRequestId ?? null },
      repository: { uuid: repositoryUuid ?? null, workspaceUuid: workspaceUuid ?? null },
      branches: { source: null, destination: null },
      changedFiles: [],
      diff: { available: false, truncated: false, totalBytes: 0, files: [], summary: { filesChanged: 0, additions: 0, deletions: 0 } },
      commits: [],
      jiraKeys: [],
      warnings: ['Missing repositoryUuid or pullRequestId in Forge context.'],
      errors,
      retrievedAt,
    };
  }

  const workspaceSegment = workspaceUuid || '';
  const repoPath = workspaceSegment
    ? `/2.0/repositories/${encodeURIComponent(workspaceSegment)}/${encodeURIComponent(repositoryUuid)}`
    : `/2.0/repositories/${encodeURIComponent(repositoryUuid)}`;
  const prBasePath = `${repoPath}/pullrequests/${encodeURIComponent(String(pullRequestId))}`;

  let prData = null;
  try {
    const prRes = await bbGet(apiClient, prBasePath);
    prData = prRes.data;
  } catch (err) {
    errors.push({
      stage: 'pull_request_metadata',
      status: err.status ?? null,
      code: err.code || 'BITBUCKET_ERROR',
      message: err.message,
    });
    return {
      status: err.code === 'FORBIDDEN' || err.code === 'UNAUTHORIZED' ? 'permission_denied' : 'error',
      pullRequest: { available: false, id: pullRequestId },
      repository: { uuid: repositoryUuid, workspaceUuid: workspaceUuid ?? null },
      branches: { source: null, destination: null },
      changedFiles: [],
      diff: { available: false, truncated: false, totalBytes: 0, files: [], summary: { filesChanged: 0, additions: 0, deletions: 0 } },
      commits: [],
      jiraKeys: [],
      warnings,
      errors,
      retrievedAt,
    };
  }

  // Changed files (diffstat)
  let changedFiles = [];
  try {
    const diffstatRes = await bbGetPaginated(apiClient, `${prBasePath}/diffstat`);
    changedFiles = diffstatRes.values.map((entry) => ({
      path: entry.new?.path || entry.old?.path || 'unknown',
      previousPath: entry.old?.path && entry.new?.path && entry.old.path !== entry.new.path ? entry.old.path : null,
      status: entry.status || 'modified',
      type: entry.new?.type || entry.old?.type || null,
      linesAdded: entry.lines_added ?? null,
      linesRemoved: entry.lines_removed ?? null,
    }));
    if (diffstatRes.truncated) {
      warnings.push('Changed files list was truncated due to pagination limit.');
    }
  } catch (err) {
    warnings.push(`Could not retrieve changed files: ${err.message}`);
  }

  // Diff
  let diff = { available: false, truncated: false, totalBytes: 0, files: [], summary: { filesChanged: 0, additions: 0, deletions: 0 } };
  try {
    const diffRes = await bbGet(apiClient, `${prBasePath}/diff`, { responseType: 'text' });
    diff = parseUnifiedDiff(diffRes.text);
    if (diff.truncated) {
      warnings.push(`PR diff exceeded ${MAX_DIFF_BYTES / 1024}KB and was truncated for safe analysis.`);
    }
  } catch (err) {
    warnings.push(`Could not retrieve PR diff: ${err.message}`);
  }

  // Commits
  let commits = [];
  try {
    const commitsRes = await bbGetPaginated(apiClient, `${prBasePath}/commits`);
    commits = commitsRes.values.map((c) => ({
      hash: c.hash || null,
      message: c.message || '',
      author: c.author?.raw || c.author?.user?.display_name || null,
      date: c.date || null,
    }));
    if (commitsRes.truncated) {
      warnings.push('Commit list was truncated due to pagination limit.');
    }
  } catch (err) {
    warnings.push(`Could not retrieve PR commits: ${err.message}`);
  }

  const title = prData?.title || '';
  const description = prData?.description || '';
  const sourceBranch = prData?.source?.branch?.name || null;
  const destinationBranch = prData?.destination?.branch?.name || null;
  const repoFullName = prData?.destination?.repository?.full_name || prData?.source?.repository?.full_name || null;
  const workspaceSlug = repoFullName ? repoFullName.split('/')[0] : (workspaceUuid || null);
  const repoName = prData?.destination?.repository?.name || (repoFullName ? repoFullName.split('/')[1] : null);

  const jiraKeys = extractAllJiraKeys({
    title,
    description,
    sourceBranch: sourceBranch || '',
    destinationBranch: destinationBranch || '',
    commits,
    changedFiles,
  });

  return {
    status: 'ok',
    pullRequest: {
      available: true,
      id: prData?.id ?? pullRequestId,
      title,
      description,
      state: prData?.state || null,
      url: prData?.links?.html?.href || null,
      author: prData?.author?.display_name || prData?.author?.nickname || null,
    },
    repository: {
      uuid: repositoryUuid,
      workspaceUuid: workspaceUuid || null,
      workspace: workspaceSlug,
      name: repoName,
      fullName: repoFullName,
    },
    branches: {
      source: sourceBranch,
      destination: destinationBranch,
    },
    changedFiles,
    diff,
    commits,
    jiraKeys,
    warnings,
    errors,
    retrievedAt,
  };
}

/**
 * Publishes or updates the PRISM summary comment on a Bitbucket Pull Request.
 * Uses PRISM_COMMENT_MARKER for duplicate prevention.
 */
export async function publishPullRequestComment(apiClient, { workspaceUuid, repositoryUuid, pullRequestId, markdown }) {
  if (!repositoryUuid || pullRequestId === null || pullRequestId === undefined) {
    return { ok: false, error: 'Missing repository or pull request context.' };
  }
  if (!markdown || typeof markdown !== 'string') {
    return { ok: false, error: 'Summary markdown is empty.' };
  }

  const workspaceSegment = workspaceUuid || '';
  const repoPath = workspaceSegment
    ? `/2.0/repositories/${encodeURIComponent(workspaceSegment)}/${encodeURIComponent(repositoryUuid)}`
    : `/2.0/repositories/${encodeURIComponent(repositoryUuid)}`;
  const commentsPath = `${repoPath}/pullrequests/${encodeURIComponent(String(pullRequestId))}/comments`;

  const contentWithMarker = markdown.includes(PRISM_COMMENT_MARKER)
    ? markdown
    : `${PRISM_COMMENT_MARKER}\n${markdown}`;

  try {
    const existing = await bbGetPaginated(apiClient, commentsPath);
    const prismComment = existing.values.find(
      (c) => typeof c?.content?.raw === 'string' && c.content.raw.includes(PRISM_COMMENT_MARKER)
    );

    if (prismComment && prismComment.id) {
      const updateRes = await executeRequest(
        () =>
          apiClient.asUser().requestBitbucket(
            routeFromAbsolute(`https://api.bitbucket.org${commentsPath}/${prismComment.id}`),
            {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ content: { raw: contentWithMarker } }),
            }
          ),
        { service: 'Bitbucket' }
      );
      return {
        ok: true,
        action: 'updated',
        commentId: updateRes.data?.id || prismComment.id,
        commentUrl: updateRes.data?.links?.html?.href || prismComment.links?.html?.href || null,
      };
    }

    const createRes = await executeRequest(
      () =>
        apiClient.asUser().requestBitbucket(
          routeFromAbsolute(`https://api.bitbucket.org${commentsPath}`),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: { raw: contentWithMarker } }),
          }
        ),
      { service: 'Bitbucket' }
    );
    return {
      ok: true,
      action: 'created',
      commentId: createRes.data?.id || null,
      commentUrl: createRes.data?.links?.html?.href || null,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof ApiError ? err.message : 'Failed to publish Bitbucket comment.',
      code: err.code || 'PUBLISH_ERROR',
    };
  }
}
