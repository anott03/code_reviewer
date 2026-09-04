import * as core from "@actions/core";
import { Context, Effect, Layer, Schema } from "effect";
import { BoundaryParseError, GitHubApiError } from "../../../packages/contracts/src/errors.js";
import { CompleteRunRequest, FailRunRequest, StartRunRequest, StartRunResponse, type CompleteRunRequest as CompleteRequest, type FailRunRequest as FailRequest, type StartRunRequest as StartRequest, type StartRunResponse as StartResponse } from "../../../packages/contracts/src/runs.js";

export interface ControlPlaneApi {
  readonly start: (request: StartRequest) => Effect.Effect<StartResponse, GitHubApiError | BoundaryParseError>;
  readonly complete: (request: CompleteRequest) => Effect.Effect<void, GitHubApiError | BoundaryParseError>;
  readonly fail: (request: FailRequest) => Effect.Effect<void, never>;
}

export class ControlPlane extends Context.Tag("action/ControlPlane")<ControlPlane, ControlPlaneApi>() {}

const requestJson = <A, I, P>(baseUrl: string, route: string, token: string, payload: P, schema: Schema.Schema<A, I>) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) => fetch(new URL(route, baseUrl), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      }),
      catch: (cause) => new GitHubApiError({ operation: route, status: 0, message: "Control-plane request failed", retryable: true, cause }),
    });
    if (!response.ok) {
      const body = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) => new GitHubApiError({ operation: route, status: response.status, message: "Unable to read control-plane error", retryable: false, cause }),
      });
      return yield* Effect.fail(new GitHubApiError({ operation: route, status: response.status, message: body, retryable: response.status >= 500 }));
    }
    const json = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: (cause) => new BoundaryParseError({ boundary: route, message: "Control plane returned invalid JSON", cause }),
    });
    return yield* Schema.decodeUnknown(schema)(json).pipe(
      Effect.mapError((cause) => new BoundaryParseError({ boundary: route, message: "Control-plane response did not match its contract", cause })),
    );
  });

const requestVoid = (baseUrl: string, route: string, token: string, payload: CompleteRequest | FailRequest) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) => fetch(new URL(route, baseUrl), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      }),
      catch: (cause) => new GitHubApiError({ operation: route, status: 0, message: "Control-plane request failed", retryable: true, cause }),
    });
    if (!response.ok) {
      const body = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) => new GitHubApiError({ operation: route, status: response.status, message: "Unable to read control-plane error", retryable: false, cause }),
      });
      return yield* Effect.fail(new GitHubApiError({ operation: route, status: response.status, message: body, retryable: response.status >= 500 }));
    }
  });

export const ControlPlaneLive = (baseUrl: string): Layer.Layer<ControlPlane> =>
  Layer.succeed(ControlPlane, {
    start: (request) =>
      Effect.gen(function* () {
        const validated = yield* Schema.decodeUnknown(StartRunRequest)(request).pipe(
          Effect.mapError((cause) => new BoundaryParseError({ boundary: "start request", message: "Invalid start request", cause })),
        );
        const token = yield* Effect.tryPromise({
          try: () => core.getIDToken("code-reviewer"),
          catch: (cause) => new GitHubApiError({ operation: "get OIDC token", status: 0, message: "Unable to request GitHub OIDC token", retryable: false, cause }),
        });
        return yield* requestJson(baseUrl, "/v1/runs/start", token, validated, StartRunResponse);
      }),
    complete: (request) =>
      Effect.gen(function* () {
        const validated = yield* Schema.decodeUnknown(CompleteRunRequest)(request).pipe(
          Effect.mapError((cause) => new BoundaryParseError({ boundary: "complete request", message: "Invalid complete request", cause })),
        );
        const token = yield* Effect.tryPromise({
          try: () => core.getIDToken("code-reviewer"),
          catch: (cause) => new GitHubApiError({ operation: "get OIDC token", status: 0, message: "Unable to request GitHub OIDC token", retryable: false, cause }),
        });
        yield* requestVoid(baseUrl, "/v1/runs/complete", token, validated);
      }),
    fail: (request) =>
      Effect.gen(function* () {
        const validated = yield* Schema.decodeUnknown(FailRunRequest)(request);
        const token = yield* Effect.tryPromise(() => core.getIDToken("code-reviewer"));
        yield* requestVoid(baseUrl, "/v1/runs/fail", token, validated);
      }).pipe(Effect.ignore),
  } satisfies ControlPlaneApi);
