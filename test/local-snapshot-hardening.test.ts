import { afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLocalLibrary, LOCAL_CACHE_MAX_BYTES } from "../src/local-sources.js";
import type { LibraryEntry } from "../src/registry.js";
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, opendirSync: vi.fn(actual.opendirSync) };
});
const roots: string[] = [];
const originalCache = process.env.VIBECTX_CACHE_DIR;
function fixture(): { root: string; entry: LibraryEntry } {
  const root = fs.mkdtempSync(join(tmpdir(), "vibectx-snapshot-")); roots.push(root);
  fs.mkdirSync(join(root, "docs")); fs.mkdirSync(join(root, "cache"), { mode: 0o700 });
  process.env.VIBECTX_CACHE_DIR = join(root, "cache");
  return { root, entry: { name: "fixture", type: "local", path: join(root, "docs"), urls: [] } };
}
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); if (originalCache === undefined) delete process.env.VIBECTX_CACHE_DIR; else process.env.VIBECTX_CACHE_DIR = originalCache; });
it.each([".private", "secrets", "keys"])("refuses %s ancestors above an otherwise public root", (name) => {
  const { root, entry } = fixture(); fs.mkdirSync(join(root, name, "docs"), { recursive: true });
  expect(() => readLocalLibrary({ ...entry, path: join(root, name, "docs") })).toThrow(/ancestor/);
});
it("refuses a symlink in the root's ancestor chain", () => {
  const { root, entry } = fixture(); fs.symlinkSync(join(root, "docs"), join(root, "alias"), "dir"); fs.mkdirSync(join(root, "docs", "nested"));
  expect(() => readLocalLibrary({ ...entry, path: join(root, "alias", "nested") })).toThrow(/symlink/);
});
it("refuses an earlier file changed during the scan of a later directory", () => {
  const { entry } = fixture(); fs.writeFileSync(join(entry.path!, "a.md"), "# Earlier\noriginal"); fs.mkdirSync(join(entry.path!, "z"));
  const original = vi.mocked(fs.opendirSync).getMockImplementation()!;
  vi.spyOn(fs, "opendirSync").mockImplementation(((path: fs.PathLike, options: unknown) => {
    if (String(path) === join(entry.path!, "z")) fs.writeFileSync(join(entry.path!, "a.md"), "# Earlier\nmodified");
    return original(path, options as never);
  }) as typeof fs.opendirSync);
  expect(() => readLocalLibrary(entry)).toThrow(/changed/);
});
it.each(["modify", "add", "delete"])("validates %s after snapshot rendering starts", (operation) => {
  const { entry } = fixture(); const file = join(entry.path!, "a.md"); fs.writeFileSync(file, "# Live\noriginal"); const snapshot = readLocalLibrary(entry);
  if (operation === "modify") { const stat = fs.statSync(file); fs.writeFileSync(file, "# Live\nreplaced"); fs.utimesSync(file, stat.atime, stat.mtime); }
  if (operation === "add") fs.writeFileSync(join(entry.path!, "new.md"), "# New");
  if (operation === "delete") fs.unlinkSync(file);
  expect(() => snapshot.validate()).toThrow();
});
it("parses heading and reference index links in source order and ignores examples", () => {
  const { entry } = fixture();
  fs.writeFileSync(join(entry.path!, "README.md"), '# [First](first.md)\n\n[Second][ref]\n\n```md\n[Example](example.md)\n```\n\n`[Inline](inline.md)`\n\n[ref]: second.md\n');
  for (const name of ["first", "second", "example", "inline"]) fs.writeFileSync(join(entry.path!, name + ".md"), "# " + name);
  expect(readLocalLibrary(entry).listed.map((doc) => doc.file.split("/").pop())).toEqual(["first.md", "second.md"]);
});
it("refuses heading-dense sources before creating an amplified index", () => {
  const { entry } = fixture(); fs.writeFileSync(join(entry.path!, "dense.md"), "# h\n".repeat(100_001));
  expect(() => readLocalLibrary(entry)).toThrow(/line limit/);
});
it("refuses excessive sections independently of the line limit", () => {
  const { entry } = fixture(); fs.writeFileSync(join(entry.path!, "dense.md"), "# h\n".repeat(10_001));
  expect(() => readLocalLibrary(entry)).toThrow(/section limit/);
});
it("limits the Markdown index parser input and keeps derived cache compact", () => {
  const { root, entry } = fixture(); fs.writeFileSync(join(entry.path!, "README.md"), "x".repeat(256 * 1024 + 1));
  expect(() => readLocalLibrary(entry)).toThrow(/index exceeds/);
  fs.writeFileSync(join(entry.path!, "README.md"), "# h\n".repeat(1000)); readLocalLibrary(entry);
  const caches = fs.readdirSync(join(root, "cache")).filter((name) => name.startsWith("local-"));
  expect(caches).toHaveLength(1);
  const file = join(root, "cache", caches[0]!); expect(fs.statSync(file).size).toBeLessThan(LOCAL_CACHE_MAX_BYTES);
  expect(fs.statSync(file).size).toBeLessThan(100_000);
});

it("does not count an empty file against an exactly full section budget", () => {
  const { entry } = fixture(); fs.writeFileSync(join(entry.path!, "a.md"), "# h\n".repeat(10_000));
  fs.writeFileSync(join(entry.path!, "z.md"), "");
  expect(readLocalLibrary(entry).sections).toHaveLength(10_000);
});
