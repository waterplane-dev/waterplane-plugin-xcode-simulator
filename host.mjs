/**
 * Xcode simulator tile — shows a booted iOS, iPadOS or watchOS simulator's screen, or a real iPhone's or
 * Watch's that Xcode is connected to, on a repo's card in waterplane. It reads through `xcrun simctl`
 * (`list devices booted`, `io <udid> screenshot`) and `xcrun devicectl` (`list devices`, `device capture
 * screenshot`) and never sends input, never boots a simulator and never grabs the desktop screen. ONE button changes anything: `shutdown`
 * (`simctl shutdown <udid>` on the simulator the tile shows). It is a person's tap only — handled in
 * `api.on("action")`, never `api.handle`, a route or a hook, and no `answers` are declared — and the manifest
 * asks for two taps (`confirm`, API 2.15). Picking which simulator to show changes only what this plugin reads.
 *
 * @typedef {import("../usmc/packages/shared/dist/plugin.js").HostPluginApi} HostPluginApi
 */
import { ALL, CHOOSE, DONE, isChipId, isPickId, loadExcluded, loadPick, makeRun, MORE, readTile, saveExcluded, savePick, shutdownShown, sweepFrames, TICK } from "./simulator.mjs";

/** @param {HostPluginApi} api @param {{run?: Function, exists?: Function, readFile?: Function, platform?: string}} [opts] test seams */
export function activate(api, opts = {}) {
  const run = opts.run ?? makeRun();
  const deps = {};
  for (const k of ["exists", "readFile", "platform"]) if (opts[k]) deps[k] = opts[k];
  // A host crash mid-reading leaves its own frame folder behind; nothing else reads them.
  sweepFrames(api.dataDir);
  let lastStatus = "";
  // The simulator picked on the tile (plugin API 2.14 `choose`): in memory and in this plugin's own folder.
  let picked = loadPick(api.dataDir);
  // The chip row's state: "show" or "choose" (ticking screens for All at once), the page of devices shown,
  // and the screens left out of All at once (kept in this plugin's folder).
  let mode = "show", page = 0;
  let excluded = loadExcluded(api.dataDir);
  // The simulator the last reading showed: what "Shut down this simulator" acts on. Undefined = no reading
  // yet in this run, null = the last reading showed none.
  let shown;
  api.on("action", async (e) => {
    if (e.action !== "shutdown") return { ok: false, message: "That button is not known." };
    return shutdownShown({ settings: api.settings(), shown, picked, run, ...deps });
  });
  api.tile({
    title: "Xcode simulator",
    actions: ["shutdown"],
    read: async () => {
      const r = await readTile({ settings: api.settings(), dataDir: api.dataDir, picked, mode, page, excluded, run, ...deps });
      page = r.page ?? 0;
      // No row (fewer than two screens): ticking is over; a later row starts as the plain one.
      if (!r.reading.choices) mode = "show";
      if (r.pickGone) { picked = null; savePick(api.dataDir, null); }
      shown = r.shown;
      const key = `${r.status.tone}|${r.status.text}`;
      if (key !== lastStatus) { lastStatus = key; api.setStatus(r.status); }
      return r.reading;
    },
    // Only a person's tap on the tile reaches this, with an id the last reading offered.
    choose: async (id) => {
      if (!isChipId(id)) throw new Error(`${String(id)} is not a simulator or device`);
      if (id === MORE) { page += 1; return; }
      // Switching between picking and ticking starts the row at its first page.
      if (id === CHOOSE) { mode = "choose"; page = 0; return; }
      if (id === DONE) { mode = "show"; page = 0; picked = ALL; savePick(api.dataDir, ALL); return; }
      if (id.startsWith(TICK)) {
        const u = id.slice(TICK.length);
        excluded = excluded.includes(u) ? excluded.filter((x) => x !== u) : [...excluded, u];
        saveExcluded(api.dataDir, excluded);
        return;
      }
      if (!isPickId(id)) throw new Error(`${String(id)} is not a simulator or device`);
      mode = "show";
      picked = id;
      savePick(api.dataDir, id);
    },
  });
}
