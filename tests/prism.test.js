import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  extractJiraKeysFromText,
  extractAllJiraKeys,
  parseUnifiedDiff,
  getPullRequestContext,
  publishPullRequestComment,
  PRISM_COMMENT_MARKER,
} from '../src/integrations/bitbucket.js';
import { getJiraIssues, extractTextFromAdf } from '../src/integrations/jira.js';
import { getRelevantConfluenceDocs } from '../src/integrations/confluence.js';
import { getRelevantJsmContext } from '../src/integrations/jsm.js';
import { runPrismAnalysis, formatPrismCommentMarkdown } from '../src/analysis/pipeline.js';

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data),
    headers: new Map(),
  };
}

function textResponse(text, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    headers: new Map(),
  };
}

function createMockApiClient({ bitbucketHandler, jiraHandler, confluenceHandler }) {
  const toUrl = (u) => (u && typeof u === 'object' && 'value' in u ? u.value : String(u));
  return {
    asUser() {
      return {
        requestBitbucket: async (url, opts) => bitbucketHandler(toUrl(url), opts),
        requestJira: async (url, opts) => jiraHandler(toUrl(url), opts),
        requestConfluence: async (url, opts) => confluenceHandler(toUrl(url), opts),
      };
    },
  };
}

test('extractJiraKeysFromText filters common acronyms and extracts valid keys', () => {
  const keys = extractJiraKeysFromText('HTTP-200 UUID-1234 JSON-1 CSS-3 PROJ-42 AUTH-109');
  assert.deepEqual(keys, ['PROJ-42', 'AUTH-109']);
});

test('extractAllJiraKeys tracks discovery sources', () => {
  const result = extractAllJiraKeys({
    title: 'PROJ-10: Fix login',
    description: 'Relates to PROJ-10 and AUTH-5',
    sourceBranch: 'feature/PROJ-10-login',
    commits: [{ message: 'chore: address CORE-99' }],
    changedFiles: [{ path: 'src/CORE-99/handler.js' }],
  });
  const proj10 = result.find((r) => r.key === 'PROJ-10');
  assert.ok(proj10);
  assert.deepEqual(proj10.sources, ['pr_title', 'pr_description', 'source_branch']);
});

test('parseUnifiedDiff handles additions, deletions, hunks, and binary files', () => {
  const sampleDiff = [
    'diff --git a/src/app.js b/src/app.js',
    '@@ -1,2 +1,3 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    'diff --git a/logo.png b/logo.png',
    'Binary files a/logo.png and b/logo.png differ',
  ].join('\n');

  const parsed = parseUnifiedDiff(sampleDiff);
  assert.equal(parsed.available, true);
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.files[0].additionsCount, 2);
  assert.equal(parsed.files[0].deletionsCount, 1);
  assert.equal(parsed.files[1].isBinary, true);
});

test('getPullRequestContext retrieves metadata, changedFiles, diff, commits, and jiraKeys', async () => {
  const client = createMockApiClient({
    bitbucketHandler: async (url) => {
      if (url.endsWith('/pullrequests/7')) {
        return jsonResponse({
          id: 7,
          title: 'PROJ-12: Add rate limiter',
          description: 'Implements token bucket',
          state: 'OPEN',
          source: { branch: { name: 'feat/PROJ-12' } },
          destination: { branch: { name: 'main' }, repository: { name: 'api-gw', full_name: 'acme/api-gw' } },
          author: { display_name: 'Dev User' },
          links: { html: { href: 'https://bitbucket.org/acme/api-gw/pull-requests/7' } },
        });
      }
      if (url.includes('/diffstat')) {
        return jsonResponse({ values: [{ status: 'modified', new: { path: 'src/limiter.js', type: 'commit_file' } }] });
      }
      if (url.includes('/diff')) {
        return textResponse('diff --git a/src/limiter.js b/src/limiter.js\n@@ -1,1 +1,2 @@\n+export const limit = 10;\n');
      }
      if (url.includes('/commits')) {
        return jsonResponse({ values: [{ hash: 'abc123', message: 'PROJ-12 initial' }] });
      }
      return jsonResponse({}, 404);
    },
  });

  const ctx = await getPullRequestContext(client, {
    workspaceUuid: '{ws}',
    repositoryUuid: '{repo}',
    pullRequestId: 7,
  });

  assert.equal(ctx.status, 'ok');
  assert.equal(ctx.pullRequest.title, 'PROJ-12: Add rate limiter');
  assert.equal(ctx.changedFiles.length, 1);
  assert.equal(ctx.commits.length, 1);
  assert.equal(ctx.jiraKeys[0].key, 'PROJ-12');
});

