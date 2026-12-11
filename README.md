# Xcode simulator

This puts a picture of a booted iPhone, iPad or Apple Watch simulator's screen on a repo's card on waterplane's Home screen. Under the picture it says which simulator it is, its runtime (iOS, iPadOS, watchOS and version), how long it has been booted and which of your sessions is using it. It also offers the real devices Xcode is connected to, the ones its Device Hub lists (your iPhone over USB, your paired Apple Watch): their picture is the device's own screenshot (`xcrun devicectl device capture screenshot`, about 2 to 3 seconds for a Watch), no extra macOS permission needed. When there are two or more (an iPhone and its Watch, say), a row of their names sits above the picture, real devices first: tap one to show it. The first chip, **All at once**, shows every simulator and device in one grid picture, each with its name under it (up to 12, an unreadable screen as a grey cell; the names are drawn in X11's public-domain 6x13 bold bitmap font, ASCII only); since that grid is the tile's one picture, the desktop's history keeps it too, so the slider in the enlarged picture moves all of them through time together. Tap any single one to go back. The shut-down button needs a single simulator shown. It never sends input, and it never boots a simulator: with none booted the tile just says so. It has one button: **Shut down this simulator**. The picture is the simulator's own screenshot (`xcrun simctl io <udid> screenshot`), never a grab of your desktop screen. Each picture is taken in a folder of its own inside this plugin's folder and removed as soon as it is read; nothing goes into a repo. While the tile is on for a repo, waterplane's desktop reads it every 10 seconds and keeps a 24-hour history of its screens, which you can scrub back through in the enlarged picture (waterplane 2.18).

Needs a Mac with Xcode (`xcrun simctl`). Nothing else.

## Where to find it
- **Repo card on Home** — a tile called "Xcode simulator", on the cards of the repos you switch it on for: in this plugin's card in Settings › Plugins, or in the repo's ⋯ › set up this repo › Simulators. Off for every repo until you do. Tap the picture to enlarge it, use its refresh button, or switch on the tile's 2-second auto-update.
- **The enlarged picture, and Settings, Plugins, Xcode simulator** — the **Shut down this simulator** button. The first tap asks "Shut down the simulator shown? Unsaved app state is lost."; a second tap shuts it down. It answers in words.
- **Settings, Plugins, Xcode simulator** — the status line says which simulator is shown, or that none is booted or simctl did not answer.

## Settings
- **xcrun program** — optional. Empty = `/usr/bin/xcrun`, which uses the Xcode chosen with `xcode-select`.
- **Simulator** — optional. A UDID from `xcrun simctl list devices`, or a connected device's from `xcrun devicectl list devices`. Empty = the first booted simulator. One picked on the tile wins while it is booted; the pick is kept in this plugin's folder (`chosen.json`).

## For developers

- `simulator.mjs` — `parseBooted`, `runtimeName`, `bootedSeconds`, `deviceUsers`, `readTile`, `shutdownShown`. A reading runs `xcrun simctl list devices booted -j`, `xcrun simctl io <udid> screenshot --type=png <file>`, `sips -Z 800` to JPEG 70, and `ps` twice (all `execFile`, 4 s timeout each, bounded output).
- Real devices (`parseDevices`): `xcrun devicectl list devices -q -j -` (2 s cap; no answer just leaves them out), physical and connected only; their picture is `xcrun devicectl device capture screenshot --device <udid> --destination <file>` (6 s cap), then the same `sips`. A real device has no "Running for" line, gets a "<model> · real device" line, and the shut-down button refuses it in words.
- "Running for" is the elapsed time of the one `launchd_sim` whose command line holds the UDID; no single match leaves the line out.
- Users (plugin API 2.15): a command line holding the UDID (`xcodebuild -destination id=…`, `simctl launch <udid>`, `flutter run -d <udid>`); `name=<name>` in an `xcodebuild` destination when no other booted simulator has that name; `simctl <verb> booted` only when this is the only booted simulator. Never the simulator's own processes (they run from its device folder), never this plugin's own calls.
- The button (`shutdown`, global, also in the tile's `actions`) runs `xcrun simctl shutdown <udid>` on the simulator the last reading showed. UDIDs are never reused, so no further identity check is needed beyond "still booted". It is a person's tap only: `api.on("action")`, no `api.handle`, route, hook or `answers`, so an agent cannot reach it.
- `apiVersion` stays 2.13 so a 2.13 host loads it; choices (2.14), users and the two-tap confirm (2.15) are ignored by older hosts.

Install: add this directory to `~/.config/waterplane/plugin-paths.json`, then restart waterplane (`npm run restart` in its checkout). Test: `npm test` (the manifest check needs a built waterplane checkout next to this one, or `WATERPLANE_REPO` pointing at it; without it that test skips).

## appledev.app: macOS privacy grants for the watch and Xcode

Sessions run as launchd, tmux, claude, zsh, so macOS attributes Accessibility, Screen Recording and Local Network to tmux, and a grant there reaches every session. `appledev/` builds a small signed helper, `~/Applications/appledev.app`, that holds those three grants instead, and Camera for recording the iPhone. It is started through LaunchServices (`open`), so macOS treats it as its own process; the `appledev` CLI shim hands it one command and returns stdout, stderr and the exit code. The pattern is ciqkit's `ciqkit.app`.

```
wp-secret exec --why "rebuild appledev.app" --as-tmpfile APPLEDEV_SIGNING_PASSWORD_FILE=appledev-signing-password -- node appledev/build.mjs
                               # builds, signs, installs the app and ~/.local/bin/appledev (signing takes the owner's fingerprint)
appledev doctor                # which grants it has; never prompts, never opens System Settings
```

Fixed commands, nothing else (no shell, no AppleScript passthrough):

| command | does |
|---|---|
| `watch-udid` | UDIDs of watches paired with the connected iPhone (`xcrun devicectl list devices`, physical watchOS only). Until Xcode has connected to the watch, devicectl lists none: then the shim, not the app, asks `pymobiledevice3 companion list` (`~/.local/share/pymobiledevice3`) with no grants |
| `open-devices` | activates Xcode and clicks the Window menu item starting with "Devices", inside the Xcode process only (no keystroke); prints what it clicked and Xcode window titles, or the Window menu if no such item exists |
| `list-devices` | `xcrun devicectl list devices` |
| `install-watch <path.ipa\|path.app>` | `devicectl device install app` to the one watch from `watch-udid`; the realpath must equal the given path (no symlinks) and sit under `~/dev/usmc/packages/app/ios/App/build/adhoc-serve/`, `~/dev/garmin/garmin-monorepo/apps/*/build/` or the same under `.claude/worktrees/*/` |
| `shot xcode` | PNG of Xcode's frontmost window, under `~/Library/Caches/appledev/`; prints the path |
| `record-iphone <seconds>` | records the USB-connected iPhone's screen, video only, for a whole number of seconds (1 to 600) to `~/Library/Caches/appledev/rec-<time>.mov`, as QuickTime does; prints the path. No path or other argument is taken. It runs no program: CoreMediaIO is told to show screen-capture devices, the iPhone appears as a capture device, and AVFoundation writes the file. The first run asks macOS for the Camera grant |
| `record-watch <seconds>` | films the Device Hub window (Xcode > Product > Destination > Manage Devices…, watch selected), which mirrors the paired watch's screen live, for 1 to 600 seconds with `screencapture -v` over the window's rectangle, to `~/Library/Caches/appledev/rec-watch-<time>.mov`; prints the path |
| `doctor` | the four grants and where to switch on a missing one |

The launcher gives every child a fresh environment (HOME, USER, PATH, LANG), so no `DYLD_*` or `PYTHON*` gets through, and it refuses a request directory or file others can read or write, and any symlink. It starts only Apple's own programs by absolute path (`xcrun`, `osascript`, `screencapture`); nothing installed in the owner's home runs under these grants, which is why the watch's UDID comes from `devicectl` and not from a Python tool. The app is signed with the hardened runtime (a `DYLD_INSERT_LIBRARIES` given to `open` is ignored) and two entitlements, Apple events (`open-devices` needs it) and the camera (`record-iphone` needs it; no microphone), and reads its home from the account database, not `$HOME`. It is signed with its own self-signed identity in `~/Library/Application Support/appledev/signing` (`APPLEDEV_SIGNING_DIR`), so the grants survive a rebuild; the keychain password is in the vault (`appledev-signing-password`), not on disk, it never appears in a process's arguments or environment (the vault hands it over as a file the build reads and deletes at once; `security -i` takes it on stdin), and the keychain is locked again right after the one `codesign` call, so re-signing needs the owner. The build runs Apple's tools by absolute path with a scrubbed environment and refuses an `appledev/` folder with uncommitted changes (`--allow-dirty` if you made them). A refusal or crash writes an answer (or the shim gives up after 30 s with exit 75), and a request has one overall deadline of 700 s. Nothing here edits System Settings or the TCC database.

Once, by hand: System Settings > Privacy & Security, then switch on `appledev` under Accessibility, Screen & System Audio Recording and Local Network. Camera has no + button: connect the iPhone, run `appledev record-iphone 1` once and click Allow (or switch it on under Camera once it is listed). If it is not listed yet, add it with the + button (`~/Applications/appledev.app`). Run `appledev doctor` to check. The Local Network line in `doctor` sends one multicast packet, which is also what makes macOS list the app there.

Tests: `npm test` (the launcher is compiled with `-DAPPLEDEV_TEST`, tools faked).
