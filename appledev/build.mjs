#!/usr/bin/env node
// Build, sign and install ~/Applications/appledev.app, and put the CLI shim at
// ~/.local/bin/appledev. Signed with an own self-signed identity in a keychain
// of its own (as ciqkit.app does), so macOS' privacy grants, which key on the
// certificate, survive a rebuild. Touches no System Settings and no TCC data.
//
// The keychain password is NOT on disk: it lives in the owner's vault and a
// build is the one thing that needs it, so re-signing (and so impersonating the
// app the grants belong to) takes the owner's fingerprint:
//   wp-secret exec --why "rebuild appledev.app" \
//     --as-tmpfile APPLEDEV_SIGNING_PASSWORD_FILE=appledev-signing-password -- node appledev/build.mjs
// The keychain is locked again as soon as codesign is done. The password never
// appears in a process's arguments (`security -i` takes it on stdin), and the
// keychain stays unlocked only for the one codesign call. It is not rotated: a
// copy of the keychain file keeps its old password, so a rotation spends nothing
// and a kill between changing it and storing it would lose the keychain. An
// older build left a password file beside the keychain: any process of this
// user may have copied both, so that identity is replaced by a new one (before
// the owner has given any grant to the old one, which would be lost).
//
// Every tool runs by absolute path with a scrubbed environment (the signing
// password is removed from this process's own environment first), and the build
// refuses to compile an appledev/ folder with uncommitted changes (a same-user
// process could have edited appledev.c) unless told --allow-dirty.
//
// The app runs no program of the owner's (the watch UDID comes from devicectl),
// so there is nothing user-writable to pin.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The signing password comes as a FILE the vault writes (--as-tmpfile), never
// as an environment value: macOS serves a process's starting environment to
// every process of the same user (`ps -E`), whatever node later deletes. The
// file is read and deleted at once, so it exists for milliseconds, not the build.
function takePasswordFile() {
  const f = process.env.APPLEDEV_SIGNING_PASSWORD_FILE;
  delete process.env.APPLEDEV_SIGNING_PASSWORD_FILE;
  if (!f) return "";
  try { return readFileSync(f, "utf8").trim(); } finally { try { unlinkSync(f); } catch { /* the vault cleans it */ } }
}
if (process.env.APPLEDEV_SIGNING_PASSWORD) {
  delete process.env.APPLEDEV_SIGNING_PASSWORD;
  console.error("appledev build: refusing the password as an environment value (readable with `ps -E`); use --as-tmpfile APPLEDEV_SIGNING_PASSWORD_FILE=appledev-signing-password");
  process.exit(64);
}
const envPassword = takePasswordFile();

const here = dirname(fileURLToPath(import.meta.url));
// The account database, never $HOME: the app itself reads its home the same way.
const HOME = userInfo().homedir;
export const BUNDLE_ID = "io.github.johanneshoh.appledev";
const VAULT_ID = "appledev-signing-password";
const CN = "appledev local code signing";
const appDir = process.env.APPLEDEV_APP_DIR || join(HOME, "Applications");
const app = join(appDir, "appledev.app");
const signDir = process.env.APPLEDEV_SIGNING_DIR || join(HOME, "Library", "Application Support", "appledev", "signing");
const kc = join(signDir, "appledev-signing.keychain-db");
/** The app's sources (record.m is Objective-C for AVFoundation) and what they link. */
export const SOURCES = ["appledev.c", "record.m"];
const HEADERS = ["record.h"];
export const FRAMEWORKS = ["-framework", "ApplicationServices", "-framework", "CoreFoundation", "-framework", "AVFoundation",
  "-framework", "CoreMediaIO", "-framework", "CoreMedia", "-framework", "Foundation"];
/** clang's arguments after the compiler: the build and the tests compile the same way. */
export function compileArgs(out, extra = [], dir = here) {
  return [...extra, "-Wall", "-fobjc-arc", "-o", out, ...SOURCES.map((f) => join(dir, f)), ...FRAMEWORKS];
}

// Apple's tools by absolute path (a bare name would be looked up on a PATH whose
// first folder a same-user process can write), with a fresh environment.
const SYS_ENV = { HOME, USER: userInfo().username, LANG: "en_US.UTF-8", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
const SECURITY = "/usr/bin/security", CODESIGN = "/usr/bin/codesign", CLANG = "/usr/bin/clang", GIT = "/usr/bin/git";
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", env: cmd.startsWith("/usr/") ? SYS_ENV : process.env, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed:\n${(r.stderr || r.stdout || "").trim()}`);
  return r;
};
const sec = (...a) => run(SECURITY, a);

/** `security` commands that carry the keychain password, sent on stdin to
 *  `security -i` so the password is never in a process's arguments (any process
 *  of this user can read those with `ps`). `security -i` exits 0 even when a
 *  command fails; it reports "<command>: returned <code>" on stderr instead. */
