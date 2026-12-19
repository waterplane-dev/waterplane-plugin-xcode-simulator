/**
 * Pure parsers and the reader for the Xcode simulator tile. No dependencies; `xcrun simctl` for simulators and
 * `xcrun devicectl` for the real devices Xcode is connected to (its Device Hub list: an iPhone, a paired Watch).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { composeGrid, parseBmp, writeBmp } from "./grid.mjs";

export const FRAME_MAX = 2_000_000;
/** One call's limit. */
const EXEC_TIMEOUT_MS = 4000;
/** A whole reading (up to six calls in a row: two lists, two ps, screenshot, sips) must answer within core's 10 s. */
export const READ_BUDGET_MS = 8000;
/** devicectl's listing is quick (0.1 s); a stuck CoreDevice must not eat the simulator's screenshot time. */
const DEVICE_LIST_MS = 2000;
/** A real device's screenshot travels over USB or the network: a Watch takes about 3 s. */
const DEVICE_SHOT_MS = 6000;
/** ps and sips by absolute path, never resolved through PATH (same on macOS; the plugin only runs there). */
const PS = "/bin/ps";
const SIPS = "/usr/bin/sips";
const OUT_MAX = 12 * 1024 * 1024;

/** Where an xcrun may live: the system's, Homebrew's, the command-line tools', an Xcode app's. */
const XCRUN_DIRS = [/^\/usr\/bin$/, /^\/usr\/local\/bin$/, /^\/opt\/homebrew\/bin$/, /^\/Library\/Developer\/CommandLineTools\/usr\/bin$/, /^\/Applications\/[^/]+\.app\/Contents\/Developer\/usr\/bin$/];

/** Whether `p` is an absolute path to a program called xcrun in one of those places. */
export function isXcrunPath(p) {
  return typeof p === "string" && posix.isAbsolute(p) && !p.split("/").includes("..") && posix.basename(p) === "xcrun" && XCRUN_DIRS.some((re) => re.test(posix.dirname(p)));
}

/** xcrun: the Settings field when it is a known xcrun that exists (else null: it is never run), else the system's own. */
export function resolveXcrun(setting = "", exists = existsSync) {
  const s = String(setting ?? "").trim();
  if (s) return isXcrunPath(s) && exists(s) ? s : null;
  return exists("/usr/bin/xcrun") ? "/usr/bin/xcrun" : null;
}

/** A simulator's UDID. The one rule for "is this a simulator id". */
const UDID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;

/** Whether `id` is a simulator UDID this plugin could have offered. */
export function isUdid(id) {
  return typeof id === "string" && UDID_RE.test(id);
}

/** A real device's UDID: 00008110-001470C92647801E (since 2018), or 40 hex digits (older devices). */
const DEVICE_UDID_RE = /^(?:[0-9A-F]{8}-[0-9A-F]{16}|[0-9A-F]{40})$/;

/** Whether `id` is anything the tile could offer: a simulator's UDID or a real device's. */
export function isDeviceId(id) {
  return isUdid(id) || (typeof id === "string" && DEVICE_UDID_RE.test(id));
}

/** The chip that shows every simulator and device at once, in one grid picture. */
export const ALL = "all";
export const ALL_LABEL = "All at once";
/** At most this many screens go into the grid. */
export const GRID_MAX = 12;

/** Whether `id` is a pick the tile could hand over: a device, or "All at once". */
export function isPickId(id) {
  return id === ALL || isDeviceId(id);
}

/**
 * The chip row's own buttons (the core allows 8 chips, fewer than the screens there may be): "More ›" pages
 * through the devices, "Choose screens" (beside "All at once" while it shows) turns the row into ticks that
 * say which screens the grid shows, "Done" turns it back, and `x:<udid>` ticks one in or out.
 */
export const MORE = "more", CHOOSE = "choose", DONE = "done", TICK = "x:";

/** Whether `id` is a chip the tile could offer at all. */
export function isChipId(id) {
  return isPickId(id) || id === MORE || id === CHOOSE || id === DONE || (typeof id === "string" && id.startsWith(TICK) && isDeviceId(id.slice(TICK.length)));
}

/**
 * The chip row, from the screens in chip order (`ordered`: devices first, then simulators). `mode` "show"
 * (pick one, or "All at once") or "choose" (tick screens for the grid); `page` the page of devices when they
 * do not all fit; `excluded` the UDIDs left out of the grid. Returns { choices, page } with the page clamped.
 */
