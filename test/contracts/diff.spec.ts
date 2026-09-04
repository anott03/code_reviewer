import { describe, expect, it } from "vitest";
import { findingFingerprint, parsePatchRightLines } from "../../packages/contracts/src/diff.js";
import type { Finding } from "../../packages/contracts/src/review.js";

const finding: Finding = {
  id: "quality-1",
  criterion: "code-quality",
  severity: "medium",
  confidence: 0.9,
  title: "Dropped operation",
  body: "Await the operation before returning.",
  path: "src/index.ts",
  startLine: 11,
  endLine: 11,
  evidence: "The promise is discarded.",
  sourceFindingIds: ["quality-1"],
};

describe("diff contracts", () => {
  it("tracks only lines available on the right side", () => {
    const patch = "@@ -8,4 +8,5 @@\n context\n-old\n+new\n+added\n context";
    expect([...parsePatchRightLines(patch)]).toEqual([8, 9, 10, 11]);
  });

  it("creates stable issue fingerprints", () => {
    expect(findingFingerprint(finding)).toBe(findingFingerprint({ ...finding, id: "different", confidence: 0.8 }));
    expect(findingFingerprint({ ...finding, startLine: 12 })).not.toBe(findingFingerprint(finding));
  });
});
