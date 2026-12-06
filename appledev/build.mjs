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
//     --secret APPLEDEV_SIGNING_PASSWORD=appledev-signing-password -- node appledev/build.mjs
// The keychain is locked again as soon as codesign is done. The first build
// (or the first one after an older build left a password file) stores a new
// password in the vault itself.
//
// pymobiledevice3 (a per-user Python install any same-user process can edit) is
// pinned: its venv and the interpreter's tree are hashed here and the digest is
// compiled into the app, which refuses to run it when it no longer matches.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
const FRAMEWORKS = ["-framework", "ApplicationServices", "-framework", "CoreFoundation"];

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed:\n${(r.stderr || r.stdout || "").trim()}`);
  return r;
};
const sec = (...a) => run("security", a);

const legacyPasswordFile = join(signDir, "password");
const newPassword = () => randomBytes(24).toString("hex");
const vaultPut = (pw) => run("wp-secret", ["put", VAULT_ID, "--stdin", "--no-lease", "--why",
  "appledev.app signing keychain password: re-signing needs the owner"], { input: pw });

function createIdentity() {
  mkdirSync(signDir, { recursive: true, mode: 0o700 });
  chmodSync(signDir, 0o700);
  const password = newPassword();
  vaultPut(password);   // first: a failure here leaves nothing behind
  const tmp = mkdtempSync(join(signDir, ".new-"));
  try {
    const cfg = join(tmp, "cfg");
    writeFileSync(cfg, `[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=${CN}\n` +
      "[ext]\nbasicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n");
    const key = join(tmp, "key.pem"), crt = join(tmp, "crt.pem"), p12 = join(tmp, "id.p12");
    // /usr/bin/openssl (LibreSSL): OpenSSL 3 writes a PKCS#12 `security import` cannot read.
    run("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", crt, "-days", "36500", "-config", cfg]);
    run("/usr/bin/openssl", ["pkcs12", "-export", "-inkey", key, "-in", crt, "-out", p12, "-passout", "pass:appledev"]);
    if (existsSync(kc)) unlinkSync(kc);
    sec("create-keychain", "-p", password, kc);
    sec("set-keychain-settings", "-t", "120", kc);   // and locked again after every build
    sec("unlock-keychain", "-p", password, kc);
    sec("import", p12, "-k", kc, "-P", "appledev", "-f", "pkcs12", "-T", "/usr/bin/codesign");
    sec("set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", password, kc);
    sec("lock-keychain", kc);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

// An older build kept the password in a file beside the keychain, readable by
// every process of this user. Move the keychain to a new password held only in
// the vault, then delete the file.
function migrateLegacyPassword() {
  const old = readFileSync(legacyPasswordFile, "utf8").trim();
  const fresh = newPassword();
  sec("set-keychain-password", "-o", old, "-p", fresh, kc);
  try { vaultPut(fresh); }
  catch (e) { sec("set-keychain-password", "-o", fresh, "-p", old, kc); throw e; }
  unlinkSync(legacyPasswordFile);
  console.log(`moved the signing password into the vault (${VAULT_ID}) and deleted ${legacyPasswordFile}`);
  return fresh;
}

/** The certificate hash. Public: needs no password. */
function identity() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = sec("find-certificate", "-c", CN, "-Z", kc).stdout;
      const m = out.match(/SHA-1 hash:\s*([0-9A-F]+)/);
      if (m) return m[1];
    } catch (e) { if (attempt) throw e; }
    createIdentity();
  }
  throw new Error("no signing identity");
}

let migrated = null;
function signingPassword() {
  if (migrated) return migrated;
  if (existsSync(legacyPasswordFile)) return (migrated = migrateLegacyPassword());
  const pw = (process.env.APPLEDEV_SIGNING_PASSWORD || "").trim();
  if (!pw) {
    throw new Error("signing needs the keychain password from the vault (one fingerprint):\n" +
      `  wp-secret exec --why "rebuild appledev.app" --secret APPLEDEV_SIGNING_PASSWORD=${VAULT_ID} -- node appledev/build.mjs`);
  }
  return pw;
}

const keychains = () => sec("list-keychains", "-d", "user").stdout.split("\n").map((l) => l.trim().replace(/^"|"$/g, "")).filter(Boolean);

/** codesign's arguments. `--options runtime` is the hardened runtime: without
 *  it dyld honours DYLD_INSERT_LIBRARIES in the app itself, which any process
 *  can set through `open --env`, and the injected code would hold the grants.
 *  No entitlement is added that would switch that protection off. */
export function codesignArgs(cert, bundle) {
  return ["--sign", cert, "--force", "--options", "runtime", "--identifier", BUNDLE_ID, bundle];
}

function sign(bundle, cert) {
  const pw = signingPassword();
  // codesign only finds identities through the search list: ours is on it just while signing.
  const listed = keychains();
  const added = !listed.includes(kc);
  if (added) sec("list-keychains", "-d", "user", "-s", ...listed, kc);
  try {
    sec("unlock-keychain", "-p", pw, kc);
    sec("set-keychain-settings", "-t", "120", kc);   // if this process dies, it locks itself
    run("codesign", codesignArgs(cert, bundle));
  } finally {
    spawnSync("security", ["lock-keychain", kc]);
    if (added) sec("list-keychains", "-d", "user", "-s", ...keychains().filter((k) => k !== kc));
  }
}

const source = readFileSync(join(here, "appledev.c"));
const plist = (digest, signer) => `<?xml version="1.0" encoding="UTF-8"?>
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
<key>AppleDevDigest</key><string>${digest}</string>
<key>AppleDevSigning</key><string>${signer}</string>
</dict></plist>
`;

const PMD_DIR = join(HOME, ".local", "share", "pymobiledevice3");

/** The trees the app pins (the venv, the interpreter's install) and their digest,
 *  or null when pymobiledevice3 is not installed (the watch commands then refuse). */
function pinPmd(tmp) {
  if (!existsSync(join(PMD_DIR, "bin", "pymobiledevice3"))) return null;
  const python = realpathSync(join(PMD_DIR, "bin", "python3"));
  const roots = `${PMD_DIR}:${dirname(dirname(python))}`;
  const tool = join(tmp, "digest");
  run("clang", ["-O2", "-DAPPLEDEV_DIGEST_TOOL", "-o", tool, join(here, "appledev.c"), ...FRAMEWORKS]);
  const digest = run(tool, [roots]).stdout.trim();
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("could not hash pymobiledevice3");
  return { roots, python, digest };
}

function plistDigest() {
  try { return execFileSync("/usr/bin/plutil", ["-extract", "AppleDevDigest", "raw", join(app, "Contents", "Info.plist")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return null; }
}

export function main() {
  if (process.platform !== "darwin") throw new Error("appledev.app is macOS only");
  if (existsSync(app) && plistDigest() === null) throw new Error(`${app} exists and is not ours; move it away first`);
  if (existsSync(kc) && existsSync(legacyPasswordFile)) signingPassword();   // retire the on-disk password now
  const signer = identity();
  mkdirSync(appDir, { recursive: true });
  const tmp = mkdtempSync(join(appDir, ".appledev-app-"));
  try {
    const pin = pinPmd(tmp);
    const digest = createHash("sha256").update(source).update(signer).update(plist("", ""))
      .update(JSON.stringify(pin)).update("runtime").digest("hex");
    if (plistDigest() === digest && !process.argv.includes("--force")) {
      console.log(`already up to date: ${app}`);
    } else {
      const staged = join(tmp, "appledev.app");
      mkdirSync(join(staged, "Contents", "MacOS"), { recursive: true });
      const defs = pin ? [`-DPMD_ROOTS="${pin.roots}"`, `-DPMD_DIGEST="${pin.digest}"`, `-DPMD_PYTHON="${pin.python}"`] : [];
      run("clang", ["-O2", "-Wall", ...defs, "-o", join(staged, "Contents", "MacOS", "appledev"), join(here, "appledev.c"), ...FRAMEWORKS]);
      writeFileSync(join(staged, "Contents", "Info.plist"), plist(digest, signer));
      sign(staged, signer);
      if (existsSync(app)) renameSync(app, join(tmp, "old.app"));
      renameSync(staged, app);
      console.log(`built: ${app}${pin ? "" : " (pymobiledevice3 not installed: watch commands will refuse)"}`);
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
