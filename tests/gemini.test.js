import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildGeminiInput,
  validateGeminiFindings,
} from '../src/analysis/gemini.js';

function createContext() {
  return {
    prContext: {
      pullRequest: {
        title: 'Add authentication validation',
        description: 'Implement token validation.',
      },
      branches: {
        source: 'feature/auth',
        destination: 'main',
      },
      diff: {
        files: [
          {
            path: 'src/auth.js',
            isBinary: false,
            addedLines: [
              'const token = validateAccessToken(request.token);',
              'if (!token) throw new Error("Invalid token");',
            ],
          },
        ],
      },
    },
    jiraResult: {
      issues: [
        {
          key: 'PROJ-123',
          summary: 'Validate access tokens',
          description: 'The API must reject invalid access tokens.',
          acceptanceCriteria: [
            'Requests with invalid tokens must be rejected.',
          ],
          url: 'https://example.com/browse/PROJ-123',
        },
      ],
    },
    confluenceResult: {
      documents: [
        {
          id: '77',
          title: 'Authentication Architecture',
          content: 'All access tokens must be validated before processing requests.',
          url: 'https://example.com/wiki/77',
        },
      ],
    },
  };
}

function validSpecificationFinding() {
  return {
    dimension: 'specification-alignment',
    severity: 'Medium',
    title: 'Token validation needs review',
    explanation: 'Review whether invalid tokens are rejected in every request path.',
    sourceId: 'jira:PROJ-123',
    sourceEvidence: 'Requests with invalid tokens must be rejected.',
    prEvidence: 'validateAccessToken(request.token)',
    recommendation: 'Check all request entry points.',
    confidence: 'medium',
  };
}

test('buildGeminiInput includes real PR, Jira and Confluence context', () => {
  const input = buildGeminiInput(createContext());

  assert.equal(input.pullRequest.title, 'Add authentication validation');
  assert.equal(input.files[0].path, 'src/auth.js');
  assert.equal(input.sources.length, 2);
  assert.equal(input.sources[0].id, 'jira:PROJ-123');
  assert.equal(input.sources[1].id, 'confluence:77');
});

test('accepts a finding when both evidence excerpts exist in context', () => {
  const context = createContext();
  const findings = validateGeminiFindings(
    [validSpecificationFinding()],
    context,
  );

  assert.equal(findings.length, 1);
  assert.equal(findings[0].sourceSystem, 'Jira');
  assert.equal(findings[0].sourceRecordId, 'PROJ-123');
  assert.deepEqual(findings[0].affectedFilePaths, ['src/auth.js']);
  assert.equal(findings[0].analysisStatus, 'evaluated');
});

test('rejects fabricated Jira evidence', () => {
  const finding = validSpecificationFinding();
  finding.sourceEvidence = 'The database must be encrypted.';

  assert.equal(
    validateGeminiFindings([finding], createContext()).length,
    0,
  );
});

test('rejects fabricated PR evidence', () => {
  const finding = validSpecificationFinding();
  finding.prEvidence = 'deleteAllUserData()';

  assert.equal(
    validateGeminiFindings([finding], createContext()).length,
    0,
  );
});

test('rejects an unknown source ID', () => {
  const finding = validSpecificationFinding();
  finding.sourceId = 'jira:UNKNOWN-999';

  assert.equal(
    validateGeminiFindings([finding], createContext()).length,
    0,
  );
});

test('rejects a Jira source used for architecture analysis', () => {
  const finding = validSpecificationFinding();
  finding.dimension = 'architecture-check';

  assert.equal(
    validateGeminiFindings([finding], createContext()).length,
    0,
  );
});

test('accepts architecture findings with exact Confluence and PR evidence', () => {
  const finding = {
    dimension: 'architecture-check',
    severity: 'Medium',
    title: 'Review token validation order',
    explanation: 'Confirm validation occurs before request processing.',
    sourceId: 'confluence:77',
    sourceEvidence: 'All access tokens must be validated before processing requests.',
    prEvidence: 'validateAccessToken(request.token)',
    recommendation: 'Verify validation happens before downstream processing.',
    confidence: 'medium',
  };

  const findings = validateGeminiFindings(
    [finding],
    createContext(),
  );

  assert.equal(findings.length, 1);
  assert.equal(findings[0].sourceSystem, 'Confluence');
  assert.equal(findings[0].sourceRecordId, '77');
});

test('rejects findings with unsupported severity', () => {
  const finding = validSpecificationFinding();
  finding.severity = 'Critical';

  assert.equal(
    validateGeminiFindings([finding], createContext()).length,
    0,
  );
});
