import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isolatedLinuxDevices } from "./helpers/network-isolation.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const python = process.platform === "darwin" && existsSync("/opt/homebrew/bin/python3") ? "/opt/homebrew/bin/python3" : "/usr/bin/python3";
const canRun = process.platform !== "win32" && existsSync(python);

describe.skipIf(!canRun)("Home runner installer without privileged execution", () => {
  it("matches the suite's route-aware dormant-device decisions", () => {
    const dev = "Inter-| Receive\n face | bytes\n lo: 0\n tunl0: 0\n";
    const v4 = "Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT\n";
    const v6 = "0 0 0 0 0 0 0 0 0 lo\n";
    for (const fixture of [
      [dev, v4, v6],
      [dev + " eth0: 0\n", v4, v6],
      [dev, v4 + "tunl0 00000000\n", v6],
      [dev, v4, v6.replace("lo", "tunl0")],
      ["bad input", v4, v6],
    ]) {
      const result = execFileSync(python, ["-c", "import json,runpy,sys; probe=runpy.run_path(sys.argv[1]); print(json.dumps(probe['isolated_linux_devices'](*json.loads(sys.argv[2]))))", resolve("scripts/check-network-isolation.py"), JSON.stringify(fixture)], { encoding: "utf8", env: { ...process.env, TMPDIR: tmpdir() } });
      expect(JSON.parse(result)).toBe(isolatedLinuxDevices(fixture[0]!, fixture[1]!, fixture[2]!));
    }
  });

  it.each([
    { succeeds: false, publishFails: false, existing: false },
    { succeeds: true, publishFails: false, existing: false },
    { succeeds: true, publishFails: true, existing: false },
    { succeeds: true, publishFails: true, existing: true },
  ])("stages and safely publishes or restores the installation: %j", ({ succeeds, publishFails, existing }) => {
    const root = mkdtempSync(join(tmpdir(), "vibectx-installer-test-")); roots.push(root);
    const bin = join(root, "bin"); mkdirSync(bin);
    const executable = (name: string, text: string) => { const file = join(bin, name); writeFileSync(file, text); chmodSync(file, 0o755); return file; };
    executable("id", "#!/bin/sh\nif [ \"${1-}\" = '-u' ]; then echo 0; fi\n");
    executable("hostname", "#!/bin/sh\necho raptor-server\n");
    executable("mktemp", "#!/bin/sh\nmkdir \"$INSTALL_TEST_STAGING\"\nprintf '%s\\n' \"$INSTALL_TEST_STAGING\"\n");
    const noop = executable("noop", "#!/bin/sh\nexit 0\n");
    const install = executable("install", `#!${python}\nimport json,pathlib,shutil,sys\na=sys.argv[1:]; source,target=a[-2:]; root=pathlib.Path(__file__).parent.parent\nassert pathlib.Path(target).is_relative_to(root), 'Fixture must never publish outside its temporary root'\nwith (root/'installs.jsonl').open('a') as log: log.write(json.dumps(target)+'\\n')\npathlib.Path(target).parent.mkdir(parents=True,exist_ok=True)\nif ${publishFails ? "True" : "False"} and pathlib.Path(target).name=='vibectx-network-off':\n pathlib.Path(target).unlink(missing_ok=True); pathlib.Path(target).write_text('partial failed publication'); sys.exit(43)\nshutil.copyfile(source,target); pathlib.Path(target).chmod(int(a[a.index('-m')+1],8))\n`);
    // The staged fixture performs no unshare, sudo, privilege drop or real probe.
    // Its exit code tests installer control flow before either protected artifact is published.
    writeFileSync(join(root, "vibectx-test-network-off"), `#!/bin/sh\nexit ${succeeds ? 0 : 42}\n`);
    copyFileSync(resolve("scripts/check-network-isolation.py"), join(root, "check-network-isolation.py"));
    let script = readFileSync("scripts/install-home-runner.sh", "utf8");
    script = script.replaceAll("/usr/bin/install", install).replaceAll("/usr/sbin/visudo", noop);
    script = script.replace("helper_target=/usr/local/sbin/vibectx-test-network-off", `helper_target='${join(root, "published/vibectx-test-network-off")}'`)
      .replace("rules_target=/etc/sudoers.d/vibectx-network-off", `rules_target='${join(root, "published/vibectx-network-off")}'`);
    for (const command of ["/usr/bin/unshare", "/usr/sbin/ip", "/usr/sbin/runuser"]) script = script.replaceAll(command, noop);
    if (existing) {
      mkdirSync(join(root, "published"));
      writeFileSync(join(root, "published/vibectx-test-network-off"), "existing helper", { mode: 0o700 });
      writeFileSync(join(root, "published/vibectx-network-off"), "existing sudoers", { mode: 0o400 });
    }
    const stagedInstaller = join(root, "installer.sh"); writeFileSync(stagedInstaller, script);
    const run = spawnSync("/bin/sh", [stagedInstaller], { encoding: "utf8", env: { ...process.env, INSTALL_TEST_STAGING: join(root, "staging"), PATH: `${bin}:/usr/bin:/bin` } });
    expect(run.status, run.stderr).toBe(!succeeds ? 42 : publishFails ? 43 : 0);
    expect(existsSync(join(root, "published/vibectx-test-network-off"))).toBe(existing || succeeds && !publishFails);
    expect(existsSync(join(root, "published/vibectx-network-off"))).toBe(existing || succeeds && !publishFails);
    const targets = readFileSync(join(root, "installs.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string);
    expect(targets.filter((target) => target.includes("/published/"))).toHaveLength(succeeds ? 2 : 0);
    expect(existsSync(join(root, "staging"))).toBe(false);
    if (succeeds && !publishFails) expect(readFileSync(join(root, "published/vibectx-network-off"), "utf8")).toBe("ci-personal ALL=(root) NOPASSWD: /usr/local/sbin/vibectx-test-network-off\n");
    if (existing && publishFails) {
      expect(readFileSync(join(root, "published/vibectx-test-network-off"), "utf8")).toBe("existing helper");
      expect(readFileSync(join(root, "published/vibectx-network-off"), "utf8")).toBe("existing sudoers");
      expect(statSync(join(root, "published/vibectx-test-network-off")).mode & 0o777).toBe(0o700);
      expect(statSync(join(root, "published/vibectx-network-off")).mode & 0o777).toBe(0o400);
    }
  });

  it("retains normal-user and functional outbound checks in the staged probe", () => {
    const probe = readFileSync("scripts/check-network-isolation.py", "utf8");
    expect(probe).toContain("pwd.getpwnam('ci-personal').pw_uid != 0");
    expect(probe).toContain("connection.connect(('1.1.1.1', 443))");
    expect(probe).toContain("Outbound connection unexpectedly succeeded");
    execFileSync("/bin/sh", ["-n", "scripts/install-home-runner.sh"]);
  });
});
