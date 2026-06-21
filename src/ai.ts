import * as core from '@actions/core';
import { Effect } from 'effect';
import type { OpenReviewThread } from './github';
import { tryPromise, trySync } from './runtime';

export interface FileReviewResult {
  summary: string;
  comments: Array<{ line: number; body: string }>;
}

export interface ThreadResolutionResult {
  resolved_thread_ids: string[];
}

interface ReviewFileArgs {
  filename: string;
  content: string;
  styleGuide: string;
  model: string;
  gatewayId: string;
  prContext?: string;
  existingThreads?: OpenReviewThread[];
}

export function reviewFile(args: ReviewFileArgs): Effect.Effect<FileReviewResult, Error> {
  return Effect.gen(function* () {
    const messages = [
      { role: 'system', content: buildSystemMessage(args.styleGuide) },
      { role: 'user', content: buildUserPrompt(args.filename, args.content, args.prContext, args.existingThreads ?? []) },
    ];

    const raw = yield* requestChatCompletion({ model: args.model, gatewayId: args.gatewayId, messages });
    return yield* trySync(() => parseResponse(raw));
  });
}

export function evaluateResolvedThreads(args: ReviewFileArgs & { threads: OpenReviewThread[] }): Effect.Effect<ThreadResolutionResult, Error> {
  return Effect.gen(function* () {
    if (args.threads.length === 0) {
      return { resolved_thread_ids: [] };
    }

    const messages = [
      { role: 'system', content: buildResolutionSystemMessage(args.styleGuide) },
      { role: 'user', content: buildResolutionPrompt(args.filename, args.content, args.threads, args.prContext) },
    ];

    const raw = yield* requestChatCompletion({ model: args.model, gatewayId: args.gatewayId, messages });
    return yield* trySync(() => parseResolutionResponse(raw));
  });
}

function requestChatCompletion(args: {
  model: string;
  gatewayId: string;
  messages: Array<{ role: string; content: string }>;
}): Effect.Effect<string, Error> {
  return Effect.gen(function* () {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
    const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
    if (!accountId || !token) {
      return yield* Effect.fail(new Error('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set'));
    }

    core.debug(`Using Cloudflare account ID: ${accountId}`);

    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
    const max_tokens = () => args.model.toLowerCase().indexOf("gpt-5") != -1 ? { max_completion_tokens: 8192 } : { max_tokens: 8192 };
    const res = yield* tryPromise(() =>
      fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'cf-aig-gateway-id': args.gatewayId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: args.model,
          messages: args.messages,
          ...max_tokens(),
          temperature: 0.2,
        }),
      })
    );

    if (!res.ok) {
      const text = yield* tryPromise(() => res.text());
      let message = `AI Gateway request failed: ${res.status} ${text}`;
      if (res.status === 401) {
        message +=
          ' Hint: verify CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are correct, and that the token is a Cloudflare API Token (not the Global API Key) with the AI Gateway permission.';
      }
      return yield* Effect.fail(new Error(message));
    }

    const data = (yield* tryPromise(() => res.json())) as any;
    return data.choices?.[0]?.message?.content ?? '';
  });
}

function buildSystemMessage(styleGuide: string): string {
  return `You are a code reviewer. Review code against the following style guide
and report real, actionable issues. Avoid trivial nitpicks that are not covered
by the guide. All feedback that you provide must come directly from the style
guide--you should be able to point to a specific section/sentence for every
point that you raise.

**Style guide:**
${styleGuide}`;
}

function buildUserPrompt(
  filename: string,
  content: string,
  prContext?: string,
  existingThreads: OpenReviewThread[] = []
): string {
  const numbered = content
    .split('\n')
    .map((line, index) => `${index + 1}: ${line}`)
    .join('\n');

  const contextBlock = prContext
    ? `Consider the following PR context while reviewing:\n${prContext}\n`
    : '';

  const existingThreadsBlock = existingThreads.length > 0
    ? `Existing unresolved AI reviewer threads for this file. Do not repeat any issue already covered by these threads; only report new, distinct issues:\n${formatThreads(existingThreads)}\n`
    : '';

  return `Review the file "${filename}" below against the style guide. Return only valid JSON with this exact structure (do not wrap it in markdown code fences):

{
  "summary": "Brief markdown summary of findings in this file, or an empty string if none.",
  "comments": [
    { "line": 12, "body": "Specific, constructive markdown comment body." }
  ]
}

Rules:
- Only comment on lines that exist in the current file using the line numbers shown on the left.
- Provide actionable feedback; avoid generic praise.
- Keep comments concise and grounded in the style guide.
- Take the PR context into account so feedback is relevant to the change being attempted.
- Do not report an issue that is already covered by an existing unresolved AI reviewer thread.

${contextBlock}${existingThreadsBlock}File:
${numbered}`;
}

