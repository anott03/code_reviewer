import * as core from '@actions/core';
import { Effect } from 'effect';
import { tryPromise } from './runtime';

export interface ChangedFile {
  filename: string;
  status: string;
  previous_filename?: string;
  patch?: string;
}

export interface ReviewComment {
  path: string;
  line: number;
  body: string;
}

export interface ReviewThreadComment {
  authorLogin: string;
  body: string;
}

export interface OpenReviewThread {
  id: string;
  path: string;
  line: number | null;
  originalLine: number | null;
  isOutdated: boolean;
  comments: ReviewThreadComment[];
}

const API_BASE = process.env.GITHUB_API_URL || 'https://api.github.com';
const GRAPHQL_URL = getGraphqlUrl();
export const REVIEW_COMMENT_MARKER = '<!-- ai-code-reviewer -->';
export const MAX_FILE_BYTES = 100_000;

function getGraphqlUrl(): string {
  if (process.env.GITHUB_GRAPHQL_URL) {
    return process.env.GITHUB_GRAPHQL_URL;
  }

  if (API_BASE === 'https://api.github.com') {
    return 'https://api.github.com/graphql';
  }

  if (API_BASE.endsWith('/api/v3')) {
    return `${API_BASE.slice(0, -'/api/v3'.length)}/api/graphql`;
  }

  return `${API_BASE.replace(/\/$/, '')}/graphql`;
}

function getToken(): string {
  return core.getInput('github-token') || process.env.GITHUB_TOKEN || '';
}

function authHeaders(): Record<string, string> {
  const token = getToken();
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function withReviewMarker(body: string): string {
  return body.includes(REVIEW_COMMENT_MARKER) ? body : `${body}\n\n${REVIEW_COMMENT_MARKER}`;
}

export function stripReviewMarker(body: string): string {
  return body.replace(REVIEW_COMMENT_MARKER, '').trim();
}

function graphqlRequest<T>(query: string, variables: Record<string, unknown>): Effect.Effect<T, Error> {
  return Effect.gen(function* () {
    const res = yield* tryPromise(() =>
      fetch(GRAPHQL_URL, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      })
    );

    if (!res.ok) {
      const text = yield* tryPromise(() => res.text());
      return yield* Effect.fail(new Error(`GitHub GraphQL error (${res.status}): ${text}`));
    }

    const payload = (yield* tryPromise(() => res.json())) as any;
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const message = payload.errors.map((error: any) => error.message ?? String(error)).join('; ');
      return yield* Effect.fail(new Error(`GitHub GraphQL error: ${message}`));
    }

    return payload.data as T;
  });
}

export function getChangedFiles(params: { owner: string; repo: string; prNumber: number }): Effect.Effect<ChangedFile[], Error> {
  return Effect.gen(function* () {
    const files: ChangedFile[] = [];
    const perPage = 100;
    const token = getToken();

    core.info(`Fetching changed files for ${params.owner}/${params.repo} PR #${params.prNumber}`);

    for (let page = 1; ; page++) {
      const url = `${API_BASE}/repos/${params.owner}/${params.repo}/pulls/${params.prNumber}/files?per_page=${perPage}&page=${page}`;
      const res = yield* tryPromise(() => fetch(url, { headers: authHeaders() }));
      if (!res.ok) {
        let details = yield* tryPromise(() => res.text());
        if (res.status === 404) {
          details += token
            ? ' Hint: ensure the workflow has `permissions: pull-requests: write` (or `pull-requests: read`).'
            : ' Hint: no GitHub token was found. Pass `github-token: ${{ secrets.GITHUB_TOKEN }}` or set the GITHUB_TOKEN env variable.';
        }
        return yield* Effect.fail(new Error(`GitHub API error (${res.status}) fetching changed files: ${details}`));
      }

      const pageFiles = (yield* tryPromise(() => res.json())) as ChangedFile[];
      files.push(...pageFiles);

      if (pageFiles.length < perPage) {
        break;
      }
    }

    return files;
  });
}