test('getJiraIssues handles valid, invalid, and inaccessible issues', async () => {
  const client = createMockApiClient({
    jiraHandler: async (url) => {
      if (url.includes('PROJ-1')) {
        return jsonResponse({
          key: 'PROJ-1',
          id: '10001',
          self: 'https://acme.atlassian.net/rest/api/3/issue/10001',
          fields: {
            summary: 'Add rate limiter',
            description: 'Acceptance Criteria:\n- Enforce 100 req/min limit\n',
            status: { name: 'In Progress' },
            issuetype: { name: 'Story' },
            priority: { name: 'High' },
            labels: ['security'],
            components: [{ name: 'gateway' }],
          },
        });
      }
      if (url.includes('BAD-999')) return jsonResponse({}, 404);
      if (url.includes('SEC-1')) return jsonResponse({}, 403);
      return jsonResponse({}, 404);
    },
  });

  const res = await getJiraIssues(client, [{ key: 'PROJ-1' }, { key: 'BAD-999' }, { key: 'SEC-1' }]);
  assert.equal(res.status, 'partial');
  assert.equal(res.issues.length, 1);
  assert.equal(res.issues[0].acceptanceCriteria[0], 'Enforce 100 req/min limit');
  assert.deepEqual(res.invalidKeys, ['BAD-999']);
  assert.equal(res.errors.length, 1);
});

test('getJiraIssues fetches all fields and extracts custom-field acceptance criteria', async () => {
  let requestedUrl = '';

  const client = createMockApiClient({
    jiraHandler: async (url) => {
      requestedUrl = url;

      return jsonResponse({
        key: 'PROJ-25',
        id: '10025',
        fields: {
          summary: 'Validate authentication',
          description: 'Implement token validation.',
          customfield_10001: 'The service must reject invalid tokens.',
          status: { name: 'To Do' },
          issuetype: { name: 'Story' },
          priority: { name: 'High' },
          labels: [],
          components: [],
        },
      });
    },
  });

  const result = await getJiraIssues(client, [{ key: 'PROJ-25' }]);

  assert.ok(requestedUrl.includes('fields=*all'));
  assert.equal(result.status, 'connected');
  assert.equal(result.issues.length, 1);
  assert.deepEqual(
    result.issues[0].acceptanceCriteria,
    ['The service must reject invalid tokens.']
  );
});

