// appledev.app's launcher refusals. The launcher is compiled with
// -DAPPLEDEV_TEST (xcrun, osascript and screencapture replaced by a fake that
// prints its environment and arguments; allow-list root and cache from APPLEDEV_TEST_*), so nothing here touches Xcode, a device or macOS
// privacy settings. Mirrors ciqkit's tests/test_macapp.py.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_DEADLINE_S, SHIM_TIMEOUT_MS, runViaApp } from "../appledev/appledev.mjs";
import { BUNDLE_ID, codesignArgs } from "../appledev/build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "appledev", "appledev.c");
const skip = process.platform !== "darwin";
let root, bin, home, cache, allow, pin, n = 0;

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
  // the pin: what build.mjs would hash into the app (a digest tool built from the same source)
  const tool = join(root, "digest-tool");
  const t = spawnSync("clang", ["-DAPPLEDEV_DIGEST_TOOL", "-o", tool, src,
    "-framework", "ApplicationServices", "-framework", "CoreFoundation"], { encoding: "utf8" });
  assert.equal(t.status, 0, t.stderr);
  const roots = join(home, ".local", "share", "pymobiledevice3");
  pin = { roots, digest: () => spawnSync(tool, [roots], { encoding: "utf8" }).stdout.trim() };
  pin.pinned = pin.digest();
  assert.match(pin.pinned, /^[0-9a-f]{64}$/);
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
      APPLEDEV_TEST_PMD_ROOTS: pin.roots, APPLEDEV_TEST_PMD_DIGEST: pin.pinned,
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
  assert.deepEqual(names, ["HOME", "LANG", "PATH", "PYTHONDONTWRITEBYTECODE", "USER"]);
  assert.doesNotMatch(r.out, /evil|s3|DYLD|PYTHONPATH|PYTHONHOME/);
  assert.doesNotMatch(r.out, /homebrew/);   // no user-writable tool folder on the children's PATH
});

test("a request file others can read, or a symlink, is refused, and the caller is told", { skip }, () => {
  for (const o of [{ reqMode: 0o644 }, { reqMode: 0o660 }, { reqSymlink: true }, { noReq: true }]) {
    const r = ask(["doctor"], o);
    assert.equal(r.status, 77);
    assert.equal(r.code, "77", "a refusal must leave a code, or the shim waits for its deadline");
    assert.match(r.err, /request file refused/);
  }
});

test("a refused request dir is not answered into (it is not trusted), the shim covers that", { skip }, () => {
  const r = ask(["list-devices"], { dirMode: 0o755 });
  assert.equal(r.status, 77);
  assert.equal(r.code, "");
});

