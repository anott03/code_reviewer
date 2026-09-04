import { Data } from "effect";

export class ConfigurationError extends Data.TaggedError("ConfigurationError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class BoundaryParseError extends Data.TaggedError("BoundaryParseError")<{
  readonly boundary: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class GitHubApiError extends Data.TaggedError("GitHubApiError")<{
  readonly operation: string;
  readonly status: number;
  readonly message: string;
  readonly retryable: boolean;
  readonly cause?: unknown;
}> {}

export class AuthenticationError extends Data.TaggedError("AuthenticationError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class RunStateError extends Data.TaggedError("RunStateError")<{
  readonly runId: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class RepositoryAccessError extends Data.TaggedError("RepositoryAccessError")<{
  readonly path: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class AgentExecutionError extends Data.TaggedError("AgentExecutionError")<{
  readonly agent: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class ReviewValidationError extends Data.TaggedError("ReviewValidationError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
