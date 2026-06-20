# Agent notes

This is a **GitHub Action**, not a deployable app. The runtime entrypoint is `dist/index.js`, bundled from `src/index.ts`.

## Before committing code changes

1. Run type checking: `npm run typecheck`
2. Build the action bundle: `npm run build`
3. Commit the updated `dist/index.js` alongside your source changes.
   - `dist/` is intentionally **not** in `.gitignore`.
   - `lib/` is build output from `tsc` and is ignored; do not commit it.

## Tech stack gotchas

- `@actions/core` is pinned to v1 (CommonJS). Do not upgrade to v3 unless you also switch the whole build to ESM.
- TypeScript is configured for `commonjs` + `node` module resolution with `ignoreDeprecations: "6.0"`.
- Target runtime is Node 20, so `fetch` is available natively.
- There are no tests yet. `npm test` is the default placeholder and will fail.

## Runtime inputs and env

- Defined in `action.yml`:
  - `config` — path to the AI reviewer config file, default `.ai-reviewer.yml`.
  - `github-token` — defaults to `${{ github.token }}`.
- The config file (`src/config.ts`) expects: `style_guide_url`, optional `model`, optional `gateway_id`, optional `ignore` globs.
- Required env vars at runtime:
  - `CLOUDFLARE_ACCOUNT_ID`
  - `CLOUDFLARE_API_TOKEN`
- Calls Cloudflare AI Gateway at `POST /accounts/{id}/ai/v1/chat/completions` with the `cf-aig-gateway-id` header.
- Default model is `@cf/moonshotai/kimi-k2.6`; configurable via `.ai-reviewer.yml`.
- The action submits `REQUEST_CHANGES` when it finds issues and `APPROVE` when it does not.
- On any failure (auth, model timeout, parse error, etc.), it leaves a failure comment and does **not** approve.

## Inline review comments

The action can only leave line-level comments on lines that exist on the right side of the PR diff. See `parsePatchRightLines` in `src/github.ts`. If you change what the model returns, make sure line numbers are filtered through that set or the GitHub API will return 422.

## Local verification

- `node dist/index.js` will fail quickly with a missing config/error unless you provide a `GITHUB_EVENT_PATH` payload; this is expected.
- Real behavior is verified by consuming the action in another repo’s workflow.

## Releases

Create a git tag/version (e.g. `v0.0.x`) after building. Calling repos reference the action by tag.
