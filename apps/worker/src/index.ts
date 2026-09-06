import { Cause, Effect, Layer, Logger, Schema } from "effect";
import { PullRequestWebhook } from "../../../packages/contracts/src/github.js";
import { CompleteRunRequest, DispatchMessage, FailRunRequest, StartRunRequest } from "../../../packages/contracts/src/runs.js";
import { AuthenticationError, BoundaryParseError, GitHubApiError, ReviewValidationError, RunStateError } from "../../../packages/contracts/src/errors.js";
import { GitHubService, GitHubServiceLive } from "./github.js";
import { OidcLive, OidcService } from "./oidc.js";
import { RunStore, RunStoreLive, toDispatchMessage } from "./run-store.js";

const json = (status: number, body: Readonly<Record<string, string | number | boolean>>) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

const readJson = (request: Request) =>
  Effect.gen(function* () {
    const declared = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
    if (declared > 1_000_000) return yield* Effect.fail(new BoundaryParseError({ boundary: "request body", message: "Request body is too large" }));
    const body = yield* Effect.tryPromise({
      try: () => request.arrayBuffer(),
      catch: (cause) => new BoundaryParseError({ boundary: "request body", message: "Unable to read request body", cause }),
    });
    if (body.byteLength > 1_000_000) return yield* Effect.fail(new BoundaryParseError({ boundary: "request body", message: "Request body is too large" }));
    return yield* Effect.try({
      try: () => JSON.parse(new TextDecoder().decode(body)),
      catch: (cause) => new BoundaryParseError({ boundary: "request body", message: "Request body is not valid JSON", cause }),
    });
  });

const bearerToken = (request: Request) => {
  const authorization = request.headers.get("authorization") ?? "";
  return authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
};

const verifyWebhook = (request: Request, secret: string, body: ArrayBuffer) =>
  Effect.gen(function* () {
    const signature = request.headers.get("x-hub-signature-256") ?? "";
    if (!/^sha256=[a-f0-9]{64}$/.test(signature)) return yield* Effect.fail(new AuthenticationError({ message: "GitHub webhook signature is missing" }));
    const supplied = Uint8Array.from(signature.slice(7).match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16));
    const key = yield* Effect.tryPromise({
      try: () => crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]),
      catch: (cause) => new AuthenticationError({ message: "Unable to initialize webhook verification", cause }),
    });
    const valid = yield* Effect.tryPromise({
      try: () => crypto.subtle.verify("HMAC", key, supplied, body),
      catch: (cause) => new AuthenticationError({ message: "Unable to verify webhook signature", cause }),
    });
    if (!valid) return yield* Effect.fail(new AuthenticationError({ message: "GitHub webhook signature is invalid" }));
  });

const assertRunRequest = (run: { readonly id: string; readonly owner: string; readonly repo: string; readonly pr_number: number; readonly head_sha: string }, request: { readonly runId: string; readonly owner: string; readonly repo: string; readonly prNumber: number; readonly headSha: string }) =>
  run.id === request.runId && run.owner === request.owner && run.repo === request.repo && run.pr_number === request.prNumber && run.head_sha === request.headSha
    ? Effect.void
    : Effect.fail(new AuthenticationError({ message: "Request target does not match the stored review run" }));

const webhookRoute = (request: Request, env: Env) =>
  Effect.gen(function* () {
    const deliveryId = request.headers.get("x-github-delivery") ?? "";
    const eventName = request.headers.get("x-github-event") ?? "";
    if (!deliveryId || eventName !== "pull_request") return json(202, { accepted: false });
    const body = yield* Effect.tryPromise({
      try: () => request.arrayBuffer(),
      catch: (cause) => new BoundaryParseError({ boundary: "webhook body", message: "Unable to read webhook body", cause }),
    });
    if (body.byteLength > 1_000_000) return yield* Effect.fail(new BoundaryParseError({ boundary: "webhook body", message: "Webhook body is too large" }));
    yield* verifyWebhook(request, env.GITHUB_WEBHOOK_SECRET, body);
    const payload = yield* Effect.try({
      try: () => JSON.parse(new TextDecoder().decode(body)),
      catch: (cause) => new BoundaryParseError({ boundary: "GitHub webhook", message: "Webhook JSON is invalid", cause }),
    });
    const envelope = yield* Schema.decodeUnknown(Schema.Struct({ action: Schema.String }))(payload).pipe(
      Effect.mapError((cause) => new BoundaryParseError({ boundary: "GitHub webhook", message: "Webhook event has no action", cause })),
    );
    if (!["opened", "synchronize", "reopened", "ready_for_review"].includes(envelope.action)) return json(202, { accepted: false, reason: "unsupported_action" });
    const event = yield* Schema.decodeUnknown(PullRequestWebhook)(payload).pipe(
      Effect.mapError((cause) => new BoundaryParseError({ boundary: "GitHub webhook", message: "Webhook event is unsupported or invalid", cause })),
    );
    if (event.pull_request.draft) return json(202, { accepted: false, reason: "draft" });
    const store = yield* RunStore;
    const received = yield* store.receive(deliveryId, event);
    if (received.created) yield* Effect.tryPromise({
      try: () => env.DISPATCH_QUEUE.send(toDispatchMessage(received.run)),
      catch: (cause) => new RunStateError({ runId: received.run.id, message: "Unable to queue workflow dispatch", cause }),
    });
    return json(202, { accepted: true, run_id: received.run.id, created: received.created });
  });

