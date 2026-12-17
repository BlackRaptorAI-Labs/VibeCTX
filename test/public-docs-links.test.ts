import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const tracked = (): string[] => execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0").filter(Boolean);
const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const citedPaths = (paths: string[]): string[] => paths.filter((path) =>
  /^(src\/|test\/|docs\/|scripts\/|\.github\/|internal\/|README\.md$|CONTRIBUTING\.md$)/.test(path));

function proseLines(markdown: string): string[] {
  let fence: { marker: string; size: number } | undefined;
  return markdown.split(/\r?\n/).map((line) => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = { marker: marker[1][0], size: marker[1].length };
      else if (marker[1][0] === fence.marker && marker[1].length >= fence.size) fence = undefined;
      return "";
    }
    return fence ? "" : line;
  });
}

function anchorIds(markdown: string): Set<string> {
  const ids = new Set<string>();
  for (const line of proseLines(markdown)) {
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (!heading) continue;
    const slug = heading[1].toLowerCase().replace(/<[^>]*>/g, "")
      .replace(/[`*_~]/g, "").replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim().replace(/\s/g, "-");
    ids.add(slug);
  }
  return ids;
}

describe("public documentation references", () => {
  it("resolves every relative Markdown link outside fenced code to a tracked file", () => {
    const paths = tracked();
    const files = new Set(paths);
    const missing: string[] = [];
    for (const path of paths.filter((name) => name.endsWith(".md"))) {
      for (const [index, line] of proseLines(read(path)).entries()) {
        for (const match of line.matchAll(/\]\(([^)]+)\)/g)) {
          const raw = match[1].trim();
          const destination = raw.startsWith("<") ? raw.slice(1, raw.indexOf(">")) : raw.split(/\s+"/)[0];
          if (/^(?:[a-z][a-z\d+.-]*:|#)/i.test(destination)) continue;
          const target = decodeURIComponent(destination.split("#")[0]);
          const resolved = posix.normalize(posix.join(posix.dirname(path), target));
          if (!files.has(resolved)) missing.push(`${path}:${index + 1} -> ${destination}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("resolves anchors into the two public decision and limitation documents", () => {
    const targets = ["docs/known-limitations.md"];
    const ids = new Map(targets.map((path) => [path, anchorIds(read(path))]));
    const missing: string[] = [];
    for (const path of tracked().filter((name) => name.endsWith(".md"))) {
      for (const [index, line] of proseLines(read(path)).entries()) {
        for (const match of line.matchAll(/\]\(([^)]+)\)/g)) {
          const destination = match[1].trim().replace(/^<|>$/g, "").split(/\s+"/)[0];
          const [file, fragment] = destination.split("#");
          if (!fragment) continue;
          const resolved = posix.normalize(posix.join(posix.dirname(path), file));
          if (ids.has(resolved) && !ids.get(resolved)!.has(decodeURIComponent(fragment))) {
            missing.push(`${path}:${index + 1} -> ${destination}`);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("resolves every two-digit limitation citation to a register row", () => {
    const entries = new Set([...read("docs/known-limitations.md").matchAll(/^\| (B-\d{2}) \|/gm)]
      .map((match) => match[1]));
    const missing = new Set<string>();
    for (const path of citedPaths(tracked())) {
      for (const match of read(path).matchAll(/\bB-\d{2}\b/g)) {
        if (!entries.has(match[0])) missing.add(match[0]);
      }
    }
    expect([...missing].sort()).toEqual([]);
  });
});
