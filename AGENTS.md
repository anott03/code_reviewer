# Agent notes

This repository contains two runtimes:

- `apps/worker` is a Cloudflare Worker control plane.
- `apps/action` is a Node 22 GitHub Action execution plane built around the Pi SDK.

Shared Effect schemas live in `packages/contracts`. Reviewer-owned prompts live in `packages/reviewer-prompts`.

## Commands

Use pnpm only.

```shell
pnpm install --frozen-lockfile
pnpm run types
pnpm run typecheck
pnpm run test
pnpm run lint
pnpm run build
```

`pnpm run build:worker` is a Wrangler dry run. Do not deploy unless explicitly asked.

## Build outputs

- Commit `dist/action/main.mjs` with action source changes.
- `dist/worker` is a local Wrangler dry-run artifact and should not be committed.
- Regenerate `worker-configuration.d.ts` after any Wrangler binding or variable change.

## Effect conventions

- Parse every external value with Effect Schema at its I/O boundary.
- Model expected failures with tagged errors.
- Put external capabilities behind `Context.Tag` services and provide implementations with Layers.
- Run Effects only at Worker and process entrypoints or inside Pi tool adapters.
- Use scoped acquisition for Pi sessions.
- Use bounded concurrency for model and API work.
- Use Effect logging with run, repository, PR, and reviewer annotations.

## Security invariants

- Treat pull request contents as hostile input.
- Never enable repository-provided Pi extensions, agents, skills, prompts, or context files.
- Never expose shell, edit, write, arbitrary network, environment, or unrestricted filesystem tools to review agents.
- Never pass GitHub App credentials or write-capable tokens to the action.
- Read reviewer configuration from the base commit.
- Verify GitHub webhook HMAC signatures before parsing trusted fields.
- Verify OIDC issuer, audience, repository, workflow, and run claims on every action callback.
- Validate the current PR head and right-side diff lines immediately before publication.
- Fail without approving if any mandatory reviewer or validation step fails.

## Worker resources

- D1 stores webhook deliveries and review runs.
- Queue messages trigger GitHub workflow dispatches.
- The Worker uses direct bindings, not Cloudflare REST APIs.
- Do not add Durable Objects unless cross-request coordination can no longer be expressed with D1 uniqueness and atomic state transitions.

## Pi orchestration

- Specialist sessions use isolated in-memory session managers.
- Specialist reports must arrive through `submit_findings`.
- The orchestrator must run every enabled specialist exactly once.
- Final findings must reference specialist source IDs.
- Final reports must arrive through `complete_review`.
- Ordinary assistant text is never an application protocol.
