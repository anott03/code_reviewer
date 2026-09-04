const secretPatterns: ReadonlyArray<RegExp> = [
  /\b(?:gh[psuor]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*\b/gi,
  /\b(?:api[_-]?key|token|secret|authorization)\s*[:=]\s*[^\s,;]+/gi,
];

export const redactSecrets = (message: string): string => {
  let redacted = message;
  for (const pattern of secretPatterns) redacted = redacted.replace(pattern, "[redacted]");
  return redacted;
};
