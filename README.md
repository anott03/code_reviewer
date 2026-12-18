# AI Code Reviewer

A GitHub App and Action that review pull requests with a Pi orchestrator and specialist agents. Application control flow, validation, concurrency, retries, services, and errors use Effect.

## Architecture

The Cloudflare Worker is the control plane. It verifies GitHub App webhooks, stores review-run state in D1, queues workflow dispatches, validates GitHub Actions OIDC callbacks, and publishes reviews with GitHub App credentials.

The GitHub Action is the execution plane. It checks the exact commit, starts isolated Pi sessions, and sends a schema-validated report to the Worker. The action never receives a GitHub App private key or write-capable installation token.

```text
GitHub pull_request webhook
          |
          v
Cloudflare Worker -> D1 -> Queue -> workflow_dispatch
                                      |
                                      v
                              GitHub Action
                                      |
                              Pi orchestrator
                             /       |        \
                    correctness  security  code-quality
                                      |
                                      v
                              final review report
                                      |
                                      v
Cloudflare Worker -> validate current diff -> GitHub review
```

## Agent security

Reviewed repositories are untrusted input.

- Pi uses an explicit `ResourceLoader`. Repository extensions, agents, skills, prompts, and `AGENTS.md` files are not loaded.
- Agents have no shell, edit, write, or network tools.
- Specialist agents can only list, search, and read repository files through root-confined tools.
- Repository tools reject absolute paths, `.git`, `node_modules`, oversized files, binaries, and symlinks that leave the checkout.
- Only the orchestrator can delegate work and complete a review.
- Every final finding must cite an ID produced by a specialist.
- The Worker validates the current PR head and right-side diff lines again before publishing.
- Configuration comes from the base commit, so the pull request cannot disable reviewers or replace their prompts.

## Reviewers

The first version runs three required specialists:

- `correctness` checks behavior, regressions, state, concurrency, and edge cases.
- `security` checks trust boundaries, authorization, injection, secrets, workflows, and unsafe access.
- `code-quality` reports maintainability problems with concrete correctness or operational impact.

The orchestrator runs enabled specialists with bounded concurrency, rejects unsupported sources, and combines duplicate findings. Each model response is capped at 32,768 output tokens or the model's lower limit. Deterministic filtering then removes invalid diff locations, exact duplicate fingerprints, existing open findings, ignored files, and findings over configured limits.

## Repository configuration

Add `.ai-reviewer.yml` to the repository's default branch. See [`.ai-reviewer-example.yml`](./.ai-reviewer-example.yml).

```yaml
version: 1
model: cloudflare-ai-gateway/workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214
thinking: high
reviewers:
  correctness:
    enabled: true
  security:
    enabled: true
  code-quality:
    enabled: true
max_concurrency: 3
fail_on: high
ignore:
  - "**/*.lock"
  - "dist/**"
max_files: 200
max_file_bytes: 200000
max_findings: 50
max_findings_per_file: 10
```

If the file does not exist, the Worker uses the defaults above.

## Consumer workflow

Install the GitHub App, add the model-provider secrets, and copy [the example workflow](./.github-example.yml/workflows/ai-reviewer.yml) to `.github/workflows/ai-reviewer.yml`.

The default model runs on Cloudflare Workers AI through an AI Gateway. The model identifier is `cloudflare-ai-gateway/workers-ai/@cf/...`; the model must be supported by the bundled Pi catalog or the action's explicit model definitions. Three secrets are required:

- `CLOUDFLARE_API_TOKEN`, a Cloudflare API token with Workers AI access
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_GATEWAY_ID`, the AI Gateway ID

The workflow maps them to the `CLOUDFLARE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_GATEWAY_ID` environment variables the action reads. The API key is consumed and removed from the environment before review execution.

The workflow must remain on the default branch and grant only:

```yaml
permissions:
  id-token: write
  contents: read
  pull-requests: read
```

The Worker dispatches this workflow for opened, synchronized, reopened, and ready-for-review pull requests. Draft pull requests are ignored.

This repository’s own workflow runs reviews automatically only for owner-authored PRs from branches in this repository. All other PRs wait for a maintainer to select **Review deployments** on the Actions run and approve `ai-review-external` before the model token is used. Keep required reviewers configured and administrator bypass disabled on that environment; GitHub's normal fork-workflow approval does not cover this app-dispatched workflow.

When the action starts a review and the Worker validates its request and loads the review context, the bot adds an eyes reaction to the pull request description. The reaction remains after the review ends. Repeated starts reuse the bot's existing reaction. If adding the reaction fails, the Worker logs a warning and continues the review.

## GitHub App permissions

Configure the App with:

- Actions: read and write
- Contents: read
- Metadata: read
- Pull requests: read and write
- Issues: read and write

Subscribe it to pull request webhooks. Point its webhook URL at `/webhooks/github`.

## Worker configuration

`wrangler.jsonc` defines D1 and Queue bindings. Before deployment, replace the placeholder D1 database ID and provision the queue resources.

Required Worker secrets:

- `GITHUB_APP_ID`
- `GITHUB_APP_PRIVATE_KEY`, an unencrypted PKCS#8 PEM
- `GITHUB_WEBHOOK_SECRET`

The action requests OIDC tokens with audience `code-reviewer`. The Worker also requires the OIDC `repository`, `repository_id`, `run_id`, `run_attempt`, `event_name`, and `job_workflow_ref` claims to match the stored run.

## Run states

D1 records these states:

```text
queued -> dispatched -> running -> publishing -> completed
                         |              |
                         +-> failed     +-> failed

Any unfinished older run for the same pull request becomes superseded when a new head arrives.
```

Webhook delivery IDs and repository, PR, head combinations are unique. Published review bodies include an opaque run marker, and inline comments include issue fingerprints.

## Development

Requirements:

- Node 22.19 or newer
- pnpm 10

```shell
pnpm install
pnpm run types
pnpm run typecheck
pnpm run test
pnpm run lint
pnpm run build
```

`pnpm run build:action` creates `dist/action/main.mjs`. Commit it with action source changes. `pnpm run build:worker` runs a Wrangler dry-run build and does not deploy.

Tests use ordinary Vitest for contracts and action services. Worker tests run in the Cloudflare Workers runtime with real local D1 bindings.

## Failure behavior

The reviewer fails closed.

- Missing specialists, invalid model output, stale heads, invalid OIDC claims, and invalid diff locations prevent approval.
- Model errors, aborted responses, and output token exhaustion fail the review even if Pi returns without throwing. Provider error messages are redacted before reporting.
- The action reports a sanitized failure to the Worker.
- The Worker posts a failure comment and marks the run failed.
- A completed or superseded run cannot publish again.
