#!/usr/bin/env node
// Build, sign and install ~/Applications/appledev.app, and put the CLI shim at
// ~/.local/bin/appledev. Signed with an own self-signed identity in a keychain
// of its own (as ciqkit.app does), so macOS' privacy grants, which key on the
// certificate, survive a rebuild. Touches no System Settings and no TCC data.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const BUNDLE_ID = "io.github.johanneshoh.appledev";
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

function createIdentity() {
  mkdirSync(signDir, { recursive: true, mode: 0o700 });
  chmodSync(signDir, 0o700);
  const password = randomBytes(24).toString("hex");
  writeFileSync(join(signDir, "password"), password, { mode: 0o600 });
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
    sec("set-keychain-settings", kc);
    sec("unlock-keychain", "-p", password, kc);
    sec("import", p12, "-k", kc, "-P", "appledev", "-f", "pkcs12", "-T", "/usr/bin/codesign");
    sec("set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", password, kc);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function identity() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const pw = readFileSync(join(signDir, "password"), "utf8").trim();
      sec("unlock-keychain", "-p", pw, kc);
      const out = sec("find-certificate", "-c", CN, "-Z", kc).stdout;
      const m = out.match(/SHA-1 hash:\s*([0-9A-F]+)/);
      if (m) return m[1];
    } catch (e) { if (attempt) throw e; }
    createIdentity();
  }
  throw new Error("no signing identity");
}

const keychains = () => sec("list-keychains", "-d", "user").stdout.split("\n").map((l) => l.trim().replace(/^"|"$/g, "")).filter(Boolean);

function sign(bundle, cert) {
  // codesign only finds identities through the search list: ours is on it just while signing.
  const listed = keychains();
  const added = !listed.includes(kc);
  if (added) sec("list-keychains", "-d", "user", "-s", ...listed, kc);
  try { run("codesign", ["--sign", cert, "--force", "--identifier", BUNDLE_ID, bundle]); }
  finally { if (added) sec("list-keychains", "-d", "user", "-s", ...keychains().filter((k) => k !== kc)); }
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

function plistDigest() {
  try { return execFileSync("/usr/bin/plutil", ["-extract", "AppleDevDigest", "raw", join(app, "Contents", "Info.plist")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return null; }
}

function main() {
  if (process.platform !== "darwin") throw new Error("appledev.app is macOS only");
  if (existsSync(app) && plistDigest() === null) throw new Error(`${app} exists and is not ours; move it away first`);
  const signer = identity();
  const digest = createHash("sha256").update(source).update(signer).update(plist("", "")).digest("hex");
  if (plistDigest() === digest && !process.argv.includes("--force")) {
    console.log(`already up to date: ${app}`);
  } else {
    mkdirSync(appDir, { recursive: true });
    const tmp = mkdtempSync(join(appDir, ".appledev-app-"));
    try {
      const staged = join(tmp, "appledev.app");
      mkdirSync(join(staged, "Contents", "MacOS"), { recursive: true });
      run("clang", ["-O2", "-Wall", "-o", join(staged, "Contents", "MacOS", "appledev"), join(here, "appledev.c"), ...FRAMEWORKS]);
      writeFileSync(join(staged, "Contents", "Info.plist"), plist(digest, signer));
      sign(staged, signer);
      if (existsSync(app)) renameSync(app, join(tmp, "old.app"));
      renameSync(staged, app);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
    console.log(`built: ${app}`);
  }
  // The CLI shim, self-contained.
  const bin = join(HOME, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const shim = join(bin, "appledev");
  try { if (lstatSync(shim).isSymbolicLink()) unlinkSync(shim); } catch { /* none */ }
  copyFileSync(join(here, "appledev.mjs"), shim);
  chmodSync(shim, 0o755);
  console.log(`cli: ${shim}`);
}

try { main(); } catch (e) { console.error(`build: ${e.message}`); process.exit(1); }
