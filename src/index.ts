import * as core from '@actions/core';
import * as fs from 'fs';
import { minimatch } from 'minimatch';
import { loadConfig } from './config';
import { getChangedFiles, fetchFileContent, createReview, ReviewComment, parsePatchRightLines } from './github';
import { reviewFile } from './ai';

async function run(): Promise<void> {
  try {
    const configPath = core.getInput('config') || '.ai-reviewer.yml';
    const config = loadConfig(configPath);

    core.setSecret(process.env.CLOUDFLARE_API_TOKEN ?? '');
    core.setSecret(core.getInput('github-token') || process.env.GITHUB_TOKEN || '');

    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (!eventPath) {
      throw new Error('GITHUB_EVENT_PATH is not set');
    }

    const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
    const pr = event.pull_request;
    if (!pr || typeof pr.number !== 'number') {
      throw new Error('This action must be triggered by a pull_request event');
    }

    const repoFull = process.env.GITHUB_REPOSITORY ?? event.repository?.full_name ?? '';
    const [owner, repo] = repoFull.split('/');
    if (!owner || !repo) {
      throw new Error('Unable to determine repository owner/name');
    }

    const prNumber = pr.number as number;
    const headSha = pr.head.sha as string;

    core.info(`Reviewing PR #${prNumber} at commit ${headSha}`);

    const styleGuide = await fetchStyleGuide(config.style_guide_url);
    const changedFiles = await getChangedFiles({ owner, repo, prNumber });
    core.info(`Found ${changedFiles.length} changed file(s)`);

    const fileSummaries: string[] = [];
    const comments: ReviewComment[] = [];

    for (const file of changedFiles) {
      if (file.status === 'removed') {
        core.info(`Skipping removed file: ${file.filename}`);
        continue;
      }

      if (shouldIgnore(file.filename, config.ignore)) {
        core.info(`Skipping ignored file: ${file.filename}`);
        continue;
      }

      const content = await fetchFileContent(owner, repo, file.filename, headSha);
      if (content === null) {
        continue;
      }

      core.info(`Reviewing ${file.filename} (${content.length} chars)`);
      try {
        const result = await reviewFile({
          filename: file.filename,
          content,
          styleGuide,
          model: config.model,
          gatewayId: config.gateway_id,
        });

        const lineCount = content.split('\n').length;
        const rightLines = file.patch ? parsePatchRightLines(file.patch) : new Set<number>();
        const validComments = result.comments.filter(
          (comment) => comment.line >= 1 && comment.line <= lineCount && rightLines.has(comment.line)
        );

        if (validComments.length < result.comments.length) {
          core.warning(
            `Dropped ${result.comments.length - validComments.length} comment(s) with unresolvable line numbers in ${file.filename}`
          );
        }

        if (rightLines.size === 0) {
          core.info(`No patch available for ${file.filename}; inline comments will not be posted`);
        }

        if (result.summary || validComments.length > 0) {
          const summary = result.summary || (validComments.length > 0 ? 'See inline comments.' : 'No issues.');
          fileSummaries.push(`### ${file.filename}\n\n${summary}`);
        }

        for (const comment of validComments) {
          comments.push({
            path: file.filename,
            line: comment.line,
            body: comment.body,
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        core.warning(`Review failed for ${file.filename}: ${message}`);
      }
    }

    const reviewBody = buildReviewBody(fileSummaries);
    core.info(`Submitting review with ${comments.length} inline comment(s)`);
    await createReview({ owner, repo, prNumber, commitId: headSha, body: reviewBody, comments });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    core.setFailed(message);
  }
}

function shouldIgnore(filename: string, patterns: string[]): boolean {
  return patterns.some((pattern) => minimatch(filename, pattern));
}

async function fetchStyleGuide(url: string): Promise<string> {
  core.info(`Fetching style guide from ${url}`);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch style guide: ${res.status} ${await res.text()}`);
  }
  return res.text();
}

function buildReviewBody(fileSummaries: string[]): string {
  if (fileSummaries.length === 0) {
    return '🤖 AI reviewer found no issues in the changed files.';
  }
  return ['## 🤖 AI Code Review Findings', '', fileSummaries.join('\n\n')].join('\n');
}

run();
