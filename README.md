# 彼女×彼女×彼女 UMD Video → PWA

A progressive web app port of the **Kanojo x Kanojo x Kanojo Sanshimai to no
DokiDoki Kyoudou Seikatsu Disc 1** UMD Video disc menu and player.

The original disc is a PSP UMD Video: its menus are `.RCO` resources driven by
VSMX bytecode, the playlist is `PLAYLIST.UMD`, and each clip is an `.MPS`
stream carrying H.264 video plus ATRAC3+ audio. This project reuses those
resources at build time (from *your own* ISO) and brings them to the browser:

- **Menu UI** reconstructed from the real `JA100000.RCO` (title / resume),
  `JA100001.RCO` (disc, password, weblink) and `JA100002.RCO` (load reel)
  textures, object geometry and VSMX flow (title → START/LOAD/EXTRA, resume
  modal, six-reel load screen, password/disc-change screen, weblink prompt).
- **Scene browser** for every playlist entry with feature/short/bookmark
  filters and the original chapter markers.
- **Player** with stream-copied H.264 video and **real ATRAC3+ audio decoded
  in the browser** by the C++ decoder from UMDPlay compiled to WebAssembly,
  scheduled through WebAudio in sync with the video.
- **PWA**: installable manifest, offline app-shell/menu service worker,
  localStorage resume position and bookmarks.

No copyrighted disc content is committed to git. `docs/catalog.json`,
`docs/media/`, `docs/assets/rco/`, `docs/assets/disc/` and `docs/wasm/` are
generated from the ISO by the extraction script and are gitignored.

## Requirements

- Linux/macOS with `clang++` configured for `wasm32-wasip1` (see
  `WASM_CONFIG` below), `7z` (p7zip), `ffmpeg` and Node.js ≥ 20.
- Your own copy of the UMD Video ISO — **not included in this repository**.
- The wasm sysroot config used during development:
  `$HOME/cfgs/wasm32-wasip1-noeh-nomtg.cfg` (override with `WASM_CONFIG=...`).
  It enables `-fherbceptions` / `-lherbceptions` and no exception unwinding,
  matching the rest of the toolchain.

### Download the disc image yourself

The ISO and all extracted resources are intentionally excluded from git because
of their size and copyright status. Download the disc image directly from the
Internet Archive:

<https://archive.org/download/kanojo-x-kanojo-x-kanojo-sanshimai-to-no-doki-doki-kyoudou-seikatsu-umd-pg>

Place the `.ISO` next to the repository (or pass `--iso <path>` to the extractor).
`build/extract.mjs` will find it automatically in the repo or its parent
directory. Only run the extractor on a disc image you are legally entitled to
use.

## Build from your ISO

```bash
# 1. Build the C++ core (ATRAC3+ decoder + RCO/playlist support) to WebAssembly
bash build/build-core.sh build/knj_atrac.wasm

# 2. Extract menu assets, playlist catalog, video and ATRAC3+ audio
#    (the ISO is auto-detected next to the repo or its parent directory)
node build/extract.mjs --clips all
#    or point at it explicitly:
node build/extract.mjs --iso "/path/to/Kanojo ... Disc 1.ISO" --clips all

# 3. Serve the PWA (Range-capable static server, required for video seeking)
node build/serve.mjs --port 8080 --dir docs
# open http://127.0.0.1:8080/
```

> Use `build/serve.mjs` (or any static host/CDN that supports HTTP Range
> requests). Python's `http.server` does not implement `Range`, so Chromium
> treats the clips as non-seekable. `npm run serve` wraps the bundled server.

### First run: load the disc data

The PWA does **not** bundle the ISO or the extracted resources. On the first
visit it shows a loader with two options:

1. **Copy into browser storage (OPFS)** — select the generated `docs/` folder
   (or the repo root containing it). The app copies `catalog.json`, `assets/`,
   `media/` and `wasm/` into origin-private storage. This is a self-contained
   copy and works offline; it uses roughly the size of the extracted files
   (about 1.5 GB). The browser will ask for persistent-storage permission.
2. **Use a folder on disk** — select the same folder through the File System
   Access API. Nothing is copied; the app reads clips, audio and textures from
   disk when needed. The folder must stay in place, and Chromium may ask you to
   re-grant read permission after restarts (the loader offers a *Reconnect*
   button).

3. **Load from HTTP server (LAN / LNA)** — enter the URL of a CORS-enabled
   server that exposes the generated `docs/` folder. Nothing is copied and no
   folder permission is needed; the app fetches `catalog.json` and streams
   textures, video, audio and the wasm decoder from that server. When the PWA
   is hosted publicly (e.g. GitHub Pages) and the server is on your local
   network, Chromium asks for Local Network Access permission (the same LNA
   flow pwa-player uses); allow it to connect. The URL is remembered, and the
   service worker never intercepts local-network requests.

   Any static server with CORS and HTTP Range support works, for example:

   ```bash
   # bundled Node server (sends CORS + Range headers)
   node build/serve.mjs --host 0.0.0.0 --port 8080 --dir docs

   # pwa-player-server from ~/libraries/pwa-player/cors-bypass
   ./pwa-player-server docs --server --cors --lna local -p 8080
   ```

