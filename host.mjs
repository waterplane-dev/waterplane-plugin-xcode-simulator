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
import { isDeviceId, loadPick, makeRun, readTile, savePick, shutdownShown, sweepFrames } from "./simulator.mjs";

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
      const r = await readTile({ settings: api.settings(), dataDir: api.dataDir, picked, run, ...deps });
      if (r.pickGone) { picked = null; savePick(api.dataDir, null); }
      shown = r.shown;
      const key = `${r.status.tone}|${r.status.text}`;
      if (key !== lastStatus) { lastStatus = key; api.setStatus(r.status); }
      return r.reading;
    },
    // Only a person's tap on the tile reaches this, with an id the last reading offered.
    choose: async (id) => {
      if (!isDeviceId(id)) throw new Error(`${String(id)} is not a simulator or device`);
      picked = id;
      savePick(api.dataDir, id);
    },
  });
}
