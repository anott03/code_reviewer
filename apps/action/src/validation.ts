import { Effect } from "effect";
import { minimatch } from "minimatch";
import { findingFingerprint, parsePatchRightLines } from "../../../packages/contracts/src/diff.js";
import { ReviewValidationError } from "../../../packages/contracts/src/errors.js";
import type { ReviewConfiguration } from "../../../packages/contracts/src/config.js";
import type { FinalReview, Finding, ReviewManifest } from "../../../packages/contracts/src/review.js";

const severityRank = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
} satisfies Readonly<Record<Finding["severity"], number>>;

export const finalizeReview = (
  report: FinalReview,
  manifest: ReviewManifest,
  configuration: ReviewConfiguration,
): Effect.Effect<FinalReview, ReviewValidationError> =>
  Effect.gen(function* () {
    const files = new Map(manifest.changedFiles.map((file) => [file.path, file]));
    const existingFingerprints = new Set(
      manifest.existingThreads.flatMap((thread) => thread.fingerprint ? [thread.fingerprint] : []),
    );
    const seen = new Set<string>();
    const perFile = new Map<string, number>();
    const findings: Finding[] = [];

    for (const finding of report.findings) {
      const file = files.get(finding.path);
      if (!file || file.status === "removed" || configuration.ignore.some((pattern) => minimatch(finding.path, pattern))) continue;
      if (finding.endLine < finding.startLine) continue;
      const rightLines = file.patch ? parsePatchRightLines(file.patch) : new Set<number>();
      if (!rightLines.has(finding.startLine)) continue;
      const fingerprint = findingFingerprint(finding);
      if (seen.has(fingerprint) || existingFingerprints.has(fingerprint)) continue;
      const count = perFile.get(finding.path) ?? 0;
      if (count >= configuration.maxFindingsPerFile || findings.length >= configuration.maxFindings) continue;
      seen.add(fingerprint);
      perFile.set(finding.path, count + 1);
      findings.push(finding);
    }

    const completed = new Set(report.completedReviewers);
    const required = (["correctness", "security", "code-quality"] as const).filter((id) => configuration.reviewers[id].enabled);
    if (required.some((id) => !completed.has(id))) {
      return yield* Effect.fail(new ReviewValidationError({ message: "The final report is missing a required specialist" }));
    }

    const threshold = severityRank[configuration.failOn];
    const verdict = findings.some((finding) => severityRank[finding.severity] >= threshold)
      ? "request_changes"
      : findings.length > 0
        ? "comment"
        : "approve";

    return { ...report, verdict, findings };
  });
