import { Context, Deferred, Effect, Layer, Runtime, Schedule, Schema } from "effect";
import { createExtensionRuntime, createAgentSession, defineTool, ModelRuntime, SessionManager, SettingsManager, type AgentSession, type ResourceLoader } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { registerReviewModels } from "./models.js";
import { Type } from "typebox";
import { AgentExecutionError, ReviewValidationError } from "../../../packages/contracts/src/errors.js";
import { Finding, FinalReview, ReviewerResult, type ReviewManifest } from "../../../packages/contracts/src/review.js";
import type { ReviewConfiguration, ReviewerId } from "../../../packages/contracts/src/config.js";
import { reviewerPrompts, orchestratorPrompt } from "../../../packages/reviewer-prompts/src/prompts.js";
import { redactSecrets } from "../../../packages/contracts/src/redaction.js";
import { RepositoryService } from "./repository.js";

export interface PiReviewServiceApi {
  readonly review: (manifest: ReviewManifest, configuration: ReviewConfiguration) => Effect.Effect<FinalReview, AgentExecutionError | ReviewValidationError>;
}

export class PiReviewService extends Context.Tag("action/PiReviewService")<PiReviewService, PiReviewServiceApi>() {}

const reviewerLabels = {
  orchestrator: "Orchestrator",
  correctness: "Correctness Agent",
  security: "Security Agent",
  "code-quality": "Code Quality Agent",
} satisfies Record<ReviewerId | "orchestrator", string>;

const logProgress = (manifest: ReviewManifest, reviewer: ReviewerId | "orchestrator", message: string) =>
  Effect.logInfo(`[${reviewerLabels[reviewer]}]: ${message}`).pipe(
    Effect.annotateLogs({ run_id: manifest.runId, repository: `${manifest.owner}/${manifest.repo}`, pr_number: manifest.prNumber, reviewer }),
  );

const logValue = (value: string) => JSON.stringify(redactSecrets(value).slice(0, 300));

const maxReviewResponseTokens = 32_768;

const promptSession = (session: AgentSession, reviewer: ReviewerId | "orchestrator", task: string) =>
  Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => session.prompt(task),
      catch: (cause) => new AgentExecutionError({ agent: reviewer, message: "Pi session failed", cause }),
    }).pipe(Effect.onInterrupt(() => Effect.promise(() => session.abort())));
    const lastAssistant = session.messages.findLast((message) => message.role === "assistant");
    if (lastAssistant && (lastAssistant.stopReason === "error" || lastAssistant.stopReason === "aborted" || lastAssistant.stopReason === "length")) {
      const detail = lastAssistant.errorMessage ?? (lastAssistant.stopReason === "length" ? "Model response exceeded its output token limit" : "Model request did not complete");
      return yield* Effect.fail(new AgentExecutionError({ agent: reviewer, message: `Pi ${lastAssistant.stopReason}: ${redactSecrets(detail).slice(0, 4_000)}` }));
    }
  });

const SeverityTool = Type.Union([
  Type.Literal("critical"),
  Type.Literal("high"),
  Type.Literal("medium"),
  Type.Literal("low"),
]);

const FindingTool = Type.Object({
  id: Type.String({ minLength: 1 }),
  severity: SeverityTool,
  confidence: Type.Number({ minimum: 0, maximum: 1 }),
  title: Type.String({ minLength: 1 }),
  body: Type.String({ minLength: 1 }),
  path: Type.String({ minLength: 1 }),
  startLine: Type.Integer({ minimum: 1 }),
  endLine: Type.Integer({ minimum: 1 }),
  evidence: Type.String({ minLength: 1 }),
  suggestedFix: Type.Optional(Type.String({ minLength: 1 })),
});

const FinalFindingTool = Type.Object({
  id: Type.String({ minLength: 1 }),
  criterion: Type.String({ minLength: 1 }),
  severity: SeverityTool,
  confidence: Type.Number({ minimum: 0, maximum: 1 }),
  title: Type.String({ minLength: 1 }),
  body: Type.String({ minLength: 1 }),
  path: Type.String({ minLength: 1 }),
  startLine: Type.Integer({ minimum: 1 }),
  endLine: Type.Integer({ minimum: 1 }),
  evidence: Type.String({ minLength: 1 }),
  suggestedFix: Type.Optional(Type.String({ minLength: 1 })),
  sourceFindingIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
});

