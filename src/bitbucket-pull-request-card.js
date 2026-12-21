import Resolver from '@forge/resolver';
import api from '@forge/api';
import { runPrismAnalysis, formatPrismCommentMarkdown } from './analysis/pipeline.js';
import { publishPullRequestComment } from './integrations/bitbucket.js';

const resolver = new Resolver();
let isPublishing = false;

function extractBitbucketParams(req) {
  const context = (req && req.context) || {};
  const extension = context.extension || {};
  const pullRequest = extension.pullRequest || {};
  const repository = extension.repository || {};
  const workspace = extension.workspace || {};

  return {
    moduleKey: context.moduleKey || null,
    pullRequestId: pullRequest.id ?? null,
    repositoryUuid: typeof repository.uuid === 'string' ? repository.uuid : null,
    workspaceUuid: typeof workspace.uuid === 'string' ? workspace.uuid : null,
  };
}

resolver.define('getText', () => 'Hello world!');

resolver.define('getContext', async (req) => {
  const params = extractBitbucketParams(req);
  try {
    const analysis = await runPrismAnalysis(api, params);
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
    const analysis = await runPrismAnalysis(api, params);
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
