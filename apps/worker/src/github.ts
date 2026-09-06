import { Context, Effect, Layer, Schema } from "effect";
import { importPKCS8, SignJWT } from "jose";
import { minimatch } from "minimatch";
import { parse as parseYaml } from "yaml";
import { defaultReviewConfiguration, ReviewConfiguration, type ReviewConfiguration as ReviewConfig } from "../../../packages/contracts/src/config.js";
import { findingFingerprint, parsePatchRightLines } from "../../../packages/contracts/src/diff.js";
import { BoundaryParseError, GitHubApiError, ReviewValidationError } from "../../../packages/contracts/src/errors.js";
import { GitHubFile } from "../../../packages/contracts/src/github.js";
import type { ChangedFile, ExistingThread, FinalReview, ReviewManifest } from "../../../packages/contracts/src/review.js";
import type { DispatchMessage } from "../../../packages/contracts/src/runs.js";
import type { StoredRun } from "./run-store.js";

const InstallationTokenResponse = Schema.Struct({ token: Schema.NonEmptyString });
const PullRequestResponse = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  head: Schema.Struct({ sha: Schema.NonEmptyString }),
  base: Schema.Struct({ sha: Schema.NonEmptyString }),
});
const ContentResponse = Schema.Struct({ type: Schema.Literal("file"), content: Schema.String, encoding: Schema.Literal("base64") });
const ReviewsResponse = Schema.Array(Schema.Struct({ body: Schema.NullOr(Schema.String) }));
const ReviewThreadsResponse = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.Struct({
      pullRequest: Schema.Struct({
        reviewThreads: Schema.Struct({
          nodes: Schema.Array(Schema.Struct({
            id: Schema.String,
            isResolved: Schema.Boolean,
            path: Schema.String,
            line: Schema.NullOr(Schema.Int),
            originalLine: Schema.NullOr(Schema.Int),
            comments: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ body: Schema.String })) }),
          })),
          pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
        }),
      }),
    }),
  }),
});

const RawConfiguration = Schema.Struct({
  version: Schema.optional(Schema.Literal(1)),
  model: Schema.optional(Schema.NonEmptyString),
  thinking: Schema.optional(Schema.Literal("off", "minimal", "low", "medium", "high", "xhigh", "max")),
  reviewers: Schema.optional(Schema.Struct({
    correctness: Schema.optional(Schema.Struct({ enabled: Schema.optional(Schema.Boolean) })),
    security: Schema.optional(Schema.Struct({ enabled: Schema.optional(Schema.Boolean) })),
    "code-quality": Schema.optional(Schema.Struct({ enabled: Schema.optional(Schema.Boolean) })),
  })),
  max_concurrency: Schema.optional(Schema.Int),
  fail_on: Schema.optional(Schema.Literal("critical", "high", "medium", "low")),
  ignore: Schema.optional(Schema.Array(Schema.String)),
  max_files: Schema.optional(Schema.Int),
  max_file_bytes: Schema.optional(Schema.Int),
  max_findings: Schema.optional(Schema.Int),
  max_findings_per_file: Schema.optional(Schema.Int),
});

interface GitHubEnvironment {
  readonly apiUrl: string;
  readonly appId: string;
  readonly privateKey: string;
  readonly workflowFile: string;
  readonly configFile: string;
}

export interface GitHubServiceApi {
  readonly dispatch: (message: DispatchMessage) => Effect.Effect<number | null, GitHubApiError | BoundaryParseError>;
  readonly loadReview: (run: StoredRun) => Effect.Effect<{ readonly manifest: ReviewManifest; readonly configuration: ReviewConfig }, GitHubApiError | BoundaryParseError>;
  readonly reactToReviewStart: (run: StoredRun) => Effect.Effect<void, GitHubApiError | BoundaryParseError>;
  readonly publish: (run: StoredRun, report: FinalReview) => Effect.Effect<void, GitHubApiError | BoundaryParseError | ReviewValidationError>;
  readonly publishFailure: (run: StoredRun, message: string) => Effect.Effect<void, GitHubApiError>;
}

export class GitHubService extends Context.Tag("worker/GitHubService")<GitHubService, GitHubServiceApi>() {}

const apiError = (operation: string, status: number, message: string, cause?: unknown) =>
  new GitHubApiError({ operation, status, message, retryable: status === 0 || status === 429 || status >= 500, cause });

