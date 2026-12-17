// appledev.app's launcher refusals. The launcher is compiled with
// -DAPPLEDEV_TEST (xcrun, osascript and screencapture replaced by a fake that
// prints its environment and arguments; allow-list root and cache from APPLEDEV_TEST_*), so nothing here touches Xcode, a device or macOS
// privacy settings. Mirrors ciqkit's tests/test_macapp.py.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_DEADLINE_S, SHIM_TIMEOUT_MS, parseCompanionList, runViaApp, watchUdidFallback } from "../appledev/appledev.mjs";
import { BUNDLE_ID, ENTITLEMENTS, codesignArgs, compileArgs, dirtyFiles, plist, secInteractive } from "../appledev/build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "appledev", "appledev.c");
const rec = join(here, "..", "appledev", "record.m");
const skip = process.platform !== "darwin";
let root, bin, home, cache, allow, n = 0;

before(() => {
  if (skip) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), "appledev-test-")));
  bin = join(root, "appledev-test");
  const r = spawnSync("clang", compileArgs(bin, ["-DAPPLEDEV_TEST"]), { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  home = join(root, "home");
  cache = join(home, "cache");
  allow = join(root, "allowed");
  mkdirSync(join(allow, "build"), { recursive: true });
  mkdirSync(join(cache, "run"), { recursive: true, mode: 0o700 });
  chmodSync(cache, 0o700); chmodSync(join(cache, "run"), 0o700);
  // the fake xcrun/osascript/screencapture: prints its environment and arguments; `list devices` also shows one watch
  writeFileSync(join(home, "fake-tool"), "#!/bin/sh\n/usr/bin/env\nfor a in \"$@\"; do echo \"$a\"; done\n" +
    "case \" $* \" in *' list devices '*) echo 'Johannes iPhone   00008110-001470C92647801E (UDID)   connected   iPhone 13 mini (iPhone14,4)   physical'; " +
    "echo 'Apple Watch   00008310-001A30A011EA601E (UDID)   connected   Apple Watch Series 10 (Watch7,3)   physical' ;; esac\n", { mode: 0o755 });
});
after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

/** The real (non-test) launcher, compiled once and shared: clang takes seconds per build. */
let prodBin;
function prodBinary() {
  if (prodBin) return prodBin;
  const out = join(root, "appledev-prod");
  const b = spawnSync("clang", compileArgs(out), { encoding: "utf8" });
  assert.equal(b.status, 0, b.stderr);
  return (prodBin = out);
}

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

test("open-devices sends no keystroke: one fixed menu click inside the Xcode process", () => {
  const c = readFileSync(join(here, "..", "appledev", "appledev.c"), "utf8");
  const code = c.split("\n").filter((l) => !/^\s*(\/\*|\*)/.test(l)).join("\n");
  assert.ok(!/keystroke|key code/.test(code));
  assert.equal((code.match(/tell process \\"Xcode\\"/g) ?? []).length, 1);
  assert.ok(!/do shell script/.test(code));
  assert.match(code, /starts with \\"Devices\\"/);
});

test("children get a built-from-scratch environment (no injection variables)", { skip }, () => {
  const r = ask(["list-devices"], { env: { DYLD_LIBRARY_PATH: "/nonexistent", PYTHONPATH: "/evil", PYTHONHOME: "/evil",
    LD_PRELOAD: "/x", BASH_ENV: "/evil", SECRET_TOKEN: "s3" } });
  assert.equal(r.status, 0, r.err);
  const names = r.out.split("\n").filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l)).map((l) => l.split("=")[0]).filter((k) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(k)).sort(); // sh adds those itself
  assert.deepEqual(names, ["HOME", "LANG", "PATH", "USER"]);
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

test("no watch listed: the answer says to open Xcode's Devices window, and install-watch refuses", { skip }, () => {
  const tool = join(home, "fake-tool");
  const had = readFileSync(tool);
  writeFileSync(tool, "#!/bin/sh\n[ \"$3\" = list ] && echo 'Johannes iPhone   00008110-001470C92647801E (UDID)   connected   iPhone 13 mini (iPhone14,4)   physical'\nexit 0\n", { mode: 0o755 });
  try {
    const r = ask(["watch-udid"]);
    assert.equal(r.status, 1);
    assert.match(r.err, /open-devices/);
    const ok = join(allow, "build", "nowatch.ipa");
    writeFileSync(ok, "x");
    assert.equal(ask(["install-watch", ok]).status, 1);
  } finally { writeFileSync(tool, had, { mode: 0o755 }); }
});

