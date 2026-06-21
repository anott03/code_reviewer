# AI Code Reviewer

A GitHub Action that reviews pull requests against a configurable style guide using [Cloudflare AI Gateway](https://developers.cloudflare.com/ai-gateway/).

For every changed file in a PR, the action fetches the full file content at the PR's head commit, sends it to an AI model together with the style guide, and posts a PR review with a summary body and inline comments.

## Features

- Single AI call per changed file (keeps context small and line numbers accurate)
- Config-driven style guide URL, model, AI Gateway, and ignore patterns
- Inline review comments mapped to the right-hand side of the diff
- Skips binary files, removed files, and files over 100 KB
- One summary review body aggregating findings per file
- Suppresses repeat comments for issues already covered by the action's unresolved review threads
- Best-effort resolution of the action's own open review threads when the underlying issue appears addressed

## Setup in a target repository

### 1. Create `.ai-reviewer.yml` in the repo root

```yaml
style_guide_url: https://raw.githubusercontent.com/org/style-guides/main/STYLE_GUIDE.md
model: "@cf/moonshotai/kimi-k2.6"
gateway_id: default
ignore:
  - "**/*.lock"
  - "dist/**"
  - "*.min.js"
```

| Field | Required | Description |
|---|---|---|
| `style_guide_url` | yes | URL to the markdown style guide |
| `model` | no | Model name (default: `@cf/moonshotai/kimi-k2.6`) |
| `gateway_id` | no | Cloudflare AI Gateway ID (default: `default`) |
| `ignore` | no | Array of glob patterns for files to skip |
| `github-token` | no | GitHub token (default: `${{ github.token }}`) |

### 2. Add Cloudflare secrets

In the target repository, add two secrets:

- `CLOUDFLARE_ACCOUNT_ID` — from the Cloudflare dashboard right-hand sidebar
- `CLOUDFLARE_API_TOKEN` — create at **Cloudflare dashboard → My Profile → API Tokens → Create Token**

When creating the token, use the **Custom token** template and grant:

- **Account** > **AI Gateway** > **Read/Write**

Do not use the **Global API Key**; the action expects a bearer-style **API Token**.

### 3. Add a workflow

`.github/workflows/ai-reviewer.yml`:

```yaml
name: AI Code Review

on:
  pull_request:
    types: [opened, synchronize]

jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
      contents: read
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.pull_request.head.sha }}
      - uses: <your-org>/ai-code-reviewer@v1
        with:
          # github-token is optional; it defaults to ${{ github.token }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
        env:
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

> Replace `<your-org>/ai-code-reviewer@v1` with the path to this action in your GitHub org.

## How the review is posted

Before reviewing files, the action uses GitHub GraphQL to fetch unresolved review threads created by this reviewer. Those threads are included in the model prompt so previously reported issues are not reported again. As a safety net, repeated comments produced in the same run are de-duplicated, and any new inline comment on a line that already has an unresolved AI reviewer thread is dropped.

The action submits one PR review using `POST /repos/{owner}/{repo}/pulls/{pr_number}/reviews`:

- If **findings exist** (inline comments or per-file summaries), the review uses `event: REQUEST_CHANGES`.
- If **no findings exist**, the review uses `event: APPROVE`.
- Inline comments use `path`, `line`, and `side: RIGHT`.

After a review is submitted, the action asks the model whether each pre-existing unresolved issue is still present in the current file and resolves threads the model marks as addressed. Threads for removed files are resolved directly. Resolution failures are logged as warnings and do not fail the review.

If the action fails for any reason (Cloudflare auth error, model timeout, JSON parsing failure, etc.), it **does not approve** the PR. It posts a failure comment on the PR and fails the workflow.

## Development

Install dependencies:

```bash
npm install
```

Typecheck:

```bash
npm run typecheck
```

Build the GitHub Actions bundle (commit the resulting `dist/index.js`):

```bash
npm run build
```

## Notes and limitations

- The workflow must grant `pull-requests: write` (or at least `pull-requests: read`) permission, otherwise the GitHub API returns 404 when listing PR files.
- Files larger than 100 KB are skipped.
- Binary files are detected by checking for null bytes in the downloaded content.
- Each changed file is reviewed in a separate AI request to stay within context windows.
- Resolving previous review threads requires `pull-requests: write` permission and only applies to threads owned by this reviewer.
- If existing review threads cannot be fetched, the action still reviews the PR but duplicate suppression and automatic resolution are skipped for that run.