const startRoute = (request: Request) =>
  Effect.gen(function* () {
    const payload = yield* readJson(request).pipe(Effect.flatMap(Schema.decodeUnknown(StartRunRequest)), Effect.mapError((cause) => cause instanceof BoundaryParseError ? cause : new BoundaryParseError({ boundary: "start request", message: "Start request is invalid", cause })));
    const store = yield* RunStore;
    const run = yield* store.get(payload.runId);
    yield* assertRunRequest(run, payload);
    const oidc = yield* OidcService;
    const claims = yield* oidc.verify(bearerToken(request), run);
    if (claims.run_id !== payload.githubRunId || Number.parseInt(claims.run_attempt, 10) !== payload.githubRunAttempt) return yield* Effect.fail(new AuthenticationError({ message: "OIDC workflow run does not match the request" }));
    if (run.status !== "queued" && run.status !== "dispatched" && run.status !== "running") return yield* Effect.fail(new RunStateError({ runId: run.id, message: `Review run cannot start from ${run.status}` }));
    yield* store.mark(run.id, "running", { githubRunId: payload.githubRunId, githubRunAttempt: payload.githubRunAttempt });
    const github = yield* GitHubService;
    const review = yield* github.loadReview({ ...run, github_run_id: payload.githubRunId, github_run_attempt: payload.githubRunAttempt, status: "running" });
    yield* github.reactToReviewStart(run).pipe(
      Effect.timeout("10 seconds"),
      Effect.catchAll((error) => Effect.logWarning("Unable to add review started reaction; continuing review").pipe(
        Effect.annotateLogs({ run_id: run.id, repository: `${run.owner}/${run.repo}`, pr_number: run.pr_number, error_type: error._tag }),
      )),
    );
    return Response.json(review, { headers: { "cache-control": "no-store" } });
  });

const completeRoute = (request: Request) =>
  Effect.gen(function* () {
    const payload = yield* readJson(request).pipe(Effect.flatMap(Schema.decodeUnknown(CompleteRunRequest)), Effect.mapError((cause) => cause instanceof BoundaryParseError ? cause : new BoundaryParseError({ boundary: "complete request", message: "Complete request is invalid", cause })));
    const store = yield* RunStore;
    const run = yield* store.get(payload.runId);
    yield* assertRunRequest(run, payload);
    const oidc = yield* OidcService;
    const claims = yield* oidc.verify(bearerToken(request), run);
    if (claims.run_id !== payload.githubRunId) return yield* Effect.fail(new AuthenticationError({ message: "OIDC workflow run does not match the request" }));
    if (run.status === "completed") return json(200, { completed: true, duplicate: true });
    if (run.status === "superseded" || run.status === "failed") return yield* Effect.fail(new RunStateError({ runId: run.id, message: `Review run cannot complete from ${run.status}` }));
    const claimed = yield* store.claimPublication(run.id);
    if (!claimed) return yield* Effect.fail(new RunStateError({ runId: run.id, message: "Review publication could not be claimed" }));
    const github = yield* GitHubService;
    yield* github.publish(run, payload.report);
    yield* store.mark(run.id, "completed");
    return json(200, { completed: true });
  });

