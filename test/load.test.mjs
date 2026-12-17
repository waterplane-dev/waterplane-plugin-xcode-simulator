import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
// waterplane's source checkout, built (`npm run build`); next to this one by default.
const WATERPLANE = process.env.WATERPLANE_REPO ?? join(dirname(REPO), "usmc");
const CONTRACT = join(WATERPLANE, "packages/shared/dist/plugin.js");

test("waterplane-plugin.json validates against the real plugin contract", async (t) => {
  let mod;
  try { mod = await import(pathToFileURL(CONTRACT).href); } catch (err) { t.skip(`waterplane's built shared package is not available (set WATERPLANE_REPO): ${err.message}`); return; }
  const manifest = JSON.parse(readFileSync(join(REPO, "waterplane-plugin.json"), "utf8"));
  assert.deepEqual(mod.manifestProblems(manifest), []);
  assert.equal(mod.pluginApiProblem(manifest.apiVersion), null);
});

test("apiVersion stays 2.13 so the plugin still loads on a 2.13 host (2.14 adds the choice row, 2.15 the users and the two-tap confirm)", () => {
  // The loader refuses a newer minor than the host's; `choose`/`choices`, `users` and an action's `confirm`
  // are optional, and an older host ignores them.
  const manifest = JSON.parse(readFileSync(join(REPO, "waterplane-plugin.json"), "utf8"));
  assert.equal(manifest.apiVersion, "2.13");
});

test("the manifest declares one global action, shutdown, with a two-tap confirm, and no answers", () => {
  const manifest = JSON.parse(readFileSync(join(REPO, "waterplane-plugin.json"), "utf8"));
  assert.deepEqual(manifest.actions.map((a) => [a.id, a.scope, a.label]), [["shutdown", "global", "Shut down this simulator"]]);
  assert.equal(manifest.actions[0].confirm, "Shut down the simulator shown? Unsaved app state is lost.");
  assert.equal(manifest.answers, undefined);
  assert.doesNotMatch(manifest.description, /read-only|no buttons/i);
});

test("activate() registers one tile titled Xcode simulator with the shutdown button, an action handler and nothing an agent can call; choose() keeps the pick in its own folder", async () => {
  const { activate } = await import(pathToFileURL(join(REPO, "host.mjs")).href);
  const dataDir = mkdtempSync(join(tmpdir(), "xs-load-"));
  try {
    const tiles = [], on = [], other = [];
    const api = new Proxy({
      dataDir, settings: () => ({}), setStatus: () => {},
      tile: (d) => { tiles.push(d); return () => {}; },
      on: (ev, fn) => { on.push([ev, fn]); return () => {}; },
    }, { get: (t, k) => k in t ? t[k] : () => { other.push(String(k)); return () => {}; } });
    activate(api);
    assert.equal(tiles.length, 1);
    assert.equal(tiles[0].title, "Xcode simulator");
    assert.deepEqual(tiles[0].actions, ["shutdown"]);
    assert.deepEqual(on.map((x) => x[0]), ["action"]);
    assert.deepEqual(other, []);
    assert.equal(typeof tiles[0].read, "function");
    await tiles[0].choose("E9E71011-1D86-4E5E-AB59-FA01C0C4E4A8");
    assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "chosen.json"), "utf8")), { udid: "E9E71011-1D86-4E5E-AB59-FA01C0C4E4A8" });
    await assert.rejects(tiles[0].choose("booted"), /is not a simulator/);
    await tiles[0].choose("all");
    assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "chosen.json"), "utf8")), { udid: "all" });
    // Ticking a screen out of All at once and back in is kept in the plugin's folder; the row's own buttons pick nothing.
    await tiles[0].choose("choose");
    await tiles[0].choose("x:0ADA406A-A437-420C-B7D5-BEC666E75CBC");
    assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "excluded.json"), "utf8")), { udids: ["0ADA406A-A437-420C-B7D5-BEC666E75CBC"] });
    await tiles[0].choose("more");
    await tiles[0].choose("done");
    assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "chosen.json"), "utf8")), { udid: "all" });
    await tiles[0].choose("x:0ADA406A-A437-420C-B7D5-BEC666E75CBC");
    assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "excluded.json"), "utf8")), { udids: [] });
    await assert.rejects(tiles[0].choose("x:booted"), /is not a simulator/);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test("the chip row's ticking ends when the row goes away (fewer than two screens), and comes back as the plain row", async () => {
  const { activate } = await import(pathToFileURL(join(REPO, "host.mjs")).href);
  const dataDir = mkdtempSync(join(tmpdir(), "xs-load-"));
  const A = "E9E71011-1D86-4E5E-AB59-FA01C0C4E4A8", B = "0ADA406A-A437-420C-B7D5-BEC666E75CBC";
  let booted = [A, B];
  const run = async (_file, args) => (args[0] === "simctl" && args[1] === "list"
    ? JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-27-0": booted.map((udid, k) => ({ udid, name: `Sim ${k}`, state: "Booted" })) } })
    : null);
  try {
    let tile;
    activate({ dataDir, settings: () => ({}), setStatus: () => {}, tile: (d) => { tile = d; }, on: () => {} },
      { run, exists: () => true, platform: "darwin" });
    await tile.choose("all");
    await tile.choose("choose");
    assert.equal((await tile.read()).choices[0].id, "done");
    booted = [A];
    assert.equal((await tile.read()).choices, undefined);
    booted = [A, B];
    assert.deepEqual((await tile.read()).choices.map((c) => c.id), ["all", "choose", A, B]);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
