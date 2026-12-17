import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { compileLocalGlob, localGlob } from "../src/local-glob.js";
import { readLocalLibrary } from "../src/local-sources.js";

describe("bounded local glob matching", () => {
  it.each([
    ["**/*.md", "README.md", true],
    ["**/*.md", "nested/deeper/README.md", true],
    ["**/*.md", "nested/README.txt", false],
    ["./docs/*.md", "docs/a.md", true],
    ["docs/*.md", "docs/nested/a.md", false],
    ["docs/**", "docs/nested/a.md", true],
    ["**/a/**/b.md", "a/b.md", true],
    ["**/a/**/b.md", "outer/a/inner/b.md", true],
    ["a?c.md", "abc.md", true],
    ["a?c.md", "a/c.md", false],
    ["a?c.md", "ac.md", false],
    ["*.md", "a/b.md", false],
    ["file[1].(md)", "file[1].(md)", true],
    ["file[1].(md)", "file1.md", false],
    ["", "", true],
    ["*", "", true],
    ["**/", "", true],
    ["**/", "a/b/", true],
    ["**/", "a/b", false],
    ["**", "a\nb", false],
    ["*", "a\nb", true],
  ] as const)("matches %s against %s as %s", (pattern, file, expected) => {
    expect(localGlob(pattern, file)).toBe(expected);
  });

  it("finishes formerly exponential failing patterns within a bounded work budget", () => {
    const budget = { remaining: 100_000 };
    expect(compileLocalGlob("*a".repeat(25) + "b")("a".repeat(200) + ".md", budget)).toBe(false);
    expect(compileLocalGlob("**".repeat(40) + "z")("a".repeat(200) + ".md", budget)).toBe(false);
    expect(budget.remaining).toBeGreaterThan(0);
  });

  it("charges failing matches to the same aggregate budget and refuses exhaustion", () => {
    const match = compileLocalGlob("*.md");
    const budget = { remaining: 40 };
    expect(match("a.md", budget)).toBe(true);
    expect(budget.remaining).toBeLessThan(40);
    expect(() => match("b.md", budget)).toThrow(/work limit/);
    expect(budget.remaining).toBe(0);
  });

  it("rejects overlong patterns and paths before matching", () => {
    expect(() => compileLocalGlob("a".repeat(513))).toThrow(/512/);
    expect(() => localGlob("*", "a".repeat(4097))).toThrow(/4096/);
    expect(localGlob("*".repeat(512), "a".repeat(4096))).toBe(true);
  });

  it("does not accept invalid work budgets", () => {
    for (const remaining of [0, -1, Infinity, NaN]) {
      expect(() => compileLocalGlob("*")("a", { remaining })).toThrow(/work limit/);
    }
  });

  it("indexes a bounded malformed Markdown index without quadratic bracket matching", () => {
    const temporary = mkdtempSync(join(tmpdir(), "vibectx-bracket-index-"));
    try {
      const docs = join(temporary, "docs");
      mkdirSync(docs);
      vi.stubEnv("VIBECTX_CACHE_DIR", join(temporary, "cache"));
      writeFileSync(join(docs, "README.md"), "[".repeat(100_000));
      const start = performance.now();
      const snapshot = readLocalLibrary({ name: "bracket-fixture", type: "local", path: docs, urls: [] });
      expect(snapshot.documents).toHaveLength(1);
      expect(snapshot.listed).toEqual([]);
      expect(performance.now() - start).toBeLessThan(2000);
    } finally {
      vi.unstubAllEnvs();
      rmSync(temporary, { recursive: true, force: true });
    }
  });
});