function buildResolutionSystemMessage(styleGuide: string): string {
  return `You are maintaining prior AI code review threads. Decide whether each prior thread's issue is still present in the current code. Resolve a thread when the current file no longer clearly contains the exact issue raised by that thread. Leave a thread unresolved only when you can point to current code that still demonstrates the same issue.

Use the style guide as context for the original review criteria:
${styleGuide}`;
}

function buildResolutionPrompt(
  filename: string,
  content: string,
  threads: OpenReviewThread[],
  prContext?: string
): string {
  const numbered = content
    .split('\n')
    .map((line, index) => `${index + 1}: ${line}`)
    .join('\n');

  const contextBlock = prContext
    ? `Consider the following PR context while evaluating the threads:\n${prContext}\n`
    : '';

  const threadBlock = formatThreads(threads);

  return `Evaluate whether these unresolved review threads for "${filename}" have been addressed by the current file. Return only valid JSON with this exact structure (do not wrap it in markdown code fences):

{
  "resolved_thread_ids": ["thread id that is clearly addressed"]
}

Rules:
- Include a thread ID if the exact issue raised in that thread is fixed, obsolete, or no longer visible anywhere in the current file.
- If a thread is outdated, line numbers may no longer point at current code; search the whole file for the issue before deciding.
- Do not keep a thread open merely because you cannot see the old code. Keep it open only if the same issue is still present in current code.
- If a thread is still valid, partially addressed, or cannot be checked from this file, do not include it.
- Do not resolve a thread merely because the code moved; resolve only when the issue is gone.
- Use only IDs from the provided thread list.

${contextBlock}Unresolved threads:
${threadBlock}

Current file:
${numbered}`;
}

function formatThreads(threads: OpenReviewThread[]): string {
  return threads
    .map((thread, index) => {
      const comments = thread.comments
        .map((comment) => `- ${comment.authorLogin || 'unknown'}: ${comment.body}`)
        .join('\n');
      return `Thread ${index + 1}\nID: ${thread.id}\nPath: ${thread.path}\nCurrent line: ${thread.line ?? 'unknown'}\nOriginal line: ${thread.originalLine ?? 'unknown'}\nOutdated: ${thread.isOutdated ? 'yes' : 'no'}\nComments:\n${comments}`;
    })
    .join('\n\n');
}

function parseResponse(raw: string): FileReviewResult {
  const cleaned = extractJson(raw);
  try {
    const parsed = JSON.parse(cleaned) as Partial<FileReviewResult>;
    return {
      summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
      comments: Array.isArray(parsed.comments)
        ? parsed.comments
            .filter((comment: any) => typeof comment.line === 'number' && typeof comment.body === 'string')
            .map((comment: any) => ({
              line: Math.max(1, Math.floor(comment.line)),
              body: comment.body.trim(),
            }))
            .filter((comment) => comment.body.length > 0)
        : [],
    };
  } catch (err) {
    throw new Error(
      `Unable to parse model response as JSON: ${err instanceof Error ? err.message : String(err)}\nResponse:\n${raw}`
    );
  }
}

function parseResolutionResponse(raw: string): ThreadResolutionResult {
  const cleaned = extractJson(raw);
  try {
    const parsed = JSON.parse(cleaned) as Partial<ThreadResolutionResult>;
    return {
      resolved_thread_ids: Array.isArray(parsed.resolved_thread_ids)
        ? parsed.resolved_thread_ids.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
        : [],
    };
  } catch (err) {
    throw new Error(
      `Unable to parse model thread-resolution response as JSON: ${err instanceof Error ? err.message : String(err)}\nResponse:\n${raw}`
    );
  }
}

function extractJson(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    return fenced[1].trim();
  }
  return trimmed;
}
