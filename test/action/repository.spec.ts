import { Effect } from "effect";
import { mkdtemp, mkdir, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RepositoryLive, RepositoryService } from "../../apps/action/src/repository.js";

const directories: string[] = [];

const makeRepository = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "effect-reviewer-test-"));
  directories.push(directory);
  await mkdir(path.join(directory, "src"));
  await writeFile(path.join(directory, "src", "index.ts"), "first\nsecond\nthird\n");
  return directory;
};

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("RepositoryService", () => {
  it("reads numbered lines and performs literal searches", async () => {
    const directory = await makeRepository();
    const program = Effect.gen(function* () {
      const repository = yield* RepositoryService;
      return {
        content: yield* repository.read("src/index.ts", 2, 3),
        matches: yield* repository.search("second"),
      };
    }).pipe(Effect.provide(RepositoryLive(directory, 10_000)));
    const result = await Effect.runPromise(program);
    expect(result.content).toBe("2: second\n3: third");
    expect(result.matches).toEqual(["src/index.ts:2:second"]);
  });

  it("rejects symlinks that escape the repository", async () => {
    const directory = await makeRepository();
    await symlink("/etc/passwd", path.join(directory, "outside"));
    const program = Effect.gen(function* () {
      const repository = yield* RepositoryService;
      return yield* Effect.exit(repository.read("outside"));
    }).pipe(Effect.provide(RepositoryLive(directory, 10_000)));
    const exit = await Effect.runPromise(program);
    expect(exit._tag).toBe("Failure");
  });
});
