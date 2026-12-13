# Taroting

A free, open-source, ultra-lightweight, fully-offline desktop editor for video, pictures and PDFs, with a fast viewer for all three.

**Taroting is 100% free and open source** — every feature, forever. No account, no sign-up, no tiers, no trial, no watermark, no strings attached. Released under the [GPL-3.0](LICENSE): download it, use it, study it, and modify it however you like.

Taroting launches in a fraction of a second, stays out of your way, and does the essentials — cut and export a video, draw on and adjust a picture, mark up and fill in a PDF, or just look through a folder of files — without a project account, a cloud round-trip, or a background updater. It is built as a native [Tauri 2](https://tauri.app) (Rust) shell around vanilla TypeScript, with [FFmpeg](https://ffmpeg.org) bundled as a sidecar for all media work. No UI framework, no telemetry, no network calls — ever. Besides the Tauri API bindings, the only runtime JavaScript libraries are the PDF ones ([pdf.js](https://mozilla.github.io/pdf.js/), [pdf-lib](https://pdf-lib.js.org), fontkit and bidi-js), and they load only when a PDF is opened or written.

> **Status: early development.** Feature-complete for its scope but not yet code-signed.
>
> **Platforms:** Windows is supported today; Linux and macOS support is planned.

## Highlights

**Viewer**
- Open a video, picture, song or PDF and step through its folder with the arrows, in the same order as the File Explorer window you opened it from (name order otherwise)
- Seek-bar dragging follows the pointer frame by frame, even in heavy, high-bit-rate MP4 and MOV recordings up to 15 minutes long
- Right-click the picture for the same menu as the **…** button, including opening the file as a project

**Video editing**
- Frame-accurate timeline: cut, trim, split, move, and ripple-delete clips
- **Close gaps** (`G`, or right-click the timeline) removes the empty space between clips and keeps every track lined up
- Snap-to-cut, frame stepping, and playhead seeking that keeps the picture moving over heavy MP4 and MOV recordings
- Resizable timeline panel — drag the divider above the transport; the height persists
- A recording with a damaged start plays at once and is repaired in the background; your file is never changed
- Unlimited undo/redo, autosave, and portable `.trt` project files (plain JSON — your original media is never modified unless you choose **Replace the original** when exporting)
- Home screen project management: rename, duplicate, delete, multi-select, sort

**Layers, keyframes, and markers**
- Unlimited video layers with z-stacked compositing
- Keyframe animation for position, scale, and opacity (diamond toggles in the inspector, auto-keying while you adjust)
- Timeline markers (`M` key) in six colors — drag to move, click to seek

**Canvas manipulation**
- Move, scale, and crop clips directly on the preview canvas: drag to move, corner handles to scale, double-click to crop
- Fit / fill / center helpers and snap guides for alignment

**Playback & appearance**
- Fullscreen theater playback with auto-hiding controls
- Monitor volume for preview listening — never baked into clips or exports
- Dark, Light or System, plus fully custom theme colours (Settings → Appearance), used exactly as picked
- Side panels hide and come back with a slim handle on their edge (`F4` / `Shift+F4`) in every editor

**Text and generators**
- Text (at any size) and solid-color generated media, placed like any other clip
- Style part of a text: select some words and change their font, size, colour, bold or italic (left-to-right text for now)
- Any font installed on your PC, plus fonts you import (`.ttf` / `.otf`, Settings → Fonts), in video, image and PDF projects alike
- Every colour takes a hex code or the screen eyedropper; spelling is checked as you type (a switch in Settings)

**Export**
- MP4 / MOV / WebM / AVI / GIF containers
- H.264 / H.265 / AV1 codecs, with hardware encoding (NVENC / QSV / AMF) when available
- Layers, keyframes, and text render faithfully in the export
- Project canvas presets (16:9, 9:16, 4:3, 1:1, 21:9) or a fully custom size

**Audio**
- Volume (up to 500%), mute, fade in/out, normalize, detach/restore, waveforms

**Image projects**
- Start blank (**New project → Image project**) or from your pictures (**Open**, then choose Image project)
- One Brush with Pen, Pencil and Marker presets (pressure and smoothing under **More**), sized in picture pixels at every zoom, with a circle on the cursor that shows the true size
- An eraser that removes whole strokes or rubs out part of one; lines, boxes, ellipses and arrows, with dashed lines, a fill for boxes and ellipses, and rounded corners for boxes; a ruler to draw along
- A Text tool: click and type on the canvas, and style any part of the text
- **Cut out** lifts part of a photo in the same four shapes as in PDFs, without erasing anything; pieces are kept under **Elements** to place again
- Exposure, brightness, contrast, highlights, shadows, saturation, hue, warmth and tint, previewed live
- Layers of photos, drawings, text and solid colour — move, scale, rotate, flip, crop and fade each one
- The canvas has its own controls: crop, resize, rotate, flip, and a transparent, white, black or chosen-colour background
- Export to PNG, JPEG, WebP or a one-page PDF, or copy the picture to the clipboard

**PDFs**
- Read them in the viewer: page thumbnails, zoom, Find (`Ctrl+F`), selectable text, and a password prompt for protected files; web links are shown, never opened
- PDF projects (**New project → PDF project**, or open PDFs and pictures together): highlight text, draw with the same Brush, add shapes, text boxes (right-to-left included), whiteout, pictures and saved signatures, with opacity on every mark except whiteout
- **Cut out** lifts part of a page (a rectangle, an ellipse, a freehand lasso or a polygon) so you can move it, resize it, squish it or copy it to another page; the spot it leaves is filled in the page's own colour, and every piece is kept under **Elements** to place again
- Fill in the PDF's own form fields; reorder, rotate, duplicate, delete and insert pages — blank pages, pictures, or chosen pages from another PDF
- Export a new PDF of all pages or a list such as `1, 3, 5-8`, with marks kept as annotations or drawn into the page, or export pages as PNG or JPEG pictures; the original file is never touched

**OS integration**
- `.trt` files open on double-click, straight into the project
- Videos, photos, music and PDFs gain **Open with → Taroting** in Explorer's right-click menu, and Taroting is listed in Windows Settings → Apps → Default apps. **Taroting never changes which app opens your files unless you choose it** there yourself — double-clicking a video, photo, song or PDF keeps opening whatever it opened before
- A file opened with Taroting shows in the viewer or, if you prefer, opens straight into a temporary project — choose in Settings
- Right-click a file in the viewer to copy the picture or its path, set it as the desktop background, or move it to the Recycle Bin
- A video opened on its own can be exported over the original (**Replace the original**); the original goes to the Recycle Bin, and nothing is replaced until the new video is complete
- Single-instance: opening a file focuses the already-running app
- Bin-first import — dropped media lands in the bin, then drag to the timeline or double-click to place at the playhead
- Right-click menus on clips, media, and home-screen project cards

**Import formats:** MP4, M4V, MOV, MKV, AVI, WebM, WMV, MTS/M2TS, 3GP, MPG/MPEG, GIF, MP3, WAV, FLAC, AAC, M4A, OGG, PNG/JPEG/WebP/BMP, and PDF (in PDF projects). Drag and drop anywhere.

## Screenshots

<!-- TODO: drop screenshots into docs/screenshots/ and uncomment.
<img src="docs/screenshots/editor.png" alt="Taroting editor" width="800">
-->

## Download

Grab the latest build from the [**Releases**](../../releases) page. Two ways to run it:

- **Portable ZIP** (`Taroting-vX.Y.Z-portable-win64.zip`, 101.6 MB for 0.9.5) — unzip the `Taroting-vX.Y.Z-portable` folder anywhere and double-click `Taroting.exe`. Nothing is installed; keep every file of the folder together: `ffmpeg.exe`, `ffprobe.exe` and the FFmpeg libraries beside them (`avcodec-62.dll` and the rest) do all media processing. Delete the folder to remove it.
- **Installer** (`Taroting_X.Y.Z_x64-setup.exe`, 90.9 MB for 0.9.5, about 258 MB once installed) — installs per-user (no admin rights), adds a Start-menu entry, makes `.trt` projects open with Taroting, and offers Taroting under **Open with** (and in Default apps) for video, image, audio and PDF files — without changing which app currently opens them.

The app is not code-signed yet, so Windows SmartScreen may warn on first launch — choose **More info → Run anyway**.

## Performance

Performance is the project's #1 veto criterion: a release may not regress the previous release's cold start or idle RAM. On the reference machine (Windows 11, NVMe, WebView2 Evergreen):

| Metric | v0.9.5 |
|---|---|
| Start → window (warm) | ~16 ms |
| Opening a file from Explorer into the viewer (cold) | ~0.25 s |
| Idle RAM, home screen (app + WebView2) | ~359 MB |

These figures come from a 0.9.5 build made the day before it shipped; the shipped build has not been measured yet.

Every feature runs entirely on your hardware and adds zero resource overhead when unused: unlimited layers, keyframes, markers, generators, the PDF tools and the font library sit idle with nothing running. Memory only grows when you actually load and decode video (a single H.264 clip in the preview adds ~130 MB for the WebView2 media decoder, which is released when no video element is active). See [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) for the full method and numbers.

## Building from source

**Prerequisites**

- [Node.js](https://nodejs.org) 24+ and npm
- [Rust](https://rustup.rs) stable (MSVC toolchain)

**Build**

```sh
npm install
npm run fetch-ffmpeg   # downloads the pinned ffmpeg/ffprobe and their libraries into src-tauri/binaries/
npm run tauri dev      # run in development
npm run tauri build    # produce the NSIS installer + portable exe
```

The FFmpeg sidecars are **not** committed to the repo (they are large GPL binaries). `npm run fetch-ffmpeg` downloads one pinned build — gyan.dev `ffmpeg 8.1.1-full_build-shared`, dated 2026-05-04: two small exes and the seven FFmpeg libraries they share — checks the archive and every file against SHA-256 digests recorded in `scripts/ffmpeg-pin.json`, confirms the encoders, filters and formats the app uses with nothing but Windows on PATH, and installs them in `src-tauri/binaries/` (the exes under Tauri's target-triple naming convention, the libraries under their own names). `npm run fetch-ffmpeg -- --archive <zip>` installs from a copy of the pinned archive already on disk, held to the same checks. Every release ships that exact build; any mismatch aborts the run and leaves an existing install untouched (a file held open by a running FFmpeg can stop the last step partway, and the run says so). `npm run tauri build` also places the libraries beside the built `taroting.exe`, so it runs in place. `npm run fixtures` generates synthetic test media.

**Tests**

```sh
npm test               # TypeScript/domain unit tests (Vitest)
cargo test             # Rust tests (run from src-tauri/)
```

`npm run build` type-checks, bundles, and then fails if the start-up code grows past its size budget.

For the in-app end-to-end harness, launch dev with `TAROTING_AUTOTEST=1`. It builds projects from the synthetic fixtures, exercises real behavior (seeking, stepping, split/undo, keyframes, markers, export, the viewer, image and PDF projects) against the actual elements, and writes results to `%TEMP%\taroting-autotest-report.json`.

## Where your data lives

| What | Location |
|---|---|
| Projects | `Documents\Taroting\*.trt` (plain JSON; originals never touched) |
| Settings and imported fonts | `%APPDATA%\Taroting` |
| Cache | `%LOCALAPPDATA%\Taroting\cache` (safe to clear from Settings) |

Uninstalling (from Settings, or via the installer's uninstaller) removes the app, the `.trt` association, its **Open with** entries and its Default apps listing, and offers a **Delete the application data** checkbox — tick it to also clear your settings, imported fonts and cache, leave it to keep them for a future install. Either way it **keeps your projects** in `Documents\Taroting`. Nothing else is left on the system — every registry entry it created is removed, apart from one small key that remembers the install folder (ticking **Delete the application data** removes that too); other apps' entries are left exactly as they were, and there are no background services. If you had chosen Taroting as the default for a file type, Windows simply asks which app to use the next time you open one.

Installing a new version over an old one keeps your settings, recent projects and cache.

## License

[GPL-3.0-or-later](LICENSE). The bundled FFmpeg is a GPL build by [gyan.dev](https://www.gyan.dev/ffmpeg/builds/); redistributing Taroting binaries therefore carries FFmpeg's GPL obligations, including a source offer for the FFmpeg build.