export function secureLine(args) {
  for (const a of args) if (/["\\\n\r]/.test(a)) throw new Error(`security: refusing an argument with a quote, backslash or newline: ${a}`);
  return args.map((a) => `"${a}"`).join(" ");
}
export function secInteractive(commands, { tool = SECURITY, env = SYS_ENV } = {}) {
  const r = spawnSync(tool, ["-i"], { encoding: "utf8", env, input: commands.map(secureLine).join("\n") + "\n" });
  const failed = /returned -?\d+/.test(r.stderr || "");
  if (r.status !== 0 || failed) {
    throw new Error(`security ${commands.map((c) => c[0]).join(", ")} failed:\n${(r.stderr || r.stdout || "").trim()}`);
  }
  return r;
}

const legacyPasswordFile = join(signDir, "password");
const newPassword = () => randomBytes(24).toString("hex");
// The owner's own wp-secret by absolute path, not whatever PATH finds first.
const WP_SECRET = join(HOME, ".local", "bin", "wp-secret");
const vaultPut = (pw) => run(WP_SECRET, ["put", VAULT_ID, "--stdin", "--no-lease", "--why",
  "appledev.app signing keychain password: re-signing needs the owner"], { input: pw });

let knownPassword = null;   // the password of a keychain made by this run (already in the vault)

/** A new identity: a new key, certificate, keychain and vault password. Built
 *  beside the old keychain and moved into place only once the vault holds the
 *  password, so a failure leaves the old one working. */
function createIdentity() {
  mkdirSync(signDir, { recursive: true, mode: 0o700 });
  chmodSync(signDir, 0o700);
  const password = newPassword();
  const tmp = mkdtempSync(join(signDir, ".new-"));
  try {
    const cfg = join(tmp, "cfg"), nk = join(tmp, "new.keychain-db");
    writeFileSync(cfg, `[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=${CN}\n` +
      "[ext]\nbasicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n");
    const key = join(tmp, "key.pem"), crt = join(tmp, "crt.pem"), p12 = join(tmp, "id.p12");
    // /usr/bin/openssl (LibreSSL): OpenSSL 3 writes a PKCS#12 `security import` cannot read.
    run("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", crt, "-days", "36500", "-config", cfg]);
    run("/usr/bin/openssl", ["pkcs12", "-export", "-inkey", key, "-in", crt, "-out", p12, "-passout", "pass:appledev"]);
    secInteractive([["create-keychain", "-p", password, nk]]);
    sec("set-keychain-settings", "-t", "120", nk);   // and locked again after every build
    secInteractive([["unlock-keychain", "-p", password, nk]]);
    sec("import", p12, "-k", nk, "-P", "appledev", "-f", "pkcs12", "-T", CODESIGN);
    secInteractive([["set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", password, nk]]);
    sec("lock-keychain", nk);
    vaultPut(password);
    renameSync(nk, kc);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  knownPassword = password;
}

// An older build kept the password in a file beside the keychain, readable by
// every process of this user: that keychain and password may be copied already,
// and a changed password does not undo a copy. Replace the identity.
function retireLegacyPassword() {
  createIdentity();
  unlinkSync(legacyPasswordFile);
  console.log(`replaced the signing identity (the old one's password was on disk); the password is in the vault (${VAULT_ID}), ${legacyPasswordFile} is deleted.\n` +
    "Privacy grants given to an older appledev.app no longer apply: switch them on again for the new build.");
}

/** The certificate hash. Public: needs no password. */
function identity() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = sec("find-certificate", "-c", CN, "-Z", kc).stdout;
      const m = out.match(/SHA-1 hash:\s*([0-9A-F]+)/);
      if (m) return m[1];
    } catch (e) {
      // An existing keychain that cannot be read is a problem to look at, never a
      // reason to replace it: that would drop the identity the grants belong to.
      if (existsSync(kc)) throw new Error(`cannot read the signing certificate from ${kc}; not replacing it:\n${e.message}`);
      if (attempt) throw e;
    }
    if (existsSync(kc)) throw new Error(`${kc} holds no "${CN}" certificate; not replacing it`);
    createIdentity();
  }
  throw new Error("no signing identity");
}

function signingPassword() {
  if (knownPassword) return knownPassword;
  if (!envPassword) {
    throw new Error("signing needs the keychain password from the vault (one fingerprint):\n" +
      `  wp-secret exec --why "rebuild appledev.app" --as-tmpfile APPLEDEV_SIGNING_PASSWORD_FILE=${VAULT_ID} -- node appledev/build.mjs`);
  }
  return envPassword;
}

const keychains = () => sec("list-keychains", "-d", "user").stdout.split("\n").map((l) => l.trim().replace(/^"|"$/g, "")).filter(Boolean);

/** Two entitlements, the ones the hardened runtime blocks without: Apple events
 *  to Xcode and System Events (open-devices), and the camera (record-iphone; the
 *  iPhone's screen is a capture device). Nothing that re-enables DYLD
 *  injection, unsigned code or unvalidated libraries, and no microphone: the
 *  recording is video only. */
