import { Schema } from "effect";
import { Severity } from "./review.js";

export const ReviewerId = Schema.Literal("correctness", "security", "code-quality");
export type ReviewerId = typeof ReviewerId.Type;

export const ReviewerSettings = Schema.Struct({
  enabled: Schema.Boolean,
});

export const ReviewConfiguration = Schema.Struct({
  version: Schema.Literal(1),
  model: Schema.NonEmptyString,
  thinking: Schema.Literal("off", "minimal", "low", "medium", "high", "xhigh", "max"),
  reviewers: Schema.Struct({
    correctness: ReviewerSettings,
    security: ReviewerSettings,
    "code-quality": ReviewerSettings,
  }),
  maxConcurrency: Schema.Int.pipe(Schema.between(1, 3)),
  failOn: Severity,
  ignore: Schema.Array(Schema.NonEmptyString),
  maxFiles: Schema.Int.pipe(Schema.between(1, 500)),
  maxFileBytes: Schema.Int.pipe(Schema.between(1, 200_000)),
  maxFindings: Schema.Int.pipe(Schema.between(1, 100)),
  maxFindingsPerFile: Schema.Int.pipe(Schema.between(1, 25)),
});
export type ReviewConfiguration = typeof ReviewConfiguration.Type;

export const defaultReviewConfiguration: ReviewConfiguration = {
  version: 1,
  model: "cloudflare-ai-gateway/workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  thinking: "high",
  reviewers: {
    correctness: { enabled: true },
    security: { enabled: true },
    "code-quality": { enabled: true },
  },
  maxConcurrency: 3,
  failOn: "high",
  ignore: ["**/*.lock", "dist/**", "**/*.min.js"],
  maxFiles: 200,
  maxFileBytes: 200_000,
  maxFindings: 50,
  maxFindingsPerFile: 10,
};