const makeResourceLoader = (systemPrompt: string): ResourceLoader => ({
  getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
  getSkills: () => ({ skills: [], diagnostics: [] }),
  getPrompts: () => ({ prompts: [], diagnostics: [] }),
  getThemes: () => ({ themes: [], diagnostics: [] }),
  getAgentsFiles: () => ({ agentsFiles: [] }),
  getSystemPrompt: () => systemPrompt,
  getSystemPromptSource: () => undefined,
  getAppendSystemPrompt: () => [],
  getAppendSystemPromptSources: () => [],
  extendResources: () => undefined,
  reload: async () => undefined,
});

const decodeFinding = (criterion: string, sourceId: string, candidate: typeof Finding.Type) =>
  Schema.decodeUnknown(Finding)(candidate).pipe(
    Effect.mapError(
      (cause) => new ReviewValidationError({ message: `Reviewer ${criterion} submitted an invalid finding`, cause }),
    ),
    Effect.map((finding) => ({ ...finding, criterion, sourceFindingIds: [sourceId] })),
  );

const makeRepositoryTools = (manifest: ReviewManifest) =>
  Effect.gen(function* () {
    const repository = yield* RepositoryService;
    const read = defineTool({
      name: "repo_read",
      label: "Read repository file",
      description: "Read a repository file with numbered lines. Paths must be relative to the repository root.",
      parameters: Type.Object({
        path: Type.String({ minLength: 1 }),
        startLine: Type.Optional(Type.Integer({ minimum: 1 })),
        endLine: Type.Optional(Type.Integer({ minimum: 1 })),
      }),
      execute: async (_toolCallId, params, signal) => {
        const output = await Effect.runPromise(repository.read(params.path, params.startLine, params.endLine), { signal });
        return { content: [{ type: "text", text: output }], details: {} };
      },
    });
    const list = defineTool({
      name: "repo_list",
      label: "List repository files",
      description: "List files under a repository-relative directory.",
      parameters: Type.Object({ path: Type.Optional(Type.String()) }),
      execute: async (_toolCallId, params, signal) => {
        const output = await Effect.runPromise(repository.list(params.path), { signal });
        return { content: [{ type: "text", text: output.join("\n") || "No files" }], details: {} };
      },
    });
    const search = defineTool({
      name: "repo_search",
      label: "Search repository",
      description: "Search for a literal string in repository files.",
      parameters: Type.Object({ query: Type.String({ minLength: 1 }), path: Type.Optional(Type.String()) }),
      execute: async (_toolCallId, params, signal) => {
        const output = await Effect.runPromise(repository.search(params.query, params.path), { signal });
        return { content: [{ type: "text", text: output.join("\n") || "No matches" }], details: {} };
      },
    });
    const diff = defineTool({
      name: "review_diff",
      label: "Read pull request diff",
      description: "Read the GitHub patch for one changed file, or list all changed files.",
      parameters: Type.Object({ path: Type.Optional(Type.String()) }),
      execute: async (_toolCallId, params) => {
        if (!params.path) {
          const files = manifest.changedFiles.map((file) => `${file.status} ${file.path}`).join("\n");
          return { content: [{ type: "text", text: files || "No changed files" }], details: {} };
        }
        const file = manifest.changedFiles.find((candidate) => candidate.path === params.path);
        const text = file ? file.patch ?? "Patch unavailable; use repo_read for the current file." : "File is not in the pull request.";
        return { content: [{ type: "text", text }], details: {} };
      },
    });
    return [read, list, search, diff];
  });