export function chipRow({ ordered, picked = null, mode = "show", page = 0, excluded = [] }) {
  const fixed = mode === "choose" ? [{ id: DONE, label: "Done" }]
    : [{ id: ALL, label: ALL_LABEL }, ...(picked === ALL ? [{ id: CHOOSE, label: "Choose screens" }] : [])];
  const dup = (d) => ordered.filter((o) => o.name === d.name).length > 1;
  const nameOf = (d) => (dup(d) ? titleOf(d) : d.name);
  const chip = mode === "choose"
    ? (d) => ({ id: TICK + d.udid, label: `${excluded.includes(d.udid) ? "○" : "✓"} ${nameOf(d)}` })
    : (d) => ({ id: d.udid, label: nameOf(d) });
  const room = CHOICES_MAX - fixed.length;
  if (ordered.length <= room) return { choices: [...fixed, ...ordered.map(chip)], page: 0 };
  const per = room - 1, pages = Math.ceil(ordered.length / per);
  const at = ((page % pages) + pages) % pages;
  const shown = ordered.slice(at * per, at * per + per);
  return { choices: [...fixed, ...shown.map(chip), { id: MORE, label: `More › ${at + 1}/${pages}` }], page: at };
}

const EXCLUDED_FILE = "excluded.json";
/**
 * At most this many UDIDs are kept, the latest ticked out last. A UDID is never reused, so a deleted
 * simulator's would otherwise stay in the file for ever; the oldest go first.
 */
export const EXCLUDED_MAX = 64;
const lastExcluded = (udids) => [...new Set(udids)].slice(-EXCLUDED_MAX);

/** The UDIDs left out of "All at once", from the plugin's own folder; [] when none or unreadable. */
export function loadExcluded(dataDir, readFile = readFileSync) {
  if (!dataDir) return [];
  try {
    const v = JSON.parse(String(readFile(join(dataDir, EXCLUDED_FILE), "utf8")))?.udids;
    return Array.isArray(v) ? lastExcluded(v.filter(isDeviceId)) : [];
  } catch { return []; }
}

/** Keep the UDIDs left out of "All at once" (the latest EXCLUDED_MAX), so they survive a restart. Best effort; returns what it keeps. */
export function saveExcluded(dataDir, udids) {
  const kept = lastExcluded(udids.filter(isDeviceId));
  if (!dataDir) return kept;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, EXCLUDED_FILE), JSON.stringify({ udids: kept }));
  } catch { /* the in-memory list still holds */ }
  return kept;
}

/**
 * The real devices Xcode is connected to, from `xcrun devicectl list devices -q -j -`: [{ udid, name, runtime,
 * model, physical: true, asleep? }], in devicectl's order. Simulators (devicectl lists them too) are not rows.
 * A paired device that is not connected now (a Watch whose link sleeps; Device Hub still lists it) is a row
 * with `asleep: true`: it gets a chip but no screenshot, which would hang for 18 s and fail. Reads the `properties` dictionary, falling back to the deprecated
 * fields. Null when the text is not that JSON.
 */
export function parseDevices(text) {
  let j;
  try { j = JSON.parse(String(text ?? "")); } catch { return null; }
  const list = j?.result?.devices;
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const d of list) {
    const p = d?.properties ?? {};
    const hw = { ...(d?.hardwareProperties ?? {}), ...(p.hardware ?? {}) };
    const udid = String(hw.udid ?? "").toUpperCase();
    const state = p.connection?.state ?? d?.connectionProperties?.tunnelState;
    const paired = (p.connection?.pairingState ?? d?.connectionProperties?.pairingState) === "paired";
    if (hw.reality !== "physical" || !DEVICE_UDID_RE.test(udid) || (state !== "connected" && !paired)) continue;
    const name = String(p.state?.name ?? d?.deviceProperties?.name ?? "").trim() || udid;
    const version = p.software?.osVersionNumber?.stringValue ?? d?.deviceProperties?.osVersionNumber;
    const os = hw.deviceType === "iPad" && hw.platform === "iOS" ? "iPadOS" : hw.platform;
    const runtime = os && typeof version === "string" && /^\d+(?:\.\d+)*$/.test(version) ? `${os} ${version}` : (os ?? null);
    out.push({ udid, name, runtime, model: typeof hw.marketingName === "string" ? hw.marketingName : null, physical: true, ...(state === "connected" ? {} : { asleep: true }) });
  }
  return out;
}