const decodeResponse = <A, I>(operation: string, schema: Schema.Schema<A, I>, response: Response) =>
  Effect.gen(function* () {
    const json = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: (cause) => new BoundaryParseError({ boundary: operation, message: "GitHub returned invalid JSON", cause }),
    });
    return yield* Schema.decodeUnknown(schema)(json).pipe(
      Effect.mapError((cause) => new BoundaryParseError({ boundary: operation, message: "GitHub response did not match its contract", cause })),
    );
  });

const request = (environment: GitHubEnvironment, token: string, operation: string, route: string, init: RequestInit = {}) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) => fetch(`${environment.apiUrl}${route}`, {
        ...init,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "user-agent": "code-reviewer-worker",
          "x-github-api-version": "2026-03-10",
          ...init.headers,
        },
        signal,
      }),
      catch: (cause) => apiError(operation, 0, "GitHub request failed", cause),
    });
    if (!response.ok) {
      const body = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) => apiError(operation, response.status, "Unable to read GitHub error", cause),
      });
      return yield* Effect.fail(apiError(operation, response.status, body));
    }
    return response;
  });

const appJwt = (environment: GitHubEnvironment) =>
  Effect.tryPromise({
    try: async () => {
      const key = await importPKCS8(environment.privateKey, "RS256");
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({})
        .setProtectedHeader({ alg: "RS256" })
        .setIssuedAt(now - 60)
        .setExpirationTime(now + 540)
        .setIssuer(environment.appId)
        .sign(key);
    },
    catch: (cause) => apiError("create app JWT", 0, "Unable to sign GitHub App JWT", cause),
  });