const runSpecialist = (
  reviewer: ReviewerId,
  task: string,
  manifest: ReviewManifest,
  modelRuntime: ModelRuntime,
  model: Model<Api>,
  thinking: ReviewConfiguration["thinking"],
) =>
  Effect.gen(function* () {
    const runPromise = Runtime.runPromise(yield* Effect.runtime<never>());
    yield* logProgress(manifest, reviewer, "Starting review.");
    yield* logProgress(manifest, reviewer, "Still reviewing.").pipe(
      Effect.schedule(Schedule.spaced("30 seconds")),
      Effect.forkScoped,
    );
    const submitted = yield* Deferred.make<ReviewerResult>();
    const repositoryTools = yield* makeRepositoryTools(manifest);
    const submit = defineTool({
      name: "submit_findings",
      label: "Submit findings",
      description: "Submit the complete findings for this specialist. Call exactly once, including an empty findings array when no issues exist.",
      parameters: Type.Object({ summary: Type.String(), findings: Type.Array(FindingTool) }),
      executionMode: "sequential" as const,
      execute: async (_toolCallId, params, signal) => {
        const decoded = await Effect.runPromise(
          Effect.forEach(params.findings, (candidate) => {
            const sourceId = `${reviewer}:${candidate.id}`;
            return decodeFinding(reviewer, sourceId, {
              ...candidate,
              id: sourceId,
              criterion: reviewer,
              sourceFindingIds: [sourceId],
            });
          }).pipe(
            Effect.flatMap((findings) => Schema.decodeUnknown(ReviewerResult)({ reviewer, summary: params.summary, findings })),
            Effect.either,
          ),
          { signal },
        );
        if (decoded._tag === "Left") {
          return { content: [{ type: "text", text: `${decoded.left.message} Correct the findings and call submit_findings again.` }], details: {}, isError: true };
        }
        const result = decoded.right;
        const accepted = await runPromise(
          Deferred.succeed(submitted, result).pipe(
            Effect.tap((accepted) => accepted
              ? Effect.forEach(result.findings, (finding) => logProgress(manifest, reviewer, `Found ${logValue(finding.title)} in ${logValue(finding.path)}:${finding.startLine} [${finding.severity}].`), { discard: true })
              : Effect.void),
          ),
        );
        return {
          content: [{ type: "text", text: accepted ? `Recorded ${result.findings.length} findings.` : "Findings were already submitted." }],
          details: {},
          isError: !accepted,
        };
      },
    });

    const session = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => createAgentSession({
          cwd: process.cwd(),
          agentDir: "/tmp/code-reviewer",
          modelRuntime,
          model,
          thinkingLevel: thinking,
          tools: ["repo_read", "repo_list", "repo_search", "review_diff", "submit_findings"],
          customTools: [...repositoryTools, submit],
          resourceLoader: makeResourceLoader(reviewerPrompts[reviewer]),
          sessionManager: SessionManager.inMemory(process.cwd()),
          settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2 } }),
        }),
        catch: (cause) => new AgentExecutionError({ agent: reviewer, message: "Unable to create Pi session", cause }),
      }),
      ({ session }) => Effect.sync(() => session.dispose()),
    );

    yield* promptSession(session.session, reviewer, task);

    if (!(yield* Deferred.isDone(submitted))) {
      return yield* Effect.fail(new AgentExecutionError({ agent: reviewer, message: "Specialist finished without calling submit_findings" }));
    }
    return yield* Deferred.await(submitted);
  }).pipe(
    Effect.scoped,
    Effect.timeout("8 minutes"),
    Effect.mapError((cause) => cause instanceof AgentExecutionError ? cause : new AgentExecutionError({ agent: reviewer, message: "Specialist timed out", cause })),
    Effect.tap((result) => logProgress(manifest, reviewer, `Done. Submitted ${result.findings.length} findings.`)),
    Effect.tapErrorCause(() => logProgress(manifest, reviewer, "Failed or interrupted. Review did not complete.")),
  );

const providerEnvironmentNames = new Map<string, string>([
  ["cloudflare-ai-gateway", "CLOUDFLARE_API_KEY"],
  ["cloudflare-workers-ai", "CLOUDFLARE_API_KEY"],
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["openai", "OPENAI_API_KEY"],
  ["google", "GEMINI_API_KEY"],
  ["mistral", "MISTRAL_API_KEY"],
  ["groq", "GROQ_API_KEY"],
  ["openrouter", "OPENROUTER_API_KEY"],
]);

const reviewerTask = (manifest: ReviewManifest, focus: string) => `Review ${manifest.owner}/${manifest.repo} pull request #${manifest.prNumber} at ${manifest.headSha}.

Pull request title: ${manifest.title}
Pull request description: ${manifest.body || "(none)"}

Changed files:
${manifest.changedFiles.map((file) => `- ${file.status} ${file.path}`).join("\n")}

Existing reviewer threads:
${manifest.existingThreads.map((thread) => `- ${thread.path}:${thread.line ?? thread.originalLine ?? "?"} ${thread.body}`).join("\n") || "None"}

Assigned focus from the orchestrator: ${focus}

Inspect the changed code and relevant surrounding code. Findings must identify a line in the current file and must concern behavior introduced or exposed by this pull request.`;