export const ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.security.automation.apple-events</key><true/>
<key>com.apple.security.device.camera</key><true/>
</dict></plist>
`;

/** codesign's arguments. `--options runtime` is the hardened runtime: without
 *  it dyld honours DYLD_INSERT_LIBRARIES in the app itself, which any process
 *  can set through `open --env`, and the injected code would hold the grants. */
export function codesignArgs(cert, bundle, entitlements) {
  return ["--sign", cert, "--force", "--options", "runtime", ...(entitlements ? ["--entitlements", entitlements] : []),
    "--identifier", BUNDLE_ID, bundle];
}

function sign(bundle, cert, entitlements) {
  const pw = signingPassword();
  // codesign only finds identities through the search list: ours is on it just while signing.
  const listed = keychains();
  const added = !listed.includes(kc);
  if (added) sec("list-keychains", "-d", "user", "-s", ...listed, kc);
  try {
    secInteractive([["unlock-keychain", "-p", pw, kc]]);
    sec("set-keychain-settings", "-t", "120", kc);   // if this process dies, it locks itself
    run(CODESIGN, codesignArgs(cert, bundle, entitlements));
  } finally {
    spawnSync(SECURITY, ["lock-keychain", kc], { env: SYS_ENV });
    if (added) sec("list-keychains", "-d", "user", "-s", ...keychains().filter((k) => k !== kc));
  }
}

const source = Buffer.concat([...SOURCES, ...HEADERS].map((f) => readFileSync(join(here, f))));
/** The app's Info.plist. */
export const plist = (digest, signer) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
<key>CFBundleName</key><string>appledev</string>
<key>CFBundleDisplayName</key><string>appledev</string>
<key>CFBundleExecutable</key><string>appledev</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
<key>NSAppleEventsUsageDescription</key><string>appledev opens Xcode's Devices and Simulators window.</string>
<key>NSCameraUsageDescription</key><string>appledev records the screen of the iPhone connected by USB, as QuickTime does.</string>
<key>AppleDevDigest</key><string>${digest}</string>
<key>AppleDevSigning</key><string>${signer}</string>
</dict></plist>
`;

/** Files under `dir` that git does not hold as committed (changed or untracked), or throws. */
export function dirtyFiles(dir, git = GIT) {
  const r = spawnSync(git, ["-C", dir, "status", "--porcelain", "--untracked-files=all", "--", "."], { encoding: "utf8", env: SYS_ENV });
  if (r.status !== 0) throw new Error(`cannot tell whether ${dir} is committed (git: ${(r.stderr || "").trim()})`);
  return r.stdout.split("\n").filter(Boolean);
}

function plistDigest() {
  try { return execFileSync("/usr/bin/plutil", ["-extract", "AppleDevDigest", "raw", join(app, "Contents", "Info.plist")], { encoding: "utf8", env: SYS_ENV, stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return null; }
}

export function main() {
  if (process.platform !== "darwin") throw new Error("appledev.app is macOS only");
  if (!process.argv.includes("--allow-dirty")) {
    const dirty = dirtyFiles(here);
    if (dirty.length) {
      throw new Error(`appledev/ has changes that are not committed; a build signs whatever is on disk:\n  ${dirty.join("\n  ")}\n` +
        "Commit them (after reading the diff), or pass --allow-dirty if you made them.");
    }
  }
  if (existsSync(app) && plistDigest() === null) throw new Error(`${app} exists and is not ours; move it away first`);
  if (existsSync(legacyPasswordFile)) retireLegacyPassword();
  const signer = identity();
  mkdirSync(appDir, { recursive: true });
  const tmp = mkdtempSync(join(appDir, ".appledev-app-"));
  try {
    const digest = createHash("sha256").update(source).update(signer).update(plist("", ""))
      .update(ENTITLEMENTS).update("runtime").digest("hex");
    if (plistDigest() === digest && !process.argv.includes("--force")) {
      console.log(`already up to date: ${app}`);
    } else {
      const staged = join(tmp, "appledev.app");
      mkdirSync(join(staged, "Contents", "MacOS"), { recursive: true });
      run(CLANG, compileArgs(join(staged, "Contents", "MacOS", "appledev"), ["-O2"]));
      writeFileSync(join(staged, "Contents", "Info.plist"), plist(digest, signer));
      const ents = join(tmp, "entitlements.plist");
      writeFileSync(ents, ENTITLEMENTS);
      sign(staged, signer, ents);
      if (existsSync(app)) renameSync(app, join(tmp, "old.app"));
      renameSync(staged, app);
      console.log(`built: ${app}`);
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  // The CLI shim, self-contained.
  const bin = join(HOME, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const shim = join(bin, "appledev");
  try { if (lstatSync(shim).isSymbolicLink()) unlinkSync(shim); } catch { /* none */ }
  copyFileSync(join(here, "appledev.mjs"), shim);
  chmodSync(shim, 0o755);
  console.log(`cli: ${shim}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (e) { console.error(`build: ${e.message}`); process.exit(1); }
}