/**
 * "com.apple.CoreSimulator.SimRuntime.iOS-27-0" → "iOS 27.0"; on an iPad, "iPadOS 27.0". Null when the key
 * does not have that shape.
 */
export function runtimeName(key, deviceType = "") {
  const m = /SimRuntime\.([A-Za-z]+)-(\d+(?:-\d+)*)$/.exec(String(key ?? ""));
  if (!m) return null;
  const os = m[1] === "iOS" && /iPad/.test(String(deviceType ?? "")) ? "iPadOS" : m[1];
  return `${os} ${m[2].replace(/-/g, ".")}`;
}

/**
 * The booted simulators from `xcrun simctl list devices booted -j`: [{ udid, name, runtime }], in simctl's
 * order. The one parser of that listing; anything not Booted, or without a UDID, is not a row. Null when the
 * text is not that JSON (it proves nothing).
 */
export function parseBooted(text) {
  let j;
  try { j = JSON.parse(String(text ?? "")); } catch { return null; }
  if (!j || typeof j.devices !== "object" || j.devices === null) return null;
  const out = [];
  for (const [key, list] of Object.entries(j.devices)) {
    for (const d of Array.isArray(list) ? list : []) {
      if (d?.state !== "Booted" || !isUdid(d.udid)) continue;
      out.push({ udid: d.udid, name: String(d.name ?? "").trim() || d.udid, runtime: runtimeName(key, d.deviceTypeIdentifier ?? d.name) });
    }
  }
  return out;
}

/** `ps` etime ([[dd-]hh:]mm:ss) to seconds, or null. */
export function parseEtime(s) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(s ?? "").trim());
  if (!m) return null;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
}

/** Rows of `ps -axo pid=,ppid=,etime=,command=`: { pid, ppid, etime, cmd }. A line that does not parse is dropped. */
export function parsePs(text) {
  const out = [];
  for (const raw of String(text ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*\S)\s*$/.exec(raw);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), etime: m[3], cmd: m[4] });
  }
  return out;
}

/** pid → program path from `ps -axo pid=,comm=` (on macOS the full path, spaces and all). */
export function parsePrograms(text) {
  const out = new Map();
  for (const raw of String(text ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(raw);
    if (m) out.set(Number(m[1]), m[2]);
  }
  return out;
}

/** A ps row's program name: from `exe` (ps comm) when known, else the command line's first word. */
function programOf(r) {
  return basename(r?.exe ?? String(r?.cmd ?? "").trim().split(/\s+/)[0] ?? "");
}

/** A simulator's own processes live under its device folder: …/CoreSimulator/Devices/<UDID>/… */
const insideDevice = (cmd, udid) => cmd.toUpperCase().includes(`/DEVICES/${udid}`);

/**
 * Seconds the simulator `udid` has been booted: the ps elapsed time of its `launchd_sim`, the one process
 * CoreSimulator starts per booted device, found by the UDID in its command line. Only an exact single match
 * counts; anything else is null — never a guess.
 */
export function bootedSeconds(rows, udid) {
  const hits = (rows ?? []).filter((r) => programOf(r) === "launchd_sim" && String(r.cmd ?? "").toUpperCase().includes(udid));
  return hits.length === 1 ? parseEtime(hits[0].etime) : null;
}

/**
 * The installed apps running in the simulator, by the process of the app itself (never its widgets), as
 * "Demo running", or null for none. simctl cannot say which one is in front, so the words do not claim it.
 */
export function runningApps(rows, udid) {
  const names = new Set();
  for (const r of rows ?? []) {
    const path = String(r.exe ?? r.cmd ?? "");
    const m = insideDevice(path, udid) && /\/data\/Containers\/Bundle\/Application\/[^/]+\/([^/]+)\.app\/[^/]+$/.exec(path);
    if (m) names.add(m[1]);
  }
  return names.size ? `${[...names].sort().join(" and ")} running` : null;
}

/** "Running for 2 h 14 min". */
export function formatRunning(sec) {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return null;
  const mins = Math.floor(sec / 60);
  if (mins < 1) return "Running for under a minute";
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), mi = mins % 60;
  if (d) return `Running for ${d} d ${h} h`;
  if (h) return `Running for ${h} h ${mi} min`;
  return `Running for ${mi} min`;
}

/** At most this many users are named (core's `PLUGIN_TILE_USERS_MAX`). */
export const USERS_MAX = 16;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** simctl verbs that never touch one device. */
const SIMCTL_NO_DEVICE = new Set(["list", "help", "runtime", "create", "delete", "pair", "unpair", "pair_activate", "diagnose"]);