export const PiReviewLive = Layer.effect(
  PiReviewService,
  Effect.gen(function* () {
    const repository = yield* RepositoryService;
    void repository;
    const modelRuntime = yield* Effect.tryPromise({
      try: async () => {
        const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false, modelsPath: null });
        registerReviewModels(runtime);
        return runtime;
      },
      catch: (cause) => new AgentExecutionError({ agent: "orchestrator", message: "Unable to initialize Pi model runtime", cause }),
    });

    const review = (manifest: ReviewManifest, configuration: ReviewConfiguration) =>
      Effect.gen(function* () {
        const separator = configuration.model.indexOf("/");
        if (separator < 1 || separator === configuration.model.length - 1) {
          return yield* Effect.fail(new ReviewValidationError({ message: `Invalid model identifier: ${configuration.model}` }));
        }
        const provider = configuration.model.slice(0, separator);
        const modelId = configuration.model.slice(separator + 1);
        if (provider === "cloudflare-ai-gateway" || provider === "cloudflare-workers-ai") {
          for (const name of ["CLOUDFLARE_ACCOUNT_ID", ...(provider === "cloudflare-ai-gateway" ? ["CLOUDFLARE_GATEWAY_ID"] : [])]) {
            if (!process.env[name]) {
              return yield* Effect.fail(new ReviewValidationError({ message: `${name} must be set for the ${provider} provider` }));
            }
          }
        }
        const credentialName = providerEnvironmentNames.get(provider);
        const credential = credentialName ? process.env[credentialName] : undefined;
        if (credentialName && !credential) {
          return yield* Effect.fail(new ReviewValidationError({ message: `${credentialName} must be set for the ${provider} provider` }));
        }
        if (credentialName && credential) {
          yield* Effect.tryPromise({
            try: () => modelRuntime.setRuntimeApiKey(provider, credential),
            catch: (cause) => new AgentExecutionError({ agent: "orchestrator", message: `Unable to configure credentials for ${provider}`, cause }),
          });
          delete process.env[credentialName];
        }
        const configuredModel = modelRuntime.getModel(provider, modelId);
        if (!configuredModel) {
          return yield* Effect.fail(new AgentExecutionError({ agent: "orchestrator", message: `Pi does not know model ${configuration.model}` }));
        }
        const model = { ...configuredModel, maxTokens: Math.min(configuredModel.maxTokens, maxReviewResponseTokens) };

        const runPromise = Runtime.runPromise(yield* Effect.runtime<never>());
        yield* logProgress(manifest, "orchestrator", `Starting review. Model: ${logValue(configuration.model)}.`);
        yield* logProgress(manifest, "orchestrator", "Review still in progress.").pipe(
          Effect.schedule(Schedule.spaced("60 seconds")),
          Effect.forkScoped,
        );
        const required = (["correctness", "security", "code-quality"] as const).filter((id) => configuration.reviewers[id].enabled);
        const specialistResults = yield* Deferred.make<ReadonlyArray<ReviewerResult>>();
        const finalReport = yield* Deferred.make<FinalReview>();
        const delegate = defineTool({
          name: "delegate_reviews",
          label: "Delegate specialist reviews",
          description: `Run required specialists. Every enabled reviewer must run exactly once. Required: ${required.join(", ")}.`,
          parameters: Type.Object({
            tasks: Type.Array(Type.Object({ reviewer: Type.Union([Type.Literal("correctness"), Type.Literal("security"), Type.Literal("code-quality")]), focus: Type.String() }), { minItems: 1, maxItems: 3 }),
          }),
          executionMode: "sequential" as const,
          execute: async (_toolCallId, params, signal) => {
            const unique = new Set(params.tasks.map((item) => item.reviewer));
            const valid = unique.size === params.tasks.length && required.every((id) => unique.has(id)) && params.tasks.every((item) => required.includes(item.reviewer));
            if (!valid) return { content: [{ type: "text", text: `Tasks must contain each required reviewer exactly once: ${required.join(", ")}` }], details: {}, isError: true };
            if (await Effect.runPromise(Deferred.isDone(specialistResults))) return { content: [{ type: "text", text: "Specialists were already run." }], details: {}, isError: true };
            await runPromise(logProgress(manifest, "orchestrator", `Launching subagents: ${params.tasks.map((item) => item.reviewer).join(", ")}. Concurrency: ${configuration.maxConcurrency}.`));
            const results = await runPromise(
              Effect.forEach(
                params.tasks,
                (item) => runSpecialist(item.reviewer, reviewerTask(manifest, item.focus), manifest, modelRuntime, model, configuration.thinking),
                { concurrency: configuration.maxConcurrency },
              ).pipe(Effect.provideService(RepositoryService, repository)),
              signal ? { signal } : undefined,
            );
            await runPromise(Deferred.succeed(specialistResults, results).pipe(
              Effect.zipRight(logProgress(manifest, "orchestrator", "Distilling subagent findings.")),
            ));
            return { content: [{ type: "text", text: JSON.stringify(results) }], details: {} };
          },
        });

        const complete = defineTool({
          name: "complete_review",
          label: "Complete review",
          description: "Submit the deduplicated final review after every required specialist has returned.",
          parameters: Type.Object({
            summary: Type.String({ minLength: 1 }),
            verdict: Type.Union([Type.Literal("approve"), Type.Literal("comment"), Type.Literal("request_changes")]),
            findings: Type.Array(FinalFindingTool),
          }),
          executionMode: "sequential" as const,
          execute: async (_toolCallId, params, signal) => {
            if (!(await Effect.runPromise(Deferred.isDone(specialistResults)))) return { content: [{ type: "text", text: "Run every required specialist before completing the review." }], details: {}, isError: true };
            const reports = await Effect.runPromise(Deferred.await(specialistResults));
            const sourceIds = new Set(reports.flatMap((report) => report.findings.map((finding) => finding.id)));
            if (params.findings.some((finding) => finding.sourceFindingIds.some((id) => !sourceIds.has(id)))) {
              return { content: [{ type: "text", text: "Every sourceFindingId must come from a specialist report." }], details: {}, isError: true };
            }
            const decoded = await Effect.runPromise(Schema.decodeUnknown(FinalReview)({ ...params, completedReviewers: reports.map((item) => item.reviewer) }).pipe(Effect.either), { signal });
            if (decoded._tag === "Left") {
              return { content: [{ type: "text", text: "The final report did not match its contract. Correct it and call complete_review again." }], details: {}, isError: true };
            }
            const accepted = await Effect.runPromise(Deferred.succeed(finalReport, decoded.right));
            return { content: [{ type: "text", text: accepted ? "Final review recorded." : "Final review was already recorded." }], details: {}, isError: !accepted };
          },
        });

        const session = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => createAgentSession({
              cwd: process.cwd(),
              agentDir: "/tmp/code-reviewer",
              modelRuntime,
              model,
              thinkingLevel: configuration.thinking,
              tools: ["delegate_reviews", "complete_review"],
              customTools: [delegate, complete],
              resourceLoader: makeResourceLoader(orchestratorPrompt),
              sessionManager: SessionManager.inMemory(process.cwd()),
              settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2 } }),
            }),
            catch: (cause) => new AgentExecutionError({ agent: "orchestrator", message: "Unable to create Pi orchestrator", cause }),
          }),
          ({ session }) => Effect.sync(() => session.dispose()),
        );

        yield* promptSession(session.session, "orchestrator", `Review pull request #${manifest.prNumber}. Required specialists: ${required.join(", ")}. Delegate them in one call, then deduplicate their findings and complete the review.`);
        if (!(yield* Deferred.isDone(finalReport))) {
          return yield* Effect.fail(new AgentExecutionError({ agent: "orchestrator", message: "Orchestrator finished without calling complete_review" }));
        }
        return yield* Deferred.await(finalReport);
      }).pipe(
        Effect.scoped,
        Effect.timeout("25 minutes"),
        Effect.mapError((cause) => cause instanceof AgentExecutionError || cause instanceof ReviewValidationError ? cause : new AgentExecutionError({ agent: "orchestrator", message: "Review timed out", cause })),
        Effect.tap((report) => logProgress(manifest, "orchestrator", `Done. Retained ${report.findings.length} findings. Verdict: ${report.verdict}.`)),
        Effect.tapErrorCause(() => logProgress(manifest, "orchestrator", "Failed or interrupted. Review did not complete.")),
      );

    return { review } satisfies PiReviewServiceApi;
  }),
);