test("the watch comes from devicectl; no program of the owner's is ever run", { skip }, () => {
  // a Python install any process of this user can edit must have no way in
  const planted = join(home, ".local", "share", "pymobiledevice3", "bin");
  mkdirSync(planted, { recursive: true });
  const marker = join(root, "planted-ran");
  writeFileSync(join(planted, "pymobiledevice3"), `#!/bin/sh\ntouch ${marker}\necho 00008310-DEADBEEFDEADBEEF\n`, { mode: 0o755 });
  try {
    const r = ask(["watch-udid"]);
    assert.equal(r.status, 0, r.err);
    assert.equal(r.out, "00008310-001A30A011EA601E\n");   // the iPhone's row is not a watch
    const ok = join(allow, "build", "pinned.ipa");
    writeFileSync(ok, "x");
    assert.equal(ask(["install-watch", ok]).status, 0);
    assert.ok(!existsSync(marker), "a user-writable program ran");
  } finally { rmSync(join(home, ".local"), { recursive: true, force: true }); }
  const c = readFileSync(src, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!/pymobiledevice|python|getenv\("PATH"\)|execvp|posix_spawnp|system\(|popen\(/i.test(c));
  // every program the app starts is an absolute path (or the test build's fake)
  assert.deepEqual([...c.matchAll(/#define (?:XCRUN|OSASCRIPT|SCREENCAPTURE) ("[^"]+"|fake)/g)].map((m) => m[1]),
    ["fake", "fake", "fake", '"/usr/bin/xcrun"', '"/usr/bin/osascript"', '"/usr/sbin/screencapture"']);
});

test("the home and the user name are the account database's, never the environment's", { skip }, () => {
  const c = readFileSync(src, "utf8");
  assert.match(c, /getpwuid\(getuid\(\)\)/);
  // getenv("HOME") may appear only inside the test build's branch
  let inTest = false;
  for (const line of c.split("\n")) {
    if (/^#ifdef APPLEDEV_TEST/.test(line)) inTest = true;
    else if (/^#(else|endif)/.test(line)) inTest = false;
    if (/getenv\("(HOME|USER)"\)/.test(line)) assert.ok(inTest, `getenv of HOME or USER outside the test build: ${line}`);
  }
  // the real thing: a forged HOME with its own run dir and a program to run is not obeyed
  const prod = prodBinary();
  const fh = join(root, "forged");
  const fdir = join(fh, "Library", "Caches", "appledev", "run", "x");
  mkdirSync(fdir, { recursive: true, mode: 0o700 });
  for (const d of [join(fh, "Library", "Caches", "appledev"), join(fh, "Library", "Caches", "appledev", "run")]) chmodSync(d, 0o700);
  const marker = join(root, "evil-ran");
  const evil = join(fh, ".local", "bin");
  mkdirSync(evil, { recursive: true });
  writeFileSync(join(evil, "xcrun"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  writeFileSync(join(fdir, "req"), "watch-udid\0", { mode: 0o600 });
  const r = spawnSync(prod, [fdir], { encoding: "utf8", env: { HOME: fh, PATH: "/usr/bin:/bin" } });
  assert.notEqual(r.status, 0);
  assert.ok(!existsSync(marker), "the forged HOME's program ran");
  assert.ok(!existsSync(join(fdir, "code")) && !existsSync(join(fdir, "out")), "the forged request dir was answered");
});

test("the app is signed with the hardened runtime, and the only entitlements are Apple events and the camera", { skip }, () => {
  assert.equal(BUNDLE_ID, "io.github.johanneshoh.appledev");
  assert.ok(codesignArgs("X", "b").join(" ").includes("--options runtime"));
  assert.deepEqual(codesignArgs("X", "b", "e.plist").slice(5, 7), ["--entitlements", "e.plist"]);
  const bundle = join(root, "signed", "appledev.app");
  mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
  copyFileSync(prodBinary(), join(bundle, "Contents", "MacOS", "appledev"));
  writeFileSync(join(bundle, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
<key>CFBundleExecutable</key><string>appledev</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
  const ents = join(root, "signed", "ents.plist");
  writeFileSync(ents, ENTITLEMENTS);
  // ad hoc here: the real identity lives in the owner's keychain; the flags are the same
  const s = spawnSync("codesign", codesignArgs("-", bundle, ents), { encoding: "utf8" });
  assert.equal(s.status, 0, s.stderr);
  const d = spawnSync("codesign", ["-d", "--verbose=2", "--entitlements", "-", bundle], { encoding: "utf8" });
  assert.match(d.stderr, /flags=0x[0-9a-f]+\([^)]*runtime/);
  // Apple events (open-devices' osascript is refused without it), the camera
  // (record-iphone: the iPhone's screen is a capture device), and nothing else
  const keys = [...ENTITLEMENTS.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
  assert.deepEqual(keys, ["com.apple.security.automation.apple-events", "com.apple.security.device.camera"]);
  assert.match(d.stdout + d.stderr, /com\.apple\.security\.automation\.apple-events/);
  assert.match(d.stdout + d.stderr, /com\.apple\.security\.device\.camera/);
  assert.ok(!/audio-input|microphone/.test(ENTITLEMENTS));
  const bs = readFileSync(join(here, "..", "appledev", "build.mjs"), "utf8").replace(/\/\/.*$/gm, "");
  assert.ok(!/allow-dyld|disable-library-validation|allow-unsigned|allow-jit|get-task-allow|disable-executable-page-protection/.test(bs));
});

test("the signing keychain password is never written to disk by the build", () => {
  const bs = readFileSync(join(here, "..", "appledev", "build.mjs"), "utf8");
  // the legacy file is only read-checked and deleted, never written
  assert.ok(!/writeFileSync\(\s*(legacyPasswordFile|join\(signDir, "password"\))/.test(bs));
  assert.match(bs, /APPLEDEV_SIGNING_PASSWORD/);
  assert.match(bs, /lock-keychain/);
});

test("the build starts Apple's tools by absolute path, never with the password in their environment or arguments", () => {
  const bs = readFileSync(join(here, "..", "appledev", "build.mjs"), "utf8").replace(/^\s*\/\/.*$/gm, "");
  // no bare name of a tool a user-writable PATH folder could shadow
  assert.ok(!/\b(run|spawnSync|execFileSync|sec)\(\s*"(security|codesign|clang|openssl|git|plutil)"/.test(bs));
  assert.match(bs, /SECURITY = "\/usr\/bin\/security", CODESIGN = "\/usr\/bin\/codesign", CLANG = "\/usr\/bin\/clang"/);
  // the password leaves process.env before any child starts
  const del = bs.indexOf("delete process.env.APPLEDEV_SIGNING_PASSWORD_FILE");
  assert.ok(del > 0 && del < bs.indexOf("spawnSync("));
  // never taken from the environment as a value (ps -E shows a process's starting environment)
  assert.match(bs, /refusing the password as an environment value/);
  assert.ok(!/=\s*\(?process\.env\.APPLEDEV_SIGNING_PASSWORD\b(?!_FILE)/.test(bs));
  assert.match(bs, /unlinkSync\(f\)/);
  assert.ok(!/run\(\s*"wp-secret"/.test(bs));
  // the keychain password goes through `security -i` on stdin, never into an argument, and is
  // not rotated mid-build (a kill between changing it and storing it would lose the keychain)
  assert.ok(!/\bsec\([^)]*"-[pk]", (password|pw)\b/.test(bs));
  assert.ok(!/rotatePassword|set-keychain-password/.test(bs));
  assert.match(bs, /secInteractive\(\[\["unlock-keychain", "-p", pw, kc\]\]\)/);
  // the keychain is unlocked only around the one codesign call (no vault wait inside)
  const section = bs.slice(bs.indexOf("function sign("), bs.indexOf("const source"));
  assert.ok(!/vaultPut|wp-secret/.test(section));
  // the old identity, whose password sat on disk, is replaced, not re-keyed
  assert.match(bs, /function retireLegacyPassword\(\) \{\s*createIdentity\(\);/);
  // no user-installed Python is pinned any more
  assert.ok(!/pinPmd|PMD_|pymobiledevice/.test(bs));
});

test("secInteractive: a wrong keychain password throws although `security -i` exits 0; the right one passes", { skip: process.platform !== "darwin" }, () => {
  const kcPath = join(root, "t est.keychain-db");   // a space on purpose
  secInteractive([["create-keychain", "-p", "pw-ok", kcPath]]);
  try {
    secInteractive([["unlock-keychain", "-p", "pw-ok", kcPath]]);
    assert.throws(() => secInteractive([["unlock-keychain", "-p", "pw-bad", kcPath]]), /failed/);
    assert.throws(() => secInteractive([["unlock-keychain", "-p", 'a"b', kcPath]]), /refusing/);
  } finally { spawnSync("/usr/bin/security", ["delete-keychain", kcPath]); }
});

test("the build refuses an appledev/ folder that is not committed", { skip }, () => {
  const repo = join(root, "gitrepo");
  mkdirSync(join(repo, "appledev"), { recursive: true });
  const g = (...a) => spawnSync("/usr/bin/git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
  g("init", "-q");
  writeFileSync(join(repo, "appledev", "appledev.c"), "int main(){return 0;}\n");
  g("add", "."); g("commit", "-q", "-m", "x");
  assert.deepEqual(dirtyFiles(join(repo, "appledev")), []);
  writeFileSync(join(repo, "appledev", "appledev.c"), "int main(){return 1;}\n");
  assert.equal(dirtyFiles(join(repo, "appledev")).length, 1);
  g("checkout", "--", ".");
  writeFileSync(join(repo, "appledev", "evil.c"), "x");
  assert.match(dirtyFiles(join(repo, "appledev"))[0], /evil\.c/);
  assert.throws(() => dirtyFiles(join(root, "not-a-repo-" + n)), /cannot tell/);
  const bs = readFileSync(join(here, "..", "appledev", "build.mjs"), "utf8");
  assert.match(bs, /dirtyFiles\(here\)/);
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
  const c = readFileSync(src, "utf8") + readFileSync(rec, "utf8");
  assert.ok(!/AXIsProcessTrustedWithOptions|CGRequestScreenCaptureAccess|tccutil|TCC\.db|sqlite|open -b|x-apple\.systempreferences/.test(c));
});

/** The body of the C/ObjC function whose definition starts with `head`. */
function body(text, head) {
  const i = text.indexOf(head);
  assert.ok(i >= 0, head);
  let depth = 0;
  for (let j = text.indexOf("{", i); j < text.length; j++) {
    if (text[j] === "{") depth++;
    else if (text[j] === "}" && --depth === 0) return text.slice(i, j + 1);
  }
  throw new Error(`no end for ${head}`);
}

test("record-iphone takes one whole number of seconds, 1..600, and nothing else", { skip }, () => {
  for (const args of [["record-iphone"], ["record-iphone", "5", "x"], ["record-iphone", "5", "/tmp/out.mov"]]) {
    const r = ask(args);
    assert.equal(r.status, 64, JSON.stringify(args));
    assert.match(r.err, /unknown command/);
  }
  for (const a of ["0", "601", "1000", "-1", "+5", "05", "5.0", "1e2", " 5", "5 ", "0x10", "", "abc", "/tmp/x.mov", "99999999999"]) {
    const r = ask(["record-iphone", a]);
    assert.equal(r.status, 64, JSON.stringify(a));
    assert.equal(r.code, "64");
    assert.match(r.err, /whole number from 1 to 600/);
    assert.equal(r.out, "");
  }
  for (const [a, n] of [["1", 1], ["600", 600], ["42", 42]]) {
    const r = ask(["record-iphone", a]);
    assert.equal(r.status, 0, r.err);
    const [said, path] = r.out.trim().split("\n");
    assert.equal(said, `would record ${n} s`);
    // the app picks the path: its own cache, rec-<time>.mov
    assert.match(path, new RegExp(`^${cache.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/rec-\\d+(-\\d)?\\.mov$`));
  }
});

test("record-iphone records video only and starts no program", () => {
  const m = readFileSync(rec, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!/NSTask|posix_spawn|execv|system\(|popen\(|getenv\(/.test(m));
  assert.ok(!/AVMediaTypeAudio|requestAccessForMediaType:AVMediaTypeAudio/.test(m));
  assert.match(m, /addInputWithNoConnections/);
  assert.match(m, /kCMIOHardwarePropertyAllowScreenCaptureDevices/);
  assert.match(m, /isEqualToString:@"iOS Device"/);
});

test("doctor reads the camera grant and never asks for it", { skip }, () => {
  const m = readFileSync(rec, "utf8");
  const status = body(m, "const char *appledev_camera_status(void)");
  assert.match(status, /authorizationStatusForMediaType:AVMediaTypeVideo/);
  assert.ok(!/requestAccess/.test(status));
  const doctor = body(readFileSync(src, "utf8"), "static int c_doctor(void)");
  assert.match(doctor, /appledev_camera_status\(\)/);
  assert.ok(!/record_iphone|requestAccess/.test(doctor));
  // the one request for access sits in record-iphone
  assert.equal((m.match(/requestAccessForMediaType/g) ?? []).length, 1);
  assert.match(body(m, "int appledev_record_iphone("), /requestAccessForMediaType:AVMediaTypeVideo/);
  const r = ask(["doctor"]);
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /^camera: (yes|no|restricted|not asked yet)$/m);
});

test("Info.plist says why the camera is used, and asks for no microphone", () => {
  const p = plist("d", "s");
  assert.match(p, /<key>NSCameraUsageDescription<\/key><string>[^<]*iPhone[^<]*<\/string>/);
  assert.ok(!/NSMicrophoneUsageDescription/.test(p));
});

test("the shim's wait is longer than anything the app lets a request run", () => {
  const c = readFileSync(src, "utf8");
  assert.equal(Number(c.match(/#define APP_DEADLINE_S (\d+)/)[1]), APP_DEADLINE_S);
  assert.ok(SHIM_TIMEOUT_MS >= (APP_DEADLINE_S + 60) * 1000);
  // install-watch: watch lookup (30) then the install (600), all inside the deadline
  assert.ok(30 + 600 <= APP_DEADLINE_S);
  assert.match(c, /if \(timeout_s > left\) timeout_s = \(int\)left;/);
  // record-iphone: ask for the grant, find the iPhone, start, the longest recording, finish the file
  const h = readFileSync(join(here, "..", "appledev", "record.h"), "utf8");
  const k = (name) => Number(h.match(new RegExp(`#define ${name} (\\d+)`))[1]);
  assert.equal(k("REC_MAX_S"), 600);
  assert.ok(k("REC_ASK_S") + 2 * k("REC_FIND_S") + k("REC_MAX_S") + k("REC_FINISH_S") < APP_DEADLINE_S);
  assert.match(readFileSync(rec, "utf8"), /time\(0\) \+ REC_ASK_S \+ 2 \* REC_FIND_S \+ seconds \+ REC_FINISH_S > deadline/);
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

test("watch-udid fallback: pymobiledevice3 runs in the shim, unprivileged, and only UDID-shaped strings pass", () => {
  assert.deepEqual(parseCompanionList('[\n "00008310-001A30A011EA601E"\n]'), ["00008310-001A30A011EA601E"]);
  assert.deepEqual(parseCompanionList('["; rm -rf /", 3, "00008310-001A30A011EA601E"]'), ["00008310-001A30A011EA601E"]);
  assert.deepEqual(parseCompanionList("not json"), []);
  let seen;
  const udids = watchUdidFallback({ home: "/h", runner: (cmd, args, opts) => { seen = { cmd, args, opts }; return { status: 0, stdout: '["00008310-001A30A011EA601E"]' }; } });
  assert.deepEqual(udids, ["00008310-001A30A011EA601E"]);
  assert.equal(seen.cmd, "/h/.local/share/pymobiledevice3/bin/pymobiledevice3");
  assert.deepEqual(seen.args, ["companion", "list"]);
  assert.deepEqual(Object.keys(seen.opts.env).sort(), ["HOME", "PATH"]);
  assert.deepEqual(watchUdidFallback({ home: "/h", runner: () => ({ status: 1, stdout: "" }) }), []);
});
