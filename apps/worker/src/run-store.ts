import { Context, Effect, Layer, Schema } from "effect";
import { RunStateError } from "../../../packages/contracts/src/errors.js";
import type { PullRequestWebhook } from "../../../packages/contracts/src/github.js";
import { ReviewRunStatus, type DispatchMessage } from "../../../packages/contracts/src/runs.js";

export const StoredRun = Schema.Struct({
  id: Schema.NonEmptyString,
  delivery_id: Schema.NonEmptyString,
  installation_id: Schema.Int.pipe(Schema.positive()),
  repository_id: Schema.Int.pipe(Schema.positive()),
  owner: Schema.NonEmptyString,
  repo: Schema.NonEmptyString,
  pr_number: Schema.Int.pipe(Schema.positive()),
  title: Schema.String,
  body: Schema.String,
  base_sha: Schema.NonEmptyString,
  head_sha: Schema.NonEmptyString,
  default_branch: Schema.NonEmptyString,
  status: ReviewRunStatus,
  github_run_id: Schema.NullOr(Schema.String),
  github_run_attempt: Schema.NullOr(Schema.Int),
  failure_message: Schema.NullOr(Schema.String),
});
export type StoredRun = typeof StoredRun.Type;

export interface RunStoreApi {
  readonly receive: (deliveryId: string, event: PullRequestWebhook) => Effect.Effect<{ readonly run: StoredRun; readonly created: boolean }, RunStateError>;
  readonly get: (runId: string) => Effect.Effect<StoredRun, RunStateError>;
  readonly mark: (runId: string, status: ReviewRunStatus, details?: { readonly githubRunId?: string; readonly githubRunAttempt?: number; readonly failureMessage?: string }) => Effect.Effect<void, RunStateError>;
  readonly claimPublication: (runId: string) => Effect.Effect<boolean, RunStateError>;
}

export class RunStore extends Context.Tag("worker/RunStore")<RunStore, RunStoreApi>() {}

const storeError = (runId: string, message: string, cause?: unknown) => new RunStateError({ runId, message, cause });

export const RunStoreLive = (database: D1Database): Layer.Layer<RunStore> =>
  Layer.succeed(RunStore, {
    receive: (deliveryId, event) =>
      Effect.gen(function* () {
        const existing = yield* Effect.tryPromise({
          try: () => database.prepare("SELECT r.* FROM review_runs r WHERE r.delivery_id = ?").bind(deliveryId).first<StoredRun>(),
          catch: (cause) => storeError(deliveryId, "Unable to check webhook delivery", cause),
        });
        if (existing) return { run: yield* Schema.decodeUnknown(StoredRun)(existing).pipe(Effect.mapError((cause) => storeError(deliveryId, "Stored run is invalid", cause))), created: false };

        const target = yield* Effect.tryPromise({
          try: () => database.prepare("SELECT * FROM review_runs WHERE repository_id = ? AND pr_number = ? AND head_sha = ?").bind(event.repository.id, event.pull_request.number, event.pull_request.head.sha).first<StoredRun>(),
          catch: (cause) => storeError(deliveryId, "Unable to check existing review run", cause),
        });
        if (target) return { run: yield* Schema.decodeUnknown(StoredRun)(target).pipe(Effect.mapError((cause) => storeError(target.id, "Stored run is invalid", cause))), created: false };

        const runId = crypto.randomUUID();
        const owner = event.repository.owner.login;
        const body = event.pull_request.body ?? "";
        yield* Effect.tryPromise({
          try: () => database.batch([
            database.prepare("INSERT OR IGNORE INTO webhook_deliveries (delivery_id) VALUES (?)").bind(deliveryId),
            database.prepare("UPDATE review_runs SET status = 'superseded', updated_at = CURRENT_TIMESTAMP WHERE repository_id = ? AND pr_number = ? AND status NOT IN ('completed', 'failed', 'superseded')").bind(event.repository.id, event.pull_request.number),
            database.prepare("INSERT INTO review_runs (id, delivery_id, installation_id, repository_id, owner, repo, pr_number, title, body, base_sha, head_sha, default_branch, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')").bind(runId, deliveryId, event.installation.id, event.repository.id, owner, event.repository.name, event.pull_request.number, event.pull_request.title, body, event.pull_request.base.sha, event.pull_request.head.sha, event.repository.default_branch),
          ]),
          catch: (cause) => storeError(runId, "Unable to create review run", cause),
        });
        const run = yield* Effect.tryPromise({
          try: () => database.prepare("SELECT * FROM review_runs WHERE id = ?").bind(runId).first<StoredRun>(),
          catch: (cause) => storeError(runId, "Unable to load created review run", cause),
        });
        if (!run) return yield* Effect.fail(storeError(runId, "Created review run was not found"));
        return { run: yield* Schema.decodeUnknown(StoredRun)(run).pipe(Effect.mapError((cause) => storeError(runId, "Created run is invalid", cause))), created: true };
      }),
    get: (runId) =>
      Effect.gen(function* () {
        const row = yield* Effect.tryPromise({
          try: () => database.prepare("SELECT * FROM review_runs WHERE id = ?").bind(runId).first<StoredRun>(),
          catch: (cause) => storeError(runId, "Unable to load review run", cause),
        });
        if (!row) return yield* Effect.fail(storeError(runId, "Review run was not found"));
        return yield* Schema.decodeUnknown(StoredRun)(row).pipe(Effect.mapError((cause) => storeError(runId, "Stored run is invalid", cause)));
      }),
    mark: (runId, status, details = {}) =>
      Effect.tryPromise({
        try: () => database.prepare("UPDATE review_runs SET status = ?, github_run_id = COALESCE(?, github_run_id), github_run_attempt = COALESCE(?, github_run_attempt), failure_message = COALESCE(?, failure_message), updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(status, details.githubRunId ?? null, details.githubRunAttempt ?? null, details.failureMessage ?? null, runId).run(),
        catch: (cause) => storeError(runId, `Unable to mark review run ${status}`, cause),
      }).pipe(Effect.asVoid),
    claimPublication: (runId) =>
      Effect.tryPromise({
        try: () => database.prepare("UPDATE review_runs SET status = 'publishing', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'running'").bind(runId).run(),
        catch: (cause) => storeError(runId, "Unable to claim review publication", cause),
      }).pipe(Effect.map((result) => (result.meta.changes ?? 0) > 0)),
  } satisfies RunStoreApi);

export const toDispatchMessage = (run: StoredRun): DispatchMessage => ({
  deliveryId: run.delivery_id,
  runId: run.id,
  installationId: run.installation_id,
  owner: run.owner,
  repo: run.repo,
  repositoryId: run.repository_id,
  prNumber: run.pr_number,
  baseSha: run.base_sha,
  headSha: run.head_sha,
  defaultBranch: run.default_branch,
});
