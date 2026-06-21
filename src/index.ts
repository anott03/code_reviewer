import * as core from '@actions/core';
import * as fs from 'fs';
import { minimatch } from 'minimatch';
import { Effect, Ref } from 'effect';
import { loadConfig } from './config';
import {
  getChangedFiles,
  fetchFileContent,
  createReview,
  createIssueComment,
  getUnresolvedReviewThreads,
  resolveReviewThread,
  ChangedFile,
  OpenReviewThread,
  ReviewComment,
  parsePatchRightLines,
} from './github';
import { evaluateResolvedThreads, reviewFile } from './ai';
import { toError, tryPromise, trySync } from './runtime';

interface FailureContext {
  owner: string;
  repo: string;
  prNumber: number;
}

function run(): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const failureContext = yield* Ref.make<FailureContext>({ owner: '', repo: '', prNumber: 0 });
    yield* runReview(failureContext).pipe(Effect.catchAll((error) => handleFailure(error, failureContext)));
  });
}

function runReview(failureContext: Ref.Ref<FailureContext>): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const configPath = core.getInput('config') || '.ai-reviewer.yml';
    const config = yield* loadConfig(configPath);

    const cfToken = process.env.CLOUDFLARE_API_TOKEN?.trim() ?? '';
    const githubToken = core.getInput('github-token') || process.env.GITHUB_TOKEN || '';
    core.setSecret(cfToken);
    core.setSecret(githubToken);

    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (!eventPath) {
      return yield* Effect.fail(new Error('GITHUB_EVENT_PATH is not set'));
    }

    const event = yield* trySync(() => JSON.parse(fs.readFileSync(eventPath, 'utf8')));
    const pr = event.pull_request;
    if (!pr || typeof pr.number !== 'number') {
      return yield* Effect.fail(new Error('This action must be triggered by a pull_request event'));
    }

    const repoFull = process.env.GITHUB_REPOSITORY ?? event.repository?.full_name ?? '';
    const [owner, repo] = repoFull.split('/');
    if (!owner || !repo) {
      return yield* Effect.fail(new Error('Unable to determine repository owner/name'));
    }

    const prNumber = pr.number as number;
    yield* Ref.set(failureContext, { owner, repo, prNumber });

    const headSha = pr.head.sha as string;
    const prContext = buildPRContext(pr.title, pr.body);

    core.info(`Reviewing PR #${prNumber} at commit ${headSha}`);

    const styleGuide = yield* fetchStyleGuide(config.style_guide_url);
    const changedFiles = yield* getChangedFiles({ owner, repo, prNumber });
    core.info(`Found ${changedFiles.length} changed file(s)`);

    const existingThreads = yield* getUnresolvedReviewThreads({ owner, repo, prNumber }).pipe(
      Effect.catchAll((error) => {
        core.warning(`Unable to fetch existing review threads; duplicate suppression disabled: ${error.message}`);
        return Effect.succeed<OpenReviewThread[]>([]);
      })
    );
    const existingThreadsByPath = groupThreadsByPath(existingThreads);

    const fileSummaries: string[] = [];
    const comments: ReviewComment[] = [];
    const failures: string[] = [];

    for (const file of changedFiles) {
      if (file.status === 'removed') {
        core.info(`Skipping removed file: ${file.filename}`);
        continue;
      }

      if (shouldIgnore(file.filename, config.ignore)) {
        core.info(`Skipping ignored file: ${file.filename}`);
        continue;
      }

      const content = yield* fetchFileContent(owner, repo, file.filename, headSha);
      if (content === null) {
        continue;
      }

      core.info(`Reviewing ${file.filename} (${content.length} chars)`);
      const existingFileThreads = existingThreadsByPath.get(file.filename) ?? [];
      const review = yield* reviewFile({
        filename: file.filename,
        content,
        styleGuide,
        model: config.model,
        gatewayId: config.gateway_id,
        prContext,
        existingThreads: existingFileThreads,
      }).pipe(
        Effect.map((result) => ({ _tag: 'Success' as const, result })),
        Effect.catchAll((error) => Effect.succeed({ _tag: 'Failure' as const, error }))
      );

      if (review._tag === 'Failure') {
        const message = review.error.message;
        core.warning(`Review failed for ${file.filename}: ${message}`);
        failures.push(`${file.filename}: ${message}`);
        continue;
      }

      const result = review.result;

      const lineCount = content.split('\n').length;
      const rightLines = file.patch ? parsePatchRightLines(file.patch) : new Set<number>();
      const existingThreadLines = new Set(
        existingFileThreads
          .map((thread) => thread.line)
          .filter((line): line is number => typeof line === 'number')
      );
      const validComments = result.comments.filter(
        (comment) => comment.line >= 1 && comment.line <= lineCount && rightLines.has(comment.line)
      );
      const newComments = validComments.filter((comment) => !existingThreadLines.has(comment.line));

      if (validComments.length < result.comments.length) {
        core.warning(
          `Dropped ${result.comments.length - validComments.length} comment(s) with unresolvable line numbers in ${file.filename}`
        );
      }

      if (newComments.length < validComments.length) {
        core.info(`Dropped ${validComments.length - newComments.length} duplicate comment(s) already covered by open thread(s) in ${file.filename}`);
      }

      if (rightLines.size === 0) {
        core.info(`No patch available for ${file.filename}; inline comments will not be posted`);
      }

      const summary = result.summary || (newComments.length > 0 ? 'See inline comments.' : '');
      if (summary && (newComments.length > 0 || existingFileThreads.length === 0)) {
        fileSummaries.push(`### ${file.filename}\n\n${summary}`);
      }

      for (const comment of newComments) {
        comments.push({
          path: file.filename,
          line: comment.line,
          body: comment.body,
        });
      }
    }

    if (failures.length > 0) {
      return yield* Effect.fail(new Error(`AI review failed for one or more files:\n${failures.join('\n')}`));
    }

    const hasFindings = comments.length > 0 || fileSummaries.length > 0;
    const reviewEvent: 'APPROVE' | 'REQUEST_CHANGES' = hasFindings ? 'REQUEST_CHANGES' : 'APPROVE';
    const reviewBody = buildReviewBody(fileSummaries, hasFindings);

    core.info(`Submitting ${reviewEvent} review with ${comments.length} inline comment(s)`);
    yield* createReview({
      owner,
      repo,
      prNumber,
      commitId: headSha,
      event: reviewEvent,
      body: reviewBody,
      comments,
    });

    yield* resolveAddressedThreads({
      owner,
      repo,
      prNumber,
      headSha,
      changedFiles,
      ignorePatterns: config.ignore,
      styleGuide,
      model: config.model,
      gatewayId: config.gateway_id,
      prContext,
      threads: existingThreads,
    }).pipe(
      Effect.catchAll((error) => {
        core.warning(`Unable to resolve addressed review threads: ${error.message}`);
        return Effect.void;
      })
    );
  });
}