test('publishPullRequestComment creates new comment and updates existing PRISM comment without duplicates', async () => {
  let methodUsed = null;
  const clientCreate = createMockApiClient({
    bitbucketHandler: async (url, opts) => {
      if (!opts?.method) return jsonResponse({ values: [] });
      methodUsed = opts.method;
      return jsonResponse({ id: 55, links: { html: { href: 'https://bitbucket.org/c/55' } } });
    },
  });

  const createRes = await publishPullRequestComment(clientCreate, {
    workspaceUuid: '{ws}',
    repositoryUuid: '{repo}',
    pullRequestId: 7,
    markdown: '## Summary',
  });
  assert.equal(createRes.ok, true);
  assert.equal(createRes.action, 'created');
  assert.equal(methodUsed, 'POST');

  const clientUpdate = createMockApiClient({
    bitbucketHandler: async (url, opts) => {
      if (!opts?.method) {
        return jsonResponse({
          values: [{ id: 55, content: { raw: `${PRISM_COMMENT_MARKER}\nOld` }, links: { html: { href: 'https://bitbucket.org/c/55' } } }],
        });
      }
      methodUsed = opts.method;
      return jsonResponse({ id: 55, links: { html: { href: 'https://bitbucket.org/c/55' } } });
    },
  });

  const updateRes = await publishPullRequestComment(clientUpdate, {
    workspaceUuid: '{ws}',
    repositoryUuid: '{repo}',
    pullRequestId: 7,
    markdown: '## Updated Summary',
  });
  assert.equal(updateRes.ok, true);
  assert.equal(updateRes.action, 'updated');
  assert.equal(methodUsed, 'PUT');
});

test('runPrismAnalysis reports missing integrations honestly (missing info is not a pass)', async () => {
  const client = createMockApiClient({
    bitbucketHandler: async (url) => {
      if (url.endsWith('/pullrequests/1')) {
        return jsonResponse({
          id: 1,
          title: 'PROJ-1: Update',
          state: 'OPEN',
          source: { branch: { name: 'feat/x' } },
          destination: { branch: { name: 'main' }, repository: { name: 'repo', full_name: 'acme/repo' } },
        });
      }
      if (url.includes('/diffstat')) return jsonResponse({ values: [] });
      if (url.includes('/diff')) return textResponse('');
      if (url.includes('/commits')) return jsonResponse({ values: [] });
      return jsonResponse({}, 404);
    },
    jiraHandler: async () => jsonResponse({}, 403),
    confluenceHandler: async () => jsonResponse({}, 403),
  });

  const analysis = await runPrismAnalysis(client, {
    workspaceUuid: '{ws}',
    repositoryUuid: '{repo}',
    pullRequestId: 1,
  });

  assert.equal(analysis.status, 'ok');
  assert.equal(analysis.integrations.jira, 'permission_denied');
  assert.equal(analysis.integrations.confluence, 'permission_denied');
  assert.equal(analysis.shipConfidence.connectedCount, 0);
  assert.equal(analysis.shipConfidence.label, 'INSUFFICIENT CONTEXT');
  const md = formatPrismCommentMarkdown(analysis);
  assert.ok(md.includes(PRISM_COMMENT_MARKER));
});

test('built frontend bundle contains Publish PRISM Summary button', () => {
  const assetsDir = path.resolve('static/main-custom-ui/build/assets');
  const jsFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
  assert.ok(jsFiles.length > 0);
  const combined = jsFiles.map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8')).join('\n');
  assert.ok(combined.includes('Publish PRISM Summary'));
});

test('getPullRequestContext handles missing context and permission_denied (403)', async () => {
  const missing = await getPullRequestContext(createMockApiClient({}), {
    workspaceUuid: null,
    repositoryUuid: null,
    pullRequestId: null,
  });
  assert.equal(missing.status, 'insufficient_context');

  const denied = await getPullRequestContext(
    createMockApiClient({ bitbucketHandler: async () => jsonResponse({}, 403) }),
    { workspaceUuid: '{ws}', repositoryUuid: '{repo}', pullRequestId: 99 }
  );
  assert.equal(denied.status, 'permission_denied');
  assert.equal(denied.errors[0].status, 403);
});

test('parseUnifiedDiff marks large diffs as truncated', () => {
  const bigLine = `+${'x'.repeat(1000)}\n`;
  const bigDiff = `diff --git a/big.txt b/big.txt\n@@ -1,1 +1,300 @@\n${bigLine.repeat(250)}`;
  const parsed = parseUnifiedDiff(bigDiff);
  assert.equal(parsed.available, true);
  assert.equal(parsed.truncated, true);
});

