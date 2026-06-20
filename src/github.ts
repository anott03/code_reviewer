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

const API_BASE = process.env.GITHUB_API_URL || 'https://api.github.com';
export const MAX_FILE_BYTES = 100_000;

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
        body: comment.body,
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
