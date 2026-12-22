import React, { useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import './app.css';

const DEFAULT_DIMENSIONS = [
  {
    index: '01',
    id: 'specification-alignment',
    name: 'SPECIFICATION ALIGNMENT',
    source: 'Jira',
    status: 'Awaiting integration',
    description: 'Checks PR changes against linked Jira acceptance criteria.',
    placeholder: 'No linked Jira issue requirements evaluated.',
  },
  {
    index: '02',
    id: 'architecture-check',
    name: 'ARCHITECTURE CHECK',
    source: 'Confluence',
    status: 'Awaiting integration',
    description:
      'Checks changed code against relevant architecture decisions and engineering guidelines.',
    placeholder: 'No Confluence ADRs or guidelines evaluated.',
  },
  {
    index: '03',
    id: 'operational-risk',
    name: 'OPERATIONAL RISK',
    source: 'Jira Service Management',
    status: 'Awaiting integration',
    description:
      'Checks whether active incidents affect the services changed by this PR.',
    placeholder: 'No active JSM incident data evaluated.',
  },
];

const SEVERITY_LEVELS = [
  { key: 'high', label: 'High' },
  { key: 'medium', label: 'Medium' },
  { key: 'low', label: 'Low' },
  { key: 'info', label: 'Informational' },
];

function FindingItem({ finding }) {
  const sevKey = (finding.severity || 'informational').toLowerCase();
  return (
    <article className="prism-finding-item">
      <div className="prism-finding-top">
        <span className={`prism-severity prism-severity--${sevKey}`}>
          {finding.severity}
        </span>
        <h3 className="prism-finding-title">{finding.title}</h3>
      </div>
      <p className="prism-finding-explanation">{finding.explanation}</p>
      {finding.evidence && (
        <pre className="prism-finding-evidence">{finding.evidence}</pre>
      )}      {Array.isArray(finding.affectedFilePaths) && finding.affectedFilePaths.length > 0 && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '6px',
            marginTop: '8px',
            marginBottom: '6px',
          }}
        >
          {finding.affectedFilePaths.slice(0, 6).map((filePath) => (
            <code
              key={filePath}
              className="prism-mono"
              style={{
                fontSize: '11px',
                padding: '2px 6px',
                borderRadius: '4px',
                background: 'rgba(148, 163, 184, 0.16)',
              }}
            >
              {filePath}
            </code>
          ))}
        </div>
      )}

      <div className="prism-finding-meta">
        {finding.sourceUrl && (
          <a
            className="prism-finding-link"
            href={finding.sourceUrl}
            target="_blank"
            rel="noreferrer"
          >
            Source
          </a>
        )}
        {finding.recommendation && (
          <span className="prism-finding-rec">
            Recommendation: {finding.recommendation}
          </span>
        )}
      </div>
    </article>
  );
}