test('runPrismAnalysis computes HIGH CONFIDENCE when all 3 integrations succeed with no medium/high findings', async () => {
  const client = createMockApiClient({
    bitbucketHandler: async (url) => {
      if (url.endsWith('/pullrequests/5')) {
        return jsonResponse({
          id: 5,
          title: 'PROJ-5: Add rate limiter',
          state: 'OPEN',
          source: { branch: { name: 'feat/PROJ-5' } },
          destination: { branch: { name: 'main' }, repository: { name: 'gateway', full_name: 'acme/gateway' } },
        });
      }
      if (url.includes('/diffstat')) return jsonResponse({ values: [{ status: 'modified', new: { path: 'src/limiter.js' } }] });
      if (url.includes('/diff')) return textResponse('diff --git a/src/limiter.js b/src/limiter.js\n@@ -1,1 +1,2 @@\n+export const rateLimit = 100;\n');
      if (url.includes('/commits')) return jsonResponse({ values: [{ hash: '111', message: 'PROJ-5' }] });
      return jsonResponse({}, 404);
    },
    jiraHandler: async (url) => {
      if (url.includes('/rest/api/3/issue/')) {
        return jsonResponse({
          key: 'PROJ-5',
          fields: {
            summary: 'Rate limiter',
            description: 'Acceptance Criteria:\n- rateLimit 100\n',
            status: { name: 'In Progress' },
            issuetype: { name: 'Story' },
            priority: { name: 'Medium' },
            labels: [],
            components: [{ name: 'gateway' }],
          },
        });
      }
      if (url.includes('/rest/servicedeskapi/servicedesk')) return jsonResponse({ values: [{ id: '1', projectKey: 'OPS' }] });
      if (url.includes('/rest/api/3/search/jql')) return jsonResponse({ issues: [] });
      return jsonResponse({}, 404);
    },
    confluenceHandler: async () =>
      jsonResponse({
        _links: { base: 'https://acme.atlassian.net/wiki' },
        results: [{ id: '101', title: 'ADR-01 Rate Limiting', space: { key: 'ENG' }, body: { storage: { value: '<p>Use token bucket</p>' } }, _links: { webui: '/pages/101' } }],
      }),
  });

  const analysis = await runPrismAnalysis(client, { workspaceUuid: '{ws}', repositoryUuid: '{repo}', pullRequestId: 5 });
  assert.equal(analysis.status, 'ok');
  assert.equal(analysis.shipConfidence.connectedCount, 3);
  assert.equal(analysis.shipConfidence.level, 'high');
  assert.deepEqual(analysis.shipConfidence.availableIntegrations, ['jira', 'confluence', 'jsm']);
});

function createArchitectureAnalysisClient({ diffText, confluenceHtml }) {
  return createMockApiClient({
    bitbucketHandler: async (url) => {
      if (url.endsWith('/pullrequests/22')) {
        return jsonResponse({
          id: 22,
          title: 'Implement token bucket rate limiter',
          description: 'Update API request handling with token bucket rate limiting.',
          state: 'OPEN',
          source: { branch: { name: 'feature/token-bucket' } },
          destination: {
            branch: { name: 'main' },
            repository: { name: 'api', full_name: 'acme/api' },
          },
        });
      }

      if (url.includes('/diffstat')) {
        return jsonResponse({
          values: [
            {
              status: 'modified',
              new: { path: 'src/rateLimiter.js', type: 'commit_file' },
            },
          ],
        });
      }

      if (url.includes('/diff')) return textResponse(diffText);
      if (url.includes('/commits')) {
        return jsonResponse({ values: [{ hash: 'arch22', message: 'Implement token bucket' }] });
      }

      return jsonResponse({}, 404);
    },

    jiraHandler: async (url) => {
      if (url.includes('/rest/servicedeskapi/servicedesk')) {
        return jsonResponse({ values: [{ id: '1', projectKey: 'OPS' }] });
      }
      if (url.includes('/rest/api/3/search/jql')) return jsonResponse({ issues: [] });
      return jsonResponse({}, 404);
    },

    confluenceHandler: async () =>
      jsonResponse({
        _links: { base: 'https://acme.atlassian.net/wiki' },
        results: [
          {
            id: 'ARCH-22',
            title: 'ADR-22 Token Bucket Rate Limiting',
            space: { key: 'ENG', name: 'Engineering' },
            body: { storage: { value: confluenceHtml } },
            _links: { webui: '/pages/ARCH-22' },
          },
        ],
      }),
  });
}