/**
 * The processes using the simulator shown (plugin API 2.15 `users`), from one ps table (`parsePs`). A
 * heuristic that degrades to none, never guesses wide:
 * - a command line that names the shown UDID counts (`xcodebuild -destination id=<UDID>`, `simctl launch <UDID>`,
 *   `flutter run -d <UDID>`), except the simulator's own processes (they run from its device folder) and its
 *   `launchd_sim`;
 * - `name=<name>` in an xcodebuild destination counts when no other booted simulator has that name (`unique`);
 * - with `single` (this is the only booted simulator), `xcrun simctl <verb> booted` counts too;
 * - never this plugin's own simctl calls (children of `ownPid`, the waterplane host it runs in).
 */
export function deviceUsers(rows, { udid, name = null, unique = false, single = false, ownPid = process.pid } = {}) {
  if (!udid) return [];
  const byName = unique && name ? new RegExp(`(?:^|[\\s,'"])name=${escapeRe(name)}(?:,|'|"|\\s+-|\\s*$)`) : null;
  const out = [];
  for (const r of rows ?? []) {
    if (!Number.isInteger(r.pid) || r.pid <= 1 || r.pid === ownPid || r.ppid === ownPid) continue;
    const cmd = String(r.cmd ?? "");
    if (programOf(r) === "launchd_sim" || insideDevice(cmd, udid)) continue;
    const tok = cmd.split(/\s+/).filter(Boolean);
    const si = tok.indexOf("simctl");
    let uses = cmd.toUpperCase().includes(udid);
    if (!uses && byName && /xcodebuild/.test(tok.slice(0, 2).join(" "))) uses = byName.test(cmd);
    if (!uses && single && si >= 0 && !SIMCTL_NO_DEVICE.has(tok[si + 1] ?? "")) uses = tok.slice(si + 1).includes("booted");
    if (uses && !out.some((u) => u.pid === r.pid)) out.push({ pid: r.pid });
    if (out.length >= USERS_MAX) break;
  }
  return out;
}

/** At most this many simulators are offered as choices (core's `PLUGIN_TILE_CHOICES_MAX`). */
export const CHOICES_MAX = 8;
const PICK_FILE = "chosen.json";

/**
 * Which simulator: the one picked on the tile while it is booted, else the Settings field (null = that one is
 * not booted), else the first — or, with `onlyOne` (the shut-down button, which must not guess), the only
 * one of `among` (default: all of them) and null when there are several. `udids` are the booted simulators
 * and connected devices. The one rule for tile and button.
 */
export function pickUdid({ udids, picked, wanted, onlyOne = false, among = udids }) {
  if (picked && udids.includes(picked)) return picked;
  if (wanted) return udids.includes(wanted) ? wanted : null;
  if (onlyOne) return among.length === 1 ? among[0] : null;
  return udids[0] ?? null;
}

/** The UDID picked on the tile, from the plugin's own folder; null when none or unreadable. */
export function loadPick(dataDir, readFile = readFileSync) {
  if (!dataDir) return null;
  try {
    const v = JSON.parse(String(readFile(join(dataDir, PICK_FILE), "utf8")))?.udid;
    return isPickId(v) ? v : null;
  } catch { return null; }
}

/** Keep (or, with null, forget) the UDID picked on the tile, so it survives a restart. Best effort. */
export function savePick(dataDir, udid) {
  if (!dataDir) return;
  try {
    if (udid === null) { rmSync(join(dataDir, PICK_FILE), { force: true }); return; }
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, PICK_FILE), JSON.stringify({ udid }));
  } catch { /* the in-memory pick still holds */ }
}

/** A command that did not answer, and why in a few words ("timed out after 4 s"). */
export class RunFailed {
  constructor(why) { this.why = why; }
}

/** Why a `run` result is a failure: null when it is an answer, the reason for a RunFailed, "" for a bare null. */
export function failure(x) {
  if (x instanceof RunFailed) return x.why;
  return x === null || x === undefined ? "" : null;
}

const answerOf = (x) => (failure(x) === null ? x : null);
const because = (why, lead = "") => (why ? ` (${lead}${why})` : "");