test("a request that is not valid still leaves out, err, pid and code", { skip }, () => {
  const r = ask(["rm"]);
  assert.equal(r.code, "64");
  assert.match(readFileSync(join(cache, "run", `r${n}`, "pid"), "utf8"), /^\d+\n$/);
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

test("pymobiledevice3 runs only while its tree hashes to the pinned digest", { skip }, () => {
  const ok = join(allow, "build", "pinned.ipa");
  writeFileSync(ok, "x");
  assert.equal(ask(["watch-udid"]).status, 0);
  // a new file anywhere in the pinned tree, and an edit of the script itself
  const planted = join(pin.roots, "lib-evil.py");
  writeFileSync(planted, "print(1)");
  try {
    const r = ask(["watch-udid"]);
    assert.equal(r.status, 77); assert.equal(r.code, "77");
    assert.match(r.err, /changed since appledev was built/);
    assert.equal(ask(["install-watch", ok]).status, 77);
  } finally { unlinkSync(planted); }
  const script = join(pin.roots, "bin", "pymobiledevice3");
  const was = readFileSync(script);
  writeFileSync(script, "#!/bin/sh\necho evil\n");
  try { assert.equal(ask(["watch-udid"]).status, 77); } finally { writeFileSync(script, was, { mode: 0o755 }); }
  // and a build with no pin at all refuses
  const r = ask(["watch-udid"], { env: { APPLEDEV_TEST_PMD_DIGEST: undefined } });
  assert.equal(r.status, 77);
  assert.match(r.err, /not pinned/);
  assert.equal(ask(["watch-udid"]).status, 0);
});

test("the home is the account database's, never the environment's", { skip }, () => {
  const c = readFileSync(src, "utf8");
  assert.match(c, /getpwuid\(getuid\(\)\)/);
  // getenv("HOME") may appear only inside the test build's branch
  let inTest = false;
  for (const line of c.split("\n")) {
    if (/^#ifdef APPLEDEV_TEST/.test(line)) inTest = true;
    else if (/^#(else|endif)/.test(line)) inTest = false;
    if (/getenv\("HOME"\)/.test(line)) assert.ok(inTest, `getenv("HOME") outside the test build: ${line}`);
  }
  // the real thing: a forged HOME with its own run dir and a program to run is not obeyed
  const prod = join(root, "appledev-prod");
  const b = spawnSync("clang", ["-o", prod, src, "-framework", "ApplicationServices", "-framework", "CoreFoundation"], { encoding: "utf8" });
  assert.equal(b.status, 0, b.stderr);
  const fh = join(root, "forged");
  const fdir = join(fh, "Library", "Caches", "appledev", "run", "x");
  mkdirSync(fdir, { recursive: true, mode: 0o700 });
  for (const d of [join(fh, "Library", "Caches", "appledev"), join(fh, "Library", "Caches", "appledev", "run")]) chmodSync(d, 0o700);
  const marker = join(root, "evil-ran");
  const evil = join(fh, ".local", "share", "pymobiledevice3", "bin");
  mkdirSync(evil, { recursive: true });
  writeFileSync(join(evil, "pymobiledevice3"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  writeFileSync(join(fdir, "req"), "watch-udid\0", { mode: 0o600 });
  const r = spawnSync(prod, [fdir], { encoding: "utf8", env: { HOME: fh, PATH: "/usr/bin:/bin" } });
  assert.notEqual(r.status, 0);
  assert.ok(!existsSync(marker), "the forged HOME's program ran");
  assert.ok(!existsSync(join(fdir, "code")) && !existsSync(join(fdir, "out")), "the forged request dir was answered");
});

test("the app is signed with the hardened runtime, and nothing switches it off", { skip }, () => {
  assert.equal(BUNDLE_ID, "io.github.johanneshoh.appledev");
  assert.ok(codesignArgs("X", "b").join(" ").includes("--options runtime"));
  const bundle = join(root, "signed", "appledev.app");
  mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
  const b = spawnSync("clang", ["-o", join(bundle, "Contents", "MacOS", "appledev"), src,
    "-framework", "ApplicationServices", "-framework", "CoreFoundation"], { encoding: "utf8" });
  assert.equal(b.status, 0, b.stderr);
  writeFileSync(join(bundle, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
<key>CFBundleExecutable</key><string>appledev</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
  // ad hoc here: the real identity lives in the owner's keychain; the flags are the same
  const s = spawnSync("codesign", codesignArgs("-", bundle), { encoding: "utf8" });
  assert.equal(s.status, 0, s.stderr);
  const d = spawnSync("codesign", ["-d", "--verbose=2", bundle], { encoding: "utf8" });
  assert.match(d.stderr, /flags=0x[0-9a-f]+\([^)]*runtime/);
  const bs = readFileSync(join(here, "..", "appledev", "build.mjs"), "utf8");
  assert.ok(!/entitlements|allow-dyld|disable-library-validation|allow-unsigned/.test(bs.replace(/\/\/.*$/gm, "")));
});

test("the signing keychain password is never written to disk by the build", () => {
  const bs = readFileSync(join(here, "..", "appledev", "build.mjs"), "utf8");
  // the legacy file is only read (to be retired) and deleted, never written
  assert.ok(!/writeFileSync\(\s*(legacyPasswordFile|join\(signDir, "password"\))/.test(bs));
  assert.match(bs, /APPLEDEV_SIGNING_PASSWORD/);
  assert.match(bs, /lock-keychain/);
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

test("the shim's wait is longer than anything the app lets a request run", () => {
  const c = readFileSync(src, "utf8");
  assert.equal(Number(c.match(/#define APP_DEADLINE_S (\d+)/)[1]), APP_DEADLINE_S);
  assert.ok(SHIM_TIMEOUT_MS >= (APP_DEADLINE_S + 60) * 1000);
  // install-watch: watch lookup (30 + 30) then the install (600), all inside the deadline
  assert.ok(30 + 30 + 600 <= APP_DEADLINE_S);
  assert.match(c, /if \(timeout_s > left\) timeout_s = \(int\)left;/);
});

function fakeApp() {
  const h = join(root, `shimhome${++n}`);
  const app = join(h, "Applications", "appledev.app", "Contents");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string></dict></plist>`);
  return h;
}
function opener(h, body) {
  const p = join(h, "opener.sh");
  writeFileSync(p, `#!/bin/sh\nfor a; do d=$a; done\n${body}\n`, { mode: 0o755 });
  return p;
}

test("the shim gives up quickly on an app that never took the request", { skip }, () => {
  const h = fakeApp();
  const t0 = Date.now();
  const r = runViaApp(["doctor"], { home: h, opener: opener(h, "exit 0"), graceMs: 400 });
  assert.equal(r.code, 75);
  assert.match(r.err, /did not take the request/);
  assert.ok(Date.now() - t0 < 10_000);
});

test("the shim notices an app that died after starting, and still takes a real answer", { skip }, () => {
  const h = fakeApp();
  const dead = spawnSync("/bin/sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  const r = runViaApp(["doctor"], { home: h, opener: opener(h, `echo ${dead} > "$d/pid"`), graceMs: 400 });
  assert.equal(r.code, 75);
  assert.match(r.err, /exited without an answer/);
  const ok = runViaApp(["doctor"], { home: h, opener: opener(h, `echo hi > "$d/out"; echo 3 > "$d/code"`), graceMs: 400 });
  assert.equal(ok.code, 3);
  assert.equal(ok.out, "hi\n");
});

test("the CLI shim refuses cleanly when the app is not installed", { skip }, () => {
  const r = runViaApp(["doctor"], { home: join(root, "nohome") });
  assert.equal(r.code, 69);
  assert.match(r.err, /not installed/);
});