const installationToken = (environment: GitHubEnvironment, installationId: number, repositoryId: number, write: boolean) =>
  Effect.gen(function* () {
    const jwt = yield* appJwt(environment);
    const response = yield* request(environment, jwt, "create installation token", `/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repository_ids: [repositoryId],
        permissions: write
          ? { actions: "write", contents: "read", metadata: "read", pull_requests: "write", issues: "write" }
          : { contents: "read", metadata: "read", pull_requests: "read" },
      }),
    });
    return (yield* decodeResponse("create installation token", InstallationTokenResponse, response)).token;
  });

const loadFiles = (environment: GitHubEnvironment, token: string, run: StoredRun) =>
  Effect.gen(function* () {
    const files: Array<typeof GitHubFile.Type> = [];
    for (let page = 1; page <= 30; page += 1) {
      const response = yield* request(environment, token, "list pull request files", `/repos/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}/pulls/${run.pr_number}/files?per_page=100&page=${page}`);
      const batch = yield* decodeResponse("list pull request files", Schema.Array(GitHubFile), response);
      files.push(...batch);
      if (batch.length < 100) break;
    }
    return files.map((file): ChangedFile => {
      const changed: ChangedFile = { path: file.filename, status: file.status, additions: file.additions, deletions: file.deletions };
      if (file.previous_filename !== undefined) Object.assign(changed, { previousPath: file.previous_filename });
      if (file.patch !== undefined) Object.assign(changed, { patch: file.patch });
      return changed;
    });
  });

const loadConfiguration = (environment: GitHubEnvironment, token: string, run: StoredRun) =>
  Effect.gen(function* () {
    const route = `/repos/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}/contents/${environment.configFile.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(run.base_sha)}`;
    const response = yield* request(environment, token, "load review configuration", route).pipe(
      Effect.catchTag("GitHubApiError", (error) => error.status === 404 ? Effect.succeed(null) : Effect.fail(error)),
    );
    if (!response) return defaultReviewConfiguration;
    const content = yield* decodeResponse("load review configuration", ContentResponse, response);
    const text = new TextDecoder().decode(Uint8Array.from(atob(content.content.replace(/\s/g, "")), (character) => character.charCodeAt(0)));
    const parsed = yield* Effect.try({
      try: () => parseYaml(text),
      catch: (cause) => new BoundaryParseError({ boundary: "review configuration", message: "Configuration is not valid YAML", cause }),
    }).pipe(Effect.flatMap(Schema.decodeUnknown(RawConfiguration)), Effect.mapError((cause) => cause instanceof BoundaryParseError ? cause : new BoundaryParseError({ boundary: "review configuration", message: "Configuration is invalid", cause })));
    const merged = {
      ...defaultReviewConfiguration,
      version: parsed.version ?? defaultReviewConfiguration.version,
      model: parsed.model ?? defaultReviewConfiguration.model,
      thinking: parsed.thinking ?? defaultReviewConfiguration.thinking,
      reviewers: {
        correctness: { enabled: parsed.reviewers?.correctness?.enabled ?? defaultReviewConfiguration.reviewers.correctness.enabled },
        security: { enabled: parsed.reviewers?.security?.enabled ?? defaultReviewConfiguration.reviewers.security.enabled },
        "code-quality": { enabled: parsed.reviewers?.["code-quality"]?.enabled ?? defaultReviewConfiguration.reviewers["code-quality"].enabled },
      },
      maxConcurrency: parsed.max_concurrency ?? defaultReviewConfiguration.maxConcurrency,
      failOn: parsed.fail_on ?? defaultReviewConfiguration.failOn,
      ignore: parsed.ignore ?? defaultReviewConfiguration.ignore,
      maxFiles: parsed.max_files ?? defaultReviewConfiguration.maxFiles,
      maxFileBytes: parsed.max_file_bytes ?? defaultReviewConfiguration.maxFileBytes,
      maxFindings: parsed.max_findings ?? defaultReviewConfiguration.maxFindings,
      maxFindingsPerFile: parsed.max_findings_per_file ?? defaultReviewConfiguration.maxFindingsPerFile,
    };
    return yield* Schema.decodeUnknown(ReviewConfiguration)(merged).pipe(
      Effect.mapError((cause) => new BoundaryParseError({ boundary: "review configuration", message: "Configuration values are outside allowed limits", cause })),
    );
  });

const loadThreads = (environment: GitHubEnvironment, token: string, run: StoredRun) =>
  Effect.gen(function* () {
    const query = `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){nodes{id isResolved path line originalLine comments(first:20){nodes{body}}}pageInfo{hasNextPage endCursor}}}}}`;
    const threads: ExistingThread[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const response: Response = yield* request(environment, token, "list review threads", "/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query, variables: { owner: run.owner, repo: run.repo, number: run.pr_number, cursor } }),
      });
      const decoded: typeof ReviewThreadsResponse.Type = yield* decodeResponse("review threads", ReviewThreadsResponse, response);
      const connection = decoded.data.repository.pullRequest.reviewThreads;
      for (const node of connection.nodes) {
        const first = node.comments.nodes[0]?.body ?? "";
        if (node.isResolved || !first.includes("<!-- code-reviewer:")) continue;
        const fingerprint = /<!-- code-reviewer:fingerprint=([a-f0-9]+) -->/.exec(first)?.[1] ?? null;
        threads.push({ id: node.id, path: node.path, line: node.line, originalLine: node.originalLine, body: first.replace(/<!-- code-reviewer:[^>]+ -->/g, "").trim(), fingerprint });
      }
      if (!connection.pageInfo.hasNextPage) break;
      cursor = connection.pageInfo.endCursor;
    }
    return threads;
  });

const reviewMarker = (runId: string) => `<!-- code-reviewer:run=${runId} -->`;

export const GitHubServiceLive = (environment: GitHubEnvironment): Layer.Layer<GitHubService> =>
  Layer.succeed(GitHubService, {
    dispatch: (message) =>
      Effect.gen(function* () {
        const token = yield* installationToken(environment, message.installationId, message.repositoryId, true);
        const route = `/repos/${encodeURIComponent(message.owner)}/${encodeURIComponent(message.repo)}/actions/workflows/${encodeURIComponent(environment.workflowFile)}/dispatches`;
        const response = yield* request(environment, token, "dispatch review workflow", route, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ref: message.defaultBranch, inputs: { review_run_id: message.runId, pr_number: String(message.prNumber), base_sha: message.baseSha, head_sha: message.headSha } }),
        });
        if (response.status === 204) return null;
        return yield* decodeResponse("dispatch review workflow", Schema.Struct({ workflow_run_id: Schema.Int }), response).pipe(
          Effect.map((payload) => payload.workflow_run_id),
          Effect.orElseSucceed(() => null),
        );
      }),
    loadReview: (run) =>
      Effect.gen(function* () {
        const token = yield* installationToken(environment, run.installation_id, run.repository_id, false);
        const prResponse = yield* request(environment, token, "load pull request", `/repos/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}/pulls/${run.pr_number}`);
        const pullRequest = yield* decodeResponse("load pull request", PullRequestResponse, prResponse);
        if (pullRequest.head.sha !== run.head_sha) return yield* Effect.fail(apiError("load pull request", 409, "Pull request head changed; this run is stale"));
        const [files, configuration, existingThreads] = yield* Effect.all([
          loadFiles(environment, token, run),
          loadConfiguration(environment, token, run),
          loadThreads(environment, token, run),
        ], { concurrency: 3 });
        const selectedFiles = files.filter((file) => !configuration.ignore.some((pattern) => minimatch(file.path, pattern))).slice(0, configuration.maxFiles);
        return {
          manifest: {
            runId: run.id,
            owner: run.owner,
            repo: run.repo,
            repositoryId: run.repository_id,
            prNumber: run.pr_number,
            title: pullRequest.title,
            body: pullRequest.body ?? "",
            baseSha: run.base_sha,
            headSha: run.head_sha,
            changedFiles: selectedFiles,
            existingThreads,
          },
          configuration,
        };
      }),
    reactToReviewStart: (run) =>
      Effect.gen(function* () {
        const token = yield* installationToken(environment, run.installation_id, run.repository_id, true);
        const response = yield* request(environment, token, "add review started reaction", `/repos/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}/issues/${run.pr_number}/reactions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: "eyes" }),
        });
        yield* decodeResponse("add review started reaction", Schema.Struct({ id: Schema.Int.pipe(Schema.positive()), content: Schema.Literal("eyes") }), response);
      }),
    publish: (run, report) =>
      Effect.gen(function* () {
        const token = yield* installationToken(environment, run.installation_id, run.repository_id, true);
        const reviewsResponse = yield* request(environment, token, "list pull request reviews", `/repos/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}/pulls/${run.pr_number}/reviews?per_page=100`);
        const reviews = yield* decodeResponse("list pull request reviews", ReviewsResponse, reviewsResponse);
        if (reviews.some((review) => review.body?.includes(reviewMarker(run.id)))) return;
        const prResponse = yield* request(environment, token, "check pull request head", `/repos/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}/pulls/${run.pr_number}`);
        const pullRequest = yield* decodeResponse("check pull request head", PullRequestResponse, prResponse);
        if (pullRequest.head.sha !== run.head_sha) return yield* Effect.fail(new ReviewValidationError({ message: "Pull request head changed before publication" }));
        if (report.findings.length > 100) return yield* Effect.fail(new ReviewValidationError({ message: "Review contains too many findings" }));
        if (report.verdict === "approve" && report.findings.length > 0) return yield* Effect.fail(new ReviewValidationError({ message: "An approving review cannot carry findings" }));
        const [files, existingThreads] = yield* Effect.all([loadFiles(environment, token, run), loadThreads(environment, token, run)], { concurrency: 2 });
        const patches = new Map(files.map((file) => [file.path, file.patch ? parsePatchRightLines(file.patch) : new Set<number>()]));
        const invalid = report.findings.filter((finding) => !patches.get(finding.path)?.has(finding.startLine));
        if (invalid.length > 0) return yield* Effect.fail(new ReviewValidationError({ message: "One or more findings do not target the current right-side diff" }));
        const existingFingerprints = new Set(existingThreads.flatMap((thread) => thread.fingerprint ? [thread.fingerprint] : []));
        const seen = new Set<string>();
        const comments = report.findings.flatMap((finding) => {
          const fingerprint = findingFingerprint(finding);
          if (existingFingerprints.has(fingerprint) || seen.has(fingerprint)) return [];
          seen.add(fingerprint);
          return [{ path: finding.path, line: finding.startLine, side: "RIGHT", body: `${finding.body}\n\n<!-- code-reviewer:fingerprint=${fingerprint} -->` }];
        });
        const body = `${report.summary}\n\n${reviewMarker(run.id)}`;
        const event = report.verdict === "approve" ? "APPROVE" : report.verdict === "request_changes" ? "REQUEST_CHANGES" : "COMMENT";
        yield* request(environment, token, "create pull request review", `/repos/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}/pulls/${run.pr_number}/reviews`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ commit_id: run.head_sha, event, body, comments }),
        });
      }),
    publishFailure: (run, message) =>
      Effect.gen(function* () {
        const token = yield* installationToken(environment, run.installation_id, run.repository_id, true).pipe(Effect.mapError((error) => error instanceof GitHubApiError ? error : apiError("create installation token", 0, error.message, error)));
        yield* request(environment, token, "create failure comment", `/repos/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.repo)}/issues/${run.pr_number}/comments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body: `Code review failed without approving this pull request.\n\n${message.slice(0, 4_000)}\n\n${reviewMarker(run.id)}` }),
        });
      }),
  } satisfies GitHubServiceApi);
