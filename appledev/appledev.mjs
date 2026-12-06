#!/usr/bin/env node
// `appledev <cmd>`: the CLI shim. It starts appledev.app through LaunchServices
// (so macOS counts the app, not tmux, as the process asking) and hands back
// its stdout, stderr and exit code. The app is the only authority on which
// commands exist; this file never runs anything itself.
//
// Wire: a private request dir under ~/Library/Caches/appledev/run/<id>/ holds
// `req` (NUL-separated argv, mode 0600). The app writes `out`, `err` and last
// `code`. Nothing from this process's environment reaches the app.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const BUNDLE_ID = "io.github.johanneshoh.appledev";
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
export function runViaApp(args, { home = homedir(), timeoutMs = 660_000 } = {}) {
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
    const r = spawnSync("/usr/bin/open", ["-g", "-n", app, "--args", dir],
      { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    if (r.status !== 0) return { out: "", err: `appledev: open failed: ${r.stderr}`, code: 70 };
    const end = Date.now() + timeoutMs;
    const codeFile = join(dir, "code");
    for (;;) {
      try { statSync(codeFile); break; } catch { /* not yet */ }
      if (Date.now() > end) return { out: read(dir, "out"), err: read(dir, "err") + "appledev: timed out waiting for the app\n", code: 124 };
      sleep(150);
    }
    return { out: read(dir, "out"), err: read(dir, "err"), code: parseInt(read(dir, "code"), 10) || 0 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function read(dir, name) {
  try { return readFileSync(join(dir, name), "utf8"); } catch { return ""; }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/appledev")) {
  const args = process.argv.slice(2);
  if (!args.length) {
    process.stderr.write("usage: appledev watch-udid | open-devices | list-devices | install-watch <path> | shot xcode | doctor\n");
    process.exit(64);
  }
  const { out, err, code } = runViaApp(args);
  process.stdout.write(out);
  process.stderr.write(err);
  process.exit(code);
}
