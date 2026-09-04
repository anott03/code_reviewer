import { createHash } from "node:crypto";
import type { Finding } from "./review.js";

export const parsePatchRightLines = (patch: string): ReadonlySet<number> => {
  const lines = new Set<number>();
  let rightLine = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (match?.[1]) {
      rightLine = Number.parseInt(match[1], 10);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith("\\")) continue;
    if (line.startsWith("-")) continue;
    lines.add(rightLine);
    rightLine += 1;
  }
  return lines;
};

const normalize = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export const findingFingerprint = (finding: Finding): string =>
  createHash("sha256")
    .update([finding.path, String(finding.startLine), normalize(finding.title), normalize(finding.body)].join("\u0000"))
    .digest("hex")
    .slice(0, 24);
