#!/usr/bin/env node
// `appledev <cmd>`: the CLI shim. It starts appledev.app through LaunchServices
// (so macOS counts the app, not tmux, as the process asking) and hands back
// its stdout, stderr and exit code. The app is the only authority on which
// commands exist; this file never runs anything itself.
//
// Wire: a private request dir under ~/Library/Caches/appledev/run/<id>/ holds
// `req` (NUL-separated argv, mode 0600). The app writes `out`, `err` and last
// `code`; once it has accepted the request it also writes `pid`. Nothing from
// this process's environment reaches the app (and the app reads neither this
// environment nor $HOME: it asks the account database).
//
// A request the app refuses before it accepts the directory leaves no file at
// all, and an app that crashes leaves no `code`: so the shim does not wait for
// the full deadline blindly. No `pid` within START_GRACE_MS means the app never
// took the request; a `pid` whose process is gone without a `code` means it died.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const BUNDLE_ID = "io.github.johanneshoh.appledev";
/** The app's own overall deadline for one request (APP_DEADLINE_S in appledev.c). */
export const APP_DEADLINE_S = 700;
/** The shim waits longer than the app can ever run, so it never gives up on a live install. */
export const SHIM_TIMEOUT_MS = (APP_DEADLINE_S + 120) * 1000;
export const START_GRACE_MS = 30_000;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function appPath(home = homedir()) {
  return join(home, "Applications", "appledev.app");
}

export function installedBundleId(app) {
  try {
    return execFileSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw",
      join(app, "Contents", "Info.plist")], { encoding: "utf8" }).trim();
  } catch { return null; }
}

/** Run one command through the app. Returns { out, err, code }. */
export function runViaApp(args, { home = homedir(), timeoutMs = SHIM_TIMEOUT_MS, graceMs = START_GRACE_MS,
  opener = "/usr/bin/open" } = {}) {
  const app = appPath(home);
  if (installedBundleId(app) !== BUNDLE_ID) {
    return { out: "", err: `appledev: ${app} is not installed; run: node appledev/build.mjs\n`, code: 69 };
  }
  const cache = join(home, "Library", "Caches", "appledev");
  const runRoot = join(cache, "run");
  for (const d of [cache, runRoot]) { mkdirSync(d, { recursive: true, mode: 0o700 }); chmodSync(d, 0o700); }
  const dir = join(runRoot, randomBytes(12).toString("hex"));
  mkdirSync(dir, { mode: 0o700 });
  try {
    writeFileSync(join(dir, "req"), args.map((a) => `${a}\0`).join(""), { mode: 0o600, flag: "wx" });
    const r = spawnSync(opener, ["-g", "-n", app, "--args", dir],
      { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    if (r.status !== 0) return { out: "", err: `appledev: open failed: ${r.stderr}`, code: 70 };
    const started = Date.now();
    const end = started + timeoutMs;
    const codeFile = join(dir, "code");
    for (;;) {
      try { statSync(codeFile); break; } catch { /* not yet */ }
      const pid = parseInt(read(dir, "pid"), 10);
      if (!pid && Date.now() - started > graceMs) {
        return { out: "", err: "appledev: the app did not take the request (it refused it, could not start, or macOS did not launch it); " +
          "run `appledev doctor` or open ~/Applications/appledev.app by hand once\n", code: 75 };
      }
      if (pid && !alive(pid)) {
        try { statSync(codeFile); break; } catch { /* really no code */ }
        return { out: read(dir, "out"), err: read(dir, "err") + "appledev: the app exited without an answer (crashed or was killed)\n", code: 75 };
      }
      if (Date.now() > end) return { out: read(dir, "out"), err: read(dir, "err") + "appledev: timed out waiting for the app\n", code: 124 };
      sleep(150);
    }
    return { out: read(dir, "out"), err: read(dir, "err"), code: parseInt(read(dir, "code"), 10) || 0 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The watch's UDID without the app, for when devicectl lists no watch yet (it
 *  does only once Xcode has connected to it). Runs in THIS process, with no
 *  grant: pymobiledevice3 asks the iPhone over the cable which watch is paired.
 *  It is the owner's own pip install, which is exactly why the app never runs it. */
export const PMD3 = (home = homedir()) => join(home, ".local", "share", "pymobiledevice3", "bin", "pymobiledevice3");

export function parseCompanionList(text) {
  try {
    const v = JSON.parse(text);
    return (Array.isArray(v) ? v : []).filter((u) => typeof u === "string" && /^[0-9A-Fa-f-]{20,40}$/.test(u));
  } catch { return []; }
}

export function watchUdidFallback({ home = homedir(), runner = spawnSync } = {}) {
  const r = runner(PMD3(home), ["companion", "list"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home } });
  if (r.error || r.status !== 0) return [];
  return parseCompanionList(r.stdout || "");
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function read(dir, name) {
  try { return readFileSync(join(dir, name), "utf8"); } catch { return ""; }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/appledev")) {
  const args = process.argv.slice(2);
  if (!args.length) {
    process.stderr.write("usage: appledev watch-udid | open-devices | list-devices | install-watch <path> | shot xcode | record-iphone <seconds> | record-watch <seconds> | doctor\n");
    process.exit(64);
  }
  let { out, err, code } = runViaApp(args);
  // Only for "no watch found" (1): a refusal or a timeout stays visible.
  if (code === 1 && args.length === 1 && args[0] === "watch-udid") {
    const udids = watchUdidFallback();
    if (udids.length) {
      out = udids.join("\n") + "\n";
      err = "appledev: devicectl lists no watch yet; UDID from pymobiledevice3 run outside the app (no grants)\n";
      code = 0;
    }
  }
  process.stdout.write(out);
  process.stderr.write(err);
  process.exit(code);
}
