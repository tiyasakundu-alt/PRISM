# PRISM — Pull Request Intelligence (Atlassian Forge)

PRISM is an Atlassian Forge Bitbucket Pull Request Card application that analyzes Pull Requests across three intelligence dimensions:
1. **Specification Alignment (Jira)** — Compares PR changes against linked Jira issue requirements and acceptance criteria.
2. **Architecture Check (Confluence)** — Evaluates PR changes against relevant Architecture Decision Records (ADRs) and engineering guidelines.
3. **Operational Risk (Jira Service Management)** — Checks active JSM incidents and affected services.

## Project Structure

- `manifest.yml` — Forge app manifest (`ari:cloud:ecosystem::app/90d10f7f-66b5-441c-8fd3-9352d2aa10b5`)
- `src/bitbucket-pull-request-card.js` — Forge resolver (`getContext`, `publishSummary`)
- `src/integrations/bitbucket.js` — Bitbucket Cloud PR metadata, diffstat, unified diff parser, commits, Jira key extraction, and idempotent comment publishing (`<!-- PRISM_SUMMARY_COMMENT -->`)
- `src/integrations/jira.js` — Jira Cloud REST API v3 issue & acceptance criteria retrieval
- `src/integrations/confluence.js` — Confluence Cloud CQL search for ADRs and guidelines
- `src/integrations/jsm.js` — Jira Service Management service desk & active incident retrieval
- `src/analysis/pipeline.js` — Unified orchestration pipeline, finding deduplication, Ship Confidence summary, and Markdown formatter
- `src/utils/http.js` — Shared Forge API request wrapper with timeouts, error classification, and truncation
- `static/main-custom-ui/` — React + Vite Custom UI frontend (built to `static/main-custom-ui/build`)
- `tests/prism.test.js` — Automated unit tests (`node --test`)

## Setup & Build

```bash
npm install
npm --prefix static/main-custom-ui install
npm run build:ui
npm test
```

## Deployment & Installation Upgrade

Because `manifest.yml` adds Bitbucket scopes (`read:pullrequest:bitbucket`, `write:pullrequest:bitbucket`, `read:repository:bitbucket`), deploying triggers a **major version upgrade** in Forge:

```bash
forge deploy
forge install --upgrade
```

## Cross-Product Note (Jira / Confluence / JSM)

Atlassian Forge does not allow mixing **Bitbucket workspace scopes** and **Jira/Confluence site scopes** in a single `manifest.yml` (`MANIFEST_INVALID_RULE`).
- Bitbucket PR retrieval and comment publishing work natively with the Bitbucket scopes in `manifest.yml`.
- When Jira, Confluence, or JSM are not accessible from the Bitbucket workspace app context, PRISM's missing-information policy reports those dimensions as `unavailable` / `permission_denied` rather than a false pass.
- To connect live Jira, Confluence, and JSM data in production alongside a Bitbucket app, configure an external Forge Remote / OAuth 2.0 (3LO) integration or a companion site-scoped Forge app.
