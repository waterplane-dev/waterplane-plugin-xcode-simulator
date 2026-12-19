import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootedSeconds, deviceUsers, failure, formatRunning, isDeviceId, isUdid, listBooted, loadPick, makeRun, parseBooted, parseDevices, parseEtime, parsePs,
  ALL, chipRow, CHOOSE, DONE, isChipId, EXCLUDED_MAX, loadExcluded, MORE, saveExcluded, TICK, pickUdid, readTile, resolveXcrun, RunFailed, runningApps, runtimeName, savePick, shutdownShown, sweepFrames, USERS_MAX,
} from "../simulator.mjs";

const PHONE = "E9E71011-1D86-4E5E-AB59-FA01C0C4E4A8";
const WATCH = "0ADA406A-A437-420C-B7D5-BEC666E75CBC";
const IPAD = "92136F6E-4273-4A2C-869B-3106933FB157";

/** Shaped like real `xcrun simctl list devices booted -j` (Xcode 27). */
const listing = (...devs) => JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.watchOS-27-0": devs.filter((d) => d.os === "watch").map(({ os, ...d }) => d),
    "com.apple.CoreSimulator.SimRuntime.iOS-27-0": devs.filter((d) => d.os !== "watch").map(({ os, ...d }) => d),
  },
});
const phone = { os: "ios", udid: PHONE, name: "iPhone 18 Pro", state: "Booted", deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro" };
const watch = { os: "watch", udid: WATCH, name: "Apple Watch Series 12 (46mm)", state: "Booted", deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.Apple-Watch-Series-12-46mm" };
/** Real devices, shaped like `xcrun devicectl list devices -q -j -` (devicectl 651, Xcode 27). */
const IPHONE = "00008110-001470C92647801E";
const AWATCH = "00008310-001A30A011EA601E";
const real = (udid, name, platform, deviceType, marketingName, { state = "connected", reality = "physical", version = "27.2.1" } = {}) => ({
  identifier: "57BE5072-A2AC-5F19-8E64-45B118D43066",
  deviceProperties: { name, osVersionNumber: version },
  hardwareProperties: { udid, platform, reality },
  properties: {
    connection: { state, transportType: "wired" },
    hardware: { udid, platform, reality, deviceType, marketingName },
    software: { osVersionNumber: { stringValue: version } },
    state: { bootState: "booted", name },
  },
});
const iphone = real(IPHONE, "Johannes’s iPhone", "iOS", "iPhone", "iPhone 13 mini");
const awatch = real(AWATCH, "Johannes’s Apple Watch", "watchOS", "appleWatch", "Apple Watch Series 10");
const devlist = (...devs) => JSON.stringify({ info: { outcome: "success" }, result: { devices: devs } });
const ipad = { os: "ios", udid: IPAD, name: "iPad Pro 13-inch (M5)", state: "Booted", deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5" };

test("runtime names: iOS, iPadOS on an iPad, watchOS; null for a key of another shape", () => {
  assert.equal(runtimeName("com.apple.CoreSimulator.SimRuntime.iOS-27-0"), "iOS 27.0");
  assert.equal(runtimeName("com.apple.CoreSimulator.SimRuntime.iOS-26-2", "com.apple.CoreSimulator.SimDeviceType.iPad-Air-11-inch-M4"), "iPadOS 26.2");
  assert.equal(runtimeName("com.apple.CoreSimulator.SimRuntime.watchOS-27-0"), "watchOS 27.0");
  assert.equal(runtimeName("junk"), null);
});

test("the booted listing: only Booted rows with a UDID; null for text that is not the listing", () => {
  const text = listing(phone, watch, { ...ipad, state: "Shutdown" }, { os: "ios", name: "no id", state: "Booted" });
  assert.deepEqual(parseBooted(text), [
    { udid: WATCH, name: "Apple Watch Series 12 (46mm)", runtime: "watchOS 27.0" },
    { udid: PHONE, name: "iPhone 18 Pro", runtime: "iOS 27.0" },
  ]);
  assert.deepEqual(parseBooted(listing()), []);
  assert.equal(parseBooted("xcrun: error"), null);
  assert.equal(parseBooted("{}"), null);
  assert.ok(isUdid(PHONE));
  assert.ok(!isUdid("booted"));
  assert.ok(!isUdid(PHONE.toLowerCase()));
});

test("xcrun: the setting only when it exists, else /usr/bin/xcrun", () => {
  assert.equal(resolveXcrun("", (p) => p === "/usr/bin/xcrun"), "/usr/bin/xcrun");
  assert.equal(resolveXcrun("/opt/homebrew/bin/xcrun", () => false), null);
  assert.equal(resolveXcrun(" /opt/homebrew/bin/xcrun ", () => true), "/opt/homebrew/bin/xcrun");
  assert.equal(resolveXcrun("/Applications/Xcode-beta.app/Contents/Developer/usr/bin/xcrun", () => true), "/Applications/Xcode-beta.app/Contents/Developer/usr/bin/xcrun");
  assert.equal(resolveXcrun("", () => false), null);
});

const DEV = (u) => `/Users/me/Library/Developer/CoreSimulator/Devices/${u}`;
const PS_ROWS = [
  { pid: 500, ppid: 1, etime: "01:02:03", cmd: `launchd_sim ${DEV(PHONE)}/data/var/run/launchd_bootstrap.plist`, exe: "/Library/Developer/CoreSimulator/Volumes/iOS_27A/RuntimeRoot/sbin/launchd_sim" },
  { pid: 501, ppid: 500, etime: "01:02:00", cmd: `${DEV(PHONE)}/data/Containers/Bundle/Application/X/Demo.app/Demo` },
  { pid: 600, ppid: 1, etime: "05:00", cmd: `launchd_sim ${DEV(WATCH)}/data/var/run/launchd_bootstrap.plist`, exe: "launchd_sim" },
  { pid: 700, ppid: 90, etime: "00:30", cmd: `/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild test -scheme App -destination id=${PHONE}` },
  { pid: 701, ppid: 90, etime: "00:30", cmd: "/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild test -scheme App -destination platform=iOS Simulator,name=iPhone 18 Pro,OS=27.0" },
  { pid: 702, ppid: 90, etime: "00:30", cmd: "xcrun simctl launch booted com.example.app" },
  { pid: 703, ppid: 90, etime: "00:30", cmd: "xcrun simctl list devices" },
  { pid: 704, ppid: 4242, etime: "00:01", cmd: `xcrun simctl io ${PHONE} screenshot /tmp/x.png` },
  { pid: 705, ppid: 90, etime: "00:30", cmd: `flutter run -d ${WATCH}` },
  { pid: 706, ppid: 90, etime: "00:30", cmd: "xcodebuild test -destination platform=iOS Simulator,name=iPhone 18 Pro Max" },
];

test("about: the app that runs in that simulator, never its widgets or another simulator's, said as running", () => {
  const widget = { pid: 502, ppid: 500, etime: "00:10", cmd: `${DEV(PHONE)}/data/Containers/Bundle/Application/X/Demo.app/PlugIns/W.appex/W` };
  const spaced = { pid: 503, ppid: 500, etime: "00:10", cmd: "x", exe: `${DEV(PHONE)}/data/Containers/Bundle/Application/Y/My App.app/My App` };
  assert.equal(runningApps([...PS_ROWS, widget], PHONE), "Demo running");
  assert.equal(runningApps([...PS_ROWS, spaced], PHONE), "Demo and My App running");
  assert.equal(runningApps([widget], PHONE), null);
  assert.equal(runningApps(PS_ROWS, WATCH), null);
});

test("booted for: the one launchd_sim with the UDID, never a guess", () => {
  assert.equal(bootedSeconds(PS_ROWS, PHONE), 3723);
  assert.equal(bootedSeconds(PS_ROWS, WATCH), 300);
  assert.equal(bootedSeconds(PS_ROWS, IPAD), null);
  assert.equal(bootedSeconds([...PS_ROWS, PS_ROWS[0]], PHONE), null);
  assert.equal(formatRunning(3723), "Running for 1 h 2 min");
  assert.equal(parseEtime("2-00:00:01"), 2 * 86400 + 1);
  assert.deepEqual(parsePs("  12   1 01:02 /bin/x -y\njunk"), [{ pid: 12, ppid: 1, etime: "01:02", cmd: "/bin/x -y" }]);
});

test("users: the UDID named, a unique name in a destination, `booted` only when it is the only one; never the simulator's own processes or this plugin's calls", () => {
  const pids = (o) => deviceUsers(PS_ROWS, { udid: PHONE, name: "iPhone 18 Pro", ownPid: 4242, ...o }).map((u) => u.pid);
  assert.deepEqual(pids({ unique: true, single: true }), [700, 701, 702]);
  assert.deepEqual(pids({ unique: false, single: false }), [700]);
  assert.deepEqual(deviceUsers(PS_ROWS, { udid: WATCH, name: "Apple Watch Series 12 (46mm)", unique: true, single: false, ownPid: 4242 }).map((u) => u.pid), [705]);
  assert.deepEqual(deviceUsers(PS_ROWS, { udid: null }), []);
  const many = Array.from({ length: 40 }, (_, i) => ({ pid: 1000 + i, ppid: 9, etime: "1:00", cmd: `xcodebuild -destination id=${PHONE}` }));
  assert.equal(deviceUsers(many, { udid: PHONE }).length, USERS_MAX);
});

test("pick: tile pick while booted, else the setting, else the first; the button wants exactly one", () => {
  const udids = [PHONE, WATCH];
  assert.equal(pickUdid({ udids, picked: WATCH }), WATCH);
  assert.equal(pickUdid({ udids, picked: IPAD, wanted: "" }), PHONE);
  assert.equal(pickUdid({ udids, wanted: IPAD }), null);
  assert.equal(pickUdid({ udids, onlyOne: true }), null);
  assert.equal(pickUdid({ udids: [WATCH], onlyOne: true }), WATCH);
  const dir = mkdtempSync(join(tmpdir(), "xs-pick-"));
  try {
    savePick(dir, WATCH);
    assert.equal(loadPick(dir), WATCH);
    savePick(dir, null);
    assert.equal(loadPick(dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9]);
/** A 2×1 BMP as sips writes one: 32-bit BI_BITFIELDS, V5 header, top-down. Left pixel red, right blue. */
const BMP = (() => {
  const b = Buffer.alloc(138 + 8);
  b.write("BM", 0, "latin1"); b.writeUInt32LE(b.length, 2); b.writeUInt32LE(138, 10); b.writeUInt32LE(124, 14);
  b.writeInt32LE(2, 18); b.writeInt32LE(-1, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(32, 28); b.writeUInt32LE(3, 30);
  b.writeUInt32LE(0x00ff0000, 54); b.writeUInt32LE(0x0000ff00, 58); b.writeUInt32LE(0x000000ff, 62); b.writeUInt32LE(0xff000000, 66);
  b.writeUInt32LE(0xffff0000, 138); b.writeUInt32LE(0xff0000ff, 142);
  return b;
})();

/** A fake run: answers by the command, and records every call. `shots` writes nothing on disk: readFile is faked too. */
function fake({ list = listing(phone), devices = devlist(), ps = "", shot = true, devShot = true, sips = true, shutdown = "" } = {}) {
  const calls = [];
  const files = new Map();
  const run = async (file, args) => {
    calls.push([file, ...args]);
    if (file === "/bin/ps") return args[1].includes("command") ? ps : "";
    if (file === "/usr/bin/sips") { if (!sips) return new RunFailed("exited with 1"); files.set(args.at(-1), args.includes("bmp") ? BMP : JPG); return ""; }
    if (args[0] === "devicectl" && args[1] === "list") return devices;
    if (args[0] === "devicectl" && args[2] === "capture") { if (devShot !== true) return devShot; files.set(args.at(-1), PNG); return ""; }
    if (args[1] === "list") return list;
    if (args[1] === "io") { if (shot !== true) return shot; files.set(args.at(-1), PNG); return ""; }
    if (args[1] === "shutdown") return shutdown;
    return new RunFailed("unexpected");
  };
  const readFile = (p) => { if (!files.has(p)) throw new Error("ENOENT"); return files.get(p); };
  return { run, readFile, calls, exists: (p) => p === "/usr/bin/xcrun", platform: "darwin" };
}

test("a reading of one booted iPhone: its name and runtime, a JPEG of its own screenshot, and no picture file left behind", async () => {
  const f = fake({ ps: `  500     1 01:02:03 launchd_sim ${DEV(PHONE)}/data/var/run/launchd_bootstrap.plist` });
  const dataDir = mkdtempSync(join(tmpdir(), "xs-read-"));
  try {
    const r = await readTile({ ...f, dataDir, now: 7 });
    assert.deepEqual(r.reading.lines, [{ text: "iPhone 18 Pro · iOS 27.0" }, { text: "Running for 1 h 2 min" }]);
    assert.equal(r.reading.frame.mime, "image/jpeg");
    assert.deepEqual(Buffer.from(r.reading.frame.bytes), JPG);
    assert.equal(r.reading.frame.capturedAt, 7);
    assert.deepEqual(r.reading.about, { device: "iPhone 18 Pro · iOS 27.0" }, "no installed app runs: none is named");
    assert.equal(r.reading.choices, undefined);
    assert.deepEqual(r.shown, { udid: PHONE, name: "iPhone 18 Pro" });
    assert.deepEqual(readdirSync(dataDir), [], "the per-reading folder is removed");
    const io = f.calls.find((c) => c[2] === "io");
    assert.deepEqual(io.slice(0, 6), ["/usr/bin/xcrun", "simctl", "io", PHONE, "screenshot", "--type=png"]);
    // Only reads: never boots, never opens Simulator.app, never the desktop screen.
    for (const c of f.calls) {
      assert.ok(!c.includes("boot") && !c.includes("shutdown") && !c.includes("open") && c[0] !== "screencapture", c.join(" "));
    }
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("iPhone + Watch booted: a chip each, the pick wins, the head is the runtime alone", async () => {
  const f = fake({ list: listing(phone, watch) });
  const dataDir = mkdtempSync(join(tmpdir(), "xs-read-"));
  try {
    const r = await readTile({ ...f, dataDir, picked: PHONE });
    assert.deepEqual(r.reading.choices, [{ id: ALL, label: "All at once" }, { id: WATCH, label: "Apple Watch Series 12 (46mm)" }, { id: PHONE, label: "iPhone 18 Pro" }]);
    assert.equal(r.reading.chosen, PHONE);
    assert.deepEqual(r.reading.lines, [{ text: "iOS 27.0" }]);
    const r2 = await readTile({ ...f, dataDir, picked: IPAD });
    assert.equal(r2.pickGone, true);
    assert.equal(r2.reading.chosen, WATCH);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("two booted with one name say their runtime on the chip", async () => {
  const old = JSON.stringify({ devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-2": [{ udid: IPAD, name: "iPhone 18 Pro", state: "Booted" }],
    "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [{ udid: PHONE, name: "iPhone 18 Pro", state: "Booted" }],
  } });
  const f = fake({ list: old });
  const dataDir = mkdtempSync(join(tmpdir(), "xs-read-"));
  try {
    const r = await readTile({ ...f, dataDir });
    assert.deepEqual(r.reading.choices.map((c) => c.label), ["All at once", "iPhone 18 Pro · iOS 26.2", "iPhone 18 Pro · iOS 27.0"]);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("nothing booted, simctl failing, no xcrun, not a Mac: a sentence each, and a failure is a warning that keeps the pick", async () => {
  const none = await readTile({ ...fake({ list: listing() }), dataDir: "/nonexistent" });
  assert.equal(none.reading.note, "No Xcode simulator is booted and no device is connected.");
  assert.equal(none.status.tone, "ok");
  assert.equal(none.shown, null);
  const deaf = await readTile({ ...fake({ list: new RunFailed("timed out after 4 s") }), picked: PHONE });
  assert.equal(deaf.reading.note, "simctl did not answer (timed out after 4 s).");
  assert.equal(deaf.status.tone, "warn");
  assert.equal(deaf.pickGone, false);
  const nox = await readTile({ ...fake(), exists: () => false });
  assert.match(nox.reading.note, /^xcrun not found/);
  const linux = await readTile({ ...fake(), platform: "linux" });
  assert.equal(linux.reading.note, "Xcode simulators run only on a Mac.");
});

test("a failed screenshot says why; without sips the PNG passes through", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "xs-read-"));
  try {
    const bad = await readTile({ ...fake({ shot: new RunFailed("exited with 164: Invalid device") }), dataDir });
    assert.equal(bad.reading.frame, null);
    assert.equal(bad.reading.note, "The simulator's screen could not be read (simctl: exited with 164: Invalid device).");
    assert.equal(bad.status.tone, "warn");
    const raw = await readTile({ ...fake({ sips: false }), dataDir });
    assert.equal(raw.reading.frame.mime, "image/png");
    assert.deepEqual(readdirSync(dataDir), []);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("shutdown: the one shown, by UDID; refuses without a reading of one, or with several and none picked", async () => {
  let f = fake({ list: listing(phone, watch) });
  let r = await shutdownShown({ ...f, shown: { udid: PHONE, name: "iPhone 18 Pro" } });
  assert.deepEqual(r, { ok: true, message: "Shut down iPhone 18 Pro · iOS 27.0." });
  assert.deepEqual(f.calls.at(-1), ["/usr/bin/xcrun", "simctl", "shutdown", PHONE]);

  f = fake({ list: listing(watch) });
  r = await shutdownShown({ ...f, shown: { udid: PHONE, name: "iPhone 18 Pro" } });
  assert.equal(r.message, "iPhone 18 Pro is no longer booted. Nothing was shut down.");
  assert.ok(!f.calls.some((c) => c.includes("shutdown")));

  f = fake({ list: listing(phone, watch) });
  r = await shutdownShown({ ...f, shown: null });
  assert.equal(r.ok, false);
  r = await shutdownShown({ ...f });
  assert.match(r.message, /^2 simulators are booted and none is picked/);
  r = await shutdownShown({ ...f, picked: WATCH });
  assert.equal(r.message, "Shut down Apple Watch Series 12 (46mm) · watchOS 27.0.");
  assert.equal(f.calls.filter((c) => c.includes("shutdown")).length, 1);

  r = await shutdownShown({ ...fake({ list: listing() }), shown: { udid: PHONE, name: "x" } });
  assert.equal(r.message, "No Xcode simulator is booted, so there is nothing to shut down.");
  r = await shutdownShown({ ...fake({ list: new RunFailed("timed out after 4 s") }) });
  assert.equal(r.message, "simctl did not answer (timed out after 4 s). Nothing was shut down.");
  r = await shutdownShown({ ...fake({ shutdown: new RunFailed("exited with 149: Unable to shutdown") }), shown: { udid: PHONE, name: "iPhone 18 Pro" } });
  assert.equal(r.ok, false);
  assert.match(r.message, /did not shut down \(simctl: exited with 149/);
});

test("run: a missing program is a reason, never a throw", async () => {
  const said = await makeRun()("/nonexistent/xcrun", []);
  assert.equal(failure(said), "could not be started");
  const l = await listBooted({ run: async () => "not json", exists: () => true, platform: "darwin" });
  assert.match(l.failed, /not the expected list/);
});

test("xcrun setting: only a program called xcrun in a known place is ever run", () => {
  for (const bad of ["/tmp/evil/xcrun", "/usr/bin/sh", "xcrun", "/usr/bin/../../tmp/xcrun", "/opt/homebrew/bin/xcrun.sh", "/Applications/X.app/Contents/MacOS/xcrun"]) {
    assert.equal(resolveXcrun(bad, () => true), null, bad);
  }
});

test("ps and sips are run by absolute path, never through PATH", async () => {
  const f = fake({ ps: "" });
  const dataDir = mkdtempSync(join(tmpdir(), "xs-abs-"));
  try {
    await readTile({ settings: {}, dataDir, ...f });
    const progs = f.calls.map((c) => c[0]);
    assert.ok(progs.includes("/bin/ps") && progs.includes("/usr/bin/sips"));
    assert.ok(!progs.includes("ps") && !progs.includes("sips"));
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("a reading has one overall deadline: each call gets what is left, none once it is spent", async () => {
  let t = 0;
  const limits = [];
  const f = fake({ ps: "" });
  const run = async (file, args, opts) => { limits.push(opts.timeoutMs); t += 3000; return f.run(file, args, opts); };
  const dataDir = mkdtempSync(join(tmpdir(), "xs-dl-"));
  try {
    const r = await readTile({ settings: {}, dataDir, ...f, run, tick: () => t });
    // simctl list, devicectl list (its own 2 s cap), then ps with what is left.
    assert.deepEqual(limits, [4000, 2000, 2000]);
    assert.ok(t <= 9000);
    assert.ok(r.reading.note, "the screenshot step ran out of time and says so");
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("sweepFrames removes frame-* folders a crash left, and only those", () => {
  const dir = mkdtempSync(join(tmpdir(), "xs-sweep-"));
  try {
    mkdirSync(join(dir, "frame-abc123")); writeFileSync(join(dir, "frame-abc123", "frame.png"), "x");
    mkdirSync(join(dir, "keep")); writeFileSync(join(dir, "pick.json"), "{}");
    sweepFrames(dir);
    assert.deepEqual(readdirSync(dir).sort(), ["keep", "pick.json"]);
    sweepFrames(join(dir, "missing"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("real devices: connected physical ones only, with name, OS and model; null for text that is not the listing", () => {
  const text = devlist(iphone, awatch,
    real("00008101-000A1B2C3D4E5F60", "Old iPhone", "iOS", "iPhone", "iPhone 12", { state: "disconnected" }),
    real(WATCH, "Apple Watch SE 3 (40mm)", "watchOS", "appleWatch", "Apple Watch SE 3 (40mm)", { reality: "simulated" }),
    real("00008027-0012", "short id", "iOS", "iPad", "iPad"),
    real("00008027-0012345678901234", "Kitchen iPad", "iOS", "iPad", "iPad Air"));
  assert.deepEqual(parseDevices(text), [
    { udid: IPHONE, name: "Johannes’s iPhone", runtime: "iOS 27.2.1", model: "iPhone 13 mini", physical: true },
    { udid: AWATCH, name: "Johannes’s Apple Watch", runtime: "watchOS 27.2.1", model: "Apple Watch Series 10", physical: true },
    { udid: "00008027-0012345678901234", name: "Kitchen iPad", runtime: "iPadOS 27.2.1", model: "iPad Air", physical: true },
  ]);
  // Only the deprecated fields (an older devicectl): still read.
  const { properties, ...old } = iphone;
  assert.deepEqual(parseDevices(devlist({ ...old, connectionProperties: { tunnelState: "connected" } }))[0].runtime, "iOS 27.2.1");
  assert.equal(parseDevices("Usage: devicectl"), null);
  assert.equal(parseDevices(listing(phone)), null);
  assert.ok(isDeviceId(IPHONE) && isDeviceId(PHONE) && isDeviceId("a".repeat(40).toUpperCase()));
  assert.ok(!isDeviceId("booted") && !isDeviceId(IPHONE.toLowerCase()));
});

test("a simulator and two real devices: a chip each; a real device's reading is devicectl's own screenshot of it", async () => {
  const f = fake({ list: listing(phone), devices: devlist(iphone, awatch) });
  const dataDir = mkdtempSync(join(tmpdir(), "xs-dev-"));
  try {
    const r = await readTile({ ...f, dataDir, picked: AWATCH });
    assert.deepEqual(r.reading.choices, [
      { id: ALL, label: "All at once" }, { id: IPHONE, label: "Johannes’s iPhone" }, { id: AWATCH, label: "Johannes’s Apple Watch" }, { id: PHONE, label: "iPhone 18 Pro" },
    ]);
    assert.equal(r.reading.chosen, AWATCH);
    assert.deepEqual(r.reading.lines, [{ text: "watchOS 27.2.1" }, { text: "Apple Watch Series 10 · real device" }]);
    assert.equal(r.reading.frame.mime, "image/jpeg");
    assert.deepEqual(r.shown, { udid: AWATCH, name: "Johannes’s Apple Watch", physical: true });
    assert.equal(r.status.text, "Showing Johannes’s Apple Watch · watchOS 27.2.1.");
    const cap = f.calls.find((c) => c[2] === "device");
    assert.deepEqual(cap.slice(0, 8), ["/usr/bin/xcrun", "devicectl", "device", "capture", "screenshot", "-q", "--device", AWATCH]);
    assert.ok(!f.calls.some((c) => c[2] === "io"), "no simctl screenshot for a real device");
    assert.deepEqual(readdirSync(dataDir), []);
    for (const c of f.calls) assert.ok(!c.includes("reboot") && !c.includes("install") && !c.includes("process"), c.join(" "));

    // Without a pick the first simulator is shown, as before; a full row of simulators keeps the devices' chips.
    assert.equal((await readTile({ ...f, dataDir })).reading.chosen, PHONE);
    const nine = Array.from({ length: 9 }, (_, i) => ({ ...phone, udid: PHONE.slice(0, -1) + i, name: `iPhone ${i}` }));
    const full = await readTile({ ...fake({ list: listing(...nine), devices: devlist(iphone, awatch) }), dataDir });
    assert.equal(full.reading.choices.length, 8);
    assert.deepEqual(full.reading.choices.slice(0, 3).map((c) => c.id), [ALL, IPHONE, AWATCH]);

    const bad = await readTile({ ...fake({ list: listing(), devices: devlist(iphone), devShot: new RunFailed("exited with 1: device locked") }), dataDir });
    assert.equal(bad.reading.note, "The device's screen could not be read (devicectl: exited with 1: device locked).");
    assert.deepEqual(bad.reading.lines, [{ text: "Johannes’s iPhone · iOS 27.2.1" }, { text: "iPhone 13 mini · real device" }]);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("a devicectl that does not answer leaves the real devices out and the simulators as they were", async () => {
  for (const devices of [new RunFailed("timed out after 2 s"), "Usage: devicectl"]) {
    const l = await listBooted({ ...fake({ list: listing(phone), devices }) });
    assert.deepEqual(l.booted.map((d) => d.udid), [PHONE]);
  }
});

test("shutdown never touches a real device: shown, picked or set, it says so and runs nothing", async () => {
  let f = fake({ list: listing(phone), devices: devlist(iphone) });
  let r = await shutdownShown({ ...f, shown: { udid: IPHONE, name: "Johannes’s iPhone", physical: true } });
  assert.deepEqual(r, { ok: false, message: "Johannes’s iPhone is a real device: this button shuts down simulators only. Nothing was changed." });
  r = await shutdownShown({ ...f, picked: IPHONE });
  assert.equal(r.ok, false);
  r = await shutdownShown({ ...f, settings: { udid: IPHONE } });
  assert.match(r.message, /is a real device/);
  assert.ok(!f.calls.some((c) => c.includes("shutdown")));
  // No pick: the only booted simulator, a connected device beside it notwithstanding.
  r = await shutdownShown({ ...f });
  assert.equal(r.message, "Shut down iPhone 18 Pro · iOS 27.0.");
  r = await shutdownShown({ ...fake({ list: listing(), devices: devlist(iphone) }) });
  assert.equal(r.message, "No Xcode simulator is booted, so there is nothing to shut down.");
});

test("All at once: every screen in one grid picture, devices first; a failed one is named; the pick survives one device; never shut down", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "xs-all-"));
  try {
    const f = fake({ list: listing(phone, watch), devices: devlist(iphone) });
    const r = await readTile({ ...f, dataDir, picked: ALL, now: 9 });
    assert.equal(r.reading.chosen, ALL);
    assert.equal(r.reading.choices[0].id, ALL);
    assert.deepEqual(r.reading.lines, [{ text: "3 screens, each named under it" }]);
    assert.equal(r.reading.frame.mime, "image/jpeg");
    assert.equal(r.reading.frame.capturedAt, 9);
    assert.deepEqual(r.shown, { all: true });
    assert.equal(r.pickGone, false);
    assert.equal(r.status.text, "Showing 3 screens at once.");
    // One screenshot each: the device through devicectl, the simulators through simctl, in the chips' order.
    const shots = f.calls.filter((c) => c[3] === "capture" || c[2] === "io").map((c) => (c[3] === "capture" ? c[7] : c[3]));
    assert.deepEqual(shots, [IPHONE, WATCH, PHONE]);
    assert.deepEqual(readdirSync(dataDir), [], "the reading's folder is removed");

    const half = await readTile({ ...fake({ list: listing(phone, watch), shot: new RunFailed("exited with 1") , devices: devlist(iphone) }), dataDir, picked: ALL });
    assert.ok(half.reading.frame, "the one device still shows");
    assert.deepEqual(half.reading.lines[1], { text: "Not read: Apple Watch Series 12 (46mm), iPhone 18 Pro", tone: "warn" });
    const none = await readTile({ ...fake({ list: listing(phone, watch), shot: new RunFailed("exited with 1") }), dataDir, picked: ALL });
    assert.equal(none.reading.note, "None of the screens could be read.");

    // One left: shown alone, and the pick waits for a second one.
    const one = await readTile({ ...fake({ list: listing(phone) }), dataDir, picked: ALL });
    assert.equal(one.pickGone, false);
    assert.equal(one.reading.choices, undefined);
    assert.deepEqual(one.shown, { udid: PHONE, name: "iPhone 18 Pro" });

    const g = fake({ list: listing(phone, watch) });
    const off = await shutdownShown({ ...g, shown: { all: true } });
    assert.equal(off.ok, false);
    assert.match(off.message, /all screens at once/);
    assert.ok(!g.calls.some((c) => c.includes("shutdown")));

    savePick(dataDir, ALL);
    assert.equal(loadPick(dataDir), ALL);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("chip row: everything fits in 8, else 'More ›' pages through the devices; All at once adds Choose screens; choose mode ticks", () => {
  const devs = Array.from({ length: 12 }, (_, i) => ({ udid: PHONE.slice(0, -2) + String(i).padStart(2, "0"), name: `Sim ${i}` }));
  const few = chipRow({ ordered: devs.slice(0, 7) });
  assert.deepEqual(few.choices.map((c) => c.id), [ALL, ...devs.slice(0, 7).map((d) => d.udid)]);
  const p0 = chipRow({ ordered: devs });
  assert.equal(p0.choices.length, 8);
  assert.deepEqual(p0.choices.at(-1), { id: MORE, label: "More › 1/2" });
  const p1 = chipRow({ ordered: devs, page: 1 });
  assert.deepEqual(p1.choices.slice(1, -1).map((c) => c.label), ["Sim 6", "Sim 7", "Sim 8", "Sim 9", "Sim 10", "Sim 11"]);
  assert.equal(chipRow({ ordered: devs, page: 2 }).page, 0, "past the last page wraps to the first");
  const all = chipRow({ ordered: devs, picked: ALL });
  assert.deepEqual(all.choices.slice(0, 2).map((c) => c.id), [ALL, CHOOSE]);
  assert.equal(all.choices.at(-1).label, "More › 1/3");
  const ticks = chipRow({ ordered: devs.slice(0, 3), mode: "choose", excluded: [devs[1].udid] });
  assert.deepEqual(ticks.choices, [
    { id: DONE, label: "Done" },
    { id: TICK + devs[0].udid, label: "✓ Sim 0" }, { id: TICK + devs[1].udid, label: "○ Sim 1" }, { id: TICK + devs[2].udid, label: "✓ Sim 2" },
  ]);
  for (const id of [ALL, MORE, CHOOSE, DONE, TICK + PHONE, TICK + IPHONE, PHONE]) assert.ok(isChipId(id), id);
  for (const id of ["x:booted", "x:", "nope", TICK + PHONE.toLowerCase()]) assert.ok(!isChipId(id), id);
  const dir = mkdtempSync(join(tmpdir(), "xs-ex-"));
  try {
    assert.deepEqual(loadExcluded(dir), []);
    saveExcluded(dir, [PHONE, "junk"]);
    assert.deepEqual(loadExcluded(dir), [PHONE]);
    // Deleted simulators' UDIDs (never reused) do not pile up: the latest EXCLUDED_MAX stay, oldest dropped first.
    const many = Array.from({ length: EXCLUDED_MAX + 5 }, (_, k) => `${String(k).padStart(8, "0")}-0000-4000-8000-000000000000`);
    const kept = saveExcluded(dir, [...many, many[0]]);
    assert.equal(kept.length, EXCLUDED_MAX);
    assert.deepEqual(loadExcluded(dir), kept);
    assert.equal(kept.at(-1), many.at(-1));
    assert.ok(!kept.includes(many[0]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("All at once shows only the ticked screens; choose mode shows that grid with ticks and a hint", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "xs-ex-"));
  try {
    const f = fake({ list: listing(phone, watch), devices: devlist(iphone) });
    const r = await readTile({ ...f, dataDir, picked: ALL, excluded: [WATCH] });
    const shots = f.calls.filter((c) => c[3] === "capture" || c[2] === "io").map((c) => (c[3] === "capture" ? c[7] : c[3]));
    assert.deepEqual(shots, [IPHONE, PHONE]);
    assert.deepEqual(r.reading.lines, [{ text: "2 screens, each named under it; 1 left out" }]);
    const c = await readTile({ ...fake({ list: listing(phone, watch), devices: devlist(iphone) }), dataDir, picked: PHONE, mode: "choose", excluded: [WATCH] });
    assert.equal(c.reading.choices[0].id, DONE);
    assert.equal(c.reading.chosen, undefined);
    assert.ok(c.reading.choices.some((x) => x.label === "○ Apple Watch Series 12 (46mm)"));
    assert.match(c.reading.lines[0].text, /^Tap a screen to tick it in/);
    const none = await readTile({ ...fake({ list: listing(phone, watch) }), dataDir, picked: ALL, excluded: [WATCH, PHONE] });
    assert.match(none.reading.note, /^No screen is ticked/);
    assert.equal(none.reading.frame, null);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("a paired Watch whose link sleeps: a chip next to the iPhone, a note instead of a screenshot, left out of the grid's shots", async () => {
  const sleepy = real(AWATCH, "Johannes’s Apple Watch", "watchOS", "appleWatch", "Apple Watch Series 10", { state: "disconnected" });
  sleepy.properties.connection.pairingState = "paired";
  const unpaired = real("00008101-000A1B2C3D4E5F60", "Old iPhone", "iOS", "iPhone", "iPhone 12", { state: "disconnected" });
  assert.deepEqual(parseDevices(devlist(sleepy, unpaired)).map((d) => [d.name, d.asleep]), [["Johannes’s Apple Watch", true]]);
  const dataDir = mkdtempSync(join(tmpdir(), "xs-sleep-"));
  try {
    const f = fake({ list: listing(phone), devices: devlist(sleepy, iphone) });
    const r = await readTile({ ...f, dataDir, picked: AWATCH });
    assert.deepEqual(r.reading.choices.slice(1, 3).map((c) => c.id), [IPHONE, AWATCH]);
    assert.match(r.reading.note, /paired but not connected right now/);
    assert.equal(r.reading.frame, null);
    assert.ok(!f.calls.some((c) => c[3] === "capture"), "no screenshot of a sleeping device");
    const g = fake({ list: listing(phone), devices: devlist(sleepy, iphone) });
    const all = await readTile({ ...g, dataDir, picked: ALL });
    assert.ok(all.reading.lines.some((l) => l.text === "Not connected now: Johannes’s Apple Watch"));
    assert.ok(!g.calls.some((c) => c[3] === "capture" && c[7] === AWATCH));
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
