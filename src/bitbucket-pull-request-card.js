import * as ResolverNs from '@forge/resolver';
import api from '@forge/api';
import { runPrismAnalysis, formatPrismCommentMarkdown } from './analysis/pipeline.js';
import { publishPullRequestComment } from './integrations/bitbucket.js';

const Resolver =
  (typeof ResolverNs?.default === 'function' && ResolverNs.default) ||
  (typeof ResolverNs?.default?.default === 'function' && ResolverNs.default.default) ||
  (typeof ResolverNs === 'function' && ResolverNs);
if (!Resolver) {
  throw new Error('Resolver export not found: ' + JSON.stringify(Object.keys(ResolverNs || {})));
}
const resolver = new Resolver();
let isPublishing = false;

function createJsmAwareApiClient(baseApi) {
  const rawSite = (process.env.JSM_SITE_URL || '').trim().replace(/\/+$/, '');
  const siteUrl = rawSite && !/^https?:\/\//i.test(rawSite) ? `https://${rawSite}` : rawSite;
  const email = (process.env.JSM_EMAIL || '').trim();
  const token = (process.env.JSM_API_TOKEN || '').trim();
  if (!siteUrl || !email || !token) return baseApi;

  const authHeader = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
  const fetchFn = typeof baseApi?.fetch === 'function' ? baseApi.fetch : baseApi?.default?.fetch;
  if (typeof fetchFn !== 'function') return baseApi;

  return {
    ...baseApi,
    asUser: () => {
      const userClient = baseApi.asUser();
      return {
        requestBitbucket: (...args) => userClient.requestBitbucket(...args),
        requestConfluence: (...args) => userClient.requestConfluence(...args),
        requestJira: (routeObj, init = {}) => {
          const pathValue =
            typeof routeObj === 'string'
              ? routeObj
              : (typeof routeObj?.value === 'string'
                  ? routeObj.value
                  : (typeof routeObj?.value_ === 'string' ? routeObj.value_ : String(routeObj)));
          const normalizedPath = pathValue.startsWith('/') ? pathValue : `/${pathValue}`;
          const isJsmEndpoint =
            normalizedPath.startsWith('/rest/servicedeskapi/') ||
            normalizedPath.startsWith('/rest/api/3/search/jql');

          if (!isJsmEndpoint) {
            return userClient.requestJira(routeObj, init);
          }

          return fetchFn(`${siteUrl}${normalizedPath}`, {
            ...init,
            headers: {
              Accept: 'application/json',
              ...(init.headers || {}),
              Authorization: authHeader,
            },
          });
        },
      };
    },
  };
}

function normalizeWorkspaceSegment(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let id = value.trim();
  if (id.includes('/')) id = id.split('/').pop();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return `{${id}}`;
  }
  return id;
}

function extractBitbucketParams(req) {
  const context = (req && req.context) || {};
  const extension = context.extension || {};
  const pullRequest = extension.pullRequest || {};
  const repository = extension.repository || {};
  const workspace = extension.workspace || {};

  const rawWorkspace =
    workspace.uuid ||
    workspace.slug ||
    context.workspaceId ||
    context.cloudId ||
    null;

  return {
    moduleKey: context.moduleKey || null,
    pullRequestId: pullRequest.id ?? null,
    repositoryUuid: typeof repository.uuid === 'string' ? repository.uuid : null,
    workspaceUuid: normalizeWorkspaceSegment(rawWorkspace),
  };
}

resolver.define('getText', () => 'Hello world!');

resolver.define('getContext', async (req) => {
  const params = extractBitbucketParams(req);
  try {
    const analysis = await runPrismAnalysis(createJsmAwareApiClient(api), params);
    return {
      ...analysis,
      moduleKey: params.moduleKey,
    };
  } catch (error) {
    console.error('getContext failed', { message: error?.message });
    return {
      status: 'error',
      moduleKey: params.moduleKey,
      pullRequestContext: {
        status: 'error',
        pullRequest: { available: false, id: params.pullRequestId },
        repository: { uuid: params.repositoryUuid, workspaceUuid: params.workspaceUuid },
        branches: { source: null, destination: null },
        changedFiles: [],
        diff: { available: false, truncated: false, totalBytes: 0, files: [], summary: { filesChanged: 0, additions: 0, deletions: 0 } },
        commits: [],
        jiraKeys: [],
        warnings: [],
        errors: [{ stage: 'pipeline', message: error?.message || 'Unexpected error' }],
      },
      integrations: { jira: 'unavailable', confluence: 'unavailable', jsm: 'unavailable' },
      dimensions: [],
      findings: [],
      shipConfidence: {
        level: 'insufficient_context',
        label: 'INSUFFICIENT CONTEXT',
        connectedCount: 0,
        summary: 'PRISM encountered an error while analyzing this Pull Request.',
        uncertainties: [error?.message || 'Unexpected error'],
      },
      analyzedAt: new Date().toISOString(),
    };
  }
});

resolver.define('publishSummary', async (req) => {
  if (isPublishing) {
    return { ok: false, error: 'A publish request is already in progress.' };
  }

  isPublishing = true;
  try {
    const params = extractBitbucketParams(req);
    const analysis = await runPrismAnalysis(createJsmAwareApiClient(api), params);
    if (analysis.status !== 'ok') {
      return { ok: false, error: 'Cannot publish summary: Pull Request context is unavailable.' };
    }
    const markdown = formatPrismCommentMarkdown(analysis);
    return await publishPullRequestComment(api, { ...params, markdown });
  } catch (error) {
    console.error('publishSummary failed', { message: error?.message });
    return { ok: false, error: error?.message || 'Failed to publish PRISM summary.' };
  } finally {
    isPublishing = false;
  }
});

export const handler = resolver.getDefinitions();
