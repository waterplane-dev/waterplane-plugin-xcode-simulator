// appledev.app's launcher refusals. The launcher is compiled with
// -DAPPLEDEV_TEST (xcrun, osascript and screencapture replaced by a fake that
// prints its environment and arguments; allow-list root and cache from APPLEDEV_TEST_*), so nothing here touches Xcode, a device or macOS
// privacy settings. Mirrors ciqkit's tests/test_macapp.py.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runViaApp } from "../appledev/appledev.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "appledev", "appledev.c");
const skip = process.platform !== "darwin";
let root, bin, home, cache, allow, n = 0;

before(() => {
  if (skip) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), "appledev-test-")));
  bin = join(root, "appledev-test");
  const r = spawnSync("clang", ["-DAPPLEDEV_TEST", "-Wall", "-o", bin, src,
    "-framework", "ApplicationServices", "-framework", "CoreFoundation"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  home = join(root, "home");
  cache = join(home, "cache");
  allow = join(root, "allowed");
  mkdirSync(join(allow, "build"), { recursive: true });
  mkdirSync(join(cache, "run"), { recursive: true, mode: 0o700 });
  chmodSync(cache, 0o700); chmodSync(join(cache, "run"), 0o700);
  writeFileSync(join(home, "fake-tool"), "#!/bin/sh\n/usr/bin/env\nfor a in \"$@\"; do echo \"$a\"; done\n", { mode: 0o755 });
  // a fake pymobiledevice3 that lists one watch
  const pmd = join(home, ".local", "share", "pymobiledevice3", "bin");
  mkdirSync(pmd, { recursive: true });
  writeFileSync(join(pmd, "pymobiledevice3"), '#!/bin/sh\necho \'["00008310-001A30A011EA601E"]\'\n', { mode: 0o755 });
});
after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

/** One request through the launcher; opts shape the request dir and file. */
function ask(args, opts = {}) {
  const dir = opts.dir ?? join(cache, "run", `r${++n}`);
  if (!opts.dir) mkdirSync(dir, { mode: opts.dirMode ?? 0o700 });
  if (opts.dirMode) chmodSync(dir, opts.dirMode);
  const req = join(dir, "req");
  if (opts.reqSymlink) { writeFileSync(join(root, "real-req"), args.map((a) => a + "\0").join(""), { mode: 0o600 }); symlinkSync(join(root, "real-req"), req); }
  else if (!opts.noReq) writeFileSync(req, args.map((a) => a + "\0").join(""), { mode: opts.reqMode ?? 0o600 });
  if (opts.reqMode) chmodSync(req, opts.reqMode);
  const r = spawnSync(bin, [dir], { encoding: "utf8",
    env: { HOME: home, USER: "tester", APPLEDEV_TEST_CACHE: cache, APPLEDEV_TEST_ALLOW: allow,
      PATH: "/usr/bin:/bin", ...(opts.env ?? {}) } });
  const rd = (f) => { try { return readFileSync(join(dir, f), "utf8"); } catch { return ""; } };
  return { status: r.status, launcherErr: r.stderr, out: rd("out"), err: rd("err"), code: rd("code").trim() };
}

test("unknown command, extra arguments and passthrough are refused", { skip }, () => {
  for (const args of [["rm"], ["sh", "-c", "id"], ["osascript", "-e", "x"], ["doctor", "extra"],
    ["list-devices", "--json"], ["watch-udid", "x"], ["shot"], ["shot", "safari"], ["shot", "xcode", "x"]]) {
    const r = ask(args);
    assert.equal(r.status, 64, JSON.stringify(args));
    assert.equal(r.code, "64");
    assert.match(r.err, /unknown command/);
  }
});

test("open-devices takes no argument, so no other app can be named", { skip }, () => {
  for (const a of ["Safari", "Terminal", "System Events"]) assert.equal(ask(["open-devices", a]).status, 64);
});

test("the only keystroke in the source is one fixed chord to the Xcode process", () => {
  const c = readFileSync(src, "utf8");
  const hits = c.match(/keystroke/g) ?? [];
  // one in the AppleScript line, one in this explanatory comment
  assert.equal((c.match(/\\"System Events\\" to tell process \\"Xcode\\" to keystroke \\"2\\" using \{command down, shift down\}/g) ?? []).length, 1);
  assert.equal(c.split("\n").filter((l) => /keystroke/.test(l) && !/^\s*(\/\*|\*)/.test(l)).length, 1, `keystroke lines (${hits.length} mentions)`);
  assert.ok(!/do shell script|run script|System Events\\" to (key code|click)/.test(c));
});

test("children get a built-from-scratch environment (no injection variables)", { skip }, () => {
  const r = ask(["list-devices"], { env: { DYLD_LIBRARY_PATH: "/nonexistent", PYTHONPATH: "/evil", PYTHONHOME: "/evil",
    LD_PRELOAD: "/x", BASH_ENV: "/evil", SECRET_TOKEN: "s3" } });
  assert.equal(r.status, 0, r.err);
  const names = r.out.split("\n").filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l)).map((l) => l.split("=")[0]).filter((k) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(k)).sort(); // sh adds those itself
  assert.deepEqual(names, ["HOME", "LANG", "PATH", "USER"]);
  assert.doesNotMatch(r.out, /evil|s3|DYLD|PYTHON/);
});

