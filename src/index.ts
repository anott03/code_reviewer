import * as core from '@actions/core';
import * as fs from 'fs';
import { minimatch } from 'minimatch';
import { loadConfig } from './config';
import {
  getChangedFiles,
  fetchFileContent,
  createReview,
  createIssueComment,
  ReviewComment,
  parsePatchRightLines,
} from './github';
import { reviewFile } from './ai';

async function run(): Promise<void> {
  let owner = '';
  let repo = '';
  let prNumber = 0;

  try {
    const configPath = core.getInput('config') || '.ai-reviewer.yml';
    const config = loadConfig(configPath);

    const cfToken = process.env.CLOUDFLARE_API_TOKEN?.trim() ?? '';
    const githubToken = core.getInput('github-token') || process.env.GITHUB_TOKEN || '';
    core.setSecret(cfToken);
    core.setSecret(githubToken);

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
    [owner, repo] = repoFull.split('/');
    if (!owner || !repo) {
      throw new Error('Unable to determine repository owner/name');
    }

    prNumber = pr.number as number;
    const headSha = pr.head.sha as string;
    const prContext = buildPRContext(pr.title, pr.body);

    core.info(`Reviewing PR #${prNumber} at commit ${headSha}`);

    const styleGuide = await fetchStyleGuide(config.style_guide_url);
    const changedFiles = await getChangedFiles({ owner, repo, prNumber });
    core.info(`Found ${changedFiles.length} changed file(s)`);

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
          prContext,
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
        failures.push(`${file.filename}: ${message}`);
      }
    }

    if (failures.length > 0) {
      throw new Error(`AI review failed for one or more files:\n${failures.join('\n')}`);
    }

    const hasFindings = comments.length > 0 || fileSummaries.length > 0;
    const reviewEvent: 'APPROVE' | 'REQUEST_CHANGES' = hasFindings ? 'REQUEST_CHANGES' : 'APPROVE';
    const reviewBody = buildReviewBody(fileSummaries, hasFindings);

    core.info(`Submitting ${reviewEvent} review with ${comments.length} inline comment(s)`);
    await createReview({
      owner,
      repo,
      prNumber,
      commitId: headSha,
      event: reviewEvent,
      body: reviewBody,
      comments,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    core.setFailed(message);

    if (owner && repo && prNumber) {
      await createIssueComment({
        owner,
        repo,
        prNumber,
        body: `🤖 AI review failed\n\n${message}`,
      });
    }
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

run();
