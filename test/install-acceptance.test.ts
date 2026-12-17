import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
  engines: { node: string };
  bin: { vibectx: string };
};

function jsonBlock(heading: string): Record<string, unknown> {
  const section = readme.split(`### ${heading}\n`)[1]?.split(/\n### |\n## /)[0];
  expect(section, `${heading} section exists`).toBeDefined();
  const block = section!.match(/```json\n([\s\S]*?)\n```/);
  expect(block, `${heading} has a copyable JSON block`).not.toBeNull();
  return JSON.parse(block![1]) as Record<string, unknown>;
}

describe("portable source install and MCP-host documentation", () => {
  it("shows a near-one-command source install for the declared supported Node range", () => {
    const install = readme.split("## Install\n")[1]?.split("\n## Quickstart")[0];
    expect(install).toBeDefined();
    expect(pkg.engines.node).toBe("^20.19.0 || ^22.12.0 || >=24.0.0");
    expect(install).toContain(`\`${pkg.engines.node}\``);
    expect(install).toContain("git clone https://github.com/BlackRaptorAI-Labs/VibeCTX.git && cd VibeCTX && npm ci && npm run build");
    expect(pkg.bin.vibectx).toBe("dist/index.js");
    expect(install).not.toMatch(/npm (?:install|i) @blackraptorai\/vibectx|npx @blackraptorai\/vibectx/);
    // Decision 23: the npm route is a global install of the published package.
    expect(install).toContain("```bash\nnpm install -g @blackraptorai/vibectx\n```");
  });

  it("gives one generic MCP client entry, npm and offline npx forms, and removal for the same built stdio server", () => {
    const entry = jsonBlock("Add VibeCTX to your MCP client");
    expect(entry).toEqual({
      mcpServers: { vibectx: { command: "node", args: ["/absolute/path/to/VibeCTX/dist/index.js"] } },
    });
    expect(readme).toContain("Installed from npm, use `\"command\": \"vibectx\"` with `\"args\": []` instead.");
    expect(readme).toContain(`\`"args": ["--offline", "@blackraptorai/vibectx@${pkg.version}"]\``);
    expect(readme).toContain("To remove VibeCTX from a client, delete the `vibectx` entry from the same settings file");
  });

  it("gives Claude Code copyable add, npm, offline npx and remove commands pinned to the current version", () => {
    const commands = readme.split("### Claude Code\n")[1]?.split(/\n### |\n## /)[0];
    expect(commands, "Claude Code section exists").toBeDefined();
    for (const command of [
      "claude mcp add vibectx -- node /absolute/path/to/VibeCTX/dist/index.js",
      "claude mcp add vibectx -- vibectx",
      `claude mcp add vibectx -- npx --offline @blackraptorai/vibectx@${pkg.version}`,
      "claude mcp remove vibectx",
    ]) expect(commands).toContain(`\n${command}\n`);
  });

  it("gives Cursor a copyable entry, npm and offline npx forms, and removal pinned to the current version", () => {
    expect(jsonBlock("Cursor")).toEqual({
      mcpServers: { vibectx: { command: "node", args: ["/absolute/path/to/VibeCTX/dist/index.js"] } },
    });
    const cursor = readme.split("### Cursor\n")[1]?.split(/\n### |\n## /)[0];
    expect(cursor).toContain(".cursor/mcp.json");
    expect(cursor).toContain("use `\"command\": \"vibectx\"` with `\"args\": []` instead");
    expect(cursor).toContain(`\`"args": ["--offline", "@blackraptorai/vibectx@${pkg.version}"]\``);
    expect(cursor).toContain("delete the `vibectx` entry from that `.cursor/mcp.json`");
  });

  it("gives a generic MCP stdio command/args pair without claiming host-specific config shape", () => {
    const generic = jsonBlock("Any MCP-speaking host");
    expect(generic).toEqual({ command: "node", args: ["/absolute/path/to/VibeCTX/dist/index.js"] });
    expect(readme).toContain("host-specific MCP settings");
    const quickstart = readme.split("## Quickstart\n")[1]?.split("\n## Tools")[0];
    expect(quickstart).toContain("The current documentation-source coverage is npm and PyPI packages, regardless of the\nproject language or MCP host.");
    expect(quickstart).not.toMatch(/\bRubyGems\b/i);
    expect(quickstart).toContain("are possible future expansion, not claimed for this release.");
  });
});
