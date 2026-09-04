import { Schema } from "effect";
import { ReviewConfiguration } from "./config.js";
import { FinalReview, ReviewManifest } from "./review.js";

export const ReviewRunStatus = Schema.Literal(
  "received",
  "queued",
  "dispatched",
  "running",
  "publishing",
  "completed",
  "failed",
  "superseded",
);
export type ReviewRunStatus = typeof ReviewRunStatus.Type;

export const DispatchMessage = Schema.Struct({
  deliveryId: Schema.NonEmptyString,
  runId: Schema.NonEmptyString,
  installationId: Schema.Int.pipe(Schema.positive()),
  owner: Schema.NonEmptyString,
  repo: Schema.NonEmptyString,
  repositoryId: Schema.Int.pipe(Schema.positive()),
  prNumber: Schema.Int.pipe(Schema.positive()),
  baseSha: Schema.NonEmptyString,
  headSha: Schema.NonEmptyString,
  defaultBranch: Schema.NonEmptyString,
});
export type DispatchMessage = typeof DispatchMessage.Type;

export const StartRunRequest = Schema.Struct({
  runId: Schema.NonEmptyString,
  owner: Schema.NonEmptyString,
  repo: Schema.NonEmptyString,
  prNumber: Schema.Int.pipe(Schema.positive()),
  headSha: Schema.NonEmptyString,
  githubRunId: Schema.NonEmptyString,
  githubRunAttempt: Schema.Int.pipe(Schema.positive()),
});
export type StartRunRequest = typeof StartRunRequest.Type;

export const StartRunResponse = Schema.Struct({
  manifest: ReviewManifest,
  configuration: ReviewConfiguration,
});
export type StartRunResponse = typeof StartRunResponse.Type;

export const CompleteRunRequest = Schema.Struct({
  runId: Schema.NonEmptyString,
  owner: Schema.NonEmptyString,
  repo: Schema.NonEmptyString,
  prNumber: Schema.Int.pipe(Schema.positive()),
  headSha: Schema.NonEmptyString,
  githubRunId: Schema.NonEmptyString,
  report: FinalReview,
});
export type CompleteRunRequest = typeof CompleteRunRequest.Type;

export const FailRunRequest = Schema.Struct({
  runId: Schema.NonEmptyString,
  owner: Schema.NonEmptyString,
  repo: Schema.NonEmptyString,
  prNumber: Schema.Int.pipe(Schema.positive()),
  headSha: Schema.NonEmptyString,
  githubRunId: Schema.NonEmptyString,
  category: Schema.NonEmptyString,
  message: Schema.NonEmptyString,
});
export type FailRunRequest = typeof FailRunRequest.Type;

export const OidcClaims = Schema.Struct({
  iss: Schema.Literal("https://token.actions.githubusercontent.com"),
  aud: Schema.Union(Schema.String, Schema.Array(Schema.String)),
  exp: Schema.Int,
  iat: Schema.Int,
  repository: Schema.NonEmptyString,
  repository_id: Schema.NonEmptyString,
  repository_owner: Schema.NonEmptyString,
  run_id: Schema.NonEmptyString,
  run_attempt: Schema.NonEmptyString,
  event_name: Schema.NonEmptyString,
  job_workflow_ref: Schema.NonEmptyString,
  sha: Schema.NonEmptyString,
});
export type OidcClaims = typeof OidcClaims.Type;