export function fetchFileContent(
  owner: string,
  repo: string,
  path: string,
  ref: string
): Effect.Effect<string | null, Error> {
  return Effect.gen(function* () {
    const url = `${API_BASE}/repos/${owner}/${repo}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`;
    const res = yield* tryPromise(() => fetch(url, { headers: authHeaders() }));
    if (!res.ok) {
      core.warning(`Unable to fetch metadata for ${path}: ${res.status}`);
      return null;
    }

    const meta = (yield* tryPromise(() => res.json())) as any;
    if (meta.type !== 'file' || !meta.download_url) {
      return null;
    }

    const size = typeof meta.size === 'number' ? meta.size : 0;
    if (size > MAX_FILE_BYTES) {
      core.info(`Skipping ${path}: file size ${size} bytes exceeds limit`);
      return null;
    }

    const token = getToken();
    const contentRes = yield* tryPromise(() =>
      fetch(meta.download_url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
    );
    if (!contentRes.ok) {
      core.warning(`Unable to download ${path}: ${contentRes.status}`);
      return null;
    }

    const text = yield* tryPromise(() => contentRes.text());
    if (isBinary(text)) {
      core.info(`Skipping ${path}: detected as binary`);
      return null;
    }

    return text;
  });
}

function isBinary(text: string): boolean {
  const sampleSize = Math.min(text.length, 8000);
  for (let i = 0; i < sampleSize; i++) {
    if (text.charCodeAt(i) === 0) {
      return true;
    }
  }
  return false;
}

export function parsePatchRightLines(patch: string): Set<number> {
  const lines = new Set<number>();
  const hunkHeaderRegex = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
  let rightLine = 0;
  let inHunk = false;

  for (const rawLine of patch.split('\n')) {
    const headerMatch = rawLine.match(hunkHeaderRegex);
    if (headerMatch) {
      rightLine = parseInt(headerMatch[1], 10);
      inHunk = true;
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (rawLine.startsWith('\\')) {
      // "\ No newline at end of file" marker — no line number change
      continue;
    }

    if (rawLine.startsWith('+')) {
      lines.add(rightLine);
      rightLine++;
    } else if (rawLine.startsWith('-')) {
      // Removed line — advances left side only
    } else {
      // Context line (or empty diff line) — present on both sides
      lines.add(rightLine);
      rightLine++;
    }
  }

  return lines;
}

export function createReview(params: {
  owner: string;
  repo: string;
  prNumber: number;
  commitId: string;
  event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
  body: string;
  comments: ReviewComment[];
}): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const url = `${API_BASE}/repos/${params.owner}/${params.repo}/pulls/${params.prNumber}/reviews`;
    const payload: any = {
      commit_id: params.commitId,
      event: params.event,
      body: params.body,
    };

    // Inline comments are only meaningful for non-approval reviews. GitHub rejects
    // comments on APPROVE reviews, so omit them when approving.
    if (params.event !== 'APPROVE') {
      payload.comments = params.comments.map((comment) => ({
        path: comment.path,
        line: comment.line,
        side: 'RIGHT',
        body: withReviewMarker(comment.body),
      }));
    }

    const res = yield* tryPromise(() =>
      fetch(url, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    );

    if (!res.ok) {
      const text = yield* tryPromise(() => res.text());
      return yield* Effect.fail(new Error(`Failed to create PR review: ${res.status} ${text}`));
    }
  });
}

export function getUnresolvedReviewThreads(params: {
  owner: string;
  repo: string;
  prNumber: number;
}): Effect.Effect<OpenReviewThread[], Error> {
  return Effect.gen(function* () {
    const query = `
      query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
        viewer { login }
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            reviewThreads(first: 100, after: $cursor) {
              nodes {
                id
                isResolved
                isOutdated
                path
                line
                originalLine
                comments(first: 20) {
                  nodes {
                    author { login }
                    body
                  }
                }
              }
              pageInfo {
                hasNextPage
                endCursor
              }
            }
          }
        }
      }
    `;

    const threads: OpenReviewThread[] = [];
    let cursor: string | null = null;
    let viewerLogin = '';

    for (;;) {
      const data: any = yield* graphqlRequest(query, {
        owner: params.owner,
        repo: params.repo,
        number: params.prNumber,
        cursor,
      });

      viewerLogin = data.viewer?.login ?? viewerLogin;
      const reviewThreads = data.repository?.pullRequest?.reviewThreads;
      const nodes = Array.isArray(reviewThreads?.nodes) ? reviewThreads.nodes : [];

      for (const node of nodes) {
        if (!node || node.isResolved || typeof node.id !== 'string' || typeof node.path !== 'string') {
          continue;
        }

        const commentNodes = Array.isArray(node.comments?.nodes) ? node.comments.nodes : [];
        const comments = commentNodes.length > 0
          ? commentNodes
              .filter((comment: any) => typeof comment?.body === 'string')
              .map((comment: any) => ({
                authorLogin: typeof comment.author?.login === 'string' ? comment.author.login : '',
                body: stripReviewMarker(comment.body),
              }))
          : [];

        const firstComment = comments[0];
        const firstRawBody = typeof commentNodes[0]?.body === 'string' ? commentNodes[0].body : '';
        const isActionThread =
          Boolean(firstComment) &&
          (firstRawBody.includes(REVIEW_COMMENT_MARKER) || firstComment.authorLogin === viewerLogin);

        if (!isActionThread) {
          continue;
        }

        threads.push({
          id: node.id,
          path: node.path,
          line: typeof node.line === 'number' ? node.line : null,
          originalLine: typeof node.originalLine === 'number' ? node.originalLine : null,
          isOutdated: node.isOutdated === true,
          comments,
        });
      }

      if (!reviewThreads?.pageInfo?.hasNextPage) {
        break;
      }

      cursor = reviewThreads.pageInfo.endCursor ?? null;
    }

    core.info(`Found ${threads.length} unresolved AI reviewer thread(s)`);
    return threads;
  });
}

export function resolveReviewThread(threadId: string): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const mutation = `
      mutation($threadId: ID!) {
        resolveReviewThread(input: { threadId: $threadId }) {
          thread { id isResolved }
        }
      }
    `;

    const data: any = yield* graphqlRequest(mutation, { threadId });
    const isResolved = data.resolveReviewThread?.thread?.isResolved === true;
    if (!isResolved) {
      return yield* Effect.fail(new Error(`GitHub did not mark review thread as resolved: ${threadId}`));
    }
  });
}

export function createIssueComment(params: {
  owner: string;
  repo: string;
  prNumber: number;
  body: string;
}): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const url = `${API_BASE}/repos/${params.owner}/${params.repo}/issues/${params.prNumber}/comments`;
    const res = yield* tryPromise(() =>
      fetch(url, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: params.body }),
      })
    );

    if (!res.ok) {
      core.warning(`Failed to post failure comment: ${res.status} ${yield* tryPromise(() => res.text())}`);
    }
  });
}