test('architecture check flags a possible review when added code overlaps an explicit Confluence rule', async () => {
  const diffText = [
    'diff --git a/src/rateLimiter.js b/src/rateLimiter.js',
    '@@ -0,0 +1,1 @@',
    '+const tokenBucket = "token bucket rate limiter";',
  ].join('\n');

  const client = createArchitectureAnalysisClient({
    diffText,
    confluenceHtml: '<p>The API must use token bucket rate limiting for incoming requests.</p>',
  });

  const analysis = await runPrismAnalysis(client, {
    workspaceUuid: '{ws}',
    repositoryUuid: '{repo}',
    pullRequestId: 22,
  });

  const architecture = analysis.dimensions.find((dimension) => dimension.id === 'architecture-check');
  const reviewFinding = analysis.findings.find(
    (finding) => finding.title === 'Architecture guidance needs review'
  );

  assert.ok(architecture);
  assert.equal(architecture.status, 'evaluated');
  assert.ok(reviewFinding);
  assert.equal(reviewFinding.severity, 'Medium');
  assert.equal(reviewFinding.confidence, 'low');
  assert.ok(reviewFinding.evidence.includes('token'));
  assert.ok(reviewFinding.explanation.includes('not a confirmed architecture violation'));
});

test('architecture check does not claim compliance when no added code line matches an explicit Confluence rule', async () => {
  const diffText = [
    'diff --git a/src/rateLimiter.js b/src/rateLimiter.js',
    '@@ -0,0 +1,1 @@',
    '+export const databaseConnection = createDatabaseConnection();',
  ].join('\n');

  const client = createArchitectureAnalysisClient({
    diffText,
    confluenceHtml: '<p>The API must use token bucket rate limiting for incoming requests.</p>',
  });

  const analysis = await runPrismAnalysis(client, {
    workspaceUuid: '{ws}',
    repositoryUuid: '{repo}',
    pullRequestId: 22,
  });

  const architecture = analysis.dimensions.find((dimension) => dimension.id === 'architecture-check');

  assert.ok(architecture);
  assert.equal(architecture.status, 'insufficient_context');
  assert.ok(analysis.findings.some(
    (finding) => finding.id === 'ARCH-COMPLIANCE-NOT-ESTABLISHED'
  ));
  assert.ok(!analysis.findings.some(
    (finding) => finding.title === 'Architecture guidance needs review'
  ));
});

test('architecture check reports insufficient context when explicit Confluence rules exist but the diff has no added lines', async () => {
  const client = createArchitectureAnalysisClient({
    diffText: '',
    confluenceHtml: '<p>The API must use token bucket rate limiting for incoming requests.</p>',
  });

  const analysis = await runPrismAnalysis(client, {
    workspaceUuid: '{ws}',
    repositoryUuid: '{repo}',
    pullRequestId: 22,
  });

  const architecture = analysis.dimensions.find((dimension) => dimension.id === 'architecture-check');

  assert.ok(architecture);
  assert.equal(architecture.status, 'insufficient_context');
  assert.ok(analysis.findings.some(
    (finding) => finding.id === 'ARCH-RULES-NO-DIFF-ARCH-22'
  ));
  assert.ok(analysis.findings.some(
    (finding) => finding.id === 'ARCH-COMPLIANCE-NOT-ESTABLISHED'
  ));
});