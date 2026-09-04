import { Schema } from "effect";

export const Severity = Schema.Literal("critical", "high", "medium", "low");
export type Severity = typeof Severity.Type;

export const Confidence = Schema.Number.pipe(Schema.between(0, 1));

export const Finding = Schema.Struct({
  id: Schema.NonEmptyString,
  criterion: Schema.NonEmptyString,
  severity: Severity,
  confidence: Confidence,
  title: Schema.NonEmptyString,
  body: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  startLine: Schema.Int.pipe(Schema.positive()),
  endLine: Schema.Int.pipe(Schema.positive()),
  evidence: Schema.NonEmptyString,
  suggestedFix: Schema.optionalWith(Schema.NonEmptyString, { exact: true }),
  sourceFindingIds: Schema.Array(Schema.NonEmptyString),
});
export type Finding = typeof Finding.Type;

export const ReviewerResult = Schema.Struct({
  reviewer: Schema.NonEmptyString,
  summary: Schema.String,
  findings: Schema.Array(Finding),
});
export type ReviewerResult = typeof ReviewerResult.Type;

export const ReviewVerdict = Schema.Literal("approve", "comment", "request_changes");
export type ReviewVerdict = typeof ReviewVerdict.Type;

export const FinalReview = Schema.Struct({
  summary: Schema.NonEmptyString,
  verdict: ReviewVerdict,
  findings: Schema.Array(Finding),
  completedReviewers: Schema.Array(Schema.NonEmptyString),
});
export type FinalReview = typeof FinalReview.Type;

export const ChangedFile = Schema.Struct({
  path: Schema.NonEmptyString,
  status: Schema.Literal("added", "modified", "removed", "renamed", "copied", "changed", "unchanged"),
  previousPath: Schema.optionalWith(Schema.NonEmptyString, { exact: true }),
  patch: Schema.optionalWith(Schema.String, { exact: true }),
  additions: Schema.Int.pipe(Schema.nonNegative()),
  deletions: Schema.Int.pipe(Schema.nonNegative()),
});
export type ChangedFile = typeof ChangedFile.Type;

export const ExistingThread = Schema.Struct({
  id: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  line: Schema.NullOr(Schema.Int.pipe(Schema.positive())),
  originalLine: Schema.NullOr(Schema.Int.pipe(Schema.positive())),
  body: Schema.String,
  fingerprint: Schema.NullOr(Schema.NonEmptyString),
});
export type ExistingThread = typeof ExistingThread.Type;

export const ReviewManifest = Schema.Struct({
  runId: Schema.NonEmptyString,
  owner: Schema.NonEmptyString,
  repo: Schema.NonEmptyString,
  repositoryId: Schema.Int.pipe(Schema.positive()),
  prNumber: Schema.Int.pipe(Schema.positive()),
  title: Schema.String,
  body: Schema.String,
  baseSha: Schema.NonEmptyString,
  headSha: Schema.NonEmptyString,
  changedFiles: Schema.Array(ChangedFile),
  existingThreads: Schema.Array(ExistingThread),
});
export type ReviewManifest = typeof ReviewManifest.Type;
