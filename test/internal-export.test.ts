import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// The internal/ folder holds private development records. It must never reach the public
// repository (built from `git archive` of the release commit) or the npm package.
const root = fileURLToPath(new URL("..", import.meta.url));

// Listed once while the file loads, outside the timed tests, as test/npm-package.test.ts does.
// A tar reader may exit after its end marker before a piped writer finishes, causing
// intermittent EPIPE on macOS. A real archive file checks the same contents without that race.
const archived = (() => {
  const dir = mkdtempSync(join(tmpdir(), "vibectx-export-"));
  try {
    const archive = join(dir, "source.tar");
    execFileSync("git", ["archive", "--format=tar", `--output=${archive}`, "HEAD"], { cwd: root });
    return execFileSync("tar", ["-tf", archive], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").filter(Boolean);
  } finally { rmSync(dir, { recursive: true, force: true }); }
})();
const packed = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], {
  cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"],
})) as { files: { path: string }[] }[];

it("git archive of HEAD contains no internal/ path", () => {
  expect(archived).toContain("package.json");
  expect(archived).toContain("README.md");
  expect(archived.filter((path) => path === "internal" || path.startsWith("internal/"))).toEqual([]);
});

it("the npm package file list contains no internal/ path", () => {
  const paths = packed.flatMap((entry) => entry.files.map((file) => file.path));
  expect(paths).toContain("package.json");
  expect(paths.filter((path) => path === "internal" || path.startsWith("internal/"))).toEqual([]);
});