const failRoute = (request: Request) =>
  Effect.gen(function* () {
    const payload = yield* readJson(request).pipe(Effect.flatMap(Schema.decodeUnknown(FailRunRequest)), Effect.mapError((cause) => cause instanceof BoundaryParseError ? cause : new BoundaryParseError({ boundary: "failure request", message: "Failure request is invalid", cause })));
    const store = yield* RunStore;
    const run = yield* store.get(payload.runId);
    yield* assertRunRequest(run, payload);
    const oidc = yield* OidcService;
    const claims = yield* oidc.verify(bearerToken(request), run);
    if (claims.run_id !== payload.githubRunId) return yield* Effect.fail(new AuthenticationError({ message: "OIDC workflow run does not match the request" }));
    if (run.status === "queued" || run.status === "dispatched" || run.status === "running") {
      yield* store.mark(run.id, "failed", { failureMessage: payload.message });
      const github = yield* GitHubService;
      yield* github.publishFailure(run, payload.message).pipe(Effect.catchAll((error) => Effect.logError(error)));
    }
    return json(200, { failed: true });
  });

const route = (request: Request, env: Env) => {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/health") return Effect.succeed(json(200, { ok: true }));
  if (request.method === "GET" && url.pathname === "/version") return Effect.succeed(json(200, { version: env.REVIEWER_VERSION ?? "dev" }));
  if (request.method === "POST" && url.pathname === "/webhooks/github") return webhookRoute(request, env);
  if (request.method === "POST" && url.pathname === "/v1/runs/start") return startRoute(request);
  if (request.method === "POST" && url.pathname === "/v1/runs/complete") return completeRoute(request);
  if (request.method === "POST" && url.pathname === "/v1/runs/fail") return failRoute(request);
  return Effect.succeed(json(404, { error: "not_found" }));
};

const applicationLayer = (env: Env) => Layer.mergeAll(
  RunStoreLive(env.DB),
  GitHubServiceLive({ apiUrl: env.GITHUB_API_URL, appId: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY, workflowFile: env.REVIEW_WORKFLOW_FILE, configFile: env.REVIEW_CONFIG_FILE }),
  OidcLive(env.GITHUB_OIDC_AUDIENCE, env.REVIEW_WORKFLOW_FILE),
);

const handleError = (cause: Cause.Cause<AuthenticationError | BoundaryParseError | GitHubApiError | ReviewValidationError | RunStateError>) => {
  const failure = Cause.failureOption(cause);
  if (failure._tag === "Some") {
    const error = failure.value;
    if (error._tag === "AuthenticationError") return json(401, { error: "unauthorized", message: error.message });
    if (error._tag === "BoundaryParseError") return json(400, { error: "invalid_request", message: error.message });
    if (error._tag === "RunStateError") return json(409, { error: "invalid_run_state", message: error.message });
    if (error._tag === "GitHubApiError") return json(error.status === 409 ? 409 : 502, { error: "github_error", message: error.message });
    if (error._tag === "ReviewValidationError") return json(400, { error: "invalid_review", message: error.message });
  }
  return json(500, { error: "internal_error" });
};

const runRequest = (request: Request, env: Env) =>
  route(request, env).pipe(
    Effect.provide(applicationLayer(env)),
    Effect.tapErrorCause((cause) => Effect.logError(Cause.pretty(cause)).pipe(Effect.annotateLogs({ path: new URL(request.url).pathname }))),
    Effect.catchAllCause((cause) => Effect.succeed(handleError(cause))),
    Effect.provide(Logger.json),
    Effect.runPromise,
  );

const runQueueMessage = (message: Message<DispatchMessage>, env: Env) =>
  Effect.gen(function* () {
    const payload = yield* Schema.decodeUnknown(DispatchMessage)(message.body).pipe(
      Effect.mapError((cause) => new BoundaryParseError({ boundary: "dispatch queue", message: "Queue message is invalid", cause })),
    );
    const store = yield* RunStore;
    const run = yield* store.get(payload.runId);
    if (run.status !== "queued") return;
    const github = yield* GitHubService;
    const workflowRunId = yield* github.dispatch(payload);
    yield* store.mark(payload.runId, "dispatched", workflowRunId === null ? undefined : { githubRunId: String(workflowRunId) });
  }).pipe(
    Effect.provide(applicationLayer(env)),
    Effect.matchEffect({
      onFailure: (error) => Effect.sync(() => { message.retry(); }).pipe(Effect.zipRight(Effect.logError(error))),
      onSuccess: () => Effect.sync(() => { message.ack(); }),
    }),
    Effect.provide(Logger.json),
  );

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return runRequest(request, env);
  },
  queue(batch: MessageBatch<DispatchMessage>, env: Env): Promise<void> {
    return Effect.forEach(batch.messages, (message) => runQueueMessage(message, env), { concurrency: 4, discard: true }).pipe(Effect.runPromise);
  },
} satisfies ExportedHandler<Env, DispatchMessage>;
