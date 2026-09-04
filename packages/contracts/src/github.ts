import { Schema } from "effect";

const Repository = Schema.Struct({
  id: Schema.Int.pipe(Schema.positive()),
  name: Schema.NonEmptyString,
  full_name: Schema.NonEmptyString,
  default_branch: Schema.NonEmptyString,
  owner: Schema.Struct({ login: Schema.NonEmptyString }),
});

const PullRequest = Schema.Struct({
  number: Schema.Int.pipe(Schema.positive()),
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  draft: Schema.Boolean,
  base: Schema.Struct({ sha: Schema.NonEmptyString }),
  head: Schema.Struct({ sha: Schema.NonEmptyString }),
});

export const PullRequestWebhook = Schema.Struct({
  action: Schema.Literal("opened", "synchronize", "reopened", "ready_for_review"),
  installation: Schema.Struct({ id: Schema.Int.pipe(Schema.positive()) }),
  repository: Repository,
  pull_request: PullRequest,
});
export type PullRequestWebhook = typeof PullRequestWebhook.Type;

export const WorkflowDispatchResponse = Schema.Struct({
  workflow_run_id: Schema.Int.pipe(Schema.positive()),
  run_url: Schema.String,
  html_url: Schema.String,
});

export const GitHubFile = Schema.Struct({
  filename: Schema.NonEmptyString,
  previous_filename: Schema.optionalWith(Schema.NonEmptyString, { exact: true }),
  status: Schema.Literal("added", "modified", "removed", "renamed", "copied", "changed", "unchanged"),
  additions: Schema.Int.pipe(Schema.nonNegative()),
  deletions: Schema.Int.pipe(Schema.nonNegative()),
  patch: Schema.optionalWith(Schema.String, { exact: true }),
});
export type GitHubFile = typeof GitHubFile.Type;
