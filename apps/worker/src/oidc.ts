import { Context, Effect, Layer, Schema } from "effect";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { AuthenticationError } from "../../../packages/contracts/src/errors.js";
import { OidcClaims, type OidcClaims as Claims } from "../../../packages/contracts/src/runs.js";
import type { StoredRun } from "./run-store.js";

export interface OidcServiceApi {
  readonly verify: (token: string, run: StoredRun) => Effect.Effect<Claims, AuthenticationError>;
}

export class OidcService extends Context.Tag("worker/OidcService")<OidcService, OidcServiceApi>() {}

export const OidcLive = (audience: string, workflowFile: string): Layer.Layer<OidcService> =>
  Layer.succeed(OidcService, {
    verify: (token, run) =>
      Effect.gen(function* () {
        const jwks = createRemoteJWKSet(new URL("https://token.actions.githubusercontent.com/.well-known/jwks"));
        const verified = yield* Effect.tryPromise({
          try: () => jwtVerify(token, jwks, {
            issuer: "https://token.actions.githubusercontent.com",
            audience,
            algorithms: ["RS256"],
          }),
          catch: (cause) => new AuthenticationError({ message: "GitHub OIDC token verification failed", cause }),
        });
        const claims = yield* Schema.decodeUnknown(OidcClaims)(verified.payload).pipe(
          Effect.mapError((cause) => new AuthenticationError({ message: "GitHub OIDC claims are incomplete", cause })),
        );
        const expectedWorkflow = `${run.owner}/${run.repo}/.github/workflows/${workflowFile}@refs/heads/${run.default_branch}`;
        const runIdMatches = run.github_run_id === null || claims.run_id === run.github_run_id;
        if (
          claims.repository !== `${run.owner}/${run.repo}` ||
          claims.repository_owner !== run.owner ||
          claims.repository_id !== String(run.repository_id) ||
          !runIdMatches ||
          claims.event_name !== "workflow_dispatch" ||
          claims.job_workflow_ref !== expectedWorkflow
        ) {
          return yield* Effect.fail(new AuthenticationError({ message: "GitHub OIDC claims do not match the review run" }));
        }
        return claims;
      }),
  } satisfies OidcServiceApi);
