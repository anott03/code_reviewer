import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../../apps/worker/src/index.js";
import { RunStore, RunStoreLive } from "../../apps/worker/src/run-store.js";
import type { PullRequestWebhook } from "../../packages/contracts/src/github.js";

const migration = [
  "CREATE TABLE IF NOT EXISTS webhook_deliveries (delivery_id TEXT PRIMARY KEY, received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);",
  "CREATE TABLE IF NOT EXISTS review_runs (id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL UNIQUE, installation_id INTEGER NOT NULL, repository_id INTEGER NOT NULL, owner TEXT NOT NULL, repo TEXT NOT NULL, pr_number INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, base_sha TEXT NOT NULL, head_sha TEXT NOT NULL, default_branch TEXT NOT NULL, status TEXT NOT NULL, github_run_id TEXT, github_run_attempt INTEGER, failure_message TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);",
  "CREATE UNIQUE INDEX IF NOT EXISTS review_runs_target ON review_runs(repository_id, pr_number, head_sha);",
].join("\n");

const event: PullRequestWebhook = {
  action: "opened",
  installation: { id: 10 },
  repository: { id: 20, name: "repo", full_name: "owner/repo", default_branch: "main", owner: { login: "owner" } },
  pull_request: { number: 30, title: "Review me", body: null, draft: false, base: { sha: "base" }, head: { sha: "head" } },
};

beforeEach(async () => {
  await env.DB.exec(migration);
  await env.DB.exec("DELETE FROM review_runs; DELETE FROM webhook_deliveries;");
});

describe("worker", () => {
  it("exposes health without requiring credentials", async () => {
    const response = await worker.fetch(new Request("https://reviewer.test/health"), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("deduplicates webhook deliveries in D1", async () => {
    const program = Effect.gen(function* () {
      const store = yield* RunStore;
      const first = yield* store.receive("delivery-1", event);
      const second = yield* store.receive("delivery-1", event);
      return { first, second };
    }).pipe(Effect.provide(RunStoreLive(env.DB)));
    const result = await Effect.runPromise(program);
    expect(result.first.created).toBe(true);
    expect(result.second.created).toBe(false);
    expect(result.second.run.id).toBe(result.first.run.id);
  });
});
