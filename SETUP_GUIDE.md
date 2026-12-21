# PRISM Setup Guide

This guide walks you through installing, deploying, and upgrading **PRISM — Pull Request Intelligence** on Atlassian Forge.

## 1. Prerequisites
- **Node.js 24.x** (or compatible LTS) and **npm**
- **Atlassian Forge CLI** (`npm install -g @forge/cli`)
- Logged into Forge (`forge login`)

## 2. Extract and Install
Extract the ZIP file, open a terminal in the `prism-forge` folder, and run:

```bash
npm install
```

Running `npm install` at the root automatically installs backend dependencies, installs frontend dependencies in `static/main-custom-ui`, and builds the production UI into `static/main-custom-ui/build`.

## 3. Deploy and Upgrade Installation
Because `manifest.yml` includes Bitbucket scopes (`read:pullrequest:bitbucket`, `write:pullrequest:bitbucket`, `read:repository:bitbucket`), deploy and upgrade your installation with:

```bash
forge deploy --no-verify
forge install --upgrade
```

> **Why `--no-verify`?**  
> `manifest.yml` is a Bitbucket workspace app, and Forge does not allow mixing Bitbucket workspace scopes with Jira/Confluence site scopes in a single manifest. `--no-verify` skips the static scope linter for the cross-product modules while keeping Bitbucket PR retrieval and comment publishing fully functional.

## 4. Connecting Jira, Confluence, and JSM (Optional)
Jira, Confluence, and JSM integration modules are already implemented in `src/integrations/`. To enable live cross-product data from a Bitbucket Forge app, configure an external **OAuth 2.0 (3LO)** integration, **Forge Remote**, or a companion site-scoped Forge app.