The choice is remembered. Use **About → Change disc data source** to switch
later, or **Clear stored disc data and start over** on the loader. If you serve
a `docs/` folder that already contains the generated files (for example during
development), the loader also offers a small *Use files already served with
this app* shortcut.

Only the extracted folder is read in the browser: the ISO itself is unpacked by
`build/extract.mjs` on the desktop (7z + ffmpeg), not in JavaScript. The folder
selection and OPFS/handle support require a Chromium-based browser with the
File System Access API; OPFS also works in other modern browsers when the data
is preloaded, but the picker is unavailable there.

`build/extract.mjs` also accepts:

| option | meaning |
| --- | --- |
| `--clips all` | extract every playlist clip (default: `all`) |
| `--clips 1,3,6` or `--clips 1-5` | extract only a subset (fast smoke test) |
| `--no-media` | only menus/catalog/wasm, no video/audio |
| `--jobs N` | parallel ffmpeg/audio extraction jobs (default 4) |
| `--force` | re-extract video/audio even if present |
| `--verify-audio` | decode sample ATRAC3+ frames with the wasm core during extraction |
| `--out <dir>` | output directory (default `docs/`) |

Extraction caches the small disc files and `.MPS` streams under
`build/.cache/`. Video is remuxed with `ffmpeg -c:v copy -an -movflags
+faststart` (no re-encode); the ATRAC3+ frames are demuxed from the MPS
private stream into compact `.at3p` files.

## Usage

### Title screen (JA100000)

The title backdrop is the real `TEX_TITLE_BG` art from `JA100000.RCO`.
(The playlist's first entry, clip `00001`, turned out to be the 14 s startup
warning video rather than a title animation, so it is available as scene
`00001` in the scene browser instead of being shown behind the menu.) The three
textured buttons mirror `TitleMenu_Start_Play`, `TitleMenu_Load_Play` and
`TitleMenu_Extra_Play` from the VSMX script:

- **START** — plays `PLAY_START_PLAYLIST` (scene `00003`). If a saved resume
  position exists, the original `TEX_RESUME_*` dialog asks whether to resume.
- **LOAD** — opens the `TEX_LOAD_BG_A/B` reel screen with the 6 original reels,
  OK/BACK/up/down textures and message art. Use a reel to choose a six-digit
  scene number (`000003` = scene `00003`): click a reel, then ▲/▼ or mouse wheel;
  ←/→ select a reel, ↑/↓ change the digit, Enter loads, Esc goes back.
  Resume and bookmarked moments appear as chips at the bottom.
- **EXTRA** — on Disc 1 the original script tries to change to `JA100003`
  (absent on this disc); the PWA opens the `JA100001` password/disc-change
  screen instead. Enter a four-digit demo password and press OK.

Corner links provide the full scene browser, the disc/password screen, the
original weblink prompt (`http://www.mediaclip.jp/UMD-PG/PLCE-0002`) and an
About panel.

### Player

Custom controls overlay the video; the OSD auto-hides while playing.

| Input | Action |
| --- | --- |
| Space / K / click video | play / pause |
| ← / → | seek ∓5 s (or move selection focus) |
| ↑ / ↓ / ← / → + Enter | navigate and confirm the disc selection window |
| R / ⟳ button | rotate the video view 90° (never forced; default upright/portrait) |
| F / double-click | fullscreen |
| M | mute |
| B | add/remove bookmark at the current time |
| C | chapters/scenes/info side panel |
| Esc | close panel, otherwise return to title |
| ⏮ / ⏭ | previous/next extracted scene |

The side panel lists the playlist chapter markers, bookmarks in the current
scene, all scenes (for quick switching) and technical info (clip, marker times,
ATRAC3+ frame count). Playback follows the disc's own VSMX flow: end-of-clip
branches and the special select-page markers open the original
`page_SelectWindow` highlight frames and six-digit password overlay, with
keyboard/touch choice navigation, automatic short control-clip transitions and
branching state persisted in `localStorage` (including a pending choice on
reload). The original `TEX_TITLE_*`/`TEX_SELECT_*`/`TEX_PW_NUM_*` art is used
throughout, with no extra text overlays during selection.

### Audio

Video is silent; audio is decoded from `.at3p` by
`docs/wasm/knj_atrac.wasm` (`core/src/wasm_atrac.cpp` ABI:
`knj_atrac_init`, `knj_atrac_reset`, `knj_atrac_decode`) and played via
WebAudio (`docs/atrac.js`). On `play`, `seeking` and `waiting` the audio timeline
is restarted from the video's current time with a short decode warm-up. If
WebAudio/wasm fails the player stays usable with video only.

## Architecture

