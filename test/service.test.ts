import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { type Io, run } from "../src/cli.ts";
import { type System, stablePath } from "../src/service.ts";

let home = "";
let calls: string[][] = [];
let printed = "";
let stillRunning = 0;
let sleeps = 0;
let links: Record<string, string> = {};

function fakeSystem(platform: NodeJS.Platform = "darwin"): System {
  return {
    platform,
    home,
    uid: 501,
    launchctl: (args) => {
      calls.push(args);
      if (args[0] === "print" && stillRunning > 0) {
        stillRunning--;
        return { code: 0, out: "state = running" };
      }
      if (args[0] === "print")
        return printed === "" ? { code: 113, out: "Could not find service" } : { code: 0, out: printed };
      return { code: 0, out: "" };
    },
    sleep: () => {
      sleeps++;
    },
    realpath: (path) => links[path] ?? (path.includes("/Cellar/") ? path : null),
  };
}

async function docket(argv: string[], sys = fakeSystem()): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const io: Io = {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    readStdin: () => "",
    env: { HOME: home, DOCKET_DB: join(home, ".docket", "docket.db"), PATH: "/opt/homebrew/bin:/usr/bin:/bin" },
    now: () => new Date(),
    system: sys,
  };
  const code = await run(argv, io);
  return { code, out, err };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "docket-service-"));
  calls = [];
  printed = "";
  stillRunning = 0;
  sleeps = 0;
  links = {};
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

test("install writes a LaunchAgent that serves the database at login and keeps it running", async () => {
  const r = await docket(["service", "install", "--port", "7431"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /http:\/\/127\.0\.0\.1:7431, log .*\.docket\/serve\.log$/);
  const plist = readFileSync(join(home, "Library", "LaunchAgents", "docket.plist"), "utf8");
  assert.match(plist, /<string>serve<\/string>\s*<string>--db<\/string>\s*<string>[^<]*\.docket\/docket\.db<\/string>/);
  assert.match(plist, /<string>--port<\/string>\s*<string>7431<\/string>/);
  assert.match(plist, /<key>PATH<\/key>\s*<string>\/opt\/homebrew\/bin:\/usr\/bin:\/bin<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>\s*<key>KeepAlive<\/key>\s*<true\/>/);
  assert.deepEqual(calls, [
    ["bootout", "gui/501/docket"],
    ["print", "gui/501/docket"],
    ["bootstrap", "gui/501", join(home, "Library", "LaunchAgents", "docket.plist")],
  ]);
  assert.equal(sleeps, 0);
});

test("install with --lan-host serves paired phones on that name too", async () => {
  const r = await docket(["service", "install", "--lan-host", "Air.local"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\(paired phones: http:\/\/air\.local:7420, QR in Settings\)/);
  const plist = readFileSync(join(home, "Library", "LaunchAgents", "docket.plist"), "utf8");
  assert.match(plist, /<string>7420<\/string>\s*<string>--lan-host<\/string>\s*<string>air\.local<\/string>/);
  assert.match((await docket(["service", "install", "--lan-host", "air local"])).err, /--lan-host takes a host name/);
  assert.doesNotMatch(
    readFileSync(join(home, "Library", "LaunchAgents", "docket.plist"), "utf8").replace("air.local", ""),
    /air local/,
  );
});

test('a reinstall keeps the installed --lan-host, and --lan-host "" removes it', async () => {
  await docket(["service", "install", "--lan-host", "air.local"]);
  await docket(["service", "install", "--port", "7431"]);
  const kept = readFileSync(join(home, "Library", "LaunchAgents", "docket.plist"), "utf8");
  assert.match(kept, /<string>7431<\/string>\s*<string>--lan-host<\/string>\s*<string>air\.local<\/string>/);
  await docket(["service", "install", "--lan-host", ""]);
  assert.doesNotMatch(readFileSync(join(home, "Library", "LaunchAgents", "docket.plist"), "utf8"), /--lan-host/);
});

test("Homebrew Cellar paths become the opt link that brew upgrade moves", () => {
  const sys = fakeSystem();
  links = {
    "/opt/homebrew/opt/node": "/opt/homebrew/Cellar/node/26.14.0",
    "/opt/homebrew/opt/docket": "/opt/homebrew/Cellar/docket/0.2.0",
  };
  assert.equal(stablePath(sys, "/opt/homebrew/Cellar/node/26.14.0/bin/node"), "/opt/homebrew/opt/node/bin/node");
  assert.equal(
    stablePath(sys, "/opt/homebrew/Cellar/docket/0.2.0/libexec/src/cli.ts"),
    "/opt/homebrew/opt/docket/libexec/src/cli.ts",
  );
  assert.equal(
    stablePath(sys, "/opt/homebrew/Cellar/docket/0.1.0/libexec/src/cli.ts"),
    "/opt/homebrew/Cellar/docket/0.1.0/libexec/src/cli.ts",
  );
  assert.equal(stablePath(sys, "/Users/me/dev/docket/src/cli.ts"), "/Users/me/dev/docket/src/cli.ts");
});

test("install waits for the old job to exit before bootstrapping", async () => {
  stillRunning = 3;
  const r = await docket(["service", "install"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(sleeps, 3);
  assert.deepEqual(
    calls.map((args) => args[0]),
    ["bootout", "print", "print", "print", "print", "bootstrap"],
  );
});

test("status reports running with its pid, and exits 1 when not installed", async () => {
  const missing = await docket(["service", "status"]);
  assert.equal(missing.code, 1);
  assert.equal(missing.out, "docket service is not installed: docket service install");
  printed = "gui/501/docket = {\n\tstate = running\n\tpid = 4242\n}";
  const shown = await docket(["service", "status", "--json"]);
  assert.equal(shown.code, 0);
  assert.deepEqual(JSON.parse(shown.out), {
    installed: true,
    running: true,
    state: "running",
    pid: 4242,
    plist: join(home, "Library", "LaunchAgents", "docket.plist"),
  });
});

test("uninstall stops the job and removes the LaunchAgent", async () => {
  await docket(["service", "install"]);
  const r = await docket(["service", "uninstall"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(join(home, "Library", "LaunchAgents", "docket.plist")), false);
  assert.deepEqual(calls.at(-1), ["bootout", "gui/501/docket"]);
});

test("off macOS the service command says to use your own supervisor", async () => {
  const r = await docket(["service", "install"], fakeSystem("linux"));
  assert.equal(r.code, 1);
  assert.match(r.err, /macOS only: run docket serve under your own supervisor/);
  assert.equal((await docket(["service", "restart"])).code, 1);
});
