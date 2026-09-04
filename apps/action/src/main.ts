import * as core from "@actions/core";
import { Cause, Effect, Layer, Logger, LogLevel, Schema } from "effect";
import { execFileSync } from "node:child_process";
import { BoundaryParseError } from "../../../packages/contracts/src/errors.js";
import { redactSecrets } from "../../../packages/contracts/src/redaction.js";
import { ControlPlane, ControlPlaneLive } from "./control-plane.js";
import { PiReviewLive, PiReviewService } from "./pi-review.js";
import { RepositoryLive } from "./repository.js";
import { finalizeReview } from "./validation.js";

const ActionEnvironment = Schema.Struct({
  controlPlaneUrl: Schema.NonEmptyString,
  reviewRunId: Schema.NonEmptyString,
  owner: Schema.NonEmptyString,
  repo: Schema.NonEmptyString,
  prNumber: Schema.NumberFromString.pipe(Schema.int(), Schema.positive()),
  headSha: Schema.NonEmptyString,
  baseSha: Schema.NonEmptyString,
  githubRunId: Schema.NonEmptyString,
  githubRunAttempt: Schema.NumberFromString.pipe(Schema.int(), Schema.positive()),
  workspace: Schema.NonEmptyString,
});
type ActionEnvironment = typeof ActionEnvironment.Type;

const loadEnvironment = Schema.decodeUnknown(ActionEnvironment)({
  controlPlaneUrl: process.env.INPUT_CONTROL_PLANE_URL ?? "",
  reviewRunId: process.env.INPUT_REVIEW_RUN_ID ?? "",
  owner: process.env.GITHUB_REPOSITORY_OWNER ?? "",
  repo: (process.env.GITHUB_REPOSITORY ?? "").split("/")[1] ?? "",
  prNumber: process.env.INPUT_PR_NUMBER ?? "",
  headSha: process.env.INPUT_HEAD_SHA ?? "",
  baseSha: process.env.INPUT_BASE_SHA ?? "",
  githubRunId: process.env.GITHUB_RUN_ID ?? "",
  githubRunAttempt: process.env.GITHUB_RUN_ATTEMPT ?? "",
  workspace: process.env.GITHUB_WORKSPACE ?? process.cwd(),
}).pipe(
  Effect.mapError((cause) => new BoundaryParseError({ boundary: "action environment", message: "Required action inputs are missing or invalid", cause })),
);

const markProviderSecrets = Effect.sync(() => {
  for (const name of ["CLOUDFLARE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "MISTRAL_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY"]) {
    const value = process.env[name];
    if (value) core.setSecret(value);
  }
});

const program = Effect.gen(function* () {
  const environment = yield* loadEnvironment;
  yield* markProviderSecrets;
  const controlPlane = yield* ControlPlane;
  const pi = yield* PiReviewService;
  const checkedOutSha = yield* Effect.try({
    try: () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: environment.workspace, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(),
    catch: (cause) => new BoundaryParseError({ boundary: "repository checkout", message: "Unable to determine the checked-out commit", cause }),
  });
  if (checkedOutSha !== environment.headSha) {
    return yield* Effect.fail(new BoundaryParseError({ boundary: "repository checkout", message: "The checked-out commit does not match the requested pull request head" }));
  }

  const { manifest, configuration } = yield* controlPlane.start({
    runId: environment.reviewRunId,
    owner: environment.owner,
    repo: environment.repo,
    prNumber: environment.prNumber,
    headSha: environment.headSha,
    githubRunId: environment.githubRunId,
    githubRunAttempt: environment.githubRunAttempt,
  });

  if (manifest.baseSha !== environment.baseSha) {
    return yield* Effect.fail(new BoundaryParseError({ boundary: "review manifest", message: "Control-plane base SHA does not match the action input" }));
  }

  const rawReport = yield* pi.review(manifest, configuration);
  const report = yield* finalizeReview(rawReport, manifest, configuration);
  yield* controlPlane.complete({
    runId: environment.reviewRunId,
    owner: environment.owner,
    repo: environment.repo,
    prNumber: environment.prNumber,
    headSha: environment.headSha,
    githubRunId: environment.githubRunId,
    report,
  });
  yield* Effect.logInfo("Review completed").pipe(
    Effect.annotateLogs({ run_id: environment.reviewRunId, repository: `${environment.owner}/${environment.repo}`, pr_number: environment.prNumber, findings: report.findings.length, verdict: report.verdict }),
  );
}).pipe(Effect.withLogSpan("review"));

const run = Effect.gen(function* () {
  const environment = yield* loadEnvironment;
  const repositoryLayer = RepositoryLive(environment.workspace, 200_000);
  const layer = Layer.merge(
    ControlPlaneLive(environment.controlPlaneUrl),
    PiReviewLive.pipe(Layer.provide(repositoryLayer)),
  );

  yield* program.pipe(
    Effect.provide(layer),
    Effect.catchAllCause((cause) =>
      Effect.gen(function* () {
        const message = redactSecrets(Cause.pretty(cause));
        core.setFailed(message);
        const controlPlane = yield* ControlPlane;
        yield* controlPlane.fail({
          runId: environment.reviewRunId,
          owner: environment.owner,
          repo: environment.repo,
          prNumber: environment.prNumber,
          headSha: environment.headSha,
          githubRunId: environment.githubRunId,
          category: "action_failure",
          message: message.slice(0, 8_000),
        });
      }).pipe(Effect.provide(ControlPlaneLive(environment.controlPlaneUrl))),
    ),
  );
});

Effect.runPromise(run.pipe(Effect.provide(Logger.json), Logger.withMinimumLogLevel(LogLevel.Info))).catch((cause: unknown) => {
  core.setFailed(cause instanceof Error ? cause.message : String(cause));
});
