import * as core from '@actions/core';
import { Effect } from 'effect';
import { tryPromise, trySync } from './runtime';

export interface FileReviewResult {
  summary: string;
  comments: Array<{ line: number; body: string }>;
}

interface ReviewFileArgs {
  filename: string;
  content: string;
  styleGuide: string;
  model: string;
  gatewayId: string;
  prContext?: string;
}

export function reviewFile(args: ReviewFileArgs): Effect.Effect<FileReviewResult, Error> {
  return Effect.gen(function* () {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
    const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
    if (!accountId || !token) {
      return yield* Effect.fail(new Error('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set'));
    }

    core.debug(`Using Cloudflare account ID: ${accountId}`);

    const messages = [
      { role: 'system', content: buildSystemMessage(args.styleGuide) },
      { role: 'user', content: buildUserPrompt(args.filename, args.content, args.prContext) },
    ];

    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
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
          messages,
          max_tokens: 8192,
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
    const raw = data.choices?.[0]?.message?.content ?? '';
    return yield* trySync(() => parseResponse(raw));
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

function buildUserPrompt(filename: string, content: string, prContext?: string): string {
  const numbered = content
    .split('\n')
    .map((line, index) => `${index + 1}: ${line}`)
    .join('\n');

  const contextBlock = prContext
    ? `Consider the following PR context while reviewing:\n${prContext}\n`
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

${contextBlock}File:
${numbered}`;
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
        : [],
    };
  } catch (err) {
    throw new Error(
      `Unable to parse model response as JSON: ${err instanceof Error ? err.message : String(err)}\nResponse:\n${raw}`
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