function resolveAddressedThreads(params: {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  changedFiles: ChangedFile[];
  ignorePatterns: string[];
  styleGuide: string;
  model: string;
  gatewayId: string;
  prContext: string;
  threads: OpenReviewThread[];
}): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const threads = params.threads;

    if (threads.length === 0) {
      return;
    }

    const changedByPath = new Map(params.changedFiles.map((file) => [file.filename, file]));
    const threadsByPath = groupThreadsByPath(threads);
    let resolvedCount = 0;

    for (const [path, pathThreads] of threadsByPath) {
      if (shouldIgnore(path, params.ignorePatterns)) {
        core.info(`Skipping thread resolution for ignored file: ${path}`);
        continue;
      }

      if (changedByPath.get(path)?.status === 'removed') {
        core.info(`Skipping thread resolution for removed file: ${path}`);
        continue;
      }

      const content = yield* fetchFileContent(params.owner, params.repo, path, params.headSha);
      if (content === null) {
        core.info(`Skipping thread resolution for unavailable file: ${path}`);
        continue;
      }

      const resolution = yield* evaluateResolvedThreads({
        filename: path,
        content,
        styleGuide: params.styleGuide,
        model: params.model,
        gatewayId: params.gatewayId,
        prContext: params.prContext,
        threads: pathThreads,
      });

      const knownIds = new Set(pathThreads.map((thread) => thread.id));
      for (const threadId of resolution.resolved_thread_ids) {
        if (!knownIds.has(threadId)) {
          core.warning(`Ignoring model-selected unknown review thread ID: ${threadId}`);
          continue;
        }

        yield* resolveReviewThread(threadId);
        resolvedCount++;
      }
    }

    core.info(`Resolved ${resolvedCount} addressed AI reviewer thread(s)`);
  });
}

function groupThreadsByPath(threads: OpenReviewThread[]): Map<string, OpenReviewThread[]> {
  const grouped = new Map<string, OpenReviewThread[]>();
  for (const thread of threads) {
    const existing = grouped.get(thread.path) ?? [];
    existing.push(thread);
    grouped.set(thread.path, existing);
  }
  return grouped;
}

function handleFailure(error: Error, failureContext: Ref.Ref<FailureContext>): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const message = error.message;
    core.setFailed(message);
    const { owner, repo, prNumber } = yield* Ref.get(failureContext);

    if (owner && repo && prNumber) {
      yield* createIssueComment({
        owner,
        repo,
        prNumber,
        body: `🤖 AI review failed\n\n${message}`,
      });
    }
  });
}

function shouldIgnore(filename: string, patterns: string[]): boolean {
  return patterns.some((pattern) => minimatch(filename, pattern));
}

function fetchStyleGuide(url: string): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    core.info(`Fetching style guide from ${url}`);
    const res = yield* tryPromise(() => fetch(url));
    if (!res.ok) {
      const text = yield* tryPromise(() => res.text());
      return yield* Effect.fail(new Error(`Failed to fetch style guide: ${res.status} ${text}`));
    }
    return yield* tryPromise(() => res.text());
  });
}

function buildReviewBody(fileSummaries: string[], hasFindings: boolean): string {
  if (!hasFindings) {
    return '🤖 AI reviewer found no issues in the changed files.';
  }
  return ['## 🤖 AI Code Review Findings', '', ...fileSummaries].join('\n').trim();
}

function buildPRContext(title: string | undefined, body: string | undefined): string {
  const parts: string[] = [];
  if (title) parts.push(`PR title: ${title}`);
  if (body) parts.push(`PR description:\n${body}`);
  return parts.join('\n\n');
}

Effect.runPromise(run()).catch((error) => {
  core.setFailed(toError(error).message);
});