function App() {
  const [analysis, setAnalysis] = useState(null);
  const [loading, setLoading] = useState(true);
  const [bridgeStatus, setBridgeStatus] = useState('demo');
  const [publishing, setPublishing] = useState(false);
  const [publishResult, setPublishResult] = useState(null);

  useEffect(() => {
    let isMounted = true;

    async function loadContext() {
      try {
        const result = await invoke('getContext');
        if (isMounted && result && typeof result === 'object') {
          setAnalysis(result);
          setBridgeStatus(result.status === 'ok' ? 'connected' : 'demo');
        }
      } catch {
        if (isMounted) {
          setBridgeStatus('demo');
        }
      } finally {
        if (isMounted) setLoading(false);
      }
    }

    loadContext();

    return () => {
      isMounted = false;
    };
  }, []);

  const prContext = analysis?.pullRequestContext;
  const pr = prContext?.pullRequest;
  const canPublish = Boolean(pr?.available) && !publishing && !loading;

  async function handlePublishSummary() {
    if (!canPublish) return;
    setPublishing(true);
    setPublishResult(null);
    try {
      const res = await invoke('publishSummary');
      setPublishResult(res || { ok: false, error: 'Empty response from resolver.' });
    } catch (err) {
      setPublishResult({ ok: false, error: err?.message || 'Failed to publish summary.' });
    } finally {
      setPublishing(false);
    }
  }

  const findings = Array.isArray(analysis?.findings) ? analysis.findings : [];
  const shipConfidence = analysis?.shipConfidence || {
    label: 'INSUFFICIENT CONTEXT',
    connectedCount: 0,
    summary:
      'Live integrations have not yet been connected. PRISM cannot determine ship confidence until Jira, Confluence, and Jira Service Management data are available.',
  };

  const dimensions = DEFAULT_DIMENSIONS.map((def) => {
    const live = (analysis?.dimensions || []).find((d) => d.id === def.id);
    if (!live) return def;
    return {
      ...def,
      status: live.status || def.status,
      placeholder: live.summary || def.placeholder,
    };
  });

  return (
    <main className="prism-console">
      {/* A. Product Header */}
      <header className="prism-header">
        <div>
          <div className="prism-wordmark-row">
            <h1 className="prism-wordmark">PRISM</h1>
            <span className="prism-version prism-mono">v0.2.0</span>
          </div>
          <p className="prism-descriptor">PULL REQUEST INTELLIGENCE</p>
        </div>
        {bridgeStatus === 'demo' && (
          <span className="prism-demo-tag prism-mono">
            {loading ? 'LOADING' : 'INSUFFICIENT CONTEXT'}
          </span>
        )}
      </header>

      {/* Pull Request Section */}
      <section className="prism-pr-section" aria-label="Pull Request">
        <div className="prism-section-head">
          <h2 className="prism-section-title">PULL REQUEST</h2>
          <button
            type="button"
            className="prism-publish-btn"
            onClick={handlePublishSummary}
            disabled={!canPublish}
          >
            {publishing ? 'Publishing…' : 'Publish PRISM Summary'}
          </button>
        </div>

        {publishResult && (
          <div
            className={`prism-publish-feedback ${
              publishResult.ok ? 'prism-publish-feedback--ok' : 'prism-publish-feedback--err'
            }`}
            role="status"
          >
            {publishResult.ok ? (
              <span>
                Summary {publishResult.action || 'published'} successfully.{' '}
                {publishResult.commentUrl && (
                  <a href={publishResult.commentUrl} target="_blank" rel="noreferrer">
                    View comment
                  </a>
                )}
              </span>
            ) : (
              <span>Publish failed: {publishResult.error || 'Unknown error'}</span>
            )}
          </div>
        )}

        {pr?.available ? (
          <div className="prism-pr-details">
            <div className="prism-pr-title-row">
              <strong>#{pr.id}</strong> {pr.title}
              {pr.state && <span className="prism-state-badge prism-mono">{pr.state}</span>}
            </div>
            <div className="prism-pr-meta prism-mono">
              <span>Repo: {prContext.repository?.fullName || prContext.repository?.uuid}</span>
              <span>
                Branches: {prContext.branches?.source || '?'} → {prContext.branches?.destination || '?'}
              </span>
              <span>Files changed: {(prContext.changedFiles || []).length}</span>
              <span>
                Diff:{' '}
                {prContext.diff?.available
                  ? `+${prContext.diff.summary?.additions ?? 0} / -${prContext.diff.summary?.deletions ?? 0}${prContext.diff.truncated ? ' (truncated)' : ''}`
                  : 'Unavailable'}
              </span>
              <span>Commits: {(prContext.commits || []).length}</span>
              <span>
                Jira keys:{' '}
                {(prContext.jiraKeys || []).length > 0
                  ? prContext.jiraKeys.map((k) => k.key).join(', ')
                  : 'None'}
              </span>
            </div>
            {(prContext.changedFiles || []).length > 0 && (
              <ul className="prism-changed-files prism-mono">
                {prContext.changedFiles.slice(0, 10).map((f, idx) => (
                  <li key={f.path || idx}>
                    <span className="prism-file-status">[{f.status}]</span> {f.path}
                  </li>
                ))}
                {prContext.changedFiles.length > 10 && (
                  <li>…and {prContext.changedFiles.length - 10} more file(s)</li>
                )}
              </ul>
            )}
            {pr.description && (
              <p className="prism-pr-desc">{pr.description}</p>
            )}
            {(prContext.warnings || []).length > 0 && (
              <div className="prism-pr-warnings">
                {prContext.warnings.map((w, i) => (
                  <p key={i} className="prism-warning-line">
                    ⚠ {w}
                  </p>
                ))}
              </div>
            )}
          </div>
        ) : (
          <p className="prism-confidence-copy">
            {loading
              ? 'Loading Pull Request context from Bitbucket…'
              : 'Pull Request context is unavailable.'}
          </p>
        )}
      </section>

      {/* B. Ship Confidence */}
      <section className="prism-confidence" aria-label="Ship Confidence">
        <div className="prism-section-head">
          <h2 className="prism-section-title">SHIP CONFIDENCE</h2>
          <span className="prism-state-badge prism-mono">
            {shipConfidence.label}
          </span>
        </div>
        <div
          className="prism-confidence-meter"
          role="img"
          aria-label={`Confidence meter: ${shipConfidence.connectedCount} of 3 integrations connected`}
        >
          {[0, 1, 2].map((idx) => (
            <div
              key={idx}
              className={`prism-meter-segment ${
                idx < shipConfidence.connectedCount ? 'prism-meter-segment--active' : ''
              }`}
            />
          ))}
        </div>
        <p className="prism-confidence-copy">{shipConfidence.summary}</p>
      </section>

      {/* C. Three Intelligence Dimensions */}
      <section className="prism-dimensions" aria-label="Intelligence Dimensions">
        <h2 className="prism-section-title">INTELLIGENCE DIMENSIONS</h2>
        <div className="prism-dimension-list">
          {dimensions.map((dim) => (
            <article
              key={dim.id}
              className={`prism-dimension ${
                dim.id === 'operational-risk' ? 'prism-dimension--risk' : ''
              }`}
            >
              <div className="prism-dimension-top">
                <div className="prism-dimension-id">
                  <span className="prism-dimension-num prism-mono">
                    {dim.index}
                  </span>
                  <h3 className="prism-dimension-name">{dim.name}</h3>
                </div>
                <span className="prism-dimension-status prism-mono">
                  {dim.status}
                </span>
              </div>
              <div className="prism-dimension-source prism-mono">
                Source: {dim.source}
              </div>
              <p className="prism-dimension-desc">{dim.description}</p>
               <div className="prism-dimension-slot">
                {(() => {
                  const match =
                    dim.id === 'operational-risk' && typeof dim.placeholder === 'string'
                      ? dim.placeholder.match(/Risk:\s*(\d+)\/100\s*\((LOW|MEDIUM|HIGH)\)/i)
                      : null;
                  if (!match) return dim.placeholder;

                  const score = Number(match[1]);
                  const level = match[2].toUpperCase();
                  const color =
                    level === 'HIGH' ? '#dc2626' : level === 'MEDIUM' ? '#d97706' : '#16a34a';

                  return (
                    <div>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          marginBottom: '6px',
                        }}
                      >
                        <span
                          className="prism-mono"
                          style={{ fontSize: '11px', fontWeight: 700, color }}
                        >
                          OPERATIONAL RISK: {score}/100 ({level})
                        </span>
                      </div>
                      <div
                        style={{
                          height: '6px',
                          width: '100%',
                          background: 'rgba(148, 163, 184, 0.25)',
                          borderRadius: '999px',
                          overflow: 'hidden',
                          marginBottom: '6px',
                        }}
                      >
                        <div
                          style={{
                            height: '100%',
                            width: `${Math.min(100, Math.max(0, score))}%`,
                            background: color,
                            transition: 'width 0.3s ease',
                          }}
                        />
                      </div>
                      <span>{dim.placeholder}</span>
                    </div>
                  );
                })()}
              </div>
            </article>
          ))}
        </div>
      </section>

      {/* D. Findings and Evidence */}
      <section className="prism-findings" aria-label="Findings and Evidence">
        <h2 className="prism-section-title">FINDINGS</h2>
        <div className="prism-legend" aria-label="Severity legend">
          {SEVERITY_LEVELS.map((level) => (
            <span key={level.key} className="prism-legend-item">
              <span
                className={`prism-legend-swatch prism-legend-swatch--${level.key}`}
                aria-hidden="true"
              />
              {level.label}
            </span>
          ))}
        </div>

        {findings.length === 0 ? (
          <div className="prism-findings-empty">
            <p className="prism-empty-title">No analysis has run.</p>
            <p className="prism-empty-copy">
              Findings, evidence, and recommendations will appear here once
              integrations are connected and PR analysis completes.
            </p>
            <p className="prism-empty-rule">
              Missing information is not considered a pass.
            </p>
          </div>
        ) : (
          findings.map((finding, idx) => (
            <FindingItem key={finding.id || idx} finding={finding} />
          ))
        )}
      </section>

      {/* E. Human Review Footer */}
      <footer className="prism-footer">
        <p className="prism-footer-text">
          PRISM assists review. Humans make the final decision.
        </p>
      </footer>
    </main>
  );
}

export default App;