test("a request file others can read, or a symlink, is refused", { skip }, () => {
  assert.equal(ask(["doctor"], { reqMode: 0o644 }).status, 77);
  assert.equal(ask(["doctor"], { reqMode: 0o660 }).status, 77);
  assert.equal(ask(["doctor"], { reqSymlink: true }).status, 77);
  assert.equal(ask(["doctor"], { noReq: true }).status, 77);
});

test("a request dir others can read, outside the run folder, or a symlink is refused", { skip }, () => {
  assert.equal(ask(["list-devices"], { dirMode: 0o755 }).status, 77);
  assert.equal(ask(["list-devices"], { dirMode: 0o770 }).status, 77);
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere, { mode: 0o700 });
  writeFileSync(join(elsewhere, "req"), "list-devices\0", { mode: 0o600 });
  assert.equal(ask(["list-devices"], { dir: elsewhere, noReq: true }).status, 77);
  const real = join(cache, "run", "real");
  mkdirSync(real, { mode: 0o700 });
  writeFileSync(join(real, "req"), "list-devices\0", { mode: 0o600 });
  const link = join(cache, "run", "link");
  symlinkSync(real, link);
  assert.equal(ask([], { dir: link, noReq: true }).status, 77);
  const nested = join(cache, "run", "a", "b");
  mkdirSync(nested, { recursive: true, mode: 0o700 });
  writeFileSync(join(nested, "req"), "list-devices\0", { mode: 0o600 });
  assert.equal(ask([], { dir: nested, noReq: true }).status, 77);
});

test("install-watch: only .ipa/.app, absolute, real paths inside the allow-list", { skip }, () => {
  const ok = join(allow, "build", "watch.ipa");
  writeFileSync(ok, "x");
  const r = ask(["install-watch", ok]);
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /^devicectl$/m);
  assert.match(r.out, /--device\n00008310-001A30A011EA601E\n/);
  assert.ok(r.out.includes(ok));

  const outside = join(root, "outside.ipa");
  writeFileSync(outside, "x");
  assert.equal(ask(["install-watch", outside]).status, 77);
  assert.ok([65, 77].includes(ask(["install-watch", "/etc/hosts"]).status));   // not an ipa/app
  assert.equal(ask(["install-watch", "build/watch.ipa"]).status, 65);      // relative
  assert.equal(ask(["install-watch", `${allow}/build/../../outside.ipa`]).status, 65);
  assert.equal(ask(["install-watch", join(allow, "build", "missing.ipa")]).status, 66);
  assert.equal(ask(["install-watch"]).status, 64);
  assert.equal(ask(["install-watch", ok, "--device", "x"]).status, 64);
  // a symlink inside the allowed folder pointing out
  const link = join(allow, "build", "evil.ipa");
  symlinkSync(outside, link);
  assert.equal(ask(["install-watch", link]).status, 77);
  // a symlinked directory in the chain
  symlinkSync(root, join(allow, "build", "up"));
  assert.equal(ask(["install-watch", join(allow, "build", "up", "outside.ipa")]).status, 77);
  // the allow-list root itself, a sibling folder, and a prefix trick
  mkdirSync(join(allow, "buildx"));
  writeFileSync(join(allow, "buildx", "a.ipa"), "x");
  assert.equal(ask(["install-watch", join(allow, "buildx", "a.ipa")]).status, 77);
  mkdirSync(join(allow, "build", "x.app"));
  assert.equal(ask(["install-watch", join(allow, "build", "x.app")]).status, 0);
});

test("the default allow-list names exactly the three owner folders", () => {
  const c = readFileSync(src, "utf8");
  const list = [...c.matchAll(/^\s*"(dev\/[^"]+)"/gm)].map((m) => m[1]);
  assert.deepEqual(list, [
    "dev/usmc/packages/app/ios/App/build/adhoc-serve",
    "dev/garmin/garmin-monorepo/apps/*/build",
    "dev/garmin/garmin-monorepo/.claude/worktrees/*/apps/*/build"]);
});

test("the launcher never prompts or edits privacy settings", () => {
  const c = readFileSync(src, "utf8");
  assert.ok(!/AXIsProcessTrustedWithOptions|CGRequestScreenCaptureAccess|tccutil|TCC\.db|sqlite|open -b|x-apple\.systempreferences/.test(c));
});

test("the CLI shim refuses cleanly when the app is not installed", { skip }, () => {
  const r = runViaApp(["doctor"], { home: join(root, "nohome") });
  assert.equal(r.code, 69);
  assert.match(r.err, /not installed/);
});