```
core/                      C++ core derived from UMDPlay
  include/                 RCO/playlist/ATRAC3+ headers
  src/rco_parser.cpp       original UMDPlay RCO parser reference
  src/atrac3p_decoder.cpp  ATRAC3+ decoder (wasm-friendly init)
  src/atrac3p/             QMF/IMDCT/DSP; exp2_fast() avoids libm self-recursion
  src/wasm_atrac.cpp       C ABI wrapper exported to wasm
build/
  build-core.sh            clang++ wasm32-wasip1 build
  rco.mjs                  fixed RCO parser (walks p_obj then p_main, dedupes
                           offsets; labels images; yields pages/objects/props)
  atrac.mjs                Node wasm wrapper + .at3p reader/writer
  extract.mjs              ISO → docs/ extraction pipeline + catalog
docs/
  index.html, style.css, app.js, atrac.js   PWA (no bundler, ES modules)
  scene-data.js                             SceneControl + VSMX branch table
  store.js                                  first-run OPFS / folder-handle loader
  manifest.json, sw.js                      installable + offline shell
  icons/                                    generated project icons (not disc art)
build/serve.mjs            Range-capable static server for local dev
  catalog.json, assets/, media/, wasm/      generated, gitignored
third_party/umdplay/       upstream UMDPlay licenses and NOTICE
```

### How the disc works (findings from UMDPlay + VSMX disassembly)

- `PLAYLIST.UMD` has 99 track entries; track index `i` (0-based) maps to clip
  `%05d` (`i+1`). Track 1 (clip `00001`) is the title background, track 3
  (clip `00003`) is `PLAY_START_PLAYLIST`. Each track record has start/end
  times in 90 kHz units and 0x28-byte markers (flag, timestamp, name); most
  tracks have a marker at 1.0 s and optional `loop` markers.
- RCO files are entry tables pointing at `p_obj` (object tree), images (raw
  embedded PNGs) and VSMX scripts. The original UMDPlay parser only walked
  `p_main` and missed most objects/pages; the ported parser walks `p_obj`
  first, dedupes overlapping entry offsets, and resolves page/plane/button
  nodes, image references, positions and event names.
- In the menu scripts, `TitleMenu_Start_Play` sets playlist 3, chapter 1 and
  changes resource to `JA100001`; the load/extra handlers change to
  `JA100002`/`JA100003`.
- `.MPS` streams are PSMF: video PES `0xE0` is Annex-B H.264 with AUD
  `00 00 01 09`; audio PES `0xBD` carries a 4-byte Sony header followed by
  ATRAC3+ frames with an 8-byte sync `0F D0 48 xx 00 00 00 00` and a
  352-byte stride for the clips checked (44.1 kHz stereo, 2048 samples/channel,
  4096 bytes PCM/frame).
- `JA100000` has 14 objects / 4 pages / 57 textures; `JA100001` 79 / 10 / 43;
  `JA100002` 171 / 4 / 71.

### Runtime fidelity notes

The full VSMX VM is not executed in the browser. Its branch subroutines were
evaluated offline into `docs/scene-data.js` (`SceneControl` mappings and
reachable `(scene, flags)` transitions), and the browser drives the same
playlist/branch logic, including the special select pages (`119`–`124` and
`282`), marker loop regions, password modulation and pause/loop behavior.
Screen transitions, button hover/pressed states, alpha fades and the original
layout/art are reproduced from the decoded scripts and real RCO textures,
while the scene browser, bookmarks, rotation preference and player controls
are PWA additions. The title buttons' final on-screen placement uses the
visible free area of the title background rather than reproducing the
script's `TitleFadeIn` tween exactly.

## Known limitations

- Only clips extracted with `build/extract.mjs` are playable; the UI marks
  other entries as *NOT EXTRACTED*. Run `--clips all` to populate everything.
- Disc 1 has no `JA100003.RCO` (EXTRA) resource; EXTRA falls back to the
  password/disc-change screen. Disc 2/3 clips and passwords are out of scope.
- The weblink target is the original dead Mediaclip URL.
- Browser autoplay policies may require one click before audio starts; the
  first title START/LOAD click synchronously unlocks WebAudio and starts muted
  video playback, after which branch transitions auto-play.
- Video codec support depends on the browser (H.264 720x480 Main, yuv420p).

## Credits & license

This repository is licensed under **GPL-3.0-or-later** (see `LICENSE`).
The RCO/playlist/ATRAC3+ reverse engineering and ATRAC3+ decoder come from
**UMDPlay** (GPL-2.0-only; ATRAC3+ decoder LGPL-2.1-or-later). See
`third_party/umdplay/LICENSE`, `third_party/umdplay/LICENSE.LGPL-2.1` and
`third_party/umdplay/NOTICE`. Because GPL-2.0-only and GPL-3.0-or-later code
are combined, review the notices before redistribution; the ATRAC3+ component
is LGPL-2.1-or-later and can be relinked/replaced.

Kanojo x Kanojo x Kanojo and all original disc content remain © their
respective rights holders. This project only operates on files extracted from
a user-supplied ISO and does not distribute game content.