function reasonOf(err, stderr, timeoutMs) {
  if (err.code === "ENOENT") return "could not be started";
  if (err.code === "EACCES") return "is not allowed to run";
  if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "answered too much";
  if (err.killed) return timeoutMs < 1000 ? `timed out after ${timeoutMs} ms` : `timed out after ${Math.round(timeoutMs / 1000)} s`;
  const how = typeof err.code === "number" ? `exited with ${err.code}` : err.signal ? `stopped by ${err.signal}` : "failed";
  const line = String(stderr ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return line ? `${how}: ${line.slice(0, 120)}` : how;
}

/** Runs a program: resolves to its output, or a RunFailed saying why. Never rejects. */
export function makeRun({ timeoutMs = EXEC_TIMEOUT_MS } = {}) {
  return (file, args, { binary = false, timeoutMs: limit = timeoutMs } = {}) => new Promise((resolve) => {
    const timeoutMs = limit;
    execFile(file, args, { timeout: timeoutMs, maxBuffer: OUT_MAX, encoding: binary ? "buffer" : "utf8", windowsHide: true }, (err, stdout, stderr) => {
      resolve(err ? new RunFailed(reasonOf(err, stderr, timeoutMs)) : stdout);
    });
  });
}

/** `run` under one overall deadline: each call gets what is left (at most its own limit), none once it is spent. */
export function withDeadline(run, budgetMs = READ_BUDGET_MS, tick = Date.now) {
  const end = tick() + budgetMs;
  return (file, args, opts = {}) => {
    const left = end - tick();
    if (left <= 0) return Promise.resolve(new RunFailed("ran out of time"));
    return run(file, args, { ...opts, timeoutMs: Math.min(opts.timeoutMs ?? EXEC_TIMEOUT_MS, left) });
  };
}

/** Removes frame-* folders a crashed reading left in `dataDir`. Never throws. */
export function sweepFrames(dataDir, { readdir = readdirSync, remove = rmSync } = {}) {
  try {
    for (const n of readdir(dataDir)) if (/^frame-/.test(n)) remove(join(dataDir, n), { recursive: true, force: true });
  } catch { /* no folder yet, or not ours to read */ }
}

const NOT_MAC = "Xcode simulators run only on a Mac";
const XCRUN_MISSING = "xcrun not found — install Xcode, or set xcrun's path in this plugin's settings";
const SIMCTL_DEAF = "simctl did not answer";

/**
 * xcrun, what `simctl list devices booted -j` says and the real devices `devicectl` is connected to, for both
 * the tile and the button: { failed } with a sentence when xcrun is missing or simctl did not answer (that
 * proves nothing about the simulators), else { xcrun, booted }: the simulators, then the real devices
 * (`physical: true`). A devicectl that does not answer only leaves the real devices out. Only lists: never
 * boots, never starts the Simulator app.
 */
export async function listBooted({ settings = {}, run, exists = existsSync, platform = process.platform } = {}) {
  if (platform !== "darwin") return { failed: NOT_MAC };
  const xcrun = resolveXcrun(settings.xcrun, exists);
  if (!xcrun) return { failed: XCRUN_MISSING };
  const said = await run(xcrun, ["simctl", "list", "devices", "booted", "-j"]);
  const why = failure(said);
  if (why !== null) return { failed: `${SIMCTL_DEAF}${because(why)}` };
  const booted = parseBooted(said);
  if (!booted) return { failed: `${SIMCTL_DEAF} (its answer was not the expected list)` };
  const devices = parseDevices(answerOf(await run(xcrun, ["devicectl", "list", "devices", "-q", "-j", "-"], { timeoutMs: DEVICE_LIST_MS }))) ?? [];
  return { xcrun, booted: [...booted, ...devices] };
}

/** The host's process table: rows of `parsePs`, each with its program path (`exe`). [] when ps fails. */
export async function readPs(run) {
  const programs = parsePrograms(answerOf(await run(PS, ["-axo", "pid=,comm="])));
  return parsePs(answerOf(await run(PS, ["-axo", "pid=,ppid=,etime=,command="])))
    .map((r) => (programs.has(r.pid) ? { ...r, exe: programs.get(r.pid) } : r));
}

const isPng = (b) => b && b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

/** "iPhone 18 Pro · iOS 27.0". */
const titleOf = (d) => [d.name, d.runtime].filter(Boolean).join(" · ");

/**
 * The simulator's screen as a frame, or { note }. simctl writes its own per-device screenshot (never a grab
 * of the desktop) into a folder of this reading's own, which is removed afterwards: only the frame handed
 * back exists, and only until the core has answered the phone.
 */
async function shoot({ xcrun, dev, dataDir, run, readFile, now }) {
  const { udid, physical } = dev;
  const what = physical ? "The device's screen" : "The simulator's screen";
  if (!dataDir) return { note: "The plugin has no folder to take the picture in." };
  let dir = null;
  try {
    mkdirSync(dataDir, { recursive: true });
    dir = mkdtempSync(join(dataDir, "frame-"));
    const pngP = join(dir, "frame.png"), jpgP = join(dir, "frame.jpg");
    // devicectl asks the device itself for a screenshot, as Xcode's Device Hub does; no Mac screen is read.
    const said = physical
      ? await run(xcrun, ["devicectl", "device", "capture", "screenshot", "-q", "--device", udid, "--destination", pngP], { timeoutMs: DEVICE_SHOT_MS })
      : await run(xcrun, ["simctl", "io", udid, "screenshot", "--type=png", pngP]);
    const why = failure(said);
    let png = null;
    try { png = readFile(pngP); } catch { png = null; }
    if (why !== null || !isPng(png)) return { note: `${what} could not be read${because(why, physical ? "devicectl: " : "simctl: ")}.` };
    let bytes = null, mime = "image/jpeg";
    if (failure(await run(SIPS, ["-Z", "800", "-s", "format", "jpeg", "-s", "formatOptions", "70", pngP, "--out", jpgP])) === null) {
      try { bytes = readFile(jpgP); } catch { bytes = null; }
    }
    if (!bytes && png.length <= FRAME_MAX) { bytes = png; mime = "image/png"; }
    if (!bytes || bytes.length > FRAME_MAX) return { note: `${what} is too large to show here.` };
    return { frame: { mime, bytes: new Uint8Array(bytes), capturedAt: now } };
  } catch {
    return { note: `${what} could not be read.` };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * One screen as a grid cell: { img } (`parseBmp`'s, at most `side` px on its longer side) or { why }. Takes the
 * picture into `dir` (this reading's own folder) under the index `k`.
 */
async function shootCell({ xcrun, dev, dir, k, run, readFile, side }) {
  const pngP = join(dir, `cell-${k}.png`), bmpP = join(dir, `cell-${k}.bmp`);
  const said = dev.physical
    ? await run(xcrun, ["devicectl", "device", "capture", "screenshot", "-q", "--device", dev.udid, "--destination", pngP], { timeoutMs: DEVICE_SHOT_MS })
    : await run(xcrun, ["simctl", "io", dev.udid, "screenshot", "--type=png", pngP]);
  const why = failure(said);
  if (why !== null) return { why: why || "no picture" };
  if (failure(await run(SIPS, ["-Z", String(side), "-s", "format", "bmp", pngP, "--out", bmpP])) !== null) return { why: "sips could not convert it" };
  let img = null;
  try { img = parseBmp(readFile(bmpP)); } catch { img = null; }
  return img ? { img } : { why: "not a picture" };
}

/**
 * Every screen in one picture ("All at once"): the screenshots are taken side by side (in parallel, under the one
 * reading's deadline), laid out left to right in `devs`' order, an unreadable one as a grey cell. { frame, failed }
 * (`failed`: the names that could not be read) or { note }.
 */
async function shootAll({ xcrun, devs, dataDir, run, readFile, now }) {
  if (!dataDir) return { note: "The plugin has no folder to take the pictures in." };
  let dir = null;
  try {
    mkdirSync(dataDir, { recursive: true });
    dir = mkdtempSync(join(dataDir, "frame-"));
    const side = devs.length > 4 ? 400 : 600;
    const cells = await Promise.all(devs.map((dev, k) => shootCell({ xcrun, dev, dir, k, run, readFile, side })));
    const grid = composeGrid(cells.map((c) => c.img ?? null), devs.map((d) => d.name));
    if (!grid) return { note: "None of the screens could be read." };
    const bmpP = join(dir, "grid.bmp"), jpgP = join(dir, "grid.jpg");
    writeFileSync(bmpP, writeBmp(grid));
    let bytes = null;
    if (failure(await run(SIPS, ["-Z", "1400", "-s", "format", "jpeg", "-s", "formatOptions", "70", bmpP, "--out", jpgP])) === null) {
      try { bytes = readFile(jpgP); } catch { bytes = null; }
    }
    if (!bytes) return { note: "The screens could not be put together into one picture." };
    if (bytes.length > FRAME_MAX) return { note: "The screens together are too large to show here." };
    const failed = devs.filter((_, k) => !cells[k].img).map((d) => d.name);
    return { frame: { mime: "image/jpeg", bytes: new Uint8Array(bytes), capturedAt: now }, failed };
  } catch {
    return { note: "The screens could not be read." };
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * One reading. `picked` is the UDID a person chose on the tile; `pickGone` says the listing answered without
 * it (forget it). `shown` is the simulator the reading shows ({ udid, name }), or null: what the shut-down
 * button acts on. Ordinary states (no Xcode, nothing booted) answer with a note, never throw. Never boots.
 */
export async function readTile({ settings = {}, dataDir, picked = null, mode = "show", page = 0, excluded = [], run: plainRun = makeRun(), tick = Date.now, exists = existsSync, readFile = readFileSync, platform = process.platform, now = Date.now(), ownPid = process.pid } = {}) {
  const run = withDeadline(plainRun, READ_BUDGET_MS, tick);
  const list = await listBooted({ settings, run, exists, platform });
  if (list.failed) {
    const note = /—/.test(list.failed) ? list.failed : `${list.failed}.`;
    return { reading: { lines: [{ text: note, tone: "warn" }], frame: null, note }, status: { tone: "warn", text: note }, pickGone: false, shown: null };
  }
  const { xcrun, booted } = list;
  const udids = booted.map((d) => d.udid);
  // "All at once" is never gone: with fewer than two to show it waits, showing the one there is.
  const pickGone = !!picked && picked !== ALL && !udids.includes(picked);
  const wanted = String(settings.udid ?? "").trim().toUpperCase();
  const udid = pickUdid({ udids, picked: pickGone || picked === ALL ? null : picked, wanted });
  // A chip per device and booted simulator, by name, the devices next to each other first (a paired Watch
  // too while its link sleeps); two with one name (iOS 26 and 27) also say their runtime. "All at once" goes
  // first; when they do not all fit, "More ›" pages through them. Ticking screens ("Choose screens") shows
  // the grid of the ticked ones meanwhile.
  const ordered = [...booted.filter((d) => d.physical && !d.asleep), ...booted.filter((d) => d.asleep), ...booted.filter((d) => !d.physical)];
  const grid = picked === ALL || mode === "choose";
  const row = booted.length >= 2 ? chipRow({ ordered, picked: grid ? ALL : picked, mode, page, excluded }) : null;
  const choices = row?.choices ?? null;
  if (choices && grid) {
    const wantedIn = ordered.filter((d) => !excluded.includes(d.udid));
    const asleep = wantedIn.filter((d) => d.asleep).map((d) => d.name);
    const awake = wantedIn.filter((d) => !d.asleep);
    const devs = awake.slice(0, GRID_MAX);
    const lines = [];
    if (mode === "choose") lines.push({ text: "Tap a screen to tick it in (✓) or out (○) of All at once, then Done." });
    let frame = null, note = null, failed = [];
    if (devs.length) ({ frame = null, note = null, failed = [] } = await shootAll({ xcrun, devs, dataDir, run, readFile, now }));
    else note = "No screen is ticked for All at once: tap Choose screens and tick some.";
    if (devs.length) lines.push({ text: `${devs.length} screens, each named under it${awake.length > devs.length ? ` (the first ${devs.length} of ${awake.length})` : ""}${excluded.length ? `; ${ordered.length - wantedIn.length} left out` : ""}` });
    if (asleep.length) lines.push({ text: `Not connected now: ${asleep.join(", ")}`, tone: "warn" });
    if (failed.length) lines.push({ text: `Not read: ${failed.join(", ")}`, tone: "warn" });
    const out = { lines, frame, choices, ...(mode === "choose" ? {} : { chosen: ALL }) };
    if (note) out.note = note;
    if (frame) out.about = { device: devs.map((d) => d.name).join(", ") };
    return { reading: out, status: note ? { tone: "warn", text: note } : { tone: "ok", text: `Showing ${devs.length} screens at once.` }, pickGone: false, shown: { all: true }, page: row.page };
  }
  if (!udid) {
    const note = wanted ? `${wanted} is not booted or connected.` : "No Xcode simulator is booted and no device is connected.";
    return { reading: { lines: [], frame: null, note, ...(choices ? { choices } : {}) }, status: { tone: "ok", text: note }, pickGone, shown: null, page: row?.page ?? 0 };
  }
  const dev = booted.find((d) => d.udid === udid);
  const lines = [];
  // With chips offered the row names the one shown, so the head is the runtime alone.
  const head = choices ? dev.runtime : titleOf(dev);
  if (head) lines.push({ text: head });
  if (dev.physical) lines.push({ text: dev.model ? `${dev.model} · real device` : "Real device" });
  const shownAs = { udid, name: dev.name, physical: true };
  if (dev.asleep) {
    // Its link sleeps: a screenshot would hang 18 s and fail. Device Hub reconnects it on demand.
    const note = `${dev.name} is paired but not connected right now: wake it, or open it in Xcode's Device Hub, then refresh.`;
    return { reading: { lines, frame: null, note, ...(choices ? { choices, chosen: udid } : {}) }, status: { tone: "warn", text: note }, pickGone, shown: shownAs, page: row?.page ?? 0 };
  }
  const rows = await readPs(run);
  const running = formatRunning(bootedSeconds(rows, udid));
  if (running) lines.push({ text: running });
  const users = deviceUsers(rows, { udid, name: dev.name, unique: booted.filter((d) => d.name === dev.name).length === 1, single: booted.length === 1, ownPid });
  const { frame = null, note } = await shoot({ xcrun, dev, dataDir, run, readFile, now });
  const out = { lines, frame };
  if (note) out.note = note;
  if (choices) { out.choices = choices; out.chosen = udid; }
  if (users.length) out.users = users;
  // What the picture shows (plugin API 2.21), kept with it in the tile's history; an older host ignores it.
  if (frame) {
    const app = dev.physical ? null : runningApps(rows, udid);
    out.about = { ...(app ? { app } : {}), device: [titleOf(dev), dev.physical ? dev.model : null].filter(Boolean).join(" · ") };
  }
  return { reading: out, status: note ? { tone: "warn", text: note } : { tone: "ok", text: `Showing ${titleOf(dev)}.` }, pickGone, shown: dev.physical ? shownAs : { udid, name: dev.name }, page: row?.page ?? 0 };
}

/**
 * The one button, `shutdown`: `xcrun simctl shutdown <udid>` on the simulator the tile shows; a real device
 * is never shut down or rebooted (refused in words). `shown` is what the last reading showed ({ udid, name,
 * physical? }), null when it showed none; with no reading yet (undefined), the one
 * picked on the tile or in Settings, else the only one booted. A UDID is never reused, so the one shown is
 * the one shut down — or, when it is no longer booted, none. Answers { ok, message } in words, never throws.
 */
export async function shutdownShown({ settings = {}, shown = undefined, picked = null, run = makeRun(), exists = existsSync, platform = process.platform } = {}) {
  const list = await listBooted({ settings, run, exists, platform });
  if (list.failed) return { ok: false, message: `${list.failed.replace(/\.$/, "")}. Nothing was shut down.` };
  const { xcrun, booted } = list;
  const udids = booted.map((d) => d.udid);
  const sims = booted.filter((d) => !d.physical);
  const realDevice = (name) => ({ ok: false, message: `${name} is a real device: this button shuts down simulators only. Nothing was changed.` });
  if (shown?.physical) return realDevice(shown.name ?? shown.udid);
  if (shown?.all) return { ok: false, message: "The tile shows all screens at once. Nothing was shut down: tap the one to shut down, then try again." };
  if (shown === null) return { ok: false, message: "The tile showed no simulator when it was last read. Nothing was shut down: refresh the tile and try again." };
  if (!sims.length) return { ok: true, message: "No Xcode simulator is booted, so there is nothing to shut down." };
  let udid;
  if (shown?.udid) {
    if (!udids.includes(shown.udid)) return { ok: true, message: `${shown.name ?? shown.udid} is no longer booted. Nothing was shut down.` };
    udid = shown.udid;
  } else {
    const wanted = String(settings.udid ?? "").trim().toUpperCase();
    // A pick or the setting may name a real device (refused below); with neither, the only booted simulator.
    udid = pickUdid({ udids, picked, wanted, onlyOne: true, among: sims.map((d) => d.udid) });
    if (!udid && wanted) return { ok: true, message: `${wanted} is not booted. Nothing was shut down.` };
    if (!udid) return { ok: false, message: `${sims.length} simulators are booted and none is picked: open the tile, tap the one to shut down, then try again.` };
  }
  const dev = booted.find((d) => d.udid === udid);
  if (dev.physical) return realDevice(dev.name);
  const said = await run(xcrun, ["simctl", "shutdown", udid]);
  const why = failure(said);
  if (why !== null) return { ok: false, message: `${titleOf(dev)} did not shut down${because(why, "simctl: ")}.` };
  return { ok: true, message: `Shut down ${titleOf(dev)}.` };
}
