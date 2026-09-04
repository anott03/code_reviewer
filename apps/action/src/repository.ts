import { Context, Effect, Layer } from "effect";
import { promises as fs } from "node:fs";
import path from "node:path";
import { RepositoryAccessError } from "../../../packages/contracts/src/errors.js";

export interface RepositoryFile {
  readonly path: string;
  readonly content: string;
}

export interface RepositoryServiceApi {
  readonly read: (relativePath: string, startLine?: number, endLine?: number) => Effect.Effect<string, RepositoryAccessError>;
  readonly list: (relativePath?: string) => Effect.Effect<ReadonlyArray<string>, RepositoryAccessError>;
  readonly search: (query: string, relativePath?: string) => Effect.Effect<ReadonlyArray<string>, RepositoryAccessError>;
}

export class RepositoryService extends Context.Tag("action/RepositoryService")<RepositoryService, RepositoryServiceApi>() {}

const blockedSegments = new Set([".git", "node_modules"]);

const repositoryError = (targetPath: string, cause: unknown) =>
  new RepositoryAccessError({
    path: targetPath,
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

const makeSafePath = (root: string, relativePath: string) =>
  Effect.tryPromise({
    try: async () => {
      if (path.isAbsolute(relativePath)) {
        throw new Error("Absolute paths are not allowed");
      }
      const segments = relativePath.split(/[\\/]+/).filter(Boolean);
      if (segments.some((segment) => blockedSegments.has(segment))) {
        throw new Error("The requested path is not available to review agents");
      }
      const candidate = path.resolve(root, relativePath || ".");
      const relative = path.relative(root, candidate);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error("Path escapes the repository root");
      }
      const resolved = await fs.realpath(candidate);
      const resolvedRelative = path.relative(root, resolved);
      if (resolvedRelative.startsWith("..") || path.isAbsolute(resolvedRelative)) {
        throw new Error("Symlink escapes the repository root");
      }
      return resolved;
    },
    catch: (cause) => repositoryError(relativePath, cause),
  });

const walkFiles = (root: string, start: string, limit: number) =>
  Effect.tryPromise({
    try: async () => {
      const files: string[] = [];
      const pending = [start];
      while (pending.length > 0 && files.length < limit) {
        const current = pending.pop();
        if (!current) continue;
        const entries = await fs.readdir(current, { withFileTypes: true });
        for (const entry of entries) {
          if (blockedSegments.has(entry.name)) continue;
          const absolute = path.join(current, entry.name);
          if (entry.isDirectory()) pending.push(absolute);
          if (entry.isFile()) files.push(path.relative(root, absolute));
          if (files.length >= limit) break;
        }
      }
      return files.sort();
    },
    catch: (cause) => repositoryError(path.relative(root, start), cause),
  });

export const RepositoryLive = (workspace: string, maxFileBytes: number): Layer.Layer<RepositoryService, RepositoryAccessError> =>
  Layer.effect(
    RepositoryService,
    Effect.gen(function* () {
      const root = yield* Effect.tryPromise({
        try: () => fs.realpath(workspace),
        catch: (cause) => repositoryError(workspace, cause),
      });

      const read = (relativePath: string, startLine = 1, endLine = Number.MAX_SAFE_INTEGER) =>
        Effect.gen(function* () {
          const target = yield* makeSafePath(root, relativePath);
          const stat = yield* Effect.tryPromise({
            try: () => fs.stat(target),
            catch: (cause) => repositoryError(relativePath, cause),
          });
          if (!stat.isFile()) {
            return yield* Effect.fail(repositoryError(relativePath, new Error("Path is not a file")));
          }
          if (stat.size > maxFileBytes) {
            return yield* Effect.fail(repositoryError(relativePath, new Error(`File exceeds ${maxFileBytes} bytes`)));
          }
          const content = yield* Effect.tryPromise({
            try: () => fs.readFile(target, "utf8"),
            catch: (cause) => repositoryError(relativePath, cause),
          });
          if (content.includes("\u0000")) {
            return yield* Effect.fail(repositoryError(relativePath, new Error("Binary files are not available")));
          }
          return content.split("\n").slice(Math.max(0, startLine - 1), Math.max(startLine, endLine)).map((line, index) => `${startLine + index}: ${line}`).join("\n");
        });

      const list = (relativePath = ".") =>
        Effect.gen(function* () {
          const target = yield* makeSafePath(root, relativePath);
          return yield* walkFiles(root, target, 500);
        });

      const search = (query: string, relativePath = ".") =>
        Effect.gen(function* () {
          if (query.length === 0 || query.length > 200) {
            return yield* Effect.fail(repositoryError(relativePath, new Error("Search query must contain 1 to 200 characters")));
          }
          const target = yield* makeSafePath(root, relativePath);
          const files = yield* walkFiles(root, target, 500);
          const matches: string[] = [];
          for (const file of files) {
            if (matches.length >= 100) break;
            const absolute = path.join(root, file);
            const stat = yield* Effect.tryPromise({
              try: () => fs.stat(absolute),
              catch: (cause) => repositoryError(file, cause),
            });
            if (stat.size > maxFileBytes) continue;
            const content = yield* Effect.tryPromise({
              try: () => fs.readFile(absolute, "utf8"),
              catch: (cause) => repositoryError(file, cause),
            });
            if (content.includes("\u0000")) continue;
            const lines = content.split("\n");
            for (let index = 0; index < lines.length && matches.length < 100; index++) {
              if (lines[index]?.includes(query)) matches.push(`${file}:${index + 1}:${lines[index]?.trim() ?? ""}`);
            }
          }
          return matches;
        });

      return { read, list, search } satisfies RepositoryServiceApi;
    }),
  );
