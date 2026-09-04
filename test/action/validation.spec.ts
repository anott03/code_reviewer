import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { defaultReviewConfiguration } from "../../packages/contracts/src/config.js";
import { findingFingerprint } from "../../packages/contracts/src/diff.js";
import type { FinalReview, Finding, ReviewManifest } from "../../packages/contracts/src/review.js";
import { finalizeReview } from "../../apps/action/src/validation.js";

const finding: Finding = {
  id: "correctness-1",
  criterion: "correctness",
  severity: "high",
  confidence: 0.95,
  title: "Wrong returned value",
  body: "Return the computed value rather than the original input.",
  path: "src/index.ts",
  startLine: 2,
  endLine: 2,
  evidence: "Line 2 discards the computation.",
  sourceFindingIds: ["correctness-1"],
};

const manifest: ReviewManifest = {
  runId: "run-1",
  owner: "owner",
  repo: "repo",
  repositoryId: 1,
  prNumber: 2,
  title: "Change behavior",
  body: "",
  baseSha: "base",
  headSha: "head",
  changedFiles: [{ path: "src/index.ts", status: "modified", additions: 1, deletions: 1, patch: "@@ -1,2 +1,2 @@\n unchanged\n-old\n+new" }],
  existingThreads: [],
};

const report: FinalReview = {
  summary: "One issue",
  verdict: "comment",
  findings: [finding],
  completedReviewers: ["correctness", "security", "code-quality"],
};

describe("finalizeReview", () => {
  it("derives request_changes from the configured threshold", async () => {
    const result = await Effect.runPromise(finalizeReview(report, manifest, defaultReviewConfiguration));
    expect(result.verdict).toBe("request_changes");
    expect(result.findings).toHaveLength(1);
  });

  it("suppresses findings already represented by an open thread", async () => {
    const withThread = { ...manifest, existingThreads: [{ id: "thread", path: finding.path, line: finding.startLine, originalLine: finding.startLine, body: finding.body, fingerprint: findingFingerprint(finding) }] };
    const result = await Effect.runPromise(finalizeReview(report, withThread, defaultReviewConfiguration));
    expect(result.verdict).toBe("approve");
    expect(result.findings).toEqual([]);
  });

  it("drops comments that cannot be attached to the right side", async () => {
    const result = await Effect.runPromise(finalizeReview({ ...report, findings: [{ ...finding, startLine: 30, endLine: 30 }] }, manifest, defaultReviewConfiguration));
    expect(result.findings).toEqual([]);
  });
});
