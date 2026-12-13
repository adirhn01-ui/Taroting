//! Pure `ExportSpec -> BuiltExport`. Never a shell string: media paths only
//! ever appear as standalone `-i` argv entries; the filtergraph references
//! stream indices. The video chain mirrors `src/editor/preview/transforms.ts`
//! (crop -> flip -> rotate -> scale-to-fit x userScale -> position -> opacity)
//! exactly so the export matches the preview. Flip precedes rotate so the
//! composite is source->screen = R*F (see `emit_clip_chain`).
//!
//! v0.6 additions:
//!   * unlimited stacked video layers — the bottom video track keeps the
//!     segment/concat pipeline (+ a tail-pad black segment to the full timeline
//!     duration); higher tracks are applied bottom->top, each clip becoming one
//!     windowed overlay stage.
//!   * per-clip keyframe animation on x/y/scale/opacity (sum-of-clamped-ramps
//!     expressions; scale via `eval=frame`; opacity via the verified alphamerge
//!     trick).
//!   * generated media (solid color + drawtext text) as lavfi source chains
//!     that consume no `-i` input slot.

use std::ffi::OsString;

use crate::error::{AppError, Result};
use crate::export::model::{format_rate, BitratePreset, Container, ExportSpec, FpsPreset, ResolutionPreset};
use crate::hw::EncoderReport;
use crate::media::prepare::DROP_INBAND_HEADERS;
use crate::media::source::INPUT_PROTOCOL_ARGS;
use crate::project::schema::{
    Clip, Generator, Keyframe, MediaRef, Track,
};

/// Result of building an export. `start_export` decides whether to splice the
/// filtergraph inline (`-filter_complex <str>`) or into a script file
/// (`-/filter_complex <path>`): the `FILTER_PLACEHOLDER` OsString in `args`
/// marks where the filter value goes, and the preceding flag is already
/// `-filter_complex`. The caller rewrites both when using script mode.
///
/// `text_payloads` carries the contents of each drawtext `textfile`. `build`
/// stays pure: it embeds an opaque placeholder (`TEXT_PLACEHOLDER_PREFIX{i}…`)
/// in the filtergraph where the escaped textfile name belongs; `start_export`
/// materialises each payload to `%TEMP%` and substitutes the escaped name
/// before deciding inline-vs-script filter mode.
pub struct BuiltExport {
    pub args: Vec<OsString>,
    pub filter_complex: String,
    pub duration_sec: f64,
    /// (placeholder, file-content) pairs for drawtext textfiles.
    pub text_payloads: Vec<(String, String)>,
    /// (placeholder, source file) for each library or installed font face
    /// that lives outside the Windows Fonts folder, one entry per FILE however
    /// many generators use it. `compose` copies each into the temp folder
    /// ffmpeg runs in and substitutes its bare name: a path under a profile
    /// like `O'Brien` cannot be written into a filter value. Empty for every
    /// project that uses only the six legacy fonts.
    pub font_copies: Vec<(String, std::path::PathBuf)>,
    /// The file behind every media `-i`, in argv order: exactly the files
    /// ffmpeg will open (a generator opens none, a muted clip's audio is never
    /// added). `start_export` checks these are still on disk. A GIF's palette
    /// is not one of them: the export writes it itself, in its first pass.
    pub sources: Vec<OsString>,
    /// The video encoder `args` names (`-c:v`), or `None` for a GIF, which
    /// has no video codec to choose. `start_export` reads it to know whether
    /// a failed export ran on a hardware encoder.
    pub encoder: Option<String>,
    /// A GIF's first pass, `None` for every other format. See `PalettePass`.
    pub palette_pass: Option<PalettePass>,
}

/// The first of a GIF's two ffmpeg runs: the same inputs and the same video
/// graph, ending in `palettegen`, writing the palette to `PALETTE_PLACEHOLDER`.
/// The main `args` are the second run, which reads that palette back as its
/// LAST input and maps it through `paletteuse`.
///
/// Two runs rather than one `split` because a `split` feeding both
/// `palettegen` and `paletteuse` holds every frame of the export in memory:
/// `palettegen` emits only at end of stream, so `paletteuse` cannot take a
/// single frame until then, and the split queues all of them (about 1 MB a
/// frame at 640x360, 250 MB a second at 1080p30). Two runs decode twice and
/// hold nothing; the GIF itself is byte-for-byte the same (measured with the
/// bundled 8.1.1).
pub struct PalettePass {
    pub args: Vec<OsString>,
    pub filter_complex: String,
}

/// Pictures of styled text generators (0.9.6), by media id. Each path is a
/// file `text_raster` wrote itself. Empty for every project without a styled
/// text, and then the build is byte-identical to before.
#[derive(Debug, Clone, Default)]
pub struct RasterTable(std::collections::HashMap<String, std::path::PathBuf>);

impl RasterTable {
    pub fn insert(&mut self, media_id: &str, path: std::path::PathBuf) {
        self.0.insert(media_id.to_string(), path);
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(crate) fn get(&self, media_id: &str) -> Option<&std::path::PathBuf> {
        self.0.get(media_id)
    }

    #[cfg(test)]
    pub(crate) fn paths_for_test(&self) -> Vec<std::path::PathBuf> {
        self.0.values().cloned().collect()
    }

    /// Delete every file (best effort). The job runs this when it ends, and a
    /// refused start runs it at once.
    pub fn remove_files(&self) {
        for path in self.0.values() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Sentinel argv entry replaced by `start_export` with either the inline
/// filter string or the script path.
pub const FILTER_PLACEHOLDER: &str = "\u{0}TAROTING_FILTER\u{0}";

/// Sentinel argv entry for a GIF's palette file: the first pass's output and
/// the second pass's last input. `start_export` replaces it with the file name
/// it chose.
pub const PALETTE_PLACEHOLDER: &str = "\u{0}TAROTING_PALETTE\u{0}";

/// Placeholder pattern for a drawtext textfile path. `build` embeds
/// `\u{0}TAROTING_TEXT_{i}\u{0}` (escaped-quoted) into the graph; `start_export`
/// swaps it for the escaped real path.
pub fn text_placeholder(i: usize) -> String {
    format!("\u{0}TAROTING_TEXT_{i}\u{0}")
}

/// The fastest rate a GIF is written at (see the cap in `build`). Whole: its
/// `Display` is the `fps=` value, so it must print without a fraction.
pub(crate) const GIF_MAX_FPS: f64 = 30.0;

/// The square the animated-opacity alpha mask is evaluated on, and the rung it
/// is enlarged through on its way to the clip's post-crop size.
///
/// The mask is a CONSTANT field — `geq`'s expression reads only `T` — so it is
/// evaluated as small as possible and blown up, which is why the seed is 16 px
/// rather than the frame size: 256 expression evaluations per frame instead of
/// millions.
///
/// The rung is what keeps that affordable AND correct. swscale's graph builder
/// refuses a single pass beyond roughly 6890x on an axis, reporting only
/// "Failed initializing scaling graph (Not yet implemented in FFmpeg, patches
/// welcome)" and aborting the export. Measured against the bundled 8.1.1, from a
/// 16 px seed: 110,240 px wide still configures, 110,384 px does not. That
/// ceiling is reachable — a text generator's box is `measureText`'s natural
/// width with no cap anywhere (see the `src_w`/`src_h` note in `placement`), so
/// one long unbroken pasted line plus a single opacity keyframe was enough to
/// kill the export. Verified at the real graph shape: a 131056x120 generator
/// fails in one pass and succeeds through the rung.
///
/// Two passes multiply the reachable ratio instead of adding to it —
/// 16 -> 128 is 8x, 128 -> target is up to ~6890x, so the mask now reaches
/// ~881,920 px on an axis (measured: 878,000 configures, 900,000 does not). That
/// is ~115x an 8K width, and past the point where a frame that wide can be
/// allocated at any useful height anyway, so the frame itself becomes the
/// binding limit rather than this. Enlarging the SEED instead would have bought
/// the same headroom by multiplying geq's per-frame work by 64.
const MASK_SEED: u32 = 16;
const MASK_STEP: u32 = 128;

/// Round a fitted display extent to an even number of pixels, never below 2.
///
/// The floor is load-bearing, not tidiness. `scale=` reads its arguments as
/// SENTINELS at the low end: 0 means "keep the input size" and a negative value
/// means "derive this axis from the other one, preserving aspect". The bare
/// `n - (n % 2)` this replaced returned 0 for anything under 1.5 px — so a clip
/// whose fitted height rounded away (`fit_h * k < 1.5`, which a source aspect
/// beyond ~1280:1 reaches on a 1920-wide output: a 12800x8 media fits to
/// 1920x1.2) emitted `scale=1920:0` and ffmpeg silently exported the source at
/// its OWN height instead of the fitted one. No error, no warning, wrong
/// geometry — and the same guard turns a crafted negative transform scale into a
/// legal extent instead of an aspect-preserving sentinel.
///
/// 2 rather than 1 because yuv420p subsamples chroma: an odd extent is not
/// encodable, which is the whole reason this function rounds to even at all.
fn round_even(v: f64) -> i64 {
    let n = v.round() as i64;
    (n - (n % 2)).max(2)
}

/* ------------------------------------------------------------------ */
/* Font mapping + filter-path escaping                                 */
/* ------------------------------------------------------------------ */

/// The Windows fonts folder: `%SystemRoot%\Fonts`, else `%WINDIR%\Fonts`, else
/// `C:\Windows\Fonts`. Windows is not always installed on C: or in a folder
/// called Windows, and a hardcoded `C:\Windows\Fonts` refused every export
/// containing text on such a machine ("font file not found"). Read once: the
/// variables do not change while the app runs.
pub(crate) fn fonts_dir() -> &'static std::path::Path {
    static DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
    DIR.get_or_init(|| fonts_dir_from(std::env::var_os("SystemRoot"), std::env::var_os("WINDIR")))
}

/// `fonts_dir`'s rule with the two variables passed in, so a test can name a
/// Windows that lives somewhere else without touching the process environment.
fn fonts_dir_from(
    system_root: Option<std::ffi::OsString>,
    windir: Option<std::ffi::OsString>,
) -> std::path::PathBuf {
    [system_root, windir]
        .into_iter()
        .flatten()
        .find(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows"))
        .join("Fonts")
}

/// Map a (family, bold, italic) request to a concrete file in `fonts_dir()`.
/// Impact has only a regular face, so bold/italic requests fall back to it.
fn font_file(family: &str, bold: bool, italic: bool) -> Option<&'static str> {
    let faces: [&'static str; 4] = match family {
        "Segoe UI" => ["segoeui", "segoeuib", "segoeuii", "segoeuiz"],
        "Arial" => ["arial", "arialbd", "ariali", "arialbi"],
        "Georgia" => ["georgia", "georgiab", "georgiai", "georgiaz"],
        "Times New Roman" => ["times", "timesbd", "timesi", "timesbi"],
        "Courier New" => ["cour", "courbd", "couri", "courbi"],
        "Impact" => return Some("impact"),
        _ => return None,
    };
    // [regular, bold, italic, bold-italic]
    Some(faces[usize::from(bold) + 2 * usize::from(italic)])
}

/// The library and installed faces a project's text generators asked for,
/// resolved by `start_export` (off the UI thread) BEFORE `build`, so `build`
/// stays pure. Keyed by the generator's `(font_id, bold, italic)`: the id is
/// only ever a lookup key, never part of a path; what reaches the graph is the
/// file Rust located itself (`fonts::resolve_face`). A generator without a
/// `font_id`, or whose id is not here, takes the legacy path untouched (I1).
#[derive(Debug, Clone, Default)]
pub struct FontTable(std::collections::HashMap<(String, bool, bool), crate::fonts::ResolvedFace>);

impl FontTable {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&mut self, id: &str, bold: bool, italic: bool, face: crate::fonts::ResolvedFace) {
        self.0.insert((id.to_string(), bold, italic), face);
    }

    /// The face for one request. A face whose line height is not a positive
    /// finite number is treated as unresolved: it could only come from a
    /// broken font, and the legacy fallback is always drawable.
    fn get(&self, id: &str, bold: bool, italic: bool) -> Option<&crate::fonts::ResolvedFace> {
        if self.0.is_empty() {
            return None;
        }
        self.0
            .get(&(id.to_string(), bold, italic))
            .filter(|f| f.line_height_em.is_finite() && f.line_height_em > 0.0)
    }
}

/// Placeholder for a font file copied into the export's temp folder: `build`
/// embeds `\u{0}TAROTING_FONT_{i}\u{0}` (escaped-quoted) where `fontfile=`'s
/// value belongs; `compose` swaps it for the copy's bare name.
pub fn font_placeholder(i: usize) -> String {
    format!("\u{0}TAROTING_FONT_{i}\u{0}")
}

/// Whether `path` is a plain file inside `dir` (the Windows Fonts folder),
/// compared the way Windows names files (separators unified, ASCII case
/// folded: DirectWrite may answer `C:\WINDOWS\Fonts\…`). Such a file is named
/// by its absolute path, like the legacy fonts; anything else is copied.
///
/// A path with an apostrophe is never "in place", wherever it is: it cannot
/// be written into a filter value, and `emit_clip_chain` `expect`s the
/// generator's source under `panic = "abort"`, so the resolved branches of
/// `generator_source` must not be able to fail. A copy's bare name always
/// escapes.
fn is_in_fonts_dir(path: &std::path::Path, dir: &std::path::Path) -> bool {
    use std::path::Component;
    if !path.is_absolute()
        || path.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir))
        || path.to_string_lossy().contains('\'')
    {
        return false;
    }
    let fold = |p: &std::path::Path| p.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    let dir = fold(dir);
    let dir = dir.trim_end_matches('\\');
    let path = fold(path);
    path.strip_prefix(dir)
        .and_then(|rest| rest.strip_prefix('\\'))
        .is_some_and(|name| !name.is_empty() && !name.contains('\\'))
}

/// Full path to a mapped font file.
pub fn font_path(family: &str, bold: bool, italic: bool) -> Option<String> {
    font_path_in(fonts_dir(), family, bold, italic)
}

/// `font_path` against a given Fonts folder, so a test can point it at a
/// scratch folder without touching the process environment.
pub(crate) fn font_path_in(dir: &std::path::Path, family: &str, bold: bool, italic: bool) -> Option<String> {
    font_file(family, bold, italic).map(|f| dir.join(format!("{f}.ttf")).to_string_lossy().into_owned())
}

/// FreeType's line height as a fraction of font size, per whitelisted family.
/// drawtext's pitch is `max_glyph_h + line_spacing`, so this makes the exported
/// pitch equal the preview's fixed `line-height: 1.25`.
fn line_height_em(family: &str) -> f64 {
    match family {
        "Segoe UI" => 1.3301,
        "Georgia" => 1.1362,
        "Courier New" => 1.1328,
        "Impact" => 1.2197,
        _ => 1.1499, // Arial, Times New Roman
    }
}

/// THE escaping rule for a path inside a filter option value: backslashes ->
/// forward slashes, ':' -> '\:', wrapped in single quotes.
///
/// The single definition on purpose. Two call sites need it — this file, for the
/// `fontfile=` and the textfile PLACEHOLDER, and `export::escape_text_path`, for
/// the real `%TEMP%` textfile path substituted in later — and they must agree
/// character for character or the graph the length check measures is not the
/// graph ffmpeg parses. They carry different REJECTION messages (this one names
/// a font path, that one names the TMP variable a user can actually change), so
/// the quote check stays with each caller and only the transformation lives
/// here.
///
/// Callers must reject a single quote BEFORE calling: ffmpeg's filter-option
/// syntax has no escape for one that survives inside a quoted value, so a path
/// containing one would silently truncate rather than fail loudly.
pub fn escape_filter_value(path: &str) -> String {
    let mut out = String::with_capacity(path.len() + 4);
    out.push('\'');
    for ch in path.chars() {
        match ch {
            '\\' => out.push('/'),
            ':' => out.push_str("\\:"),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

/// Escape a filesystem path for use inside a drawtext filter option value.
/// A path containing a single quote cannot be represented and is rejected.
fn escape_filter_path(path: &str) -> Result<String> {
    if path.contains('\'') {
        return Err(AppError::BadInput(format!(
            "path contains a single quote which cannot be escaped for ffmpeg: {path}"
        )));
    }
    Ok(escape_filter_value(path))
}

/// Parse a "#RRGGBB" / "#RRGGBBAA" / "#RGB" color into ffmpeg `0xRRGGBB` plus an
/// optional two-hex-digit alpha suffix (from an 8-digit form). Falls back to
/// white on anything unparseable.
fn parse_color(color: &str) -> (String, Option<String>) {
    let hex = color.trim().trim_start_matches('#');
    // Validate the WHOLE string before any slicing. Two reasons this must come
    // first: `hex.len()` is a byte count while `hex[..6]` is a byte-index slice,
    // so a multi-byte char (e.g. "#aaaaaÀa", 8 bytes) lands mid-char and panics
    // — and with `panic = "abort"` that kills the app mid-export. And the alpha
    // suffix is spliced straight into the drawtext `fontcolor=` option, so it
    // has to be hex-validated too, not just the rgb half. `.trt` files are
    // shareable, so a hand-edited color is attacker-controlled input.
    // is_ascii_hexdigit() is false for every non-ASCII char, so passing this
    // guard proves byte length == char count and every index below is a
    // char boundary.
    if !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return ("ffffff".to_string(), None);
    }
    match hex.len() {
        3 => (
            hex.chars().flat_map(|c| [c, c]).collect::<String>().to_lowercase(),
            None,
        ),
        6 => (hex.to_lowercase(), None),
        8 => (hex[..6].to_lowercase(), Some(hex[6..8].to_lowercase())),
        _ => ("ffffff".to_string(), None),
    }
}

/* ------------------------------------------------------------------ */
/* Keyframe breakpoints — mirrors anim.ts clampedBreakpoints           */
/* ------------------------------------------------------------------ */

/// Index of the last keyframe whose t <= s (binary search); -1 if before first.
fn floor_index(kfs: &[Keyframe], s: f64) -> isize {
    let (mut lo, mut hi, mut ans) = (0isize, kfs.len() as isize - 1, -1isize);
    while lo <= hi {
        let mid = (lo + hi) / 2;
        if kfs[mid as usize].t <= s {
            ans = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    ans
}

/// Clamped linear evaluation of a keyframe track at source time s.
fn eval_kfs(kfs: &[Keyframe], s: f64) -> f64 {
    let n = kfs.len();
    debug_assert!(n > 0);
    let first = &kfs[0];
    if s <= first.t {
        return first.v;
    }
    let last = &kfs[n - 1];
    if s >= last.t {
        return last.v;
    }
    let i = floor_index(kfs, s);
    let a = &kfs[i as usize];
    let b = &kfs[i as usize + 1];
    let span = b.t - a.t;
    if span <= 0.0 {
        return a.v;
    }
    a.v + (b.v - a.v) * (s - a.t) / span
}

struct Breakpoint {
    tl: f64,
    v: f64,
}

/// Timeline-LOCAL breakpoints for a clip, identical to anim.ts
/// `clampedBreakpoints`: synthetic endpoints at tl=0 and tl=dur (clamped
/// evaluation), interior keyframes strictly inside (srcIn, srcOut) mapped to
/// (t-srcIn)/speed, dropping any within 1e-9 of an endpoint. Ghost keyframes
/// act only as interpolation anchors.
fn clamped_breakpoints(kfs: &[Keyframe], src_in: f64, src_out: f64, speed: f64) -> Vec<Breakpoint> {
    let dur = (src_out - src_in) / speed;
    let mut out = vec![Breakpoint { tl: 0.0, v: eval_kfs(kfs, src_in) }];
    for k in kfs {
        if k.t <= src_in || k.t >= src_out {
            continue;
        }
        let tl = (k.t - src_in) / speed;
        if tl <= 1e-9 || tl >= dur - 1e-9 {
            continue;
        }
        out.push(Breakpoint { tl, v: k.v });
    }
    out.push(Breakpoint { tl: dur, v: eval_kfs(kfs, src_out) });
    out
}

/// Emit a piecewise-linear expression as a sum of clamped ramps. `tvar` is the
/// clip-local time expression: `"t"` in concat segments (PTS restarts at 0),
/// `"(t-{start})"` inside overlay stages. Precision matches the plan (v to 4dp,
/// tl/dt to 4dp).
fn ramp_expr(bps: &[Breakpoint], tvar: &str) -> String {
    let mut e = format!("{:.4}", bps[0].v);
    for w in bps.windows(2) {
        let (a, b) = (&w[0], &w[1]);
        let dv = b.v - a.v;
        let dt = b.tl - a.tl;
        if dt.abs() < 1e-9 || dv.abs() < 1e-12 {
            continue;
        }
        e.push_str(&format!(
            "+({dv:.4})*clip(({tvar}-{:.4})/{dt:.4},0,1)",
            a.tl
        ));
    }
    e
}

/* ------------------------------------------------------------------ */
/* Transform math — mirrors transforms.ts computeTransform             */
/* ------------------------------------------------------------------ */

struct Placement {
    crop: Option<(i64, i64, i64, i64)>, // cw, ch, cx, cy
    rotate: u32,
    flip_h: bool,
    flip_v: bool,
    /// Display size of the preview's crop BOX — i.e. BEFORE `rot` turns it.
    /// This mirrors `transforms.ts`, which sizes `layer.crop` to
    /// `cropW*k x cropH*k` and only then applies `rotate(r)` to the parent.
    ///
    /// READ THE ROTATION NOTE BEFORE USING THESE. The export has no nesting: by
    /// the time `scale=` runs, `transpose` has already swapped the frame's axes,
    /// so for rotate 90/270 `scale=dw:dh` sizes the WRONG axes and the result is
    /// a frame of swapped aspect. Everything downstream of the transpose must go
    /// through `Placement::transposed` (or, for the overlay position, use
    /// `ovl_x`/`ovl_y`). Emitting these raw exported a 90-rotated 1278x718 clip
    /// as an 802x802 square instead of the preview's 802x1428.
    dw: i64,
    dh: i64,
    /// Overlay position that centres a `dw x dh` box — so, like `dw`/`dh`, the
    /// PRE-rotation one. Never emit it directly: use `Placement::overlay_pos`.
    ox: i64,
    oy: i64,
    /// Overlay position that centres the TRANSPOSED frame (`dh x dw` for rotate
    /// 90/270), which is the one `overlay` is actually handed. Identical to
    /// `ox`/`oy` for 0/180.
    ovl_x: i64,
    ovl_y: i64,
    opacity: f64,
    /// Post-crop source dims (before rotate), used to size the alphamerge mask.
    post_crop_w: i64,
    post_crop_h: i64,
    /// Pre-crop source dims. A generated frame MUST be synthesized at this size:
    /// crop/scale/alphamerge downstream all assume the chain starts here.
    src_w: i64,
    src_h: i64,
    /// fitW/fitH for animated scale (cropW*fit, cropH*fit) — the pre-userScale
    /// display size that the scale expression multiplies by S(t).
    fit_w: f64,
    fit_h: f64,
    /// x/y offsets (before centering), ALREADY CONVERTED TO OUTPUT px — carried
    /// for animated overlay exprs. See `placement` for the two pixel spaces.
    x: f64,
    y: f64,
    /// Project-canvas px -> output px, per axis. Keyframed x/y values are
    /// authored in canvas px exactly like the static offsets, so `overlay_xy`
    /// needs these to convert them too.
    sx: f64,
    sy: f64,
}

impl Placement {
    /// Does the graph transpose this clip's frames?
    fn rotated(&self) -> bool {
        self.rotate == 90 || self.rotate == 270
    }

    /// Re-express a PRE-rotation `(w, h)` pair in the axes the frame actually
    /// has once `transpose` has run.
    ///
    /// THE WHOLE FILE'S ROTATION HAZARD LIVES HERE. `placement` computes every
    /// size against the preview's crop box, which is un-rotated (`transforms.ts`
    /// sizes `layer.crop` first and rotates the parent afterwards). ffmpeg has no
    /// such nesting — `transpose` mutates the frame in place — so any size handed
    /// to a filter DOWNSTREAM of the transpose is in swapped axes and has to come
    /// through here. `scale=` is the only such filter today, in three variants
    /// (static, single-keyframe, ramped); all three must use it or a rotated clip
    /// exports at its aspect transposed.
    ///
    /// Why not simply scale BEFORE transposing, which would need no swap at all:
    /// `scale=...:eval=frame` re-negotiates its output size every frame, and
    /// `transpose` latches its link dimensions at config time. Put the ramped
    /// scale ahead of the transpose and an animated-scale clip freezes at its
    /// t=0 size for the whole export (measured — the frame simply stops growing).
    /// The swap is the cost of keeping animated scale alive.
    fn transposed<T>(&self, w: T, h: T) -> (T, T) {
        if self.rotated() { (h, w) } else { (w, h) }
    }

    /// Where `overlay` must put the frame it actually receives — the transposed
    /// one, `dh x dw` for rotate 90/270. `ox`/`oy` centre the un-rotated box, so
    /// emitting them shoved every rotated clip (dw-dh)/2 off centre on BOTH axes
    /// on top of the aspect error.
    ///
    /// The rotated pair is RECOMPUTED by `placement` rather than derived from
    /// `ox`/`oy`, and that is not fussiness. The shift between them looks like a
    /// whole number — `(dw-dh)/2`, integral because `round_even` makes both dims
    /// even — which suggests `ovl_x = ox + (dw-dh)/2`. It is wrong: `f64::round`
    /// breaks ties AWAY FROM ZERO, so it is not translation-invariant across the
    /// origin (`round(-0.5) = -1` but `round(-0.5 + 1) = 1`, not 0). The shared
    /// parity table's `export-halved-with-a-rotated-cropped-clip-and-offsets` row
    /// lands on exactly that tie and comes out one pixel off. Same formula, fresh
    /// inputs, no shortcut.
    ///
    /// The unrotated arm reads `ox`/`oy` (equal to `ovl_x`/`ovl_y` there) so the
    /// parity table's `ox`/`oy` rows keep guarding a number the export really
    /// emits instead of a field only the tests look at.
    fn overlay_pos(&self) -> (i64, i64) {
        if self.rotated() {
            (self.ovl_x, self.ovl_y)
        } else {
            (self.ox, self.oy)
        }
    }
}

/// The smallest crop side, in source px: `CROP_MIN` in
/// `src/editor/preview/canvas-math.ts`, the floor the preview's crop gesture
/// and `clampCrop` enforce.
const CROP_MIN: f64 = 8.0;

/// Compute per-clip crop rect + scaled display size + overlay position, using
/// the identical fit math as the preview transform.
///
/// TWO PIXEL SPACES MEET HERE and mixing them is precisely the bug this
/// signature exists to make hard:
///   * `canvas` is the PROJECT canvas (`timeline.width/height`). `t.x`/`t.y`,
///     the x/y keyframe values and the crop rect are all authored against it —
///     the preview positions a layer with `translate(posX * stageScale)`, i.e.
///     canvas px times the on-screen zoom.
///   * `out` is the EXPORT resolution (`ExportPreset::output_dims`). Every
///     number ffmpeg receives — `scale=`, `overlay=`, the black bases — is in
///     it.
/// The two are equal only for the "Original" preset. `fit` is measured against
/// `out`, so the MEDIA scales with the resolution on its own; the offsets do
/// not, and must be multiplied by out/canvas. Adding raw canvas-px x/y to an
/// output-px centring term shifted every off-centre clip: at 720p from a 1080p
/// canvas, an x of 307 landed 102 px off, at 2160p it landed 307 px off, while
/// a centred clip (x = y = 0) stayed exact at every resolution — which is why
/// nothing caught it.
fn placement(clip: &Clip, media: &MediaRef, canvas: (u32, u32), out: (u32, u32)) -> Placement {
    let (canvas_w, canvas_h) = canvas;
    let cw = out.0 as f64;
    let ch = out.1 as f64;
    // canvas px -> output px, per axis. A Custom resolution need not preserve
    // the timeline's aspect, so the two factors are not always equal.
    let sx = cw / canvas_w.max(1) as f64;
    let sy = ch / canvas_h.max(1) as f64;

    let (rotate, flip_h, flip_v, scale, x, y, opacity, crop_rect) = match &clip.transform {
        Some(t) => (
            t.rotate,
            t.flip_h,
            t.flip_v,
            t.scale,
            t.x,
            t.y,
            t.opacity,
            t.crop.as_ref().map(|c| (c.x, c.y, c.w, c.h)),
        ),
        None => (0, false, false, 1.0, 0.0, 0.0, 1.0, None),
    };

    // A media with no recorded size falls back to the PROJECT canvas, never to
    // the output: the preview treats it as canvas-sized (`media.width ??
    // project.width`) and the crop rect is clamped against that same space.
    let src_w = media.width.unwrap_or(canvas_w).max(1) as f64;
    let src_h = media.height.unwrap_or(canvas_h).max(1) as f64;

    // crop defaults to the full frame; clamp it INTO the source.
    //
    // The floor is the preview's `CROP_MIN` (canvas-math.ts), capped at the
    // source size for a tiny media. It used to be 1 px, and a 1 px side on any
    // 4:2:0 source rounds to 0 on the chroma grid: ffmpeg aborts the export
    // ("Invalid too big or non positive size"). Typed into the inspector or
    // read from a crafted `.trt`, nothing upstream stopped it.
    //
    // x/y are clamped first, so a crop that starts past the edge (a legacy
    // project whose portrait repair swapped the media's width and height
    // under an old crop) keeps at least the floor inside the frame instead of
    // reaching ffmpeg as an out-of-range origin; then w/h shrink to what is
    // left, the preview's own `min(w, src - x)`. A rect `clampCrop` already
    // accepted comes through unchanged. `min`/`max` rather than `clamp`: the
    // values are unvalidated `.trt` fields, `clamp` panics on a NaN bound and
    // release is `panic = "abort"`; `NaN.max(0.0)` is simply 0.
    let (raw_x, raw_y, raw_cw, raw_ch) = crop_rect.unwrap_or((0.0, 0.0, src_w, src_h));
    let floor_w = CROP_MIN.min(src_w);
    let floor_h = CROP_MIN.min(src_h);
    let crop_x = raw_x.max(0.0).min(src_w - floor_w);
    let crop_y = raw_y.max(0.0).min(src_h - floor_h);
    let crop_w = raw_cw.min(src_w - crop_x).max(floor_w);
    let crop_h = raw_ch.min(src_h - crop_y).max(floor_h);

    // fit the cropped (and possibly rotated) region into the canvas
    let rotated = rotate == 90 || rotate == 270;
    let fit_w = if rotated { crop_h } else { crop_w };
    let fit_h = if rotated { crop_w } else { crop_h };
    let fit = (cw / fit_w).min(ch / fit_h);
    let k = fit * scale;

    let dw = round_even(crop_w * k);
    let dh = round_even(crop_h * k);
    // x/y are CANVAS px; cw/ch (and therefore dw/dh) are OUTPUT px. The offsets
    // have to be converted before they can be added to an output-space centring
    // term — see the header of this function.
    // These centre the un-rotated dw x dh box.
    let ox = ((cw - dw as f64) / 2.0 + x * sx).round() as i64;
    let oy = ((ch - dh as f64) / 2.0 + y * sy).round() as i64;
    // And these centre the frame `overlay` is really handed: `transpose` has
    // already run, so for 90/270 it is dh wide and dw tall. The SAME formula
    // over the swapped extent — see `Placement::overlay_pos` for why shifting
    // `ox`/`oy` by (dw-dh)/2 instead is off by a pixel on some rows.
    let (ovl_w, ovl_h) = if rotated { (dh, dw) } else { (dw, dh) };
    let ovl_x = ((cw - ovl_w as f64) / 2.0 + x * sx).round() as i64;
    let ovl_y = ((ch - ovl_h as f64) / 2.0 + y * sy).round() as i64;

    // Only emit a crop filter when it actually narrows the frame.
    let crop = if crop_x > 0.0
        || crop_y > 0.0
        || (crop_w - src_w).abs() > 0.5
        || (crop_h - src_h).abs() > 0.5
    {
        Some((
            crop_w.round() as i64,
            crop_h.round() as i64,
            crop_x.round() as i64,
            crop_y.round() as i64,
        ))
    } else {
        None
    };

    Placement {
        crop,
        rotate,
        flip_h,
        flip_v,
        dw,
        dh,
        ox,
        oy,
        ovl_x,
        ovl_y,
        opacity,
        post_crop_w: crop_w.round() as i64,
        post_crop_h: crop_h.round() as i64,
        // ONE derivation of the source size, deliberately unbounded.
        //
        // These two used to carry `.clamp(1.0, 16384.0)` while `crop_w`/`crop_h`
        // above — and therefore `post_crop_*`, `fit`, `dw`, `dh` — were computed
        // from the same floats UNCLAMPED. For a generated media over the limit
        // the graph then contained two different opinions of one dimension: the
        // frame was synthesized at 16384 and the opacity alpha mask sized at,
        // say, 25000, and `blend` will not pair them —
        //   "First input link top parameters (size 16384x120) do not match the
        //    corresponding second input link bottom parameters (size 25000x120)"
        // — so graph configuration failed and the export died before its first
        // frame, surfacing to the user as bare "ffmpeg exited with exit code: 1".
        //
        // ONE derivation is the entire fix, and no bound may be reintroduced on
        // either side. Bounding only the synthesis re-creates the mismatch above;
        // bounding BOTH sides exports different CONTENT than the preview shows,
        // because `generator_source` pins drawtext's layout box to the media
        // size and centres the lines in it (`text_align=L+M`) — a shrunk box
        // drops lines off BOTH ends, not the tail. And nothing needs bounding
        // anyway: `placement` fits the source into the canvas with
        // `fit = (cw/fit_w).min(ch/fit_h)`, so anything larger than the canvas is
        // already scaled DOWN, in the export exactly as in the preview. A
        // 25000-px-wide text box on a 1920 canvas renders complete, just small,
        // and the clip's own transform scale then multiplies it — which is a
        // legitimate effect, not an error state. `src_w`/`src_h` are already
        // `.max(1)` at their definition, so nothing is needed here.
        src_w: src_w.round() as i64,
        src_h: src_h.round() as i64,
        fit_w: crop_w * fit,
        fit_h: crop_h * fit,
        x: x * sx,
        y: y * sy,
        sx,
        sy,
    }
}

/* ------------------------------------------------------------------ */
/* Inputs                                                              */
/* ------------------------------------------------------------------ */

/// A media source consumed by ffmpeg. `File` occupies one `-i` slot; generated
/// media never appear here (they are lavfi source chains in the filtergraph).
enum InputSource {
    File(OsString),
}

/// A leading-flags + source bundle. Assigned a stable input index by position.
struct InputEntry {
    flags: Vec<OsString>,
    source: InputSource,
}

struct AudioInput {
    input_index: usize,
    clip: Clip,
    /// timeline start in ms (adelay)
    delay_ms: i64,
}

/// How a video clip's frames enter the graph.
enum ClipInput {
    /// A real file input at this `-i` index → `[idx:v]`.
    File(usize),
    /// A lavfi generator source chain (already includes trim to clip_dur).
    Generated(Generator),
}

struct VideoSeg {
    input: ClipInput,
    clip: Clip,
    /// How many output frames this segment spans (see `Segment`).
    frames: u64,
}

/// A gap (pure black) or a clip segment on the bottom video track, sized in
/// whole OUTPUT FRAMES.
///
/// `concat` appends whole segments, so a segment whose length is not a whole
/// number of frames is rounded UP by its black base (`color` emits frames
/// while their time is under `d`) and every later segment starts late by
/// the remainder — +17 ms per boundary on average at 30 fps, adding up clip
/// after clip, while the audio (`adelay`) and the upper tracks (`enable`)
/// stay on exact times. So the boundaries are placed on the frame grid by
/// their ABSOLUTE time: a segment spans `round(end*fps) - round(start*fps)`
/// frames, each boundary is at most half a frame from its true time, and the
/// error never accumulates. The whole track is `round(duration*fps)` frames.
enum Segment {
    Gap(u64),
    Clip(VideoSeg),
}

/// The output frame a timeline time falls on: `round(t * num / den)`, on the
/// exact rational the graph runs at. Negative (crafted) times are frame 0.
fn frame_at(t: f64, (num, den): (u64, u64)) -> u64 {
    let f = (t * num as f64 / den.max(1) as f64).round();
    if f.is_finite() && f > 0.0 {
        f as u64
    } else {
        0
    }
}

/// The `d=` of a source that must emit exactly `frames` frames at `rate`.
///
/// `color` (like every lavfi source) emits a frame while its time is under
/// `d`, i.e. `ceil(d * fps)` frames. Half a frame short of the last boundary
/// lands that count on `frames` with half a frame of margin either side, so
/// the six printed decimals can never tip it to one more or one fewer.
fn frames_duration(frames: u64, (num, den): (u64, u64)) -> f64 {
    (frames as f64 - 0.5).max(0.5) * den.max(1) as f64 / num.max(1) as f64
}

fn media_for<'a>(media: &'a [MediaRef], id: &str) -> Option<&'a MediaRef> {
    media.iter().find(|m| m.id == id)
}

/// A clip contributes audio iff its media has audio AND it isn't muted,
/// detached, or on a muted track.
pub(crate) fn clip_audible(clip: &Clip, media: &MediaRef, track: &Track) -> bool {
    media.has_audio && !clip.audio.muted && !clip.audio.detached && !track.muted
}

/// Whether ffmpeg will open this still with a demuxer that takes `-loop`.
///
/// `-loop` is a private option of the image2 family ("image2" itself and the
/// per-codec "*_pipe" demuxers: png_pipe, jpeg_pipe, webp_pipe, ...). Handed to
/// any other demuxer it is not an ignored hint but a fatal "Option loop not
/// found" before a single frame is read, and the stills that land there are
/// exactly the ones an older probe called "image": AVIF/HEIC (demuxed by mov),
/// ico, apng. `container` is ffprobe's `format_name` for the same file ffmpeg
/// is about to open, so it names the demuxer that will receive the flag. The
/// test itself is the probe's `is_image2_family`, the one that made the file a
/// still in the first place, so there is a single rule and the probe can never
/// hand this a still it refuses. This wrapper adds only the `MediaRef` plumbing:
/// a project written before that rule (or crafted) is what reaches the `false`
/// arm, and so is a missing `container`, which a real probe never leaves empty.
fn loops_as_still(media: &MediaRef) -> bool {
    media
        .container
        .as_deref()
        .is_some_and(crate::media::probe::is_image2_family)
}

/// The file-name part of a media path, for messages the user reads. Never
/// slices: `Path::file_name` does its own splitting on separators.
pub(crate) fn display_name(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string())
}

/// Register a video clip's frame source, pushing a File input entry when the
/// media is a real file (generated media consume no slot).
///
/// A still ("image" kind) that ffmpeg would not open with an image2-family
/// demuxer is REFUSED here, naming the file. There is no honest fallback: `-loop`
/// on it is fatal (see `loops_as_still`), and feeding it through the `-ss/-to`
/// window instead would hand one frame to an `overlay=...:shortest=1` whose
/// black base is the full slot, so the segment would end after that frame and
/// every later clip would slide earlier, silently, out of step with its audio.
fn register_clip_input(
    inputs: &mut Vec<InputEntry>,
    clip: &Clip,
    media: &MediaRef,
    rasters: &RasterTable,
    fps: &str,
) -> Result<ClipInput> {
    if let Some(gen) = &media.generator {
        // A styled text the WebView drew (`text_raster`): a PNG at the media's
        // own size, entering as a still does, but read at the export's own
        // rate as the drawtext source is (`color=...:r={fps}`). image2 reads a
        // still at 25 fps by default, and blend / alphamerge emit a frame per
        // frame of their FIRST input, so a keyframed opacity or scale would
        // otherwise step at 25 fps in a 60 fps export where the same text
        // unstyled is smooth. Everything after the head (crop, opacity mask,
        // scale, overlay) cannot tell it from the generator it replaces.
        if let (Generator::Text { .. }, Some(path)) = (gen, rasters.get(&media.id)) {
            let idx = inputs.len();
            let mut flags: Vec<OsString> = vec![
                "-framerate".into(),
                fps.into(),
                "-loop".into(),
                "1".into(),
                "-t".into(),
                format!("{:.6}", clip.src_out - clip.src_in).into(),
            ];
            push_file_input(&mut flags);
            inputs.push(InputEntry {
                flags,
                source: InputSource::File(path.clone().into_os_string()),
            });
            return Ok(ClipInput::File(idx));
        }
        return Ok(ClipInput::Generated(gen.clone()));
    }
    let idx = inputs.len();
    let mut flags: Vec<OsString> = Vec::new();
    if media.kind == "image" {
        if !loops_as_still(media) {
            return Err(AppError::BadInput(format!(
                "{} can't be exported as a still image. Remove it from the project \
                 and add it again, then export.",
                display_name(&media.path)
            )));
        }
        // The bundled ffmpeg turns every still by its EXIF orientation on
        // decode, but the preview's WebView leaves some unturned (any WebP,
        // a PNG whose image data comes before its eXIf — measured) — and the
        // probe stored such a still at its CODED size for exactly that reason
        // (flagging an untagged one too: there the flag changes nothing).
        // Autorotate here would hand the filtergraph the transpose of the
        // stored size: a squashed export, or a hard size-mismatch abort under
        // a crop or an opacity keyframe. So it is switched off exactly where
        // the media entry records that answer (`no_autorotate`, decided per
        // file by `exif::read_still` at import or in the load-time repair):
        // the builder stays a pure function of the spec, and never second-
        // guesses the size the probe stored with the file it read. First
        // among the input options, so the argv of every other still is
        // byte-for-byte what it always was.
        if media.no_autorotate == Some(true) {
            flags.push("-noautorotate".into());
        }
        // image2 reads a still at 25 fps unless told otherwise. An opacity
        // keyframe pairs that stream with a mask made at the export's own rate
        // (`color=...:r={fps}`) through blend and alphamerge, and on an upper
        // track nothing caps the result (the bottom segment's `tpad` and
        // `shortest=1` are not there): a 1 s picture with a fade exported
        // 2.4 s, 144 frames, at 60 fps. A scale ramp (`eval=frame`) would also
        // step at 25 fps. So an animated still is read at the export rate, as
        // a styled text's picture is; a still without such keyframes keeps its
        // 25 frames a second and its argv, since the trailing `fps` only
        // repeats them.
        let animated = clip.keyframes.as_ref().is_some_and(|k| {
            k.opacity.as_ref().is_some_and(|v| !v.is_empty()) || k.scale.as_ref().is_some_and(|v| v.len() > 1)
        });
        if animated {
            flags.push("-framerate".into());
            flags.push(fps.into());
        }
        flags.push("-loop".into());
        flags.push("1".into());
        // SOURCE seconds, not timeline seconds. `emit_clip_chain` puts a
        // `setpts=(PTS-STARTPTS)/speed` on every clip, so a stream cut to
        // `clip.duration()` here — which is ALREADY the timeline length,
        // (src_out-src_in)/speed — comes out `duration/speed` long: a 2 s image
        // at speed 2 exported 1 s of frames and every later segment slid 1 s
        // ahead of its (correctly delayed) audio. The video branch below feeds
        // the same source span through -ss/-to, and the generator path
        // synthesizes `clip_dur * speed`; `src_out - src_in` is that quantity,
        // written as the source window so a zero speed cannot make it NaN.
        flags.push("-t".into());
        flags.push(format!("{:.6}", clip.src_out - clip.src_in).into());
    } else {
        flags.push("-ss".into());
        flags.push(format!("{:.6}", clip.src_in).into());
        flags.push("-to".into());
        flags.push(format!("{:.6}", clip.src_out).into());
        // A damaged recording whose in-band headers must not be believed
        // (`MediaRef.drop_inband_headers`, stamped when the preview's repair
        // copy needed the same): garbage parameter sets would re-size
        // ffmpeg's decoder to their nonsense and wreck every clean frame after
        // them, and a garbage display-orientation SEI would turn the picture,
        // so the export decodes it as the preview's repair copy was decoded —
        // SEI, SPS and PPS removed, only the header's parameter sets in force.
        // H.264 only: the filter names H.264 NAL types. The audio input of the
        // same file (the loop in `build`) never decodes its video, and gets
        // nothing.
        if media.drop_inband_headers == Some(true) && media.vcodec.as_deref() == Some("h264") {
            flags.extend(DROP_INBAND_HEADERS.iter().map(OsString::from));
        }
    }
    push_file_input(&mut flags);
    inputs.push(InputEntry {
        flags,
        source: InputSource::File(OsString::from(&media.path)),
    });
    Ok(ClipInput::File(idx))
}

/// End an input's flags with `-protocol_whitelist file -i`, so the path that
/// follows can only ever be opened as a file.
///
/// Every media path comes out of a `.trt`, which is the file people share,
/// and the bundled ffmpeg has its network protocols built in: handed
/// `https://host/x.mp4` as an input, an export would simply connect to it.
/// `plan_export` refuses anything that is not a full path to a file first;
/// this is the second layer, so a path that slipped past that check still
/// cannot reach the network. Every `-i` this builder emits is a file (the
/// lavfi sources live inside the filtergraph), so every one gets it.
fn push_file_input(flags: &mut Vec<OsString>) {
    flags.extend(INPUT_PROTOCOL_ARGS.iter().map(OsString::from));
    flags.push("-i".into());
}

/* ------------------------------------------------------------------ */
/* atempo / audio helpers                                              */
/* ------------------------------------------------------------------ */

/// Decompose a speed factor into atempo stages each within [0.5, 2.0].
///
/// `speed` is a bare `f64` in `project::schema` with no deserialize-time
/// validation, and `.trt` files are shareable and hand-editable — the store's
/// own test loads a project carrying `"speed": 0.0`. The halve/double loop
/// below only terminates for a FINITE POSITIVE speed: `0.0 / 0.5` stays `0.0`,
/// a negative diverges to -inf, and `inf / 2.0` stays inf. Each pass pushes
/// another factor, so the Vec grows without bound (measured: 20M entries,
/// 256 MiB and still climbing) until the allocator fails, and with
/// `panic = "abort"` that kills the app mid-export along with unsaved work.
///
/// Such a speed has no honest tempo — the video chain's
/// `setpts=(PTS-STARTPTS)/speed` is just as meaningless for it, and a NaN has
/// no nearest legal value — so the audio is left at its natural tempo, exactly
/// as for speed 1.0. Clamping into the editor's [MIN_SPEED, MAX_SPEED] =
/// [0.25, 4.0] (src/core/project.ts) was the alternative and is rejected here:
/// it would also have to reel in finite out-of-range speeds like 8.0, which
/// terminate today and stay in step with the video chain, and slowing only the
/// audio would invent an A/V desync where there is none.
fn atempo_factors(speed: f64) -> Vec<f64> {
    let mut factors = Vec::new();
    if !speed.is_finite() || speed <= 0.0 {
        return factors;
    }
    let mut remaining = speed;
    if (remaining - 1.0).abs() < 1e-9 {
        return factors;
    }
    while remaining > 2.0 + 1e-9 {
        factors.push(2.0);
        remaining /= 2.0;
    }
    while remaining < 0.5 - 1e-9 {
        factors.push(0.5);
        remaining /= 0.5;
    }
    factors.push(remaining);
    factors
}

/* ------------------------------------------------------------------ */
/* Preset numbers                                                      */
/* ------------------------------------------------------------------ */

// The preset's numbers arrive from a `.trt`, which anyone can hand-edit, and
// nothing in serde bounds them. None of them can inject anything (they are
// formatted numbers), but out of range they turn an export into an endless
// encode, a frame no machine can allocate, or a raw ffmpeg error. The bounds
// are the dialog's own, so the backend never refuses a value the UI accepts:
// a custom rate of 1-240 fps, bitrates from 100 (video) and 32 (audio) kbps.
// The upper bitrate and size bounds are far above anything an encoder
// accepts, so they refuse only what could never have exported.

/// The largest side an export may have. 16384 rather than 8192: a 4320p
/// export of a portrait canvas is already 7680 tall, and a tall or wide
/// canvas at that preset legitimately goes past 8192.
const MAX_SIDE: u32 = 16_384;
/// The fastest custom output rate (the dialog's own cap).
const MAX_CUSTOM_FPS: f64 = 240.0;
/// The fastest "Original" rate: a timeline rate comes from the project, and
/// no camera the editor imports from records anywhere near this.
const MAX_ORIGINAL_FPS: f64 = 1000.0;
const MAX_KBPS: u64 = 500_000;

/// The export resolution, refused when a side is outside 2..=16384.
fn checked_output_dims(spec: &ExportSpec) -> Result<(u32, u32)> {
    if let ResolutionPreset::Custom { w, h } = spec.preset.resolution {
        if !(2..=MAX_SIDE).contains(&w) || !(2..=MAX_SIDE).contains(&h) {
            return Err(AppError::BadInput(format!(
                "This project asks for an export size of {w}x{h}. \
                 Choose a resolution between 2 and {MAX_SIDE} pixels on each side."
            )));
        }
    }
    // A named preset or "Original" follows the canvas, which a crafted file
    // can make any size, so the size that will actually be encoded is
    // checked too.
    let (w, h) = spec.preset.output_dims(spec.timeline.width, spec.timeline.height);
    if w > MAX_SIDE || h > MAX_SIDE {
        return Err(AppError::BadInput(format!(
            "This export would be {w}x{h}, larger than {MAX_SIDE} pixels on a side. \
             Choose a smaller resolution."
        )));
    }
    Ok((w, h))
}

/// The output rate as an exact rational, refused when it is not a real rate:
/// a custom rate outside 1..=240 fps, or an "Original" rate of zero or above
/// 1000 fps. ("0/1000" reached ffmpeg as a raw error, and 1e6 fps was an
/// export that never ends.)
fn checked_output_rate(spec: &ExportSpec) -> Result<(u64, u64)> {
    match spec.preset.fps {
        FpsPreset::Custom(f) => {
            if !f.is_finite() || !(1.0..=MAX_CUSTOM_FPS).contains(&f) {
                return Err(AppError::BadInput(format!(
                    "This project asks for a frame rate of {f} fps. \
                     Choose a frame rate between 1 and {MAX_CUSTOM_FPS} fps."
                )));
            }
        }
        FpsPreset::Original(_) => {
            let r = spec.timeline.fps;
            let fps = f64::from(r.num) / f64::from(r.den.max(1));
            if r.num == 0 || fps > MAX_ORIGINAL_FPS {
                return Err(AppError::BadInput(format!(
                    "This project's frame rate ({}/{}) can't be exported. \
                     Choose a frame rate in the export settings.",
                    r.num, r.den
                )));
            }
        }
    }
    Ok(spec.preset.output_rate(&spec.timeline))
}

/// A custom bitrate outside the dialog's range is refused, naming which one.
fn check_bitrates(spec: &ExportSpec) -> Result<()> {
    let check = |preset: BitratePreset, min: u64, which: &str| -> Result<()> {
        match preset.kbps() {
            Some(k) if !(min..=MAX_KBPS).contains(&k) => Err(AppError::BadInput(format!(
                "This project asks for a {which} bitrate of {k} kbps. \
                 Choose one between {min} and {MAX_KBPS} kbps."
            ))),
            _ => Ok(()),
        }
    };
    check(spec.preset.video_bitrate, 100, "video")?;
    check(spec.preset.audio_bitrate, 32, "audio")
}

/* ------------------------------------------------------------------ */
/* Main builder                                                         */
/* ------------------------------------------------------------------ */

/// `build_with` for a project whose fonts need no resolving (every caller in
/// the app goes through `build_full`; the tests pin the legacy path here).
#[cfg(test)]
pub fn build(spec: &ExportSpec, encoders: &EncoderReport) -> Result<BuiltExport> {
    build_with(spec, encoders, &FontTable::new())
}

/// `build` with the project's library / installed fonts already resolved
/// (`start_export` does that off the UI thread). Pure: no font I/O here.
/// The app itself goes through `build_full`; this is its no-picture form.
#[cfg(test)]
pub fn build_with(spec: &ExportSpec, encoders: &EncoderReport, fonts: &FontTable) -> Result<BuiltExport> {
    build_full(spec, encoders, fonts, &RasterTable::default())
}

/// `build_with` plus the pictures of the project's styled texts (`rasters`,
/// by media id). A text generator with a picture enters as that PNG instead of
/// a drawtext source; with an empty table this is `build_with` exactly.
pub fn build_full(
    spec: &ExportSpec,
    encoders: &EncoderReport,
    fonts: &FontTable,
    rasters: &RasterTable,
) -> Result<BuiltExport> {
    let preset = &spec.preset;

    // --- validation -------------------------------------------------
    // A PDF project never reaches ffmpeg: it is exported from the PDF editor.
    // First, so no other refusal (its timeline is empty) speaks for it. The
    // image-project counterpart is the drawing refusal below.
    if spec.kind.as_deref() == Some("pdf") {
        return Err(AppError::BadInput(
            "PDF projects are exported from the PDF editor".into(),
        ));
    }
    // The format first: every later container decision (the gif palette
    // pipeline, audio on/off, codec and muxer flags) is taken from `container`,
    // so an unknown one must stop here rather than reach a default. The string
    // itself is not echoed: it came out of a project file and may be anything.
    let container = preset.container().ok_or_else(|| {
        AppError::BadInput(
            "This project asks for an export format Taroting doesn't write. \
             Choose MP4, MOV, WebM, AVI or GIF."
                .into(),
        )
    })?;
    // The codec is a plain string on the wire too, and `software_lib` /
    // `chosen_encoder` end in `_ => libx264`: an unknown one would be encoded
    // as H.264 under a project that asked for something else. Stop it here, by
    // the same exact whitelist as the format.
    if !preset.vcodec_is_known() {
        return Err(AppError::BadInput(
            "This project asks for a video codec Taroting doesn't write. \
             Choose H.264, H.265 or AV1."
                .into(),
        ));
    }
    let is_gif = container == Container::Gif;

    if container == Container::Webm && (preset.vcodec == "h264" || preset.vcodec == "hevc") {
        return Err(AppError::BadInput(
            "webm only supports the av1 (or vp9) video codec, not h264/hevc".into(),
        ));
    }
    let total_clips: usize = spec.timeline.tracks.iter().map(|t| t.clips.len()).sum();
    if total_clips == 0 {
        return Err(AppError::BadInput(
            "cannot export an empty timeline (no clips)".into(),
        ));
    }

    // Pre-check generated media before we spawn ffmpeg, so failures surface as a
    // clear BadInput instead of an ffmpeg exit code: a text generator's font
    // must exist.
    //
    // Deliberately NOT checked: the declared size. There is no cap on how large
    // a generated media may be. A generated frame is synthesized at the media's
    // own dims and the SAME dims feed the fit math and the opacity alpha mask,
    // so any size builds a graph whose numbers agree throughout (see the
    // `src_w`/`src_h` note in `placement`). Oversized is not an error state: the
    // fit scales it down to the canvas in the export exactly as in the preview.
    // A cap here refuses to export projects that are already saved on disk, and
    // that is not a trade this makes.
    for m in &spec.media {
        if m.generator.is_none() {
            continue;
        }
        // A drawing belongs to an IMAGE project, which the image editor renders
        // and ffmpeg never sees. `load_project` already refuses one in a video
        // project; this is the export's own guard, so a crafted spec cannot
        // reach `register_clip_input` (which would clone every stroke into the
        // plan) or `generator_source`. Every media entry, used by a clip or not.
        if matches!(m.generator, Some(Generator::Drawing { .. })) {
            return Err(AppError::BadInput(
                "image projects are exported from the image editor".into(),
            ));
        }
        if let Some(Generator::Text { font_family, bold, italic, .. }) = &m.generator {
            match font_path(font_family, *bold, *italic) {
                Some(p) => {
                    if !std::path::Path::new(&p).exists() {
                        return Err(AppError::BadInput(format!(
                            "font file for '{font_family}' not found at {p}"
                        )));
                    }
                }
                None => {
                    return Err(AppError::BadInput(format!(
                        "unsupported text font family '{font_family}'"
                    )));
                }
            }
        }
    }

    // The EXPORT resolution, which equals the project canvas only for the
    // "Original" preset. Both spaces travel from here into `placement`, which
    // is where mixing them up used to mis-place off-centre clips.
    let (out_w, out_h) = checked_output_dims(spec)?;
    check_bitrates(spec)?;
    let canvas = (spec.timeline.width, spec.timeline.height);
    let mut rate = checked_output_rate(spec)?;
    // A GIF frame delay is whole centiseconds, so above 50 fps some frames get
    // 1 cs (a 60 fps graph alternates 2 cs and 1 cs frames, measured), and
    // browsers play any delay of 1 cs or less as 10 cs: a 60 fps phone clip
    // exported at the "Original" rate stuttered at about a third of its speed.
    // The dialog caps its own GIF numbers at 30 but never "Original", and a
    // crafted project can carry any Custom rate, so the same 30 is applied
    // here, where every GIF passes. The size estimate caps GIF at it too.
    let timeline_fps = spec.timeline.fps.num as f64 / spec.timeline.fps.den.max(1) as f64;
    if is_gif && preset.fps_value(timeline_fps) > GIF_MAX_FPS {
        rate = (GIF_MAX_FPS as u64, 1);
    }
    let fps_str = format_rate(rate);
    let duration_sec = spec.timeline.duration();

    // Video tracks are a contiguous prefix; tracks[0] is TOPMOST, the last
    // video track is the BOTTOM layer that owns the concat pipeline.
    let video_tracks: Vec<&Track> = spec
        .timeline
        .tracks
        .iter()
        .filter(|t| t.kind == "video")
        .collect();

    let mut inputs: Vec<InputEntry> = Vec::new();
    let mut text_payloads: Vec<(String, String)> = Vec::new();
    let mut font_copies: Vec<(String, std::path::PathBuf)> = Vec::new();

    /* ---- bottom track → segment list (owns concat + tail-pad) ---- */
    let bottom = video_tracks.last().copied();
    let mut segments: Vec<Segment> = Vec::new();
    // Total output frames: what the whole video is, whatever the tracks hold.
    let total_frames = frame_at(duration_sec, rate);
    if let Some(bt) = bottom {
        let mut vclips: Vec<&Clip> = bt.clips.iter().collect();
        vclips.sort_by(|a, b| a.timeline_start.total_cmp(&b.timeline_start));
        // The frame the next segment starts on. Boundaries are absolute
        // (see `Segment`): a clip spans from its own start frame (or from
        // where an overlapping predecessor ended) to `round(end * fps)`.
        let mut cursor = 0u64;
        for clip in vclips {
            let media = media_for(&spec.media, &clip.media_id).ok_or_else(|| {
                AppError::BadInput(format!("clip references unknown media {}", clip.media_id))
            })?;
            let start = frame_at(clip.timeline_start, rate);
            if start > cursor {
                segments.push(Segment::Gap(start - cursor));
                cursor = start;
            }
            let end = frame_at(clip.end(), rate);
            if end <= cursor {
                // Shorter than half a frame once on the grid (or hidden under
                // an overlapping predecessor): it owns no frame of the output,
                // so ffmpeg is not asked to open it at all.
                continue;
            }
            let input = register_clip_input(&mut inputs, clip, media, rasters, &fps_str)?;
            segments.push(Segment::Clip(VideoSeg {
                input,
                clip: clip.clone(),
                frames: end - cursor,
            }));
            cursor = end;
        }
        // tail-pad to the full timeline duration when the bottom track's
        // content ends early.
        if total_frames > cursor {
            segments.push(Segment::Gap(total_frames - cursor));
        }
    }

    /* ---- higher tracks (bottom->top, excluding the bottom) ---- */
    // Each higher clip becomes one overlay stage. We collect them per track in
    // reverse index order so the topmost track (tracks[0]) is applied last.
    struct OverlayClip {
        input: ClipInput,
        clip: Clip,
    }
    let mut overlay_layers: Vec<Vec<OverlayClip>> = Vec::new();
    if video_tracks.len() > 1 {
        // indices 0..len-1 are the higher tracks; iterate them in REVERSE so we
        // emit bottom-most higher track first, ending with tracks[0].
        for track in video_tracks[..video_tracks.len() - 1].iter().rev() {
            let mut clips: Vec<&Clip> = track.clips.iter().collect();
            clips.sort_by(|a, b| a.timeline_start.total_cmp(&b.timeline_start));
            let mut layer: Vec<OverlayClip> = Vec::new();
            for clip in clips {
                let media = media_for(&spec.media, &clip.media_id).ok_or_else(|| {
                    AppError::BadInput(format!(
                        "clip references unknown media {}",
                        clip.media_id
                    ))
                })?;
                let input = register_clip_input(&mut inputs, clip, media, rasters, &fps_str)?;
                layer.push(OverlayClip { input, clip: clip.clone() });
            }
            overlay_layers.push(layer);
        }
    }

    /* ---- audio inputs (track order, then start) ---- */
    // None for a GIF, which has no audio stream: an input nothing maps is
    // still opened and demuxed, and a GIF runs its inputs twice.
    let mut audio_inputs: Vec<AudioInput> = Vec::new();
    let audio_tracks: &[Track] = if is_gif { &[] } else { &spec.timeline.tracks };
    for track in audio_tracks {
        let mut clips: Vec<&Clip> = track.clips.iter().collect();
        clips.sort_by(|a, b| a.timeline_start.total_cmp(&b.timeline_start));
        for clip in clips {
            let media = match media_for(&spec.media, &clip.media_id) {
                Some(m) => m,
                None => continue,
            };
            if !clip_audible(clip, media, track) {
                continue;
            }
            let idx = inputs.len();
            let mut flags: Vec<OsString> = Vec::new();
            flags.push("-ss".into());
            flags.push(format!("{:.6}", clip.src_in).into());
            flags.push("-to".into());
            flags.push(format!("{:.6}", clip.src_out).into());
            push_file_input(&mut flags);
            inputs.push(InputEntry {
                flags,
                source: InputSource::File(OsString::from(&media.path)),
            });
            audio_inputs.push(AudioInput {
                input_index: idx,
                clip: clip.clone(),
                delay_ms: (clip.timeline_start * 1000.0).round() as i64,
            });
        }
    }

    let want_audio = !audio_inputs.is_empty();

    /* ---- build filtergraph ---- */
    let mut fc = String::new();
    let mut gen = GraphGen {
        w: out_w,
        h: out_h,
        canvas,
        fps: &fps_str,
        rate,
        text_payloads: &mut text_payloads,
        fonts,
        font_copies: &mut font_copies,
        stage_n: 0,
    };
    let has_overlays = overlay_layers.iter().any(|l| !l.is_empty());
    // With no higher layers the bottom concat writes [vout] directly (goldens
    // stay byte-identical). With overlays the concat writes an intermediate
    // label that overlay stages thread up to the final [vout].
    let base_out = if has_overlays { None } else { Some("[vout]") };
    let mut prev = gen.build_bottom(&mut fc, &segments, &spec.media, total_frames, base_out);

    // Apply higher layers bottom->top, threading the composite label. The last
    // overlay stage writes [vout].
    let overlay_clips: Vec<&OverlayClip> =
        overlay_layers.iter().flatten().collect();
    for (i, oc) in overlay_clips.iter().enumerate() {
        let media = media_for(&spec.media, &oc.clip.media_id).expect("validated");
        let last = i + 1 == overlay_clips.len();
        let out = if last { Some("[vout]") } else { None };
        prev = gen.build_overlay_stage(&mut fc, &prev, &oc.input, &oc.clip, media, out);
    }
    let _ = prev;

    // Normalize: the video graph must end WITHOUT a trailing ';' so the gif and
    // audio sub-graphs (which prepend their own ';') splice cleanly. The
    // no-overlay concat path already ends bare; overlay stages leave a ';'.
    if fc.ends_with(';') {
        fc.pop();
    }

    /* ---- assemble argv ---- */
    let mut head: Vec<OsString> = Vec::new();
    for a in ["-y", "-hide_banner", "-nostats", "-loglevel", "error", "-progress", "pipe:1"] {
        head.push(a.into());
    }
    let sources: Vec<OsString> = inputs
        .iter()
        .map(|entry| match &entry.source {
            InputSource::File(p) => p.clone(),
        })
        .collect();
    // The palette, when there is one, is read back as the input AFTER every
    // media input, so no media input's index moves.
    let palette_index = inputs.len();
    for entry in inputs {
        head.extend(entry.flags);
        match entry.source {
            InputSource::File(p) => head.push(p),
        }
    }

    if is_gif {
        // Pass 1 ends the video graph in `palettegen` and writes its one
        // frame as a PNG; pass 2 reads that PNG back and maps the same graph
        // through `paletteuse`. See `PalettePass` for why there is no `split`.
        let pass1_fc = format!("{fc};[vout]palettegen=stats_mode=diff[pal]");
        let mut pass1 = head.clone();
        pass1.push("-filter_complex".into());
        pass1.push(FILTER_PLACEHOLDER.into());
        push(&mut pass1, &["-map", "[pal]", "-frames:v", "1", "-update", "1", "-c:v", "png", "-f", "image2"]);
        pass1.push(PALETTE_PLACEHOLDER.into());

        fc.push_str(&format!(
            ";[vout][{palette_index}:v]paletteuse=dither=bayer:bayer_scale=4[gifout]"
        ));
        let mut args = head;
        push_file_input(&mut args);
        args.push(PALETTE_PLACEHOLDER.into());
        args.push("-filter_complex".into());
        args.push(FILTER_PLACEHOLDER.into());
        push(&mut args, &["-map", "[gifout]"]);
        // gif has no audio, and the palette pipeline handles colour: no codec.
        push_container(&mut args, container);
        args.push(OsString::from(&spec.out_path));

        return Ok(BuiltExport {
            args,
            filter_complex: fc,
            duration_sec,
            text_payloads,
            font_copies,
            sources,
            encoder: None,
            palette_pass: Some(PalettePass { args: pass1, filter_complex: pass1_fc }),
        });
    }

    if want_audio {
        build_audio_graph(&mut fc, &audio_inputs, duration_sec);
    }

    let mut args = head;
    args.push("-filter_complex".into());
    args.push(FILTER_PLACEHOLDER.into());
    args.push("-map".into());
    args.push("[vout]".into());
    if want_audio {
        args.push("-map".into());
        args.push("[aout]".into());
    }

    let encoder = chosen_encoder(spec, encoders, (out_w, out_h));
    push_video_codec(&mut args, spec, container, &encoder);

    if want_audio {
        push_audio_codec(&mut args, spec, container);
        args.push("-ar".into());
        args.push("48000".into());
    } else {
        args.push("-an".into());
    }

    push_container(&mut args, container);
    args.push(OsString::from(&spec.out_path));

    Ok(BuiltExport {
        args,
        filter_complex: fc,
        duration_sec,
        text_payloads,
        font_copies,
        sources,
        encoder: Some(encoder),
        palette_pass: None,
    })
}

/* ------------------------------------------------------------------ */
/* Video graph generator                                               */
/* ------------------------------------------------------------------ */

struct GraphGen<'a> {
    /// OUTPUT dims: the exported frame size and the size of every black base.
    w: u32,
    h: u32,
    /// PROJECT-CANVAS dims: the px space clip offsets and keyframe values are
    /// authored in. Equal to `w`/`h` only when exporting at "Original".
    canvas: (u32, u32),
    fps: &'a str,
    /// The exact rational `fps` spells: frame counts are computed from it.
    rate: (u64, u64),
    text_payloads: &'a mut Vec<(String, String)>,
    /// The resolved library / installed faces (empty for a legacy-only project).
    fonts: &'a FontTable,
    /// See `BuiltExport::font_copies`.
    font_copies: &'a mut Vec<(String, std::path::PathBuf)>,
    /// monotonically increasing suffix for unique stage labels
    stage_n: usize,
}

impl<'a> GraphGen<'a> {
    fn next_n(&mut self) -> usize {
        let n = self.stage_n;
        self.stage_n += 1;
        n
    }

    /// Whether this file clip delivers frames faster than the export rate:
    /// a moving (not still) source with a probed rate whose rate times the
    /// clip's speed is above the output's. Compared on the exact output
    /// rational. No probed rate means no claim, so the clip keeps the one
    /// trailing `fps` it always had.
    fn drops_frames(&self, media: &MediaRef, speed: f64) -> bool {
        if media.kind == "image" || media.generator.is_some() || !speed.is_finite() || speed <= 0.0 {
            return false;
        }
        let Some(r) = media.fps else { return false };
        if r.num == 0 {
            return false;
        }
        let incoming = f64::from(r.num) / f64::from(r.den.max(1)) * speed;
        let out = self.rate.0 as f64 / self.rate.1.max(1) as f64;
        incoming > out + 1e-6
    }

    /// Emit the lavfi source chain for a generator, producing frames of the
    /// generated media at `dur` seconds. The returned expression is the head of
    /// the per-clip chain (a source, not a filtered stream label).
    ///
    /// `w`/`h` are the generated media's OWN recorded dims (`Placement::src_w/h`),
    /// never the export canvas: crop, scale and the opacity alpha-mask are all
    /// derived from `media.width/height`, so synthesizing at canvas size makes
    /// the frame disagree with every downstream filter (an `alphamerge` "Input
    /// frame sizes do not match" abort, and wrong geometry even without it).
    fn generator_source(&mut self, gen: &Generator, w: i64, h: i64, dur: f64) -> Result<String> {
        let fps = self.fps;
        match gen {
            Generator::Solid { color } => {
                let (rgb, _) = parse_color(color);
                Ok(format!("color=c=0x{rgb}:s={w}x{h}:r={fps}:d={dur:.6}"))
            }
            Generator::Text {
                text,
                font_family,
                font_id,
                size_px,
                color,
                bold,
                italic,
                ..
            } => {
                // A library / installed face Rust resolved, or (no `font_id`,
                // or it is not on this PC) the legacy family exactly as 0.9.3.
                let face = font_id.as_deref().and_then(|id| self.fonts.get(id, *bold, *italic));
                let (font_esc, lhe) = match face {
                    None => {
                        let font = font_path(font_family, *bold, *italic).ok_or_else(|| {
                            AppError::BadInput(format!("unsupported text font family '{font_family}'"))
                        })?;
                        (escape_filter_path(&font)?, line_height_em(font_family))
                    }
                    Some(face) if is_in_fonts_dir(&face.path, fonts_dir()) => {
                        (escape_filter_path(&face.path.to_string_lossy())?, face.line_height_em)
                    }
                    Some(face) => {
                        // Copied into ffmpeg's working folder and named bare
                        // there (see `BuiltExport::font_copies`); one copy per
                        // file however many generators share it.
                        let i = match self.font_copies.iter().position(|(_, p)| *p == face.path) {
                            Some(i) => i,
                            None => {
                                let i = self.font_copies.len();
                                self.font_copies.push((font_placeholder(i), face.path.clone()));
                                i
                            }
                        };
                        (escape_filter_path(&font_placeholder(i))?, face.line_height_em)
                    }
                };
                let (rgb, alpha) = parse_color(color);
                let aa = alpha.unwrap_or_default();
                let px = size_px.round().max(1.0) as i64;
                // 1.25 mirrors LINE_HEIGHT in src/editor/media/generators.ts.
                let line_spacing = (1.25 * size_px).round() as i64
                    - (lhe * size_px).round() as i64;
                let idx = self.text_payloads.len();
                let placeholder = text_placeholder(idx);
                self.text_payloads.push((placeholder.clone(), text.clone()));
                // The textfile placeholder is embedded escaped-quoted; the
                // caller substitutes the escaped real path for the placeholder
                // BEFORE deciding inline-vs-script filter mode.
                let text_ref = escape_filter_path(&placeholder)?;
                // boxw/boxh pin the layout box to the measured text box and
                // text_align=L+M reproduces the DOM's `text-align: start` plus
                // the half-leading that vertically centres the lines in it.
                // No `box=1` — nothing is drawn, the box only positions.
                Ok(format!(
                    "color=black@0.0:s={w}x{h}:r={fps}:d={dur:.6},format=rgba,\
drawtext=fontfile={font_esc}:textfile={text_ref}:fontsize={px}:fontcolor=0x{rgb}{aa}:\
x=0:y=0:boxw={w}:boxh={h}:text_align=L+M:line_spacing={line_spacing}:expansion=none"
                ))
            }
            // Unreachable by construction, and it MUST stay so: `emit_clip_chain`
            // `.expect`s this result (under `panic = "abort"`), which is sound
            // only because `build()`'s media pre-check refuses a drawing before
            // any input is registered. That pre-check is the guard; this arm
            // exists because the match must be exhaustive, and it says why.
            Generator::Drawing { .. } => Err(AppError::BadInput(
                "drawing layers belong to image projects".into(),
            )),
        }
    }

    /// Build the bottom-track segment/concat pipeline. Returns the label of the
    /// composite (`[vout]` when there are no higher layers to apply). When
    /// overlays follow, the caller threads this label into overlay stages.
    fn build_bottom(
        &mut self,
        fc: &mut String,
        segments: &[Segment],
        media: &[MediaRef],
        total_frames: u64,
        final_label: Option<&str>,
    ) -> String {
        let (w, h, fps, rate) = (self.w, self.h, self.fps, self.rate);
        let mut labels: Vec<String> = Vec::new();

        if segments.is_empty() {
            let d = frames_duration(total_frames.max(1), rate);
            let n = self.next_n();
            fc.push_str(&format!("color=black:s={w}x{h}:r={fps}:d={d:.6}[s{n}];"));
            labels.push(format!("[s{n}]"));
        } else {
            for seg in segments {
                match seg {
                    Segment::Gap(frames) => {
                        let d = frames_duration(*frames, rate);
                        let n = self.next_n();
                        fc.push_str(&format!("color=black:s={w}x{h}:r={fps}:d={d:.6}[s{n}];"));
                        labels.push(format!("[s{n}]"));
                    }
                    Segment::Clip(vseg) => {
                        let clip = &vseg.clip;
                        let m = media
                            .iter()
                            .find(|m| m.id == clip.media_id)
                            .expect("media exists (validated in build)");
                        let p = placement(clip, m, self.canvas, (w, h));
                        let clip_dur = clip.duration();
                        let n = self.next_n();

                        // per-clip chain → [v{n}]; concat segments have PTS
                        // restarting at 0 so keyframe time var is "t".
                        let chain_label = format!("[v{n}]");
                        self.emit_clip_chain(
                            fc,
                            &vseg.input,
                            clip,
                            m,
                            &p,
                            clip_dur,
                            &chain_label,
                            None,
                        );

                        // The black base alone sets the segment's length
                        // (`shortest=1` ends the segment with whichever input
                        // ends first), so every clip's frames are held past
                        // their own end by up to the segment's length.
                        //
                        // A recording's video stream can end before the clip
                        // does: a new clip's `src_out` is the CONTAINER
                        // duration, and that often runs past the last video
                        // frame (audio outlasting it). And the segment is now
                        // whole frames (see `Segment`), so it can be up to
                        // half a frame longer than the clip itself — which a
                        // still (`-loop 1 -t`) or a generator (trimmed to the
                        // slot) would end short of just the same. Without the
                        // pad any of them ended the segment early and every
                        // later segment slid earlier against its
                        // `adelay`-placed audio and the `enable`-gated upper
                        // tracks. Holding the last frame is what the
                        // preview's `<video>` shows.
                        let seg_dur = vseg.frames as f64 * rate.1 as f64 / rate.0.max(1) as f64;
                        fc.push_str(&format!(
                            "{chain_label}tpad=stop_mode=clone:stop_duration={seg_dur:.6}[p{n}];"
                        ));
                        let chain_label = format!("[p{n}]");

                        // black base for this segment, overlay clip onto it.
                        let d = frames_duration(vseg.frames, rate);
                        fc.push_str(&format!("color=black:s={w}x{h}:r={fps}:d={d:.6}[b{n}];"));
                        let (ox, oy) = self.overlay_xy(clip, &p, "t");
                        fc.push_str(&format!(
                            "[b{n}]{chain_label}overlay={ox}:{oy}:shortest=1[s{n}];"
                        ));
                        labels.push(format!("[s{n}]"));
                    }
                }
            }
        }

        // concat all segments. With no higher layers we write the final label
        // directly (byte-identical to v0.5); otherwise an intermediate label.
        let count = labels.len();
        for l in &labels {
            fc.push_str(l);
        }
        match final_label {
            Some(out) => {
                fc.push_str(&format!("concat=n={count}:v=1:a=0{out}"));
                out.to_string()
            }
            None => {
                let cn = self.next_n();
                fc.push_str(&format!("concat=n={count}:v=1:a=0[cc{cn}];"));
                format!("[cc{cn}]")
            }
        }
    }

    /// One overlay stage for a higher-layer clip: trimmed input → per-clip chain
    /// with `setpts=PTS+start/TB` last → windowed overlay onto `prev`. Returns
    /// the new composite label.
    fn build_overlay_stage(
        &mut self,
        fc: &mut String,
        prev: &str,
        input: &ClipInput,
        clip: &Clip,
        media: &MediaRef,
        final_label: Option<&str>,
    ) -> String {
        let p = placement(clip, media, self.canvas, (self.w, self.h));
        let clip_dur = clip.duration();
        let n = self.next_n();
        let start = clip.timeline_start;
        let end = clip.end();

        // Overlay stages live on the timeline clock: the chain's own time var is
        // clip-local ("t") for scale/geq, and the overlay x/y/enable use
        // "(t-start)". The final setpts shift moves the chain onto the timeline.
        let chain_label = format!("[ov{n}]");
        self.emit_clip_chain(
            fc,
            input,
            clip,
            media,
            &p,
            clip_dur,
            &chain_label,
            Some(start),
        );

        let (ox, oy) = self.overlay_xy(clip, &p, &format!("(t-{start:.4})"));
        let out = final_label.map(|s| s.to_string()).unwrap_or_else(|| format!("[nxt{n}]"));
        fc.push_str(&format!(
            "{prev}{chain_label}overlay={ox}:{oy}:\
enable='gte(t,{start:.6})*lt(t,{end:.6})'{out};"
        ));
        out
    }

    /// Emit the full per-clip filter chain into `[out_label]`.
    ///
    /// Order: source/input → setpts speed → [early fps, see `drops_frames`] →
    /// crop → [opacity alphamerge] → flips → transpose → scale (animated or
    /// static) → setsar=1 → fps →
    /// [static opacity colorchannelmixer] → [setpts timeline shift].
    ///
    /// `scale` sits AFTER the transpose, so every size it is given is in
    /// post-rotation axes while `Placement` speaks pre-rotation ones — hence the
    /// `p.transposed(..)` calls. See `Placement::transposed` for why the filters
    /// are not simply reordered instead.
    ///
    /// Animated scale/geq always use the clip-local time var ("t"/"T") since
    /// those filters run before the final setpts shift. `shift_start` =
    /// Some(start) for overlay stages (appends the trailing
    /// `setpts=PTS+start/TB`); None for concat segments.
    #[allow(clippy::too_many_arguments)]
    fn emit_clip_chain(
        &mut self,
        fc: &mut String,
        input: &ClipInput,
        clip: &Clip,
        media: &MediaRef,
        p: &Placement,
        clip_dur: f64,
        out_label: &str,
        shift_start: Option<f64>,
    ) {
        let fps = self.fps;
        let mut chain = String::new();

        // head: file stream label OR generator lavfi source
        match input {
            ClipInput::File(i) => {
                chain.push_str(&format!("[{i}:v]setpts=(PTS-STARTPTS)/{:.6}", clip.speed));
                // A clip that arrives faster than the export runs (a 60 fps
                // recording in a 30 fps or GIF export, a clip at speed 2)
                // drops frames at the trailing `fps`. Dropping them HERE,
                // right after the speed is applied, spares crop, flips,
                // transpose and scale the work on frames nobody will see; the
                // frames kept are the same, so the output is too. Only then:
                // for a still, a slowed or a slower clip an early `fps` would
                // DUPLICATE frames first and make the per-frame filters pay
                // for the copies, so those keep the trailing one alone.
                if self.drops_frames(media, clip.speed) {
                    chain.push_str(&format!(",fps={fps}"));
                }
            }
            ClipInput::Generated(gen) => {
                // generated media trim to clip_dur locally; speed still applies.
                let src = self
                    .generator_source(gen, p.src_w, p.src_h, clip_dur * clip.speed)
                    .expect("generator source (font pre-checked)");
                chain.push_str(&src);
                chain.push_str(&format!(",trim=0:{:.6},setpts=(PTS-STARTPTS)/{:.6}", clip_dur * clip.speed, clip.speed));
            }
        }

        if let Some((cw, ch, cx, cy)) = p.crop {
            chain.push_str(&format!(",crop={cw}:{ch}:{cx}:{cy}"));
        }

        // Animated opacity: insert the alphamerge trick after crop, before
        // transpose. Post-crop dims size the mask. geq's own time var is capital
        // T (clip-local, before the setpts shift). A track with >=1 keyframe is
        // authoritative (mirrors preview's evalKfs): a single keyframe is a
        // constant equal to its value; multi-kf uses the ramp. The static
        // transform opacity is only used when no opacity track exists.
        let opacity_kfs = clip.keyframes.as_ref().and_then(|k| k.opacity.as_ref());
        if let Some(kfs) = opacity_kfs.filter(|k| !k.is_empty()) {
            let expr = if kfs.len() == 1 {
                format!("{:.4}", kfs[0].v)
            } else {
                let bps = clamped_breakpoints(kfs, clip.src_in, clip.src_out, clip.speed);
                ramp_expr(&bps, "T")
            };
            let (cw, ch) = (p.post_crop_w.max(1), p.post_crop_h.max(1));
            let a = self.next_n();
            // The mask MULTIPLIES the source alpha, it must not replace it: a
            // bare alphamerge overwrites the alpha channel, so a text generator
            // (or an alpha PNG) with an opacity keyframe exported as an opaque
            // black rectangle with the text on it. Extract the incoming alpha,
            // multiply it by the ramp mask, merge the product back. The three
            // extra passes are paid only by clips that have an opacity keyframe.
            chain.push_str(&format!(
                ",format=rgba[chain{a}];[chain{a}]split[cm{a}][ca{a}];[ca{a}]alphaextract[cx{a}];\
color=black:s={MASK_SEED}x{MASK_SEED}:r={fps}:d={clip_dur:.6},format=gray,geq=lum='255*({expr})',\
scale={MASK_STEP}:{MASK_STEP},scale={cw}:{ch}[al{a}];\
[cx{a}][al{a}]blend=all_mode=multiply[am{a}];\
[cm{a}][am{a}]alphamerge"
            ));
        }

        // Flips FIRST, then rotate. ffmpeg applies chain filters left-to-right to
        // frames, so this composites as R∘F (source->screen = R*F), matching the
        // preview's `rotate(r) scale(fh,fv)` (CSS right-to-left = R*F). Flip-after-
        // rotate would give F*R, a full mirror for rotate∈{90,270} with one flip.
        if p.flip_h {
            chain.push_str(",hflip");
        }
        if p.flip_v {
            chain.push_str(",vflip");
        }
        match p.rotate {
            90 => chain.push_str(",transpose=1"),
            180 => chain.push_str(",transpose=1,transpose=1"),
            270 => chain.push_str(",transpose=2"),
            _ => {}
        }

        // scale — a track with >=1 keyframe is authoritative over the static
        // transform scale (mirrors preview's evalKfs). A single keyframe is a
        // constant scale factor: emit fixed display dims (fit * v). Multi-kf
        // uses the per-frame ramp expression (eval=frame).
        //
        // EVERY branch scales the TRANSPOSED frame, so every branch feeds its
        // (w, h) through `p.transposed` — `dw`/`dh` and `fit_w`/`fit_h` alike
        // describe the preview's un-rotated crop box. See `Placement::transposed`.
        let scale_kfs = clip.keyframes.as_ref().and_then(|k| k.scale.as_ref());
        match scale_kfs.filter(|k| !k.is_empty()) {
            Some(kfs) if kfs.len() == 1 => {
                let (sw, sh) = p.transposed(
                    round_even(p.fit_w * kfs[0].v),
                    round_even(p.fit_h * kfs[0].v),
                );
                chain.push_str(&format!(",scale={sw}:{sh}"));
            }
            Some(kfs) => {
                let bps = clamped_breakpoints(kfs, clip.src_in, clip.src_out, clip.speed);
                // scale runs before the setpts shift → time var is clip-local "t".
                let s = ramp_expr(&bps, "t");
                let (fw, fh) = p.transposed(p.fit_w, p.fit_h);
                chain.push_str(&format!(
                    ",scale=w='trunc({fw:.4}*({s})/2)*2':h='trunc({fh:.4}*({s})/2)*2':eval=frame"
                ));
            }
            None => {
                let (sw, sh) = p.transposed(p.dw, p.dh);
                chain.push_str(&format!(",scale={sw}:{sh}"));
            }
        }
        chain.push_str(&format!(",setsar=1,fps={fps}"));

        // static opacity — only when NO opacity keyframe track exists. Any track
        // (len>=1) is handled by the alphamerge branch above, so the static
        // transform opacity must not also be applied.
        if opacity_kfs.filter(|k| !k.is_empty()).is_none() && p.opacity < 0.999 {
            chain.push_str(&format!(",format=rgba,colorchannelmixer=aa={:.4}", p.opacity));
        }

        // overlay stages shift onto the timeline as the LAST filter.
        if let Some(start) = shift_start {
            chain.push_str(&format!(",setpts=PTS+{start:.6}/TB"));
        }

        chain.push_str(&format!("{out_label};"));
        fc.push_str(&chain);
    }

    /// The overlay x/y expressions. When position or scale animates, x/y become
    /// centered expressions (`(main_w-overlay_w)/2 + X`); otherwise the static
    /// integer ox:oy. `tbase` is the overlay-clock time expression used by
    /// animated x/y ("t" for concat, "(t-start)" for overlay stages).
    fn overlay_xy(&self, clip: &Clip, p: &Placement, tbase: &str) -> (String, String) {
        let x_kfs = clip.keyframes.as_ref().and_then(|k| k.x.as_ref());
        let y_kfs = clip.keyframes.as_ref().and_then(|k| k.y.as_ref());
        // A track with >=1 keyframe is authoritative (mirrors preview's evalKfs):
        // its presence alone forces the centered-expression path. A single-kf
        // scale re-sizes overlay_w/h off the static transform, and a single-kf
        // x/y overrides the static offset baked into p.ox/p.oy — both need the
        // runtime `(main-overlay)/2 + off` form to stay centered/positioned.
        let scale_kf = clip
            .keyframes
            .as_ref()
            .and_then(|k| k.scale.as_ref())
            .filter(|k| !k.is_empty());
        let x_kf = x_kfs.filter(|k| !k.is_empty());
        let y_kf = y_kfs.filter(|k| !k.is_empty());

        // Centered expressions are needed whenever position OR scale has any
        // keyframe (scale changes overlay_w/h, so a fixed ox no longer centers).
        // `overlay_pos()`, NOT the raw `ox`/`oy`: the frame reaching `overlay`
        // has been transposed, so a rotated clip must be centred against its
        // swapped extent. The animated branch below is immune —
        // `(main_w-overlay_w)/2` reads the real, already-transposed width at
        // runtime, which is why only this static path ever went wrong.
        if x_kf.is_none() && y_kf.is_none() && scale_kf.is_none() {
            let (ox, oy) = p.overlay_pos();
            return (format!("{ox}"), format!("{oy}"));
        }

        // Per axis: single kf → constant value; multi-kf → ramp; absent → static.
        //
        // `s` is the canvas->output factor. Keyframed x/y values are authored in
        // PROJECT-CANVAS px exactly like the static transform offsets, while
        // `(main_w-overlay_w)/2` below is OUTPUT px — the same units mix-up that
        // `placement` documents, and it has to be undone on this path too.
        // Scaling the breakpoint VALUES rather than wrapping the emitted
        // expression in a multiply keeps the per-frame expression as cheap as
        // before. `p.x`/`p.y` arrive already converted.
        let offset = |kf: Option<&&Vec<Keyframe>>, stat: f64, s: f64| -> String {
            match kf {
                Some(kfs) if kfs.len() == 1 => format!("{:.4}", kfs[0].v * s),
                Some(kfs) => {
                    let mut bps = clamped_breakpoints(kfs, clip.src_in, clip.src_out, clip.speed);
                    for b in &mut bps {
                        b.v *= s;
                    }
                    ramp_expr(&bps, tbase)
                }
                None => format!("{stat:.4}"),
            }
        };
        let x_off = offset(x_kf.as_ref(), p.x, p.sx);
        let y_off = offset(y_kf.as_ref(), p.y, p.sy);
        (
            format!("'(main_w-overlay_w)/2+{x_off}'"),
            format!("'(main_h-overlay_h)/2+{y_off}'"),
        )
    }
}

/* ------------------------------------------------------------------ */
/* Audio graph                                                          */
/* ------------------------------------------------------------------ */

fn build_audio_graph(fc: &mut String, audio: &[AudioInput], total_dur: f64) {
    fc.push(';');
    let mut labels: Vec<String> = Vec::new();
    for (n, ai) in audio.iter().enumerate() {
        let clip = &ai.clip;
        let i = ai.input_index;
        let mut chain = format!("[{i}:a]");
        for f in atempo_factors(clip.speed) {
            chain.push_str(&format!("atempo={f},"));
        }
        chain.push_str("asetpts=PTS-STARTPTS");
        let gain = clip.audio.volume * 10f64.powf(clip.audio.gain_offset_db / 20.0);
        chain.push_str(&format!(",volume={gain:.4}"));
        if clip.audio.fade_in_sec > 0.0 {
            chain.push_str(&format!(",afade=t=in:st=0:d={:.4}", clip.audio.fade_in_sec));
        }
        if clip.audio.fade_out_sec > 0.0 {
            let clip_dur = clip.duration();
            let st = (clip_dur - clip.audio.fade_out_sec).max(0.0);
            chain.push_str(&format!(
                ",afade=t=out:st={st:.4}:d={:.4}",
                clip.audio.fade_out_sec
            ));
        }
        let d = ai.delay_ms.max(0);
        // `all=1` delays EVERY channel. The old `adelay={d}|{d}` named two
        // delays, and adelay leaves any channel past the last one named
        // undelayed: a 5.1 clip placed later on the timeline played its
        // centre (the dialogue) and surround channels from timeline zero.
        chain.push_str(&format!(",adelay=delays={d}:all=1[a{n}];"));
        fc.push_str(&chain);
        labels.push(format!("[a{n}]"));
    }
    fc.push_str(&format!(
        "anullsrc=r=48000:cl=stereo,atrim=0:{total_dur:.6}[ab];"
    ));
    fc.push_str("[ab]");
    for l in &labels {
        fc.push_str(l);
    }
    let k = labels.len() + 1;
    fc.push_str(&format!("amix=inputs={k}:duration=first:normalize=0[aout]"));
}

/* ------------------------------------------------------------------ */
/* Codec / quality / container flag builders                           */
/* ------------------------------------------------------------------ */

/// The widest (or tallest) frame the H.264 hardware encoders take. NVENC,
/// QSV and AMF all top out at 4096 px for H.264, so an 8K (4320p) export with
/// the shipped defaults (H.264, hardware on) failed after the user had waited
/// for it, where libx264 encodes it fine.
const HW_H264_MAX_SIDE: u32 = 4096;

fn chosen_encoder(spec: &ExportSpec, encoders: &EncoderReport, (w, h): (u32, u32)) -> String {
    let codec = spec.preset.vcodec.as_str();
    if spec.preset.use_hardware {
        let enc = match codec {
            "h264" => encoders.h264.clone(),
            "hevc" => encoders.hevc.clone(),
            "av1" => encoders.av1.clone(),
            _ => "libx264".into(),
        };
        let hw_h264 = matches!(enc.as_str(), "h264_nvenc" | "h264_qsv" | "h264_amf");
        if hw_h264 && (w > HW_H264_MAX_SIDE || h > HW_H264_MAX_SIDE) {
            return "libx264".into();
        }
        enc
    } else {
        software_lib(codec).into()
    }
}

fn software_lib(codec: &str) -> &'static str {
    match codec {
        "h264" => "libx264",
        "hevc" => "libx265",
        "av1" => "libsvtav1",
        _ => "libx264",
    }
}

fn push(args: &mut Vec<OsString>, items: &[&str]) {
    args.extend(items.iter().map(OsString::from));
}

fn push_video_codec(
    args: &mut Vec<OsString>,
    spec: &ExportSpec,
    container: Container,
    enc: &str,
) {
    push(args, &["-c:v", enc]);

    // HEVC in an ISOBMFF container must be tagged `hvc1`, not the `hev1` both
    // the mp4 and mov muxers pick by default (measured with the bundled 8.1.1:
    // mp4+libx265 and mov+libx265 both come back `codec_tag_string=hev1`).
    //
    // The two differ in where the parameter sets live: `hev1` permits them
    // in-band, `hvc1` requires them in the sample entry. QuickTime Player,
    // Safari, iOS and macOS Photos decode HEVC only from `hvc1`, so an `hev1`
    // file plays everywhere EXCEPT Apple — the worst shape of bug, because it
    // looks fine on the machine that made it.
    //
    // Keyed on the LOGICAL codec, never the encoder name. `libx265` and
    // `hevc_nvenc`/`_qsv`/`_amf` all emit the same AV_CODEC_ID_HEVC and the
    // muxer's tag decision is identical for all four (hevc_nvenc verified on
    // real hardware: hev1 without this, hvc1 with it), so matching on the four
    // encoder strings would only be a list to forget to update.
    //
    // mp4/mov ONLY. `hvc1` is an ISOBMFF sample-entry type and means nothing to
    // the other muxers; webm cannot carry hevc at all (rejected in `build`), gif
    // never reaches this function, and avi wants a fourcc, not a sample entry.
    if container.is_isobmff() && spec.preset.vcodec == "hevc" {
        push(args, &["-tag:v", "hvc1"]);
    }

    let vb = spec.preset.video_bitrate;
    if let Some(k) = vb.kbps() {
        push(
            args,
            &[
                "-b:v",
                &format!("{k}k"),
                "-maxrate",
                &format!("{}k", k.saturating_mul(2)),
                "-bufsize",
                &format!("{}k", k.saturating_mul(4)),
            ],
        );
    } else {
        push_quality(args, enc);
    }

    push(args, &["-pix_fmt", "yuv420p"]);
}

fn push_quality(args: &mut Vec<OsString>, enc: &str) {
    match enc {
        "h264_nvenc" => push(args, &["-preset", "p5", "-rc", "vbr", "-cq", "23", "-b:v", "0"]),
        "hevc_nvenc" => push(args, &["-preset", "p5", "-rc", "vbr", "-cq", "26", "-b:v", "0"]),
        "av1_nvenc" => push(args, &["-cq", "30"]),
        "libx264" => push(args, &["-preset", "medium", "-crf", "20"]),
        "libx265" => push(args, &["-preset", "medium", "-crf", "23"]),
        "libsvtav1" => push(args, &["-preset", "8", "-crf", "32"]),
        "h264_qsv" => push(args, &["-global_quality", "23"]),
        "hevc_qsv" => push(args, &["-global_quality", "26"]),
        "av1_qsv" => push(args, &["-global_quality", "30"]),
        "h264_amf" => push(
            args,
            &["-quality", "quality", "-rc", "cqp", "-qp_i", "22", "-qp_p", "24"],
        ),
        "hevc_amf" => push(
            args,
            &["-quality", "quality", "-rc", "cqp", "-qp_i", "25", "-qp_p", "27"],
        ),
        "av1_amf" => push(
            args,
            &["-quality", "quality", "-rc", "cqp", "-qp_i", "28", "-qp_p", "30"],
        ),
        _ => push(args, &["-crf", "23"]),
    }
}

fn push_audio_codec(args: &mut Vec<OsString>, spec: &ExportSpec, container: Container) {
    // Gif never gets here (it has no audio stream); it shares the aac arm only
    // because the match is exhaustive, which is the point: a new container has
    // to choose its audio codec rather than inherit one.
    let (codec, auto_kbps) = match container {
        Container::Webm => ("libopus", 160u64),
        Container::Avi => ("libmp3lame", 192u64),
        Container::Mp4 | Container::Mov | Container::Gif => ("aac", 192u64),
    };
    push(args, &["-c:a", codec]);
    match spec.preset.audio_bitrate {
        BitratePreset::Kbps(k) => push(args, &["-b:a", &format!("{k}k")]),
        BitratePreset::Auto(_) => push(args, &["-b:a", &format!("{auto_kbps}k")]),
    }
}

/// The muxer is always named (`-f`), never inferred from the extension: ffmpeg
/// writes to `<out>.part`, which says nothing. Exhaustive on purpose, so there
/// is no default muxer for an unknown format to land in (see `Container`).
fn push_container(args: &mut Vec<OsString>, container: Container) {
    match container {
        Container::Mp4 => push(args, &["-movflags", "+faststart", "-f", "mp4"]),
        Container::Mov => push(args, &["-movflags", "+faststart", "-f", "mov"]),
        Container::Webm => push(args, &["-f", "webm"]),
        Container::Avi => push(args, &["-f", "avi"]),
        Container::Gif => push(args, &["-f", "gif"]),
    }
}

/* ================================================================== */
/* Tests                                                               */
/* ================================================================== */

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::model::*;
    use crate::hw::EncoderReport;
    use crate::project::schema::*;

    fn enc() -> EncoderReport {
        EncoderReport {
            h264: "h264_nvenc".into(),
            hevc: "hevc_nvenc".into(),
            av1: "av1_nvenc".into(),
            detail: vec![],
        }
    }

    fn media(id: &str, path: &str, w: u32, h: u32, has_audio: bool) -> MediaRef {
        MediaRef {
            id: id.into(),
            path: path.into(),
            size: 1,
            mtime_ms: 1,
            kind: "video".into(),
            duration: 100.0,
            fps: Some(Rational { num: 30, den: 1 }),
            width: Some(w),
            height: Some(h),
            container: Some("mp4".into()),
            vcodec: Some("h264".into()),
            acodec: Some("aac".into()),
            pix_fmt: Some("yuv420p".into()),
            bit_depth: Some(8),
            has_audio,
            audio_rate: Some(48000),
            audio_channels: Some(2),
            generator: None,
            no_autorotate: None,
            drop_inband_headers: None,
        }
    }

    /// Generated media with EXPLICIT intrinsic dims. They are a parameter, not a
    /// constant, because issue #1 was a canvas-vs-media size confusion: a fixture
    /// whose dims happen to equal the canvas turns every generator test into a
    /// no-op. Callers must pass dims that differ from the timeline on both axes.
    fn gen_media(id: &str, generator: Generator, w: u32, h: u32) -> MediaRef {
        MediaRef {
            id: id.into(),
            path: "gen".into(),
            size: 0,
            mtime_ms: 0,
            kind: "image".into(),
            duration: 0.0,
            fps: None,
            width: Some(w),
            height: Some(h),
            container: None,
            vcodec: None,
            acodec: None,
            pix_fmt: None,
            bit_depth: None,
            has_audio: false,
            audio_rate: None,
            audio_channels: None,
            generator: Some(generator),
            no_autorotate: None,
            drop_inband_headers: None,
        }
    }

    fn default_audio() -> ClipAudio {
        ClipAudio {
            volume: 1.0,
            muted: false,
            fade_in_sec: 0.0,
            fade_out_sec: 0.0,
            gain_offset_db: 0.0,
            detached: false,
        }
    }

    fn clip(id: &str, media_id: &str, start: f64, src_in: f64, src_out: f64) -> Clip {
        Clip {
            id: id.into(),
            media_id: media_id.into(),
            timeline_start: start,
            src_in,
            src_out,
            speed: 1.0,
            transform: None,
            audio: default_audio(),
            keyframes: None,
            adjust: None,
        }
    }

    fn timeline(w: u32, h: u32, fps: Rational, tracks: Vec<Track>) -> Timeline {
        Timeline { fps, width: w, height: h, tracks, markers: vec![] }
    }

    fn vtrack_id(id: &str, clips: Vec<Clip>) -> Track {
        Track {
            id: id.into(),
            kind: "video".into(),
            name: "Video".into(),
            muted: false,
            clips,
            hidden: None,
        }
    }

    fn vtrack(clips: Vec<Clip>) -> Track {
        vtrack_id("vt", clips)
    }

    fn preset(format: &str, vcodec: &str) -> ExportPreset {
        ExportPreset {
            format: format.into(),
            vcodec: vcodec.into(),
            resolution: ResolutionPreset::Named("original".into()),
            fps: FpsPreset::Original("original".into()),
            video_bitrate: BitratePreset::Auto(AutoTag::Auto),
            audio_bitrate: BitratePreset::Auto(AutoTag::Auto),
            use_hardware: false,
        }
    }

    fn spec(media: Vec<MediaRef>, tl: Timeline, preset: ExportPreset, out: &str) -> ExportSpec {
        ExportSpec { kind: None, replace_original: false, media, timeline: tl, preset, out_path: out.into() }
    }

    fn argstr(b: &BuiltExport) -> Vec<String> {
        b.args.iter().map(|a| a.to_string_lossy().into_owned()).collect()
    }

    #[test]
    fn single_full_clip_1080p30_h264_software() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, true);
        let c = clip("c1", "m1", 0.0, 0.0, 5.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\out.mp4"), &enc()).unwrap();

        assert!((b.duration_sec - 5.0).abs() < 1e-6);
        assert!(b.filter_complex.contains("concat=n=1:v=1:a=0"), "{}", b.filter_complex);
        assert!(b.filter_complex.contains("scale=1920:1080"));
        assert!(b.filter_complex.contains("overlay=0:0:shortest=1"), "{}", b.filter_complex);
        assert!(b.filter_complex.contains("[vout]"), "{}", b.filter_complex);
        let a = argstr(&b);
        assert!(a.windows(2).any(|w| w[0] == "-c:v" && w[1] == "libx264"));
        assert!(a.windows(2).any(|w| w[0] == "-crf" && w[1] == "20"));
        assert!(a.windows(2).any(|w| w[0] == "-pix_fmt" && w[1] == "yuv420p"));
        assert!(a.windows(2).any(|w| w[0] == "-f" && w[1] == "mp4"));
        assert_eq!(a.last().unwrap(), r"C:\out.mp4");
        assert!(a.contains(&r"C:\v.mp4".to_string()));
    }

    #[test]
    fn two_clips_with_gap_makes_black_segment_concat_n3() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let c1 = clip("c1", "m1", 0.0, 0.0, 2.0);
        let c2 = clip("c2", "m1", 3.0, 0.0, 2.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c1, c2])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        // The 1 s gap is 30 frames, and a 30-frame base is written half a
        // frame short of 1 s so `color` emits exactly 30 (see `frames_duration`).
        assert!(b.filter_complex.contains("color=black:s=1920x1080:r=30:d=0.983333"), "{}", b.filter_complex);
        assert!(b.filter_complex.contains("concat=n=3:v=1:a=0"), "{}", b.filter_complex);
    }

    /// The `d=` of every black base on the bottom track, in graph order.
    fn base_durations(fc: &str) -> Vec<f64> {
        fc.split("color=black:s=")
            .skip(1)
            .map(|rest| {
                let d = rest.split(":d=").nth(1).unwrap();
                d[..d.find('[').unwrap()].parse::<f64>().unwrap()
            })
            .collect()
    }

    /// Bottom-track segments are whole frames placed by their ABSOLUTE
    /// boundaries. Three back-to-back clips whose lengths are not frame
    /// multiples (1.01 s, 0.77 s, 1.234 s at 30 fps) behind a 0.4 s gap and
    /// ahead of a tail gap to a 4 s timeline: each segment must emit
    /// `round(end*30) - round(start*30)` frames — 12, 30, 23, 37, 18 — summing
    /// to `round(4*30) = 120`. The old per-segment `d=<exact length>` rounded
    /// every segment up (12, 31, 24, 38, 18 = 123 frames, the last clip
    /// starting 67 ms late), which is what this pins.
    #[test]
    fn bottom_segments_are_whole_frames_on_absolute_boundaries() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let solid = gen_media("s", Generator::Solid { color: "#336699".into() }, 300, 200);
        let c1 = clip("c1", "m1", 0.4, 2.0, 3.01);
        let c2 = clip("c2", "s", 1.41, 0.0, 0.77);
        let c3 = clip("c3", "m1", 2.18, 0.0, 1.234);
        // A video track above, whose clip sets the timeline's 4 s length.
        let top = vtrack_id("top", vec![clip("t", "s", 3.5, 0.0, 0.5)]);
        let tl = timeline(1280, 720, Rational { num: 30, den: 1 },
                          vec![top, vtrack_id("bot", vec![c1, c2, c3])]);
        let b = build(&spec(vec![m, solid], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let frames: Vec<u64> = base_durations(&b.filter_complex)
            .iter()
            .map(|d| (d * 30.0).ceil() as u64)
            .collect();
        assert_eq!(frames, [12, 30, 23, 37, 18], "{}", b.filter_complex);
        assert_eq!(frames.iter().sum::<u64>(), 120);
    }

    /// The same rule on an NTSC rate, computed from the exact 30000/1001 the
    /// graph runs at: a 10 s clip starting at 100.0 s spans frames 2997..3297
    /// (300 frames), and the 100 s gap before it 2997 frames.
    #[test]
    fn segment_frames_come_from_the_exact_ntsc_rational() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let c = clip("c1", "m1", 100.0, 0.0, 10.0);
        let tl = timeline(1920, 1080, Rational { num: 30000, den: 1001 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let frames: Vec<u64> = base_durations(&b.filter_complex)
            .iter()
            .map(|d| (d * 30000.0 / 1001.0).ceil() as u64)
            .collect();
        assert_eq!(frames, [2997, 300], "{}", b.filter_complex);
    }

    /// A clip that rounds to no frame at all on the grid owns no frame of
    /// the output, so ffmpeg is not even asked to open it.
    #[test]
    fn a_clip_shorter_than_half_a_frame_is_not_opened() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let tiny = media("m2", r"C:\tiny.mp4", 1920, 1080, false);
        let c1 = clip("c1", "m1", 0.0, 0.0, 1.0);
        let c2 = clip("c2", "m2", 1.0, 0.0, 0.01);
        let c3 = clip("c3", "m1", 1.01, 0.0, 1.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c1, c2, c3])]);
        let b = build(&spec(vec![m, tiny], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        assert!(!argstr(&b).contains(&r"C:\tiny.mp4".to_string()), "{:?}", argstr(&b));
        assert!(b.filter_complex.contains("concat=n=2:v=1:a=0"), "{}", b.filter_complex);
    }

    /// Every segment holds its clip's last frame to the end of the slot
    /// (`tpad` before the `shortest=1` overlay), so neither a video stream
    /// shorter than its clip nor a still or generator that ends up to half a
    /// frame short of its whole-frame slot can end the segment early. The pad
    /// is the segment's own length (2.5 s is 75 frames here). The real-ffmpeg
    /// halves are `e2e_a_video_stream_shorter_than_its_clip_keeps_later_clips_on_time`
    /// and `real_ffmpeg_places_every_clip_on_its_absolute_frame`.
    #[test]
    fn every_bottom_segment_is_padded_to_its_slot() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let mut still = media("m2", r"C:\p.png", 640, 480, false);
        still.kind = "image".into();
        still.container = Some("png_pipe".into());
        let solid = gen_media("m3", Generator::Solid { color: "#123456".into() }, 300, 200);
        let c1 = clip("c1", "m1", 0.0, 1.0, 3.5);
        let c2 = clip("c2", "m2", 2.5, 0.0, 2.0);
        let c3 = clip("c3", "m3", 4.5, 0.0, 1.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c1, c2, c3])]);
        let b = build(&spec(vec![m, still, solid], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        assert_eq!(fc.matches("tpad=").count(), 3, "every clip is padded: {fc}");
        for pad in ["2.500000", "2.000000", "1.000000"] {
            let i = fc
                .find(&format!("tpad=stop_mode=clone:stop_duration={pad}[p"))
                .unwrap_or_else(|| panic!("no {pad} pad: {fc}"));
            let label_end = fc[i..].find("];").unwrap() + i + 1;
            let label = &fc[fc[..label_end].rfind('[').unwrap()..label_end];
            let at = fc
                .find(&format!("{label}overlay="))
                .unwrap_or_else(|| panic!("the padded chain {label} must feed an overlay: {fc}"));
            let stage = &fc[at..at + fc[at..].find(';').unwrap()];
            assert!(stage.ends_with(&format!("shortest=1{}", &label.replace("[p", "[s"))), "{stage}");
        }
    }

    fn cropped(crop: (f64, f64, f64, f64), media_wh: (u32, u32)) -> Placement {
        let m = media("m1", r"C:\v.mp4", media_wh.0, media_wh.1, false);
        let mut c = clip("c1", "m1", 0.0, 0.0, 1.0);
        c.transform = Some(ClipTransform {
            crop: Some(ClipCrop { x: crop.0, y: crop.1, w: crop.2, h: crop.3 }),
            rotate: 0, flip_h: false, flip_v: false,
            scale: 1.0, x: 0.0, y: 0.0, opacity: 1.0,
        });
        placement(&c, &m, (1280, 720), (1280, 720))
    }

    /// A 1 px side rounds to 0 on a 4:2:0 source's chroma grid and ffmpeg
    /// aborts the export. The floor is the preview's CROP_MIN (8), and never
    /// more than the media itself has.
    #[test]
    fn a_crop_side_under_the_preview_floor_exports_at_the_floor() {
        // (w, h, x, y) as `crop=` receives them; media 1920x1080, x != y.
        assert_eq!(cropped((100.0, 60.0, 1.0, 1.0), (1920, 1080)).crop, Some((8, 8, 100, 60)));
        assert_eq!(cropped((100.0, 60.0, 1.0, 500.0), (1920, 1080)).crop, Some((8, 500, 100, 60)));
        assert_eq!(cropped((100.0, 60.0, 700.0, 1.0), (1920, 1080)).crop, Some((700, 8, 100, 60)));
        // A 5x3 media cannot hold an 8 px side: the floor stops at its size,
        // which is the whole frame, so no crop is emitted at all.
        let tiny = cropped((2.0, 1.0, 1.0, 1.0), (5, 3));
        assert_eq!(tiny.crop, None);
        assert_eq!((tiny.post_crop_w, tiny.post_crop_h), (5, 3));

        // And the string ffmpeg is handed.
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let mut c = clip("c1", "m1", 0.0, 0.0, 1.0);
        c.transform = Some(ClipTransform {
            crop: Some(ClipCrop { x: 100.0, y: 60.0, w: 1.0, h: 400.0 }),
            rotate: 0, flip_h: false, flip_v: false,
            scale: 1.0, x: 0.0, y: 0.0, opacity: 1.0,
        });
        let tl = timeline(1280, 720, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        assert!(b.filter_complex.contains(",crop=8:400:100:60"), "{}", b.filter_complex);
        assert!(!b.filter_complex.contains("crop=1:"), "{}", b.filter_complex);
    }

    /// A crop that starts past the media's edge — a legacy project whose
    /// portrait repair swapped 1920x1080 to 1080x1920 under a crop at x=1200,
    /// or a crafted file — is clamped INTO the frame, like its size already
    /// was, instead of reaching ffmpeg as an out-of-range origin.
    #[test]
    fn a_crop_hanging_off_the_media_is_clamped_inside_it() {
        let (w, h) = (1080, 1920);
        let fits = |c: Option<(i64, i64, i64, i64)>| {
            let (cw, ch, cx, cy) = c.expect("still a crop");
            assert!(cx >= 0 && cy >= 0 && cx + cw <= w && cy + ch <= h, "{c:?} leaves {w}x{h}");
            assert!(cw >= 8 && ch >= 8, "{c:?} under the floor");
        };
        let off_right = cropped((1200.0, 100.0, 500.0, 800.0), (w as u32, h as u32)).crop;
        assert_eq!(off_right, Some((8, 800, 1072, 100)));
        fits(off_right);
        let off_bottom = cropped((100.0, 2000.0, 300.0, 400.0), (w as u32, h as u32)).crop;
        assert_eq!(off_bottom, Some((300, 8, 100, 1912)));
        fits(off_bottom);
        // A negative (or unreadable) origin is the frame's own corner.
        assert_eq!(cropped((-50.0, -20.0, 300.0, 400.0), (w as u32, h as u32)).crop, Some((300, 400, 0, 0)));
        assert_eq!(cropped((f64::NAN, 30.0, 300.0, 400.0), (w as u32, h as u32)).crop, Some((300, 400, 0, 30)));
        // An in-frame origin with an overhanging size keeps its origin and
        // shrinks, exactly as the preview draws it (`min(w, src - x)`).
        assert_eq!(cropped((100.0, 0.0, 1080.0, 1920.0), (w as u32, h as u32)).crop, Some((980, 1920, 100, 0)));
    }

    /// EVERY DIMENSION HERE IS DELIBERATELY UNEQUAL TO EVERY OTHER.
    ///
    /// This test used to run a 50x50 crop on a 100x100 canvas exported at
    /// Original. That makes `dw == dh == 100`, so `scale=dw:dh` and
    /// `scale=dh:dw` are the same string and `ox == oy` centres both a frame and
    /// its transpose — the whole rotation-axis question is invisible by
    /// construction. It passed for the entire life of the bug where `transpose`
    /// ran before `scale=dw:dh` and exported every rotated non-square clip at a
    /// swapped aspect, off centre.
    ///
    /// So: crop w != crop h, media w != media h, canvas w != canvas h, export !=
    /// canvas, and crop x != crop y. If any pair here is ever equalised for
    /// convenience, this test stops testing rotation.
    #[test]
    fn speed_crop_rotate_flip_opacity_chain() {
        let m = media("m1", r"C:\v.mp4", 1200, 800, false);
        let mut c = clip("c1", "m1", 0.0, 0.0, 4.0);
        c.speed = 2.0;
        c.transform = Some(ClipTransform {
            crop: Some(ClipCrop { x: 60.0, y: 40.0, w: 900.0, h: 500.0 }),
            rotate: 90,
            flip_h: true,
            flip_v: false,
            scale: 1.0,
            x: 0.0,
            y: 0.0,
            opacity: 0.5,
        });
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(
            &spec(vec![m], tl, preset_at("mp4", "h264", "720p"), r"C:\o.mp4"),
            &enc(),
        )
        .unwrap();
        let fc = &b.filter_complex;
        assert!(fc.contains("setpts=(PTS-STARTPTS)/2.000000"), "{fc}");
        assert!(fc.contains("crop=900:500:60:40"), "{fc}");
        assert!(fc.contains("transpose=1"), "{fc}");
        assert!(fc.contains("hflip"), "{fc}");
        assert!(!fc.contains("vflip"), "{fc}");
        // Flip must be applied BEFORE transpose so source->screen = R*F, matching
        // the preview. Order-reversal (flip after rotate) mirrors the export.
        let hflip_at = fc.find("hflip").expect("hflip present");
        let transpose_at = fc.find("transpose=1").expect("transpose present");
        assert!(hflip_at < transpose_at, "hflip must precede transpose: {fc}");
        assert!(
            fc.contains("crop=900:500:60:40,hflip,transpose=1"),
            "chain must be crop,hflip,transpose: {fc}"
        );
        // rotated fit: fitW=cropH=500, fitH=cropW=900 -> fit = min(1280/500,
        // 720/900) = 0.8. The preview's crop BOX is 900*0.8 x 500*0.8 = 720x400;
        // rotating it gives the 400x720 the frame must end up as. `scale=` runs
        // after the transpose, so it is handed the swapped pair.
        assert!(fc.contains(",scale=400:720,"), "scale must use post-transpose axes: {fc}");
        assert!(!fc.contains(",scale=720:400,"), "pre-rotation axes reached scale=: {fc}");
        // and the transposed frame is centred against ITS extent:
        // x = (1280-400)/2 = 440, y = (720-720)/2 = 0.
        assert!(fc.contains("overlay=440:0:shortest=1"), "{fc}");
        assert!(fc.contains("colorchannelmixer=aa=0.5000"), "{fc}");
    }

    /// `preset` with a named resolution instead of "original".
    fn preset_at(format: &str, vcodec: &str, resolution: &str) -> ExportPreset {
        let mut p = preset(format, vcodec);
        p.resolution = ResolutionPreset::Named(resolution.into());
        p
    }

    /// The `ox:oy` and `dw:dh` ffmpeg is handed for a single-clip export.
    fn overlay_and_scale(b: &BuiltExport) -> (String, String) {
        let fc = &b.filter_complex;
        let grab = |head: &str, tail: &str| {
            let i = fc.find(head).unwrap_or_else(|| panic!("no {head} in {fc}")) + head.len();
            let j = fc[i..].find(tail).unwrap_or_else(|| panic!("no {tail} after {head}")) + i;
            fc[i..j].to_string()
        };
        (grab("overlay=", ":shortest=1"), grab(",scale=", ","))
    }

    #[test]
    fn an_off_centre_clip_keeps_its_place_at_every_export_resolution() {
        // The units bug: t.x/t.y are PROJECT-CANVAS px, `overlay=` is OUTPUT px.
        // The media already scaled correctly (fit is measured against the output
        // box) so only off-centre clips moved — 102 px at 720p, 307 px at 2160p
        // for this x — and a centred clip was right everywhere, which is how it
        // shipped. Expected values come from the shared parity table's
        // export-720p / export-2160p rows.
        let build_at = |resolution: &str| {
            let m = media("m1", r"C:\v.mp4", 854, 482, false);
            let mut c = clip("c1", "m1", 0.0, 0.0, 2.0);
            c.transform = Some(ClipTransform {
                crop: None, rotate: 0, flip_h: false, flip_v: false,
                scale: 1.13, x: 307.0, y: -151.0, opacity: 1.0,
            });
            let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
            build(
                &spec(vec![m], tl, preset_at("mp4", "h264", resolution), r"C:\o.mp4"),
                &enc(),
            )
            .unwrap()
        };

        // 1920x1080 canvas at Original: the preview's own numbers.
        let (xy, sz) = overlay_and_scale(&build_at("original"));
        assert_eq!((xy.as_str(), sz.as_str()), ("186:-221", "2162:1220"));

        // 1280x720: everything shrinks by 2/3, offsets included. Adding the raw
        // 307/-151 would have emitted 226:-198.
        let (xy, sz) = overlay_and_scale(&build_at("720p"));
        assert_eq!((xy.as_str(), sz.as_str()), ("124:-148", "1442:814"));

        // 3840x2160: everything doubles. The raw offsets would have given 65:-291.
        let (xy, sz) = overlay_and_scale(&build_at("2160p"));
        assert_eq!((xy.as_str(), sz.as_str()), ("372:-442", "4324:2440"));
    }

    #[test]
    fn a_centred_clip_is_the_one_case_the_resolution_cannot_break() {
        // The control that explains the silence: with x = y = 0 the offsets
        // contribute nothing, so the centring term alone is right at every
        // resolution. A test written with a centred fixture proves nothing
        // about the conversion.
        let build_at = |resolution: &str| {
            let m = media("m1", r"C:\v.mp4", 854, 482, false);
            let c = clip("c1", "m1", 0.0, 0.0, 2.0);
            let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
            build(
                &spec(vec![m], tl, preset_at("mp4", "h264", resolution), r"C:\o.mp4"),
                &enc(),
            )
            .unwrap()
        };
        let num = |s: &str| s.parse::<i64>().unwrap_or_else(|_| panic!("not a number: {s}"));
        for (r, out_w, out_h) in [("original", 1920, 1080), ("720p", 1280, 720), ("2160p", 3840, 2160)] {
            let (xy, sz) = overlay_and_scale(&build_at(r));
            let (ox, oy) = xy.split_once(':').expect("ox:oy");
            let (dw, dh) = sz.split_once(':').expect("dw:dh");
            // The display box sits dead centre on both axes — within the one
            // pixel the even-rounding of the extent can cost.
            assert!((2 * num(ox) + num(dw) - out_w).abs() <= 1, "{r}: {xy} / {sz}");
            assert!((2 * num(oy) + num(dh) - out_h).abs() <= 1, "{r}: {xy} / {sz}");
        }
    }

    /// A portrait (phone) canvas at a named preset: the preset is the frame's
    /// WIDTH. A 1080x1350 project at "720p" is written 720x900 — it was 576x720
    /// while the preset meant the height everywhere — and a landscape clip on
    /// it fits the 720 px width and is centred in the 900 px height.
    #[test]
    fn a_portrait_canvas_exports_the_named_preset_as_its_width() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let c = clip("c1", "m1", 0.0, 0.0, 2.0);
        let tl = timeline(1080, 1350, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(
            &spec(vec![m], tl, preset_at("mp4", "h264", "720p"), r"C:\o.mp4"),
            &enc(),
        )
        .unwrap();
        let fc = &b.filter_complex;
        assert!(fc.contains("color=black:s=720x900:"), "{fc}");
        assert!(!fc.contains("s=576x720"), "{fc}");
        let num = |s: &str| s.parse::<i64>().unwrap_or_else(|_| panic!("not a number: {s}"));
        let (xy, sz) = overlay_and_scale(&b);
        let (ox, oy) = xy.split_once(':').expect("ox:oy");
        let (dw, dh) = sz.split_once(':').expect("dw:dh");
        assert_eq!((num(ox), num(dw)), (0, 720), "{xy} / {sz}");
        assert!((2 * num(oy) + num(dh) - 900).abs() <= 1, "{xy} / {sz}");
    }

    #[test]
    fn a_keyframed_offset_is_converted_to_output_px_as_well() {
        // Any x/y/scale keyframe switches the overlay to the centred-expression
        // form, which builds its own offset term out of the RAW keyframe values.
        // Those are authored in canvas px exactly like the static transform, so
        // they need the identical conversion — fixing only `placement` would
        // leave every animated clip mis-placed.
        let build_at = |resolution: &str| {
            let m = media("m1", r"C:\v.mp4", 854, 482, false);
            let mut c = clip("c1", "m1", 0.0, 0.0, 4.0);
            c.keyframes = Some(ClipKeyframes {
                x: Some(vec![
                    Keyframe { t: 0.0, v: -200.0 },
                    Keyframe { t: 4.0, v: 200.0 },
                ]),
                y: Some(vec![Keyframe { t: 0.0, v: 50.0 }]),
                scale: None,
                opacity: None,
            });
            let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
            build(
                &spec(vec![m], tl, preset_at("mp4", "h264", resolution), r"C:\o.mp4"),
                &enc(),
            )
            .unwrap()
            .filter_complex
        };

        // Original: the authored values, unconverted.
        let fc = build_at("original");
        assert!(
            fc.contains("overlay='(main_w-overlay_w)/2+-200.0000+(400.0000)*clip((t-0.0000)/4.0000,0,1)':'(main_h-overlay_h)/2+50.0000'"),
            "{fc}"
        );
        // 2160p doubles the canvas, so every breakpoint doubles with it. The
        // ramp is scaled through its VALUES, not by wrapping the expression in
        // a multiply, so the per-frame cost is unchanged.
        let fc = build_at("2160p");
        assert!(
            fc.contains("overlay='(main_w-overlay_w)/2+-400.0000+(800.0000)*clip((t-0.0000)/4.0000,0,1)':'(main_h-overlay_h)/2+100.0000'"),
            "{fc}"
        );
    }

    /* ------------------------------------------------------------------ */
    /* Rotation: what the CHAIN produces, not what `placement` computes     */
    /* ------------------------------------------------------------------ */
    //
    // `placement`'s dw/dh/ox/oy were never wrong — the shared parity table pins
    // them from both implementations and always passed. The export was still
    // broken, because the GRAPH consumed them on the far side of a `transpose`
    // that had already swapped the frame's axes. Nothing in the suite looked at
    // that seam: the parity test stops at the four integers, and the one
    // rotation chain test used a square box so the swap was a no-op.
    //
    // Everything below therefore asserts the emitted `scale=`/`overlay=` (and,
    // at the end, real encoded pixels) rather than `Placement` fields.

    /// The `scale=W:H` applied to the frame that reaches `overlay`: the one
    /// immediately before `setsar=1`. Not the same as the first `,scale=` in the
    /// graph — an opacity-keyframed clip has an earlier `scale=` sizing its alpha
    /// mask, and `overlay_and_scale` would return that one.
    fn display_scale(fc: &str) -> String {
        let end = fc.find(",setsar=1").unwrap_or_else(|| panic!("no setsar=1 in {fc}"));
        let head = fc[..end]
            .rfind(",scale=")
            .unwrap_or_else(|| panic!("no display scale in {fc}"))
            + ",scale=".len();
        fc[head..end].to_string()
    }

    /// The `overlay=X:Y` position, for either the concat (`:shortest=1`) or the
    /// overlay-stage (`:enable=`) form.
    fn display_overlay(fc: &str) -> String {
        let i = fc.find("overlay=").unwrap_or_else(|| panic!("no overlay in {fc}")) + "overlay=".len();
        let rest = &fc[i..];
        let j = rest
            .find(":shortest=1")
            .or_else(|| rest.find(":enable="))
            .unwrap_or_else(|| panic!("no overlay tail in {fc}"));
        rest[..j].to_string()
    }

    /// Independent statement of the geometry the preview draws, written from
    /// `transforms.ts`'s MODEL rather than from `placement`'s code: size the crop
    /// box to cropW*k x cropH*k, then TURN it, then centre what that leaves.
    /// Returns (scale_w, scale_h, overlay_x, overlay_y) as the graph must emit
    /// them — i.e. already in post-transpose axes.
    fn expected_chain_geometry(
        src: (f64, f64),
        crop: (f64, f64),
        rotate: u32,
        scale: f64,
        xy: (f64, f64),
        canvas: (u32, u32),
        out: (u32, u32),
    ) -> (i64, i64, i64, i64) {
        let _ = src;
        let (out_w, out_h) = (out.0 as f64, out.1 as f64);
        let rotated = rotate == 90 || rotate == 270;
        let (fit_w, fit_h) = if rotated { (crop.1, crop.0) } else { (crop.0, crop.1) };
        let fit = (out_w / fit_w).min(out_h / fit_h);
        let k = fit * scale;
        // the preview's crop BOX, un-rotated
        let box_w = round_even(crop.0 * k);
        let box_h = round_even(crop.1 * k);
        // ...as it appears once `rot` has turned it
        let (disp_w, disp_h) = if rotated { (box_h, box_w) } else { (box_w, box_h) };
        let sx = out_w / canvas.0 as f64;
        let sy = out_h / canvas.1 as f64;
        let ox = ((out_w - disp_w as f64) / 2.0 + xy.0 * sx).round() as i64;
        let oy = ((out_h - disp_h as f64) / 2.0 + xy.1 * sy).round() as i64;
        (disp_w, disp_h, ox, oy)
    }

    #[test]
    fn the_chain_scales_and_centres_the_transposed_frame() {
        // Rotation x flips x crop x export resolution. Only the rows with a
        // non-square display box and a 90/270 angle can see the bug, but the
        // 0/180 and square rows have to keep passing — a "fix" that swapped
        // unconditionally, or that swapped for 180 too, breaks them.
        struct Row {
            name: &'static str,
            media: (u32, u32),
            crop: Option<(f64, f64, f64, f64)>, // x, y, w, h
            rotate: u32,
            flips: (bool, bool),
            scale: f64,
            xy: (f64, f64),
            canvas: (u32, u32),
            resolution: &'static str,
        }
        let rows = [
            Row { name: "90, non-square media, non-square canvas, Original",
                  media: (1278, 718), crop: None, rotate: 90, flips: (false, false),
                  scale: 1.0, xy: (0.0, 0.0), canvas: (802, 1442), resolution: "original" },
            Row { name: "270, non-square media, non-square canvas, Original",
                  media: (903, 1607), crop: None, rotate: 270, flips: (false, false),
                  scale: 1.0, xy: (0.0, 0.0), canvas: (1276, 718), resolution: "original" },
            Row { name: "180 must NOT swap",
                  media: (1278, 718), crop: None, rotate: 180, flips: (false, false),
                  scale: 1.0, xy: (0.0, 0.0), canvas: (802, 1442), resolution: "original" },
            Row { name: "0 must NOT swap",
                  media: (1278, 718), crop: None, rotate: 0, flips: (false, false),
                  scale: 1.0, xy: (0.0, 0.0), canvas: (802, 1442), resolution: "original" },
            Row { name: "90 + crop + both flips + off-centre, 720p from 1080p",
                  media: (1200, 800), crop: Some((60.0, 40.0, 900.0, 500.0)), rotate: 90,
                  flips: (true, true), scale: 1.0, xy: (140.0, -90.0),
                  canvas: (1920, 1080), resolution: "720p" },
            Row { name: "270 + crop + userScale, 2160p from 1080p",
                  media: (1200, 800), crop: Some((0.0, 0.0, 640.0, 360.0)), rotate: 270,
                  flips: (false, true), scale: 1.37, xy: (-88.0, 33.0),
                  canvas: (1920, 1080), resolution: "2160p" },
            Row { name: "90 on a SQUARE crop — the shape the old test used",
                  media: (100, 100), crop: Some((10.0, 10.0, 50.0, 50.0)), rotate: 90,
                  flips: (true, false), scale: 1.0, xy: (0.0, 0.0),
                  canvas: (100, 100), resolution: "original" },
        ];

        for r in rows {
            let m = media("m1", r"C:\v.mp4", r.media.0, r.media.1, false);
            let mut c = clip("c1", "m1", 0.0, 0.0, 2.0);
            c.transform = Some(ClipTransform {
                crop: r.crop.map(|(x, y, w, h)| ClipCrop { x, y, w, h }),
                rotate: r.rotate,
                flip_h: r.flips.0,
                flip_v: r.flips.1,
                scale: r.scale,
                x: r.xy.0,
                y: r.xy.1,
                opacity: 1.0,
            });
            let tl = timeline(r.canvas.0, r.canvas.1, Rational { num: 30, den: 1 },
                              vec![vtrack(vec![c])]);
            let out = preset_at("mp4", "h264", r.resolution)
                .output_dims(r.canvas.0, r.canvas.1);
            let b = build(
                &spec(vec![m], tl, preset_at("mp4", "h264", r.resolution), r"C:\o.mp4"),
                &enc(),
            )
            .unwrap();

            let crop = r.crop.map_or((r.media.0 as f64, r.media.1 as f64), |c| (c.2, c.3));
            let (dw, dh, ox, oy) = expected_chain_geometry(
                (r.media.0 as f64, r.media.1 as f64), crop, r.rotate, r.scale, r.xy,
                r.canvas, out,
            );
            let fc = &b.filter_complex;
            assert_eq!(display_scale(fc), format!("{dw}:{dh}"), "{}: scale", r.name);
            assert_eq!(display_overlay(fc), format!("{ox}:{oy}"), "{}: overlay", r.name);
        }
    }

    #[test]
    fn the_rotated_display_box_stays_inside_the_output_frame() {
        // The property the swap exists to preserve, stated without reference to
        // either implementation: `fit` is measured against the ROTATED extent, so
        // the frame the graph builds must fit the output box on both axes. The
        // shipped chain emitted a frame 1428 px wide into an 802 px canvas.
        for (mw, mh, rot, cw, ch) in [
            (1278u32, 718u32, 90u32, 802u32, 1442u32),
            (1278, 718, 270, 802, 1442),
            (903, 1607, 90, 1276, 718),
            (1200, 800, 90, 1920, 1080),
            (800, 1200, 270, 1920, 1080),
        ] {
            for res in ["original", "720p", "2160p"] {
                let m = media("m1", r"C:\v.mp4", mw, mh, false);
                let mut c = clip("c1", "m1", 0.0, 0.0, 2.0);
                c.transform = Some(ClipTransform {
                    crop: None, rotate: rot, flip_h: false, flip_v: false,
                    scale: 1.0, x: 0.0, y: 0.0, opacity: 1.0,
                });
                let tl = timeline(cw, ch, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
                let (ow, oh) = preset_at("mp4", "h264", res).output_dims(cw, ch);
                let b = build(
                    &spec(vec![m], tl, preset_at("mp4", "h264", res), r"C:\o.mp4"),
                    &enc(),
                )
                .unwrap();
                let sz = display_scale(&b.filter_complex);
                let (w, h) = sz.split_once(':').expect("W:H");
                let (w, h) = (w.parse::<i64>().unwrap(), h.parse::<i64>().unwrap());
                let tag = format!("{mw}x{mh} rot{rot} canvas {cw}x{ch} @{res}");
                // <= 1 slack: round_even can only ever round the extent DOWN to
                // the even below, never up past the box.
                assert!(w <= ow as i64 + 1, "{tag}: frame {w} wide in a {ow} box");
                assert!(h <= oh as i64 + 1, "{tag}: frame {h} tall in a {oh} box");
                // and it must actually TOUCH one of the two bounds, or the fit
                // was computed against the un-rotated axes and came out small.
                assert!(
                    (w - ow as i64).abs() <= 2 || (h - oh as i64).abs() <= 2,
                    "{tag}: frame {w}x{h} touches neither bound of {ow}x{oh}"
                );
            }
        }
    }

    #[test]
    fn an_animated_scale_ramps_the_transposed_axes_too() {
        // The keyframed `scale=` branches are the two the static-only fix would
        // have missed. A single keyframe emits fixed dims; a ramp emits
        // expressions — both are built from `fit_w`/`fit_h`, which describe the
        // UN-rotated box, and both land downstream of the transpose.
        let build_with = |kfs: Vec<Keyframe>| {
            let m = media("m1", r"C:\v.mp4", 1200, 800, false);
            let mut c = clip("c1", "m1", 0.0, 0.0, 4.0);
            c.transform = Some(ClipTransform {
                crop: Some(ClipCrop { x: 0.0, y: 0.0, w: 900.0, h: 500.0 }),
                rotate: 90, flip_h: false, flip_v: false,
                scale: 1.0, x: 0.0, y: 0.0, opacity: 1.0,
            });
            c.keyframes = Some(ClipKeyframes { x: None, y: None, scale: Some(kfs), opacity: None });
            let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
            build(
                &spec(vec![m], tl, preset_at("mp4", "h264", "720p"), r"C:\o.mp4"),
                &enc(),
            )
            .unwrap()
            .filter_complex
        };

        // fit = min(1280/500, 720/900) = 0.8 -> fitW = 900*0.8 = 720,
        // fitH = 500*0.8 = 400. At v=0.5 the box is 360x200, so the TRANSPOSED
        // frame is 200x360.
        let fc = build_with(vec![Keyframe { t: 0.0, v: 0.5 }]);
        assert_eq!(display_scale(&fc), "200:360", "single-kf scale: {fc}");

        // Ramped: the w= expression must carry fitH (400) and h= fitW (720).
        let fc = build_with(vec![
            Keyframe { t: 0.0, v: 0.5 },
            Keyframe { t: 4.0, v: 1.0 },
        ]);
        assert!(
            fc.contains(",scale=w='trunc(400.0000*(") && fc.contains(":h='trunc(720.0000*("),
            "ramped scale must swap fitW/fitH: {fc}"
        );
        assert!(fc.contains("eval=frame"), "{fc}");
        // The ramp must stay DOWNSTREAM of the transpose: `transpose` latches its
        // link dimensions at configure time, so a per-frame `scale` placed ahead
        // of it freezes the frame at its t=0 size for the whole export (measured
        // with the bundled ffmpeg — the box simply stops growing).
        let t_at = fc.find("transpose=1").expect("transpose present");
        let s_at = fc.find(",scale=w='trunc").expect("ramped scale present");
        assert!(t_at < s_at, "animated scale must follow the transpose: {fc}");
    }

    #[test]
    fn overlay_position_survives_the_transpose() {
        // `Placement::overlay_pos` shifts `ox`/`oy` onto the rotated extent by an
        // integer identity rather than recomputing them. Re-derive the position
        // FROM SCRATCH for every row of the shared parity table and demand the
        // same answer — this is what keeps the table's `ox`/`oy` assertions
        // load-bearing instead of decorative now that the graph no longer emits
        // those two numbers directly for rotated clips.
        let table: ParityTable =
            serde_json::from_str(PARITY_TABLE).expect("parity table must parse");
        let mut rotated_rows = 0;

        for case in &table.cases {
            let n = &case.name;
            let i = &case.input;
            let mut m = media("pm", r"C:\parity.mp4", 1, 1, false);
            m.width = i.media_w;
            m.height = i.media_h;
            let mut c = clip("pc", "pm", 0.0, 0.0, 1.0);
            c.transform = Some(ClipTransform {
                crop: i.crop.as_ref().map(|k| ClipCrop { x: k.x, y: k.y, w: k.w, h: k.h }),
                rotate: i.rotate, flip_h: i.flip_h, flip_v: i.flip_v,
                scale: i.scale, x: i.x, y: i.y, opacity: 1.0,
            });
            let p = placement(&c, &m, (i.canvas_w, i.canvas_h), (i.export_w, i.export_h));

            let (fw, fh) = p.transposed(p.dw, p.dh);
            let sx = i.export_w as f64 / i.canvas_w as f64;
            let sy = i.export_h as f64 / i.canvas_h as f64;
            let want = (
                ((i.export_w as f64 - fw as f64) / 2.0 + i.x * sx).round() as i64,
                ((i.export_h as f64 - fh as f64) / 2.0 + i.y * sy).round() as i64,
            );
            assert_eq!(p.overlay_pos(), want, "{n}: overlay position");

            if p.rotated() {
                rotated_rows += 1;
                // and it must genuinely DIFFER from the un-rotated centring
                // whenever the box is non-square, or the row cannot see the bug.
                if p.dw != p.dh {
                    assert_ne!(
                        p.overlay_pos(), (p.ox, p.oy),
                        "{n}: rotated non-square row must move off ox/oy"
                    );
                }
            } else {
                assert_eq!(p.overlay_pos(), (p.ox, p.oy), "{n}: unrotated must not move");
            }
        }
        assert!(rotated_rows >= 3, "only {rotated_rows} rotated rows in the table");
    }

    /* ------------------------------------------------------------------ */
    /* Rotation: REAL PIXELS from the bundled ffmpeg                        */
    /* ------------------------------------------------------------------ */
    //
    // Everything above still only reads the filtergraph STRING, and reading the
    // string is how this bug survived a rewrite of the very function that
    // computes its numbers: `,transpose=1,scale=1428:802` looks correct until
    // you notice `transpose` already swapped the frame. So these encode a frame
    // with the real sidecar and measure where the content landed.
    //
    // White clip on the export's black base, so `bbox` reads back exactly the
    // rectangle the clip occupies.

    /// A private fixture dir. The shared `taroting export e2e` dir is written by
    /// another suite in the same `cargo test` run, and racing on a half-written
    /// fixture there shows up as a spurious `moov atom not found`.
    fn geom_dir() -> std::path::PathBuf {
        let d = std::env::temp_dir().join("taroting rotate geometry");
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// A solid-white `w x h` H.264 fixture, created once and reused.
    ///
    /// Shared by several tests that run in parallel, and by other `cargo
    /// test` processes on the same machine. So: one creator at a time in this
    /// process (the lock), a part file named by process (no two writers ever
    /// share one), the final name appearing only by rename, and an existing
    /// file that does not probe (a run killed mid-write, before renames were
    /// used) regenerated instead of trusted forever.
    fn white_source(w: u32, h: u32) -> std::path::PathBuf {
        static CREATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _one_at_a_time = CREATE.lock().unwrap_or_else(|e| e.into_inner());
        // the space is deliberate: argv quoting is part of what is under test
        let p = geom_dir().join(format!("white {w}x{h}.mp4"));
        if p.exists() && crate::media::probe::probe_sync(&p.to_string_lossy()).is_err() {
            let _ = std::fs::remove_file(&p);
        }
        if !p.exists() {
            let tmp = geom_dir().join(format!("white {w}x{h}.{}.part.mp4", std::process::id()));
            let out = crate::jobs::ffmpeg::command("ffmpeg")
                .unwrap()
                .args([
                    "-y", "-hide_banner", "-f", "lavfi",
                    "-i", &format!("color=white:s={w}x{h}:r=30:d=1"),
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                ])
                .arg(&tmp)
                .output()
                .unwrap();
            assert!(out.status.success(), "fixture: {}", String::from_utf8_lossy(&out.stderr));
            // rename last so a concurrent reader never sees a partial file
            let _ = std::fs::rename(&tmp, &p);
        }
        p
    }

    /// Run a `BuiltExport` through the real sidecar. `finalize_args` lives in the
    /// parent module and also materialises drawtext textfiles; these cases have
    /// no text payloads and a graph far under the script-mode limit, so swapping
    /// the placeholder for the inline filter is the whole of it.
    fn encode_built(b: &BuiltExport, out: &std::path::Path) {
        let mut args = b.args.clone();
        let pos = args
            .iter()
            .position(|a| a == FILTER_PLACEHOLDER)
            .expect("filter placeholder");
        args[pos] = OsString::from(&b.filter_complex);
        let last = args.len() - 1;
        args[last] = OsString::from(out);
        assert!(b.text_payloads.is_empty(), "this helper does not materialise textfiles");
        let res = crate::jobs::ffmpeg::command("ffmpeg").unwrap().args(&args).output().unwrap();
        assert!(res.status.success(), "export failed: {}", String::from_utf8_lossy(&res.stderr));
    }

    /// Bounding box (x, y, w, h) of the non-black content in the first frame.
    ///
    /// `min_val=96` and not something near black: H.264 deblocking spills luma
    /// out of the white rectangle across the whole macroblock that contains its
    /// edge, so a threshold of 16 reads this fixture's box 10 px too tall and
    /// pinned to y=0. Anything from ~64 up to white (235) returns the same
    /// rectangle, and it is the same one a lossless PNG of the graph gives.
    fn content_bbox(path: &std::path::Path) -> (i64, i64, i64, i64) {
        let out = crate::jobs::ffmpeg::command("ffmpeg")
            .unwrap()
            .args(["-hide_banner", "-nostats", "-i"])
            .arg(path)
            .args(["-frames:v", "1", "-vf", "bbox=min_val=96", "-f", "null", "-"])
            .output()
            .unwrap();
        let err = String::from_utf8_lossy(&out.stderr);
        let line = err
            .lines()
            .find(|l| l.contains(" x1:") && l.contains(" y1:"))
            .unwrap_or_else(|| panic!("no bbox line in:\n{err}"));
        let field = |k: &str| -> i64 {
            let i = line.find(k).unwrap_or_else(|| panic!("no {k} in {line}")) + k.len();
            line[i..]
                .split_whitespace()
                .next()
                .and_then(|v| v.parse().ok())
                .unwrap_or_else(|| panic!("bad {k} in {line}"))
        };
        (field(" x1:"), field(" y1:"), field(" w:"), field(" h:"))
    }

    #[test]
    fn real_ffmpeg_lands_a_rotated_clip_where_the_preview_draws_it() {
        struct Case {
            name: &'static str,
            media: (u32, u32),
            crop: Option<(f64, f64, f64, f64)>,
            rotate: u32,
            opacity_ramp: bool,
            canvas: (u32, u32),
            resolution: &'static str,
            /// x, y, w, h of the content, as the preview positions it
            want: (i64, i64, i64, i64),
        }
        let cases = [
            // The shared parity table's own rotate-90 row. As shipped this
            // encoded an 802x802 square at y=320: the 1428x802 frame was 626 px
            // too wide for the canvas and got clipped to a square, then hung off
            // centre because ox/oy centred the un-rotated box.
            Case { name: "parity row rotate90-nonsquare-media-on-a-nonsquare-canvas",
                   media: (1278, 718), crop: None, rotate: 90, opacity_ramp: false,
                   canvas: (802, 1442), resolution: "original",
                   want: (0, 7, 802, 1428) },
            // The full intersection: rotate + crop + an opacity keyframe, at a
            // resolution that is not the canvas. Shipped as 720x400 at (280,160)
            // — aspect out by 3.24x, sides clipped, box off centre.
            Case { name: "rotate90 + crop 900x500 + opacity ramp, 720p from 1080p",
                   media: (1200, 800), crop: Some((0.0, 0.0, 900.0, 500.0)), rotate: 90,
                   opacity_ramp: true, canvas: (1920, 1080), resolution: "720p",
                   want: (440, 0, 400, 720) },
            // Controls. Same inputs, no rotation — these were already right and
            // must stay so, and they prove the harness can tell the two apart:
            // if the measurement were blind, case 2 and case 3 would agree.
            Case { name: "rotate0 control",
                   media: (1200, 800), crop: Some((0.0, 0.0, 900.0, 500.0)), rotate: 0,
                   opacity_ramp: true, canvas: (1920, 1080), resolution: "720p",
                   want: (0, 5, 1280, 710) },
            Case { name: "rotate180 control (must not swap)",
                   media: (1200, 800), crop: Some((0.0, 0.0, 900.0, 500.0)), rotate: 180,
                   opacity_ramp: true, canvas: (1920, 1080), resolution: "720p",
                   want: (0, 5, 1280, 710) },
        ];

        for (n, case) in cases.iter().enumerate() {
            let src = white_source(case.media.0, case.media.1);
            let mut m = media("m1", &src.to_string_lossy(), case.media.0, case.media.1, false);
            m.duration = 1.0;
            let mut c = clip("c1", "m1", 0.0, 0.0, 0.5);
            c.transform = Some(ClipTransform {
                crop: case.crop.map(|(x, y, w, h)| ClipCrop { x, y, w, h }),
                rotate: case.rotate,
                flip_h: false,
                flip_v: false,
                scale: 1.0,
                x: 0.0,
                y: 0.0,
                opacity: 1.0,
            });
            if case.opacity_ramp {
                // starts at 1.0, so the measured first frame is fully opaque
                // while the alphamerge block is still in the graph
                c.keyframes = Some(ClipKeyframes {
                    x: None, y: None, scale: None,
                    opacity: Some(vec![
                        Keyframe { t: 0.0, v: 1.0 },
                        Keyframe { t: 0.5, v: 0.2 },
                    ]),
                });
            }
            let tl = timeline(case.canvas.0, case.canvas.1, Rational { num: 30, den: 1 },
                              vec![vtrack(vec![c])]);
            let out = geom_dir().join(format!("rot geometry {n}.mp4"));
            let b = build(
                &spec(vec![m], tl, preset_at("mp4", "h264", case.resolution),
                      &out.to_string_lossy()),
                &enc(),
            )
            .unwrap();
            encode_built(&b, &out);

            let got = content_bbox(&out);
            let (wx, wy, ww, wh) = case.want;
            let (gx, gy, gw, gh) = got;
            // +-3 px: yuv420 chroma siting and H.264 ringing smear a hard white
            // edge by a pixel or two. The error being caught here is 300+ px.
            let close = |a: i64, b: i64| (a - b).abs() <= 3;
            assert!(
                close(gx, wx) && close(gy, wy) && close(gw, ww) && close(gh, wh),
                "{}: encoded content {gw}x{gh} at ({gx},{gy}), preview draws \
                 {ww}x{wh} at ({wx},{wy})  [graph: {}]",
                case.name, b.filter_complex
            );
        }
    }

    #[test]
    fn audio_volume_gain_fade_delay_amix() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, true);
        let mut c = clip("c1", "m1", 1.5, 0.0, 3.0);
        c.audio.volume = 0.5;
        c.audio.gain_offset_db = 6.0;
        c.audio.fade_in_sec = 0.5;
        c.audio.fade_out_sec = 1.0;
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        assert!(fc.contains("volume=0.9976"), "{fc}");
        assert!(fc.contains("afade=t=in:st=0:d=0.5000"), "{fc}");
        assert!(fc.contains("afade=t=out:st=2.0000:d=1.0000"), "{fc}");
        assert!(fc.contains("adelay=delays=1500:all=1[a0]"), "{fc}");
        assert!(fc.contains("amix=inputs=2:duration=first:normalize=0[aout]"), "{fc}");
        assert!(fc.contains("anullsrc=r=48000:cl=stereo"), "{fc}");
        let a = argstr(&b);
        assert!(a.windows(2).any(|w| w[0] == "-c:a" && w[1] == "aac"));
        assert!(a.windows(2).any(|w| w[0] == "-ar" && w[1] == "48000"));
    }

    #[test]
    fn atempo_chain_for_extreme_speeds() {
        let f = atempo_factors(0.25);
        assert_eq!(f.len(), 2);
        assert!(f.iter().all(|&x| (x - 0.5).abs() < 1e-9));
        let f = atempo_factors(3.0);
        assert_eq!(f.len(), 2);
        assert!((f[0] - 2.0).abs() < 1e-9);
        assert!((f[1] - 1.5).abs() < 1e-9);
        assert!(atempo_factors(1.0).is_empty());
    }

    #[test]
    fn atempo_terminates_on_a_speed_that_cannot_be_factored() {
        // The halve/double loop only converges for a finite POSITIVE speed:
        // 0.0/0.5 is still 0.0, a negative diverges to -inf, inf/2.0 is still
        // inf. Each pass pushed another factor, so this used to grow a Vec
        // until the allocator failed and `panic = "abort"` took the app down
        // mid-export. `speed` is unvalidated in the schema and `.trt` files are
        // hand-editable, so these are reachable, not hypothetical.
        for bad in [0.0, -0.0, -1.0, -0.5, f64::INFINITY, f64::NEG_INFINITY, f64::NAN] {
            let f = atempo_factors(bad);
            assert!(f.is_empty(), "speed {bad} produced {} stage(s)", f.len());
        }

        // Everything finite and positive keeps its old decomposition, including
        // the extremes: the guard must not have narrowed the working range.
        assert_eq!(atempo_factors(0.25).len(), 2);
        assert_eq!(atempo_factors(4.0).len(), 2);
        assert!(atempo_factors(4.0).iter().all(|&x| (x - 2.0).abs() < 1e-9));
        // Out-of-editor-range speeds are honoured rather than clamped, so the
        // audio keeps step with the video chain's `setpts=(PTS-STARTPTS)/speed`.
        let f = atempo_factors(8.0);
        assert_eq!(f.len(), 3);
        assert!(f.iter().all(|&x| (x - 2.0).abs() < 1e-9));
        // f64::MAX = (2 - 2^-52) * 2^1023, so 1023 halvings land just under 2
        // and the loop ends. Absurd, but bounded — it terminated before the
        // guard and still does.
        assert_eq!(atempo_factors(f64::MAX).len(), 1024);
        assert_eq!(atempo_factors(f64::MIN_POSITIVE).len(), 1022);

        // The product must still reconstruct the requested speed.
        for s in [0.25, 0.4, 1.5, 3.0, 4.0, 8.0] {
            let p: f64 = atempo_factors(s).iter().product();
            assert!((p - s).abs() < 1e-9, "speed {s} decomposed to {p}");
        }
    }

    #[test]
    fn a_speed_zero_project_still_builds_instead_of_eating_the_heap() {
        // `project::store`'s own test loads a `.trt` carrying `"speed": 0.0`, so
        // this reaches the builder. It cannot produce a sane export — the clip
        // has no finite duration — but it must come back rather than allocate
        // until the process dies with the user's unsaved work.
        let m = media("m1", r"C:\v.mp4", 854, 482, true);
        let mut c = clip("c1", "m1", 0.0, 0.0, 2.0);
        c.speed = 0.0;
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        assert!(!b.filter_complex.contains("atempo"), "{}", b.filter_complex);
    }

    /// A still image: the only input kind that gets `-loop 1 -t <len>` instead
    /// of an `-ss`/`-to` source window. Dims differ from every canvas used here.
    ///
    /// Everything a probe reports for a real still, not a video fixture with its
    /// kind swapped: this helper used to keep `media`'s `container: "mp4"`,
    /// which is precisely the stale-probe shape `-loop` cannot open (and which
    /// `build` now refuses), so every image test was exercising a project that
    /// could not have exported.
    fn image_media(id: &str, path: &str) -> MediaRef {
        let mut m = media(id, path, 854, 482, false);
        m.kind = "image".into();
        m.container = Some("image2".into());
        m.vcodec = Some("png".into());
        m.acodec = None;
        m.pix_fmt = Some("rgba".into());
        m.fps = None;
        m.duration = 0.04;
        m.audio_rate = None;
        m.audio_channels = None;
        m
    }

    /// Every container ffprobe reports for a file that is NOT opened by an
    /// image2-family demuxer, next to the stills that are. The stale-probe
    /// cases are the real ones: AVIF/HEIC come back as the mov family, `.ico`
    /// as "ico", an animated PNG as "apng".
    const NOT_IMAGE2: &[Option<&str>] = &[
        Some("mov,mp4,m4a,3gp,3g2,mj2"),
        Some("ico"),
        Some("apng"),
        Some("mp4"),
        None,
    ];
    const IMAGE2: &[&str] = &["image2", "png_pipe", "jpeg_pipe", "webp_pipe"];

    #[test]
    fn a_still_ffmpeg_cannot_loop_is_refused_by_name_in_either_layer() {
        // Bottom track (the concat pipeline) and a higher track (an overlay
        // stage) register their inputs through the same door; pin both, and
        // pin that the refusal names the FILE, not the media id.
        for container in NOT_IMAGE2 {
            let mut bad = image_media("m1", r"C:\pics\Holiday photo.avif");
            bad.container = container.map(|c| c.to_string());
            let vid = media("m2", r"C:\v.mp4", 1918, 1078, true);

            let bottom = timeline(
                1280,
                720,
                Rational { num: 30, den: 1 },
                vec![vtrack(vec![clip("c1", "m1", 0.0, 0.0, 3.0)])],
            );
            let top = timeline(
                1280,
                720,
                Rational { num: 30, den: 1 },
                vec![
                    vtrack_id("top", vec![clip("c1", "m1", 1.0, 0.0, 3.0)]),
                    vtrack_id("bot", vec![clip("c2", "m2", 0.0, 0.0, 5.0)]),
                ],
            );
            for (where_, tl) in [("bottom", bottom), ("overlay", top)] {
                let err = build(
                    &spec(vec![bad.clone(), vid.clone()], tl, preset("mp4", "h264"), r"C:\o.mp4"),
                    &enc(),
                )
                .err()
                .unwrap_or_else(|| panic!("{container:?} on the {where_} track must be refused"));
                assert!(matches!(err, AppError::BadInput(_)), "{container:?}: {err:?}");
                let msg = err.to_string();
                assert!(msg.contains("Holiday photo.avif"), "{container:?} {where_}: {msg}");
                assert!(!msg.contains(r"C:\pics"), "names the file, not the folder: {msg}");
                assert!(msg.contains("still"), "{container:?} {where_}: {msg}");
            }
        }
    }

    #[test]
    fn a_still_from_an_image2_family_demuxer_still_loops() {
        // The other side of the line: every real still keeps `-loop 1 -t`, and
        // is never quietly turned into an `-ss/-to` window instead.
        for container in IMAGE2 {
            let mut m = image_media("m1", r"C:\pics\still.png");
            m.container = Some(container.to_string());
            let tl = timeline(
                1280,
                720,
                Rational { num: 30, den: 1 },
                vec![vtrack(vec![clip("c1", "m1", 0.0, 0.0, 3.0)])],
            );
            let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc())
                .unwrap_or_else(|e| panic!("{container}: {e}"));
            let a = argstr(&b);
            let i = a.iter().position(|s| s == r"C:\pics\still.png").unwrap();
            assert_eq!(
                &a[i - 7..i],
                ["-loop", "1", "-t", "3.000000", "-protocol_whitelist", "file", "-i"],
                "{container}: {a:?}"
            );
            assert!(!a.contains(&"-ss".to_string()), "{container}: {a:?}");
        }
    }

    /// `-noautorotate` goes on a still exactly when its media entry says so
    /// (`no_autorotate: Some(true)`), FIRST among its input options, and
    /// nowhere else — whatever the still's format: the answer was decided per
    /// file at import, and the builder reads it rather than re-deriving it
    /// from the codec. So the same WebP and the same PNG appear both with the
    /// flag and without it, a `Some(false)` from a hand-edited `.trt` is not
    /// the flag, and a VIDEO entry carrying the flag still autorotates: a
    /// rotated recording must keep its turn, which the `<video>` element
    /// applies too.
    #[test]
    fn only_a_still_whose_entry_says_so_is_opened_with_noautorotate() {
        let rows: [(&str, &str, Option<bool>, bool); 8] = [
            ("webp_pipe", "webp", Some(true), true),
            ("webp_pipe", "webp", None, false),
            ("png_pipe", "png", Some(true), true),
            ("png_pipe", "png", None, false),
            ("png_pipe", "png", Some(false), false),
            ("jpeg_pipe", "mjpeg", None, false),
            ("image2", "bmp", None, false),
            ("image2", "tiff", Some(true), true),
        ];
        for (container, vcodec, flag, raw) in rows {
            let mut still = image_media("m1", r"C:\pics\still.webp");
            still.container = Some(container.into());
            still.vcodec = Some(vcodec.into());
            still.no_autorotate = flag;
            let mut vid = media("m2", r"C:\v.mp4", 1918, 1078, true);
            vid.no_autorotate = Some(true);
            let tl = timeline(
                1280,
                720,
                Rational { num: 30, den: 1 },
                vec![
                    vtrack_id("top", vec![clip("c1", "m1", 1.0, 0.0, 3.0)]),
                    vtrack_id("bot", vec![clip("c2", "m2", 0.0, 0.0, 5.0)]),
                ],
            );
            let b = build(&spec(vec![still, vid], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc())
                .unwrap_or_else(|e| panic!("{container}/{vcodec}/{flag:?}: {e}"));
            let a = argstr(&b);
            let i = a.iter().position(|s| s == r"C:\pics\still.webp").unwrap();
            let tail = ["-loop", "1", "-t", "3.000000", "-protocol_whitelist", "file", "-i"];
            assert_eq!(&a[i - 7..i], tail, "{container}/{vcodec}/{flag:?}: {a:?}");
            assert_eq!(a[i - 8] == "-noautorotate", raw, "{container}/{vcodec}/{flag:?}: {a:?}");
            let count = a.iter().filter(|s| *s == "-noautorotate").count();
            assert_eq!(count, usize::from(raw), "{container}/{vcodec}/{flag:?}: only the still's input, once: {a:?}");
        }
    }

    /// The in-band header filter goes on a video input exactly when its media
    /// entry is flagged AND the stream is H.264: right before that
    /// input's own `-protocol_whitelist file -i`, after its `-ss/-to`, and
    /// nowhere else. One project holds every neighbour that must NOT get it,
    /// each flagged too where it could be: the same file's audio input, a
    /// flagged HEVC recording, a flagged still, a flagged generator, and an
    /// unflagged H.264 recording. With the flag cleared the argv is exactly
    /// the flagged one minus those two arguments, so nothing else moved.
    #[test]
    fn only_a_flagged_h264_video_input_drops_its_inband_headers() {
        let build_with = |flag: Option<bool>| {
            let mut rec = media("m1", r"C:\rec\Replay 2026.mp4", 1918, 1078, true);
            rec.drop_inband_headers = flag;
            let plain = media("m2", r"C:\v\plain.mp4", 1280, 720, true);
            let mut hevc = media("m3", r"C:\v\hevc.mp4", 1280, 720, false);
            hevc.vcodec = Some("hevc".into());
            hevc.drop_inband_headers = Some(true);
            let mut still = image_media("m4", r"C:\pics\still.png");
            still.drop_inband_headers = Some(true);
            let mut solid = gen_media("m5", Generator::Solid { color: "#336699".into() }, 300, 200);
            solid.drop_inband_headers = Some(true);
            let tl = timeline(
                1280,
                720,
                Rational { num: 30, den: 1 },
                vec![
                    vtrack_id("top", vec![
                        clip("c1", "m1", 1.0, 2.5, 4.0),
                        clip("c4", "m4", 4.0, 0.0, 1.0),
                        clip("c5", "m5", 5.5, 0.0, 0.5),
                    ]),
                    vtrack_id("bot", vec![clip("c2", "m2", 0.0, 0.0, 5.0), clip("c3", "m3", 5.0, 1.0, 3.0)]),
                ],
            );
            let b = build(
                &spec(vec![rec, plain, hevc, still, solid], tl, preset("mp4", "h264"), r"C:\o.mp4"),
                &enc(),
            )
            .unwrap();
            argstr(&b)
        };

        let a = build_with(Some(true));
        let at: Vec<usize> = (0..a.len()).filter(|&i| a[i] == r"C:\rec\Replay 2026.mp4").collect();
        assert_eq!(at.len(), 2, "the recording's video input and its audio input: {a:?}");
        assert_eq!(
            &a[at[0] - 9..at[0]],
            ["-ss", "2.500000", "-to", "4.000000", "-bsf:v", "filter_units=remove_types=6|7|8", "-protocol_whitelist", "file", "-i"],
            "{a:?}"
        );
        assert_eq!(
            &a[at[1] - 7..at[1]],
            ["-ss", "2.500000", "-to", "4.000000", "-protocol_whitelist", "file", "-i"],
            "the audio input is untouched: {a:?}"
        );
        assert_eq!(a.iter().filter(|s| *s == "-bsf:v").count(), 1, "{a:?}");
        assert_eq!(a.iter().filter(|s| s.contains("filter_units")).count(), 1, "{a:?}");

        for unflagged in [None, Some(false)] {
            let b = build_with(unflagged);
            assert!(!b.iter().any(|s| s.starts_with("-bsf") || s.contains("filter_units")), "{unflagged:?}: {b:?}");
            let mut without = a.clone();
            without.drain(at[0] - 5..at[0] - 3);
            assert_eq!(without, b, "{unflagged:?}: only the two filter arguments differ");
        }
    }

    /// The whole chain on REAL files, which is what keeps the preview and the
    /// export agreeing about a photo's shape: `probe_sync` stores a size and
    /// its `noAutorotate`, the builder opens the file with its own input flags
    /// built from that entry, and the bundled ffmpeg decodes it — the decoded
    /// frame must BE the stored size. A JPEG turned by its EXIF, and a PNG
    /// with the same orientation in an eXIf BEFORE its image data, decode
    /// portrait (the WebView turns both); the same eXIf AFTER the image data,
    /// and a WebP with that EXIF, decode at their coded landscape size (ffmpeg
    /// would turn them, the WebView does not, so `-noautorotate` must be
    /// there). An untagged PNG and WebP are flagged too, and decode exactly as
    /// they always did. 96x40 so a transposed answer can never pass for a
    /// right one.
    #[test]
    fn a_real_still_decodes_to_its_stored_size_through_the_builders_own_input() {
        use crate::media::exif::tests::{
            jpeg_with_exif, png_exif_past_the_tail, png_with_exif, tiff_orientation, webp_with_exif,
        };
        let dir = std::env::temp_dir().join("taroting still input decode");
        std::fs::create_dir_all(&dir).unwrap();
        let base = |ext: &str| {
            let p = dir.join(format!("base.{ext}"));
            let out = crate::jobs::ffmpeg::run(
                "ffmpeg",
                &["-y", "-f", "lavfi", "-i", "testsrc2=size=96x40", "-frames:v", "1", p.to_str().unwrap()],
            )
            .unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            std::fs::read(&p).unwrap()
        };
        let (jpg, png, webp) = (base("jpg"), base("png"), base("webp"));
        let t6 = tiff_orientation(6, false);
        // (name, bytes, stored portrait, flagged noAutorotate). The two
        // past-the-tail rows are the verifier's files: stored coded and
        // UNflagged by the rule this replaced, so this decode came out turned.
        let mut rows: Vec<(&str, Vec<u8>, bool, bool)> =
            png_exif_past_the_tail(&png).into_iter().map(|(n, b)| (n, b, false, true)).collect();
        rows.extend([
            ("o6.jpg", jpeg_with_exif(&jpg, &t6), true, false),
            ("o6.webp", webp_with_exif(&webp, 96, 40, &t6), false, true),
            ("o8 le.webp", webp_with_exif(&webp, 96, 40, &tiff_orientation(8, true)), false, true),
            ("o6 early.png", png_with_exif(&png, &t6, false), true, false),
            ("o6 late.png", png_with_exif(&png, &t6, true), false, true),
            ("o8 late le.png", png_with_exif(&png, &tiff_orientation(8, true), true), false, true),
            ("o1.webp", webp.clone(), false, true),
            ("o1.png", png.clone(), false, true),
        ]);
        for (name, bytes, portrait, flagged) in rows {
            let file = dir.join(name);
            std::fs::write(&file, bytes).unwrap();
            let info = crate::media::probe::probe_sync(file.to_str().unwrap()).unwrap();
            let want = if portrait { (40, 96) } else { (96, 40) };
            assert_eq!((info.width, info.height), (Some(want.0), Some(want.1)), "{name}: stored");
            assert_eq!(info.no_autorotate, flagged.then_some(true), "{name}: noAutorotate");

            let mut m = image_media("m1", file.to_str().unwrap());
            m.container = info.container.clone();
            m.vcodec = info.vcodec.clone();
            m.width = info.width;
            m.height = info.height;
            m.no_autorotate = info.no_autorotate;
            let mut inputs = Vec::new();
            register_clip_input(&mut inputs, &clip("c1", "m1", 0.0, 0.0, 1.0), &m, &RasterTable::default(), "60")
                .unwrap();
            let InputSource::File(src) = &inputs[0].source;
            let bmp = dir.join("decoded.bmp");
            let out = crate::jobs::ffmpeg::command("ffmpeg")
                .unwrap()
                .arg("-y")
                .args(&inputs[0].flags)
                .arg(src)
                .args(["-frames:v", "1"])
                .arg(&bmp)
                .output()
                .unwrap();
            assert!(out.status.success(), "{name}: {}", String::from_utf8_lossy(&out.stderr));
            let b = std::fs::read(&bmp).unwrap();
            assert_eq!(&b[..2], b"BM", "{name}: not a BMP");
            let side = |at: usize| i32::from_le_bytes(b[at..at + 4].try_into().unwrap()).unsigned_abs();
            assert_eq!((side(18), side(22)), want, "{name}: the builder's decode is not the stored size");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unloopable_still_that_no_clip_uses_does_not_block_the_export() {
        // The check is on what ffmpeg will actually be asked to open. A stale
        // still sitting unused in the bin must not hold the timeline hostage.
        let mut unused = image_media("m9", r"C:\pics\icon.ico");
        unused.container = Some("ico".into());
        let vid = media("m1", r"C:\v.mp4", 1918, 1078, true);
        let tl = timeline(
            1280,
            720,
            Rational { num: 30, den: 1 },
            vec![vtrack(vec![clip("c1", "m1", 0.0, 0.0, 2.0)])],
        );
        let b = build(&spec(vec![unused, vid], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc())
            .unwrap();
        assert!(!argstr(&b).contains(&r"C:\pics\icon.ico".to_string()));
    }

    #[test]
    fn an_unknown_export_format_is_refused_instead_of_written_as_mp4() {
        // A crafted .trt, or one saved by a build that knows more formats. Each
        // of these used to fall through to `-f mp4` and write MP4 bytes under
        // the user's chosen name. Near-misses of real spellings included: the
        // whitelist is exact.
        for format in ["mkv", "MP4", "mp4 ", " mp4", "", "gif\u{0}", "webm;", "m4v", "mpegts"] {
            for vcodec in ["h264", "av1"] {
                let tl = timeline(
                    1280,
                    720,
                    Rational { num: 30, den: 1 },
                    vec![vtrack(vec![clip("c1", "m1", 0.0, 0.0, 2.0)])],
                );
                let m = media("m1", r"C:\v.mp4", 1918, 1078, true);
                let err = build(&spec(vec![m], tl, preset(format, vcodec), r"C:\o.mkv"), &enc())
                    .err()
                    .unwrap_or_else(|| panic!("format {format:?} must be refused"));
                assert!(matches!(err, AppError::BadInput(_)), "{format:?}: {err:?}");
                let msg = err.to_string();
                assert!(
                    msg.starts_with("This project asks for an export format")
                        && msg.contains("MP4, MOV, WebM, AVI or GIF"),
                    "{format:?}: {msg}"
                );
            }
        }
    }

    #[test]
    fn every_whitelisted_format_names_its_own_muxer_and_audio_codec() {
        // One row per container, every column different from its neighbours,
        // so a swapped arm anywhere shows up as the wrong pair.
        for (format, vcodec, muxer, movflags, acodec, akbps, gif) in [
            ("mp4", "h264", "mp4", true, Some("aac"), "192k", false),
            ("mov", "hevc", "mov", true, Some("aac"), "192k", false),
            ("webm", "av1", "webm", false, Some("libopus"), "160k", false),
            ("avi", "h264", "avi", false, Some("libmp3lame"), "192k", false),
            ("gif", "h264", "gif", false, None, "", true),
        ] {
            let tl = timeline(
                1280,
                720,
                Rational { num: 30, den: 1 },
                vec![vtrack(vec![clip("c1", "m1", 0.0, 0.0, 2.0)])],
            );
            let m = media("m1", r"C:\v.mp4", 1918, 1078, true);
            let out = format!(r"C:\o.{format}");
            let b = build(&spec(vec![m], tl, preset(format, vcodec), &out), &enc()).unwrap();
            let a = argstr(&b);
            let n = a.len();
            assert_eq!(&a[n - 3..], ["-f", muxer, out.as_str()], "{format}: {a:?}");
            assert_eq!(a.contains(&"+faststart".to_string()), movflags, "{format}: {a:?}");
            match acodec {
                Some(ac) => {
                    assert!(a.windows(2).any(|w| w[0] == "-c:a" && w[1] == ac), "{format}: {a:?}");
                    assert!(a.windows(2).any(|w| w[0] == "-b:a" && w[1] == akbps), "{format}: {a:?}");
                }
                None => assert!(!a.contains(&"-c:a".to_string()), "{format}: {a:?}"),
            }
            assert_eq!(
                b.palette_pass.as_ref().is_some_and(|p| p.filter_complex.contains("palettegen")),
                gif,
                "{format}"
            );
            assert_eq!(a.contains(&"[gifout]".to_string()), gif, "{format}: {a:?}");
            assert_eq!(
                a.windows(2).any(|w| w[0] == "-tag:v" && w[1] == "hvc1"),
                format == "mov",
                "{format}: only the ISOBMFF+hevc row is tagged: {a:?}"
            );
        }
    }

    #[test]
    fn an_image_at_speed_still_covers_its_whole_timeline_slot() {
        // `-t` feeds the input SOURCE seconds; `emit_clip_chain` then divides
        // PTS by speed. Handing it `clip.duration()` — already the timeline
        // length — divided the length a second time: a 2 s slot at speed 2
        // exported 1 s of frames, and because `adelay` on the audio stayed
        // right, everything after it drifted by the difference.
        let m = image_media("m1", r"C:\still.png");
        let mut c = clip("c1", "m1", 0.0, 0.0, 4.0);
        c.speed = 2.0; // 4 source seconds at 2x → a 2 s slot on the timeline
        assert!((c.duration() - 2.0).abs() < 1e-9);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();

        let a = argstr(&b);
        assert!(a.windows(2).any(|w| w[0] == "-loop" && w[1] == "1"), "{a:?}");
        // 4 source seconds in, halved by the setpts → a 2 s segment out.
        assert!(a.windows(2).any(|w| w[0] == "-t" && w[1] == "4.000000"), "{a:?}");
        assert!(b.filter_complex.contains("setpts=(PTS-STARTPTS)/2.000000"), "{}", b.filter_complex);
        // …and the black base it is overlaid onto is the TIMELINE length, so a
        // short input would leave the tail of the segment empty.
        // (60 frames, so its d= is half a frame short of 2 s: see `frames_duration`)
        assert!(b.filter_complex.contains("color=black:s=1920x1080:r=30:d=1.983333"), "{}", b.filter_complex);
        assert!((b.duration_sec - 2.0).abs() < 1e-9);
    }

    #[test]
    fn an_image_a_generator_and_a_video_agree_on_length_at_the_same_speed() {
        // The generator path always got this right (it synthesizes
        // `clip_dur * speed` and then divides), and the video path gets it from
        // its -ss/-to window. The image path was the odd one out; pin all three
        // against each other so it cannot drift off again alone.
        let build_one = |m: MediaRef, speed: f64| {
            let mut c = clip("c1", "m1", 0.0, 0.0, 4.0);
            c.speed = speed;
            let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
            build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap()
        };

        for speed in [0.5, 1.0, 2.0] {
            let slot = 4.0 / speed;
            let img = build_one(image_media("m1", r"C:\still.png"), speed);
            let vid = build_one(media("m1", r"C:\v.mp4", 854, 482, false), speed);
            let gen = build_one(
                gen_media("m1", Generator::Solid { color: "#00ff00".into() }, 854, 482),
                speed,
            );
            // A styled text's picture (0.9.6) enters as a still does.
            let styled = {
                let mut c = clip("c1", "m1", 0.0, 0.0, 4.0);
                c.speed = speed;
                let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
                let m = gen_media("m1", text_gen("Arial", None, 40.0, false, false), 854, 482);
                let mut t = RasterTable::default();
                t.insert("m1", std::path::PathBuf::from(r"C:\Temp\taroting-text-rasters\0123456789abcdef.png"));
                build_full(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc(), &FontTable::new(), &t).unwrap()
            };
            let st = argstr(&styled);
            let i = st.iter().position(|s| s == "-t").expect("-t on the picture input");
            assert_eq!(st[i + 1], "4.000000", "picture source span at speed {speed}");
            assert!(styled.filter_complex.contains(&format!("setpts=(PTS-STARTPTS)/{speed:.6}")), "{}", styled.filter_complex);
            for (what, b) in [("image", &img), ("video", &vid), ("generator", &gen), ("styled text", &styled)] {
                assert!(
                    (b.duration_sec - slot).abs() < 1e-9,
                    "{what} at speed {speed}: {} != {slot}", b.duration_sec
                );
                assert!(
                    b.filter_complex.contains(&format!("color=black:s=1920x1080:r=30:d={:.6}", slot - 1.0 / 60.0)),
                    "{what} at speed {speed} must cover a {slot:.6}s slot: {}",
                    b.filter_complex
                );
            }
            // The image input and the generator source are handed the SAME
            // number of source seconds — the quantity the setpts then divides.
            let t = argstr(&img);
            let i = t.iter().position(|s| s == "-t").expect("-t on the image input");
            assert_eq!(t[i + 1], "4.000000", "image source span at speed {speed}");
            assert!(
                gen.filter_complex.contains("d=4.000000") || (speed - 1.0).abs() < 1e-9,
                "generator source span at speed {speed}: {}", gen.filter_complex
            );
        }
    }

    #[test]
    fn detached_and_muted_clips_excluded_from_audio() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, true);
        let mut c1 = clip("c1", "m1", 0.0, 0.0, 2.0);
        c1.audio.detached = true;
        let mut c2 = clip("c2", "m1", 2.0, 0.0, 2.0);
        c2.audio.muted = true;
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c1, c2])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        assert!(!b.filter_complex.contains("amix"), "{}", b.filter_complex);
        let a = argstr(&b);
        assert!(a.contains(&"-an".to_string()));
    }

    #[test]
    fn muted_track_excluded_from_audio() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, true);
        let c = clip("c1", "m1", 0.0, 0.0, 2.0);
        let mut t = vtrack(vec![c]);
        t.muted = true;
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![t]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        assert!(!b.filter_complex.contains("amix"));
    }

    #[test]
    fn webm_with_h264_is_error() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let c = clip("c1", "m1", 0.0, 0.0, 2.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let r = build(&spec(vec![m], tl, preset("webm", "h264"), r"C:\o.webm"), &enc());
        assert!(r.is_err());
    }

    #[test]
    fn empty_timeline_is_error() {
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![])]);
        let r = build(&spec(vec![], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc());
        assert!(r.is_err());
    }

    /// A GIF is two runs and NO `split`: a split feeding `paletteuse` from
    /// the same stream that feeds `palettegen` queues every frame of the
    /// export until end of stream. Pass 1 ends in `palettegen` and writes the
    /// palette; pass 2 reads it back as its LAST input (after the media, so
    /// no media index moves) and maps the graph through `paletteuse`. Both
    /// passes share the media inputs and the video graph exactly. The audio
    /// of an audible clip is not even opened: a GIF has no audio stream.
    #[test]
    fn a_gif_is_two_passes_with_no_split_feeding_paletteuse() {
        let m = media("m1", r"C:\v.mp4", 640, 360, true);
        let c = clip("c1", "m1", 0.0, 0.0, 1.0);
        let tl = timeline(640, 360, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![m], tl, preset("gif", "h264"), r"C:\o.gif"), &enc()).unwrap();
        let pass1 = b.palette_pass.as_ref().expect("a GIF has a palette pass");
        for fc in [&b.filter_complex, &pass1.filter_complex] {
            // (A clip with an opacity keyframe splits its OWN frames for the
            // alpha mask; that one is consumed frame by frame. This clip has
            // none, so any split here would be the palette one.)
            assert!(!fc.contains("split"), "nothing may buffer the export: {fc}");
        }
        assert!(pass1.filter_complex.ends_with(";[vout]palettegen=stats_mode=diff[pal]"), "{}", pass1.filter_complex);
        assert!(!pass1.filter_complex.contains("paletteuse"));
        assert!(b.filter_complex.ends_with(";[vout][1:v]paletteuse=dither=bayer:bayer_scale=4[gifout]"), "{}", b.filter_complex);
        assert!(!b.filter_complex.contains("palettegen"));
        // The same video graph in both.
        let video = |fc: &str| fc[..fc.rfind(";[vout]").unwrap()].to_string();
        assert_eq!(video(&b.filter_complex), video(&pass1.filter_complex));

        let a = argstr(&b);
        let p1: Vec<String> = pass1.args.iter().map(|s| s.to_string_lossy().into_owned()).collect();
        // Pass 1 writes one PNG frame to the palette placeholder.
        assert_eq!(
            &p1[p1.len() - 11..],
            ["-map", "[pal]", "-frames:v", "1", "-update", "1", "-c:v", "png", "-f", "image2", PALETTE_PLACEHOLDER]
        );
        // Pass 2: the media input, then the palette as input 1, behind the whitelist.
        let i = a.iter().position(|s| s == PALETTE_PLACEHOLDER).unwrap();
        assert_eq!(&a[i - 3..i], ["-protocol_whitelist", "file", "-i"]);
        assert_eq!(a.iter().filter(|s| *s == "-i").count(), 2, "{a:?}");
        assert_eq!(p1.iter().filter(|s| *s == "-i").count(), 1, "{p1:?}");
        assert!(a.windows(2).any(|w| w[0] == "-map" && w[1] == "[gifout]"));
        assert!(a.windows(2).any(|w| w[0] == "-f" && w[1] == "gif"));
        assert_eq!(a.last().unwrap(), r"C:\o.gif");
        assert!(!a.windows(2).any(|w| w[0] == "-c:a"));
        assert_eq!(b.encoder, None);
        assert_eq!(b.sources, [OsString::from(r"C:\v.mp4")], "the palette is not a source to check");
    }

    /// Every frame rate the graph names: each `fps=` filter and each `r=` of a
    /// synthesized source (the gap's black), in order.
    fn graph_rates(fc: &str) -> Vec<String> {
        let mut rates = Vec::new();
        for head in ["fps=", ":r="] {
            let mut rest = fc;
            while let Some(i) = rest.find(head) {
                rest = &rest[i + head.len()..];
                let end = rest.find([',', ':', ';', '[']).unwrap_or(rest.len());
                rates.push(rest[..end].to_string());
            }
        }
        rates
    }

    /// A GIF is never written faster than 30 fps: GIF delays are whole
    /// centiseconds, so a 60 fps GIF alternates 2 cs and 1 cs frames, and
    /// browsers hold every 1 cs frame for 10 cs. The cap covers the timeline's
    /// own rate at "Original" (a phone clip makes the timeline 60) and a Custom
    /// rate the dialog would never send; a rate at or under 30, and every other
    /// container, keep the rate they asked for.
    #[test]
    fn a_gif_is_written_at_no_more_than_30_fps() {
        let original = || FpsPreset::Original("original".into());
        let rows: [(&str, Rational, FpsPreset, &str); 6] = [
            ("gif", Rational { num: 60, den: 1 }, original(), "30"),
            ("gif", Rational { num: 25, den: 1 }, FpsPreset::Custom(48.0), "30"),
            ("gif", Rational { num: 30000, den: 1001 }, original(), "30000/1001"),
            ("gif", Rational { num: 60, den: 1 }, FpsPreset::Custom(24.0), "24"),
            ("gif", Rational { num: 25, den: 1 }, original(), "25"),
            ("mp4", Rational { num: 60, den: 1 }, original(), "60"),
        ];
        for (format, fps, want_fps, want) in rows {
            let m = media("m1", r"C:\v.mp4", 854, 482, false);
            // Starts at 0.5 s, so the bottom track opens with a black gap and
            // the graph names the rate in a source's `r=` as well as `fps=`.
            let c = clip("c1", "m1", 0.5, 0.0, 1.5);
            let tl = timeline(640, 360, fps, vec![vtrack(vec![c])]);
            let mut p = preset(format, "h264");
            p.fps = want_fps;
            let b = build(&spec(vec![m], tl, p, r"C:\o.gif"), &enc()).unwrap();
            let rates = graph_rates(&b.filter_complex);
            let tag = format!("{format} at {}/{}", fps.num, fps.den);
            assert!(rates.len() >= 2, "{tag}: {rates:?} in {}", b.filter_complex);
            assert!(rates.iter().all(|r| r == want), "{tag}: want {want}, got {rates:?}");
        }
    }

    #[test]
    fn fps_original_ntsc_is_rational() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let c = clip("c1", "m1", 0.0, 0.0, 2.0);
        let tl = timeline(1920, 1080, Rational { num: 30000, den: 1001 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        assert!(b.filter_complex.contains("fps=30000/1001"), "{}", b.filter_complex);
    }

    #[test]
    fn path_with_spaces_is_single_argv_entry() {
        let m = media("m1", r"C:\my media\clip one.mp4", 1920, 1080, false);
        let c = clip("c1", "m1", 0.0, 0.0, 2.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(
            &spec(vec![m], tl, preset("mp4", "h264"), r"C:\out dir\my out.mp4"),
            &enc(),
        )
        .unwrap();
        let a = argstr(&b);
        assert!(a.contains(&r"C:\my media\clip one.mp4".to_string()));
        assert_eq!(a.last().unwrap(), r"C:\out dir\my out.mp4");
    }

    #[test]
    fn custom_bitrate_replaces_quality() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let c = clip("c1", "m1", 0.0, 0.0, 2.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let mut p = preset("mp4", "h264");
        p.video_bitrate = BitratePreset::Kbps(8000);
        let b = build(&spec(vec![m], tl, p, r"C:\o.mp4"), &enc()).unwrap();
        let a = argstr(&b);
        assert!(a.windows(2).any(|w| w[0] == "-b:v" && w[1] == "8000k"));
        assert!(a.windows(2).any(|w| w[0] == "-maxrate" && w[1] == "16000k"));
        assert!(a.windows(2).any(|w| w[0] == "-bufsize" && w[1] == "32000k"));
        assert!(!a.contains(&"-crf".to_string()));
    }

    #[test]
    fn empty_video_track_but_audio_makes_single_black_segment() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, true);
        let ac = clip("a1", "m1", 0.0, 0.0, 3.0);
        let atrack = Track {
            id: "at".into(), kind: "audio".into(), name: "Audio".into(),
            muted: false, clips: vec![ac], hidden: None,
        };
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![]), atrack]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        assert!(b.filter_complex.contains("concat=n=1:v=1:a=0"), "{}", b.filter_complex);
        assert!(b.filter_complex.contains("amix"));
    }

    #[test]
    fn very_long_filter_flags_script_mode_via_placeholder() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let mut clips = Vec::new();
        for i in 0..300 {
            clips.push(clip(&format!("c{i}"), "m1", i as f64 * 2.0, 0.0, 1.0));
        }
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(clips)]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        assert!(b.filter_complex.len() > 8000, "len={}", b.filter_complex.len());
        let a = argstr(&b);
        assert!(a.contains(&FILTER_PLACEHOLDER.to_string()));
    }

    /* ----- v0.6 additions ----- */

    #[test]
    fn tail_pad_black_when_bottom_ends_early() {
        // bottom clip ends at 2s; a longer audio clip pushes timeline to 5s.
        let m = media("m1", r"C:\v.mp4", 1920, 1080, true);
        let vc = clip("c1", "m1", 0.0, 0.0, 2.0);
        let ac = clip("a1", "m1", 0.0, 0.0, 5.0);
        let atrack = Track {
            id: "at".into(), kind: "audio".into(), name: "Audio".into(),
            muted: false, clips: vec![ac], hidden: None,
        };
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 },
            vec![vtrack(vec![vc]), atrack]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        // clip segment + tail-pad black to 5s → concat n=2, a 3s black tail.
        assert!(fc.contains("color=black:s=1920x1080:r=30:d=2.983333"), "{fc}");
        assert!(fc.contains("concat=n=2:v=1:a=0"), "{fc}");
    }

    #[test]
    fn two_stacked_tracks_overlay_stage_with_enable_and_setpts() {
        // bottom: 6s clip. top: 2s clip windowed at [2,4).
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let bottom = clip("b1", "m1", 0.0, 0.0, 6.0);
        let mut top = clip("t1", "m1", 2.0, 0.0, 2.0);
        top.transform = Some(ClipTransform {
            crop: None, rotate: 0, flip_h: false, flip_v: false,
            scale: 1.0, x: 0.0, y: 0.0, opacity: 1.0,
        });
        let top_track = vtrack_id("vtop", vec![top]);
        let bot_track = vtrack_id("vbot", vec![bottom]);
        // tracks[0] = top (topmost), last = bottom.
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 },
            vec![top_track, bot_track]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        // overlay stage with enable window [2,4) and setpts shift by start=2.
        assert!(fc.contains("enable='gte(t,2.000000)*lt(t,4.000000)'"), "{fc}");
        assert!(fc.contains("setpts=PTS+2.000000/TB"), "{fc}");
        assert!(fc.contains("[vout]"), "{fc}");
        // two -i inputs (bottom + top), no lavfi generated source.
        let a = argstr(&b);
        assert_eq!(a.iter().filter(|s| s.as_str() == "-i").count(), 2);
    }

    #[test]
    fn animated_x_emits_ramp_expression() {
        // 2-kf x animation: v0=0 at srcIn, v1=100 at srcOut. clip 0..4 @1x.
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let mut top = clip("t1", "m1", 0.0, 0.0, 4.0);
        top.keyframes = Some(ClipKeyframes {
            x: Some(vec![Keyframe { t: 0.0, v: 0.0 }, Keyframe { t: 4.0, v: 100.0 }]),
            y: None, scale: None, opacity: None,
        });
        let bottom = clip("b1", "m1", 0.0, 0.0, 4.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 },
            vec![vtrack_id("vtop", vec![top]), vtrack_id("vbot", vec![bottom])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        // overlay x uses centered expr with (t-start) ramp; start=0.
        assert!(
            fc.contains("'(main_w-overlay_w)/2+0.0000+(100.0000)*clip(((t-0.0000)-0.0000)/4.0000,0,1)'"),
            "{fc}"
        );
    }

    #[test]
    fn animated_scale_uses_eval_frame_and_trunc() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let mut top = clip("t1", "m1", 0.0, 0.0, 4.0);
        top.keyframes = Some(ClipKeyframes {
            x: None, y: None,
            scale: Some(vec![Keyframe { t: 0.0, v: 1.0 }, Keyframe { t: 4.0, v: 2.0 }]),
            opacity: None,
        });
        let bottom = clip("b1", "m1", 0.0, 0.0, 4.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 },
            vec![vtrack_id("vtop", vec![top]), vtrack_id("vbot", vec![bottom])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        assert!(fc.contains("eval=frame"), "{fc}");
        assert!(fc.contains("scale=w='trunc("), "{fc}");
        assert!(fc.contains("/2)*2'"), "{fc}");
        // scale ramp uses clip-local "t".
        assert!(fc.contains("*(1.0000+(1.0000)*clip((t-0.0000)/4.0000,0,1))/2)*2"), "{fc}");
    }

    #[test]
    fn animated_opacity_uses_alphamerge_geq_16x16() {
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let mut top = clip("t1", "m1", 0.0, 0.0, 4.0);
        top.keyframes = Some(ClipKeyframes {
            x: None, y: None, scale: None,
            opacity: Some(vec![Keyframe { t: 0.0, v: 0.2 }, Keyframe { t: 4.0, v: 1.0 }]),
        });
        let bottom = clip("b1", "m1", 0.0, 0.0, 4.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 },
            vec![vtrack_id("vtop", vec![top]), vtrack_id("vbot", vec![bottom])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        assert!(fc.contains("s=16x16"), "{fc}");
        assert!(fc.contains("format=gray,geq=lum='255*("), "{fc}");
        // The seed reaches the clip's post-crop size through the 128 rung, never
        // in one pass: swscale refuses a single ratio past ~6890x, and the media
        // whose box gets that large is a text generator, which is uncapped.
        assert!(fc.contains("scale=128:128,scale=1920:1080"), "{fc}");
        assert!(fc.contains("alphamerge"), "{fc}");
        // geq uses capital T time var.
        assert!(fc.contains("clip((T-0.0000)"), "{fc}");
        // no static colorchannelmixer when opacity is animated.
        assert!(!fc.contains("colorchannelmixer"), "{fc}");
    }

    /// `scale=` treats 0 and negatives as SENTINELS, so a fitted extent that
    /// rounds away stops being a size and becomes an instruction.
    ///
    /// The table names the defect by pinning the old expression's answer beside
    /// the new one: `n - (n % 2)` on anything under 1.5 px is 0, which ffmpeg
    /// reads as "keep the input size".
    #[test]
    fn round_even_never_emits_a_scale_sentinel() {
        // The expression this replaced, kept verbatim so the rows below state
        // what actually changed rather than asserting the new code twice.
        let old = |v: f64| {
            let n = v.round() as i64;
            n - (n % 2)
        };

        // (input, old answer, new answer)
        let rows: [(f64, i64, i64); 8] = [
            (1.2, 0, 2),    // a 12800x8 media fitted into a 1920-wide output
            (1.4999, 0, 2), // last value that rounds to 1
            (0.4, 0, 2),    // rounds to 0 outright
            (1.5, 2, 2),    // first value that rounds to 2 — unchanged
            (9.216, 8, 8),  // the parity table's smallest real row — unchanged
            (1920.0, 1920, 1920),
            (1921.0, 1920, 1920), // odd extents still round DOWN to even
            (-3.0, -2, 2),        // a crafted negative scale is not an aspect sentinel
        ];
        for (v, want_old, want_new) in rows {
            assert_eq!(old(v), want_old, "fixture guard: old(v) for v={v}");
            assert_eq!(round_even(v), want_new, "round_even({v})");
        }
        assert!(
            rows.iter().any(|&(_, o, n)| o != n),
            "a table where every row agrees would prove nothing changed"
        );
    }

    /// The same defect through the graph ffmpeg is actually handed. A 12800x8
    /// source on a 1920x1080 output fits to 1920x1.2 — the height rounds away,
    /// and `scale=1920:0` exported the source at its own 8 px height instead.
    #[test]
    fn an_extreme_aspect_clip_scales_to_a_real_height_not_a_sentinel() {
        let m = media("m1", r"C:\pano.mp4", 12800, 8, false);
        let c = clip("c1", "m1", 0.0, 0.0, 3.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        assert!(
            !fc.contains("scale=1920:0"),
            "0 is ffmpeg's keep-the-input-size sentinel: {fc}"
        );
        assert!(fc.contains("scale=1920:2"), "{fc}");
        // And the overlay still centres the real 2 px extent, not the 0 the
        // sentinel would have implied.
        assert!(fc.contains("overlay=0:539:shortest=1"), "{fc}");
    }

    #[test]
    fn single_keyframe_opacity_exports_constant_from_keyframe() {
        // One opacity keyframe (v=0.30) with a DIFFERENT static transform opacity
        // (1.0). Export must honor the keyframe (matches preview's evalKfs), not
        // the stale static value. The alphamerge geq carries the constant 0.30;
        // no static colorchannelmixer is emitted.
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let mut top = clip("t1", "m1", 0.0, 0.0, 4.0);
        top.transform = Some(ClipTransform {
            crop: None, rotate: 0, flip_h: false, flip_v: false,
            scale: 1.0, x: 0.0, y: 0.0, opacity: 1.0,
        });
        top.keyframes = Some(ClipKeyframes {
            x: None, y: None, scale: None,
            opacity: Some(vec![Keyframe { t: 0.0, v: 0.30 }]),
        });
        let bottom = clip("b1", "m1", 0.0, 0.0, 4.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 },
            vec![vtrack_id("vtop", vec![top]), vtrack_id("vbot", vec![bottom])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        assert!(fc.contains("alphamerge"), "{fc}");
        // constant 0.30 in the geq lum, no ramp clip() term.
        assert!(fc.contains("geq=lum='255*(0.3000)'"), "{fc}");
        // must NOT fall back to the static transform opacity via colorchannelmixer.
        assert!(!fc.contains("colorchannelmixer"), "{fc}");
    }

    #[test]
    fn single_keyframe_scale_exports_constant_display_dims() {
        // One scale keyframe (v=2.0) with static transform scale left at 1.0.
        // Export must size the clip off the keyframe (fit*2), NOT the static
        // scale. 1920x1080 fit into 1920x1080 → fit=1.0, fit_w/h=1920/1080;
        // constant scale 2.0 → 3840x2160. No eval=frame (plain constant dims).
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let mut top = clip("t1", "m1", 0.0, 0.0, 4.0);
        top.transform = Some(ClipTransform {
            crop: None, rotate: 0, flip_h: false, flip_v: false,
            scale: 1.0, x: 0.0, y: 0.0, opacity: 1.0,
        });
        top.keyframes = Some(ClipKeyframes {
            x: None, y: None,
            scale: Some(vec![Keyframe { t: 1.0, v: 2.0 }]),
            opacity: None,
        });
        let bottom = clip("b1", "m1", 0.0, 0.0, 4.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 },
            vec![vtrack_id("vtop", vec![top]), vtrack_id("vbot", vec![bottom])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        assert!(fc.contains("scale=3840:2160"), "{fc}");
        // constant, not a per-frame ramp.
        assert!(!fc.contains("eval=frame"), "{fc}");
        // a single-kf scale still forces the centered overlay expr (the static ox
        // was computed off transform.scale=1.0 and would mis-center at 2x).
        assert!(fc.contains("(main_w-overlay_w)/2"), "{fc}");
    }

    #[test]
    fn single_keyframe_position_exports_constant_offset() {
        // One x keyframe (v=120) and one y keyframe (v=-40), static transform
        // x/y left at 0. Export must center-offset by the keyframe constants.
        let m = media("m1", r"C:\v.mp4", 1920, 1080, false);
        let mut top = clip("t1", "m1", 0.0, 0.0, 4.0);
        top.transform = Some(ClipTransform {
            crop: None, rotate: 0, flip_h: false, flip_v: false,
            scale: 1.0, x: 0.0, y: 0.0, opacity: 1.0,
        });
        top.keyframes = Some(ClipKeyframes {
            x: Some(vec![Keyframe { t: 2.0, v: 120.0 }]),
            y: Some(vec![Keyframe { t: 2.0, v: -40.0 }]),
            scale: None, opacity: None,
        });
        let bottom = clip("b1", "m1", 0.0, 0.0, 4.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 },
            vec![vtrack_id("vtop", vec![top]), vtrack_id("vbot", vec![bottom])]);
        let b = build(&spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        // constant offsets, no clip() ramp term.
        assert!(fc.contains("'(main_w-overlay_w)/2+120.0000'"), "{fc}");
        assert!(fc.contains("'(main_h-overlay_h)/2+-40.0000'"), "{fc}");
        assert!(!fc.contains("clip("), "{fc}");
    }

    #[test]
    fn ghost_keyframe_endpoints_clamp() {
        // kfs live outside the trim window [1,3): a ghost at t=0 (v=10) and one
        // at t=4 (v=90), interior at t=2 (v=50). srcIn=1, srcOut=3.
        let kfs = vec![
            Keyframe { t: 0.0, v: 10.0 },
            Keyframe { t: 2.0, v: 50.0 },
            Keyframe { t: 4.0, v: 90.0 },
        ];
        let bps = clamped_breakpoints(&kfs, 1.0, 3.0, 1.0);
        // endpoints: at srcIn=1 → lerp(10@0,50@2)=30; at srcOut=3 → lerp(50@2,90@4)=70.
        assert_eq!(bps.len(), 3);
        assert!((bps[0].v - 30.0).abs() < 1e-9, "{}", bps[0].v);
        assert!((bps[0].tl - 0.0).abs() < 1e-9);
        assert!((bps[1].v - 50.0).abs() < 1e-9);
        assert!((bps[1].tl - 1.0).abs() < 1e-9);
        assert!((bps[2].v - 70.0).abs() < 1e-9, "{}", bps[2].v);
        assert!((bps[2].tl - 2.0).abs() < 1e-9);
    }

    #[test]
    fn solid_generator_is_lavfi_no_extra_input() {
        let gm = gen_media("g1", Generator::Solid { color: "#ff0000".into() }, 400, 200);
        let c = clip("c1", "g1", 0.0, 0.0, 3.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        // The source is synthesized at the MEDIA's dims, not the canvas: the old
        // `s=1920x1080` assertion pinned the bug behind issue #1.
        assert!(fc.contains("color=c=0xff0000:s=400x200"), "{fc}");
        // generated media consume no -i input slot.
        let a = argstr(&b);
        assert_eq!(a.iter().filter(|s| s.as_str() == "-i").count(), 0);
    }

    /// A drawing (an image-project layer) is refused by the media pre-check with
    /// a plain Err: never a panic, which `panic = "abort"` would turn into the
    /// app dying mid-export, and never an ffmpeg run. Covered twice over — as a
    /// clip on the timeline (the path that would otherwise reach
    /// `generator_source` and its `.expect`) and as an entry no clip uses (the
    /// pre-check reads every media entry, not just the used ones). The file
    /// clip alongside is valid, so the drawing is the only thing to refuse.
    #[test]
    fn a_drawing_is_refused_before_anything_is_built() {
        let drawing = || {
            gen_media(
                "d1",
                // The typed model keeps only the stroke count; the exporter
                // refuses on the variant alone, so one stroke is enough.
                Generator::Drawing { strokes: 1 },
                641,
                361,
            )
        };
        let file = media("m1", r"C:\v.mp4", 1280, 720, false);
        let expect_refusal = |media: Vec<MediaRef>, clips: Vec<Clip>| {
            let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(clips)]);
            match build(&spec(media, tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()) {
                Err(AppError::BadInput(m)) => {
                    assert!(m.contains("image editor"), "{m}")
                }
                Err(e) => panic!("expected BadInput, got {e:?}"),
                Ok(_) => panic!("a drawing reached the ffmpeg plan"),
            }
        };
        expect_refusal(
            vec![file.clone(), drawing()],
            vec![clip("c1", "m1", 0.0, 0.0, 2.0), clip("c2", "d1", 2.0, 0.0, 1.0)],
        );
        expect_refusal(vec![file, drawing()], vec![clip("c1", "m1", 0.0, 0.0, 2.0)]);
    }

    #[test]
    fn parse_color_accepts_the_three_valid_forms() {
        assert_eq!(parse_color("#f0a"), ("ff00aa".to_string(), None));
        assert_eq!(parse_color("#FF00AA"), ("ff00aa".to_string(), None));
        assert_eq!(
            parse_color("#ff00aa80"),
            ("ff00aa".to_string(), Some("80".to_string()))
        );
        // a bare value with no leading '#' is still accepted
        assert_eq!(parse_color("ff00aa"), ("ff00aa".to_string(), None));
    }

    #[test]
    fn parse_color_rejects_non_hex_without_panicking() {
        // A `.trt` is shareable, so a hand-edited color is untrusted input.
        // `hex.len()` is a BYTE count while `hex[..6]` slices by byte index, so
        // an 8-byte-but-not-8-char value used to slice mid-character and panic
        // — fatal under `panic = "abort"`. It must fall back to white instead.
        let multibyte = "#aaaaa\u{c0}a"; // 5 ASCII + one 2-byte char + 1 ASCII
        assert_eq!(multibyte.trim_start_matches('#').len(), 8);
        assert_eq!(parse_color(multibyte), ("ffffff".to_string(), None));

        // The alpha suffix reaches the drawtext `fontcolor=` option, so it has
        // to be hex-validated too — not just the rgb half.
        assert_eq!(parse_color("#ffffff:x"), ("ffffff".to_string(), None));
        assert_eq!(parse_color("#ffffff'q"), ("ffffff".to_string(), None));
        assert_eq!(parse_color("#ffffffzz"), ("ffffff".to_string(), None));

        // plain garbage and empties
        assert_eq!(parse_color("#zzz"), ("ffffff".to_string(), None));
        assert_eq!(parse_color(""), ("ffffff".to_string(), None));
        assert_eq!(parse_color("#12345"), ("ffffff".to_string(), None));
    }

    #[test]
    fn crafted_color_cannot_inject_into_the_drawtext_filtergraph() {
        // End-to-end: a crafted color must neither kill the process nor change
        // the graph. The strongest statement is that a hostile color produces a
        // filtergraph byte-identical to the plain-white fallback — so no part of
        // it survived into the graph. (Asserting on the absence of a substring
        // is too weak here: drawtext's own `x=` option legitimately follows
        // `fontcolor=`, so `0xffffff:x` appears in perfectly normal output.)
        let graph_for = |color: &str| {
            let gm = gen_media(
                "g1",
                Generator::Text {
                    text: "hi".into(),
                    font_family: "Georgia".into(),
                    font_id: None,
                    size_px: 48.0,
                    color: color.into(),
                    bold: false,
                    italic: false,
                },
                400,
                200,
            );
            let c = clip("c1", "g1", 0.0, 0.0, 2.0);
            let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
            build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc())
                .unwrap()
                .filter_complex
        };

        let white = graph_for("#ffffff");
        assert!(white.contains("fontcolor=0xffffff:"), "{white}");
        // option-separator injection, quote injection, non-hex alpha, and the
        // multi-byte value that used to abort the process
        for hostile in ["#ffffff:x", "#ffffff'q", "#ffffffzz", "#aaaaa\u{c0}a", "#zzz"] {
            assert_eq!(graph_for(hostile), white, "hostile color leaked: {hostile}");
        }
        // a VALID alpha must still come through, or the guard is too aggressive
        assert!(graph_for("#ffffff80").contains("fontcolor=0xffffff80:"));
    }

    #[test]
    fn text_generator_emits_drawtext_with_escaped_font_and_placeholder() {
        let gm = gen_media("g1", Generator::Text {
            text: "Hello: 100%".into(),
            font_family: "Georgia".into(),
            font_id: None,
            size_px: 96.0,
            color: "#ffffff".into(),
            bold: false,
            italic: false,
        }, 620, 120);
        let c = clip("c1", "g1", 0.0, 0.0, 2.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        // fontfile escaped: drive colon → \: and backslashes → forward slashes.
        let font = escape_filter_value(&fonts_dir().join("georgia.ttf").to_string_lossy());
        assert!(font.contains(r"\:/"), "premise: a drive colon to escape: {font}");
        assert!(fc.contains(&format!("fontfile={font}:")), "{fc}");
        assert!(fc.contains("expansion=none"), "{fc}");
        assert!(fc.contains("fontcolor=0xffffff"), "{fc}");
        // textfile placeholder present + payload carries the raw text.
        assert!(fc.contains(&text_placeholder(0)), "{fc}");
        assert_eq!(b.text_payloads.len(), 1);
        assert_eq!(b.text_payloads[0].1, "Hello: 100%");
    }

    #[test]
    fn impact_bold_falls_back_to_regular() {
        assert_eq!(font_file("Impact", true, true), Some("impact"));
        assert_eq!(
            font_path("Impact", true, false).map(std::path::PathBuf::from),
            Some(fonts_dir().join("impact.ttf"))
        );
    }

    /// The fonts folder follows Windows wherever it is installed. Each row
    /// names a different folder, so a rule that skipped a variable, read
    /// them in the wrong order or kept the hardcoded C: answers wrong.
    #[test]
    fn the_fonts_folder_follows_where_windows_is_installed() {
        let os = |s: &str| Some(std::ffi::OsString::from(s));
        let p = std::path::PathBuf::from;
        assert_eq!(fonts_dir_from(os(r"D:\WinNT"), os(r"E:\Other")), p(r"D:\WinNT\Fonts"));
        assert_eq!(fonts_dir_from(None, os(r"E:\Other")), p(r"E:\Other\Fonts"));
        assert_eq!(fonts_dir_from(os(""), os(r"E:\Other")), p(r"E:\Other\Fonts"), "an empty SystemRoot is no answer");
        assert_eq!(fonts_dir_from(None, None), p(r"C:\Windows\Fonts"));
        // And the font a text clip exports with is looked for there.
        assert!(
            std::path::Path::new(&font_path("Arial", false, false).unwrap()).starts_with(fonts_dir()),
            "font_path must build on fonts_dir"
        );
    }

    #[test]
    fn escape_filter_path_handles_space_and_colon() {
        let e = escape_filter_path(r"C:\my media\a.ttf").unwrap();
        assert_eq!(e, r"'C\:/my media/a.ttf'");
        // embedded single quote is rejected.
        assert!(escape_filter_path("a'b").is_err());
        // The wrapper adds only the rejection; the transformation is the shared
        // one `export::escape_text_path` also calls.
        assert_eq!(e, escape_filter_value(r"C:\my media\a.ttf"));
    }

    #[test]
    fn generated_clip_with_speed_applies_setpts() {
        let gm = gen_media("g1", Generator::Solid { color: "#00ff00".into() }, 400, 200);
        let mut c = clip("c1", "g1", 0.0, 0.0, 4.0);
        c.speed = 2.0; // dur = (4-0)/2 = 2s
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        assert!((b.duration_sec - 2.0).abs() < 1e-6, "{}", b.duration_sec);
        // source generated at dur*speed then setpts speed-divided.
        assert!(fc.contains("setpts=(PTS-STARTPTS)/2.000000"), "{fc}");
        assert!(fc.contains("trim=0:"), "{fc}");
    }

    #[test]
    fn missing_font_is_bad_input() {
        // unsupported family → BadInput before any spawn.
        let gm = gen_media("g1", Generator::Text {
            text: "x".into(),
            font_family: "Comic Sans".into(),
            font_id: None,
            size_px: 40.0,
            color: "#ffffff".into(),
            bold: false, italic: false,
        }, 400, 200);
        let c = clip("c1", "g1", 0.0, 0.0, 2.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let r = build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc());
        assert!(r.is_err());
    }

    /* -------- generator size / text metrics / alpha (issue #1) -------- */

    #[test]
    fn generator_with_opacity_keyframe_matches_alphamerge_sizes() {
        // GitHub issue #1, with the reporter's exact numbers. A generator whose
        // intrinsic size differs from the canvas plus ONE opacity keyframe used
        // to abort ffmpeg with "[Parsed_alphamerge_N] Input frame sizes do not
        // match (398x934 vs 270x114)": the source was synthesized at the CANVAS
        // size while the alpha mask was sized from the MEDIA. Both halves of that
        // pair must now read 270x114 — the frame and its mask agree.
        let gm = gen_media("g1", Generator::Solid { color: "#ff0000".into() }, 270, 114);
        let mut c = clip("c1", "g1", 0.0, 0.0, 3.0);
        c.keyframes = Some(ClipKeyframes {
            x: None, y: None, scale: None,
            opacity: Some(vec![Keyframe { t: 0.0, v: 1.0 }]),
        });
        let tl = timeline(398, 934, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc());
        assert!(b.is_ok(), "build must succeed: {:?}", b.err());
        let fc = &b.unwrap().filter_complex;
        // the lavfi source frame …
        assert!(fc.contains("color=c=0xff0000:s=270x114:"), "{fc}");
        // … and the alpha mask scaled to meet it.
        assert!(fc.contains("scale=270:114"), "{fc}");
        // The generator must NOT be synthesized at the canvas size. (Asserting on
        // a bare "s=398x934" would be wrong: the per-segment black base is
        // legitimately canvas-sized. The bug lives in the GENERATOR source, so
        // that is what this pins.)
        assert!(!fc.contains("color=c=0xff0000:s=398x934"), "{fc}");
    }

    /// The size a generated frame is SYNTHESIZED at (`color=...:s=WxH`).
    fn generator_source_size(fc: &str) -> String {
        let i = fc.find(":s=").unwrap_or_else(|| panic!("no generator source in {fc}")) + 3;
        let rest = &fc[i..];
        rest[..rest.find(':').expect("size tail")].to_string()
    }

    /// The size the opacity ALPHA MASK is scaled to — the other derivation of
    /// the same dimension, and the one `blend` compares against the frame.
    /// The size the alpha mask ARRIVES at — the last `scale=` between the geq
    /// and the mask's output label, which is the one that has to match the
    /// frame. The pass before it is the fixed `MASK_STEP` rung that keeps any
    /// single swscale ratio under its limit; that one is pinned by
    /// `animated_opacity_uses_alphamerge_geq_16x16`, not here.
    fn alpha_mask_size(fc: &str) -> String {
        let i = fc.find("geq=lum=").unwrap_or_else(|| panic!("no alpha mask in {fc}"));
        let rest = &fc[i..];
        let seg = &rest[..rest.find('[').expect("mask label")];
        let j = seg.rfind(",scale=").expect("mask scale") + ",scale=".len();
        seg[j..].to_string()
    }

    #[test]
    fn an_oversized_generated_media_builds_instead_of_being_refused() {
        // There is NO size cap. A build briefly carried one (16384, a refusal
        // inherited from an older silent clamp) and it was withdrawn: a project
        // already saved with a large text layer could not be exported at all
        // until the user re-created the layer, and the premise was false anyway —
        // oversized was never broken, only scaled down by the same fit math the
        // preview uses. This is the test that keeps the cap from coming back.
        //
        // The real defect was two derivations of one dimension: the frame was
        // synthesized at the clamped 16384 while the fit math and the opacity
        // alpha mask kept the unclamped dims, so ffmpeg refused to configure —
        //   "First input link top parameters (size 16384x120) do not match the
        //    corresponding second input link bottom parameters (size 25000x120)"
        // That was fixed by making it ONE derivation, which is what the sizes
        // asserted below prove.
        let over = |w: u32, h: u32| {
            let gm = gen_media("g1", Generator::Solid { color: "#ff0000".into() }, w, h);
            let mut c = clip("c1", "g1", 0.0, 0.0, 2.0);
            // the opacity keyframe is the path that used to turn a disagreement
            // fatal, so every case here carries one
            c.keyframes = Some(ClipKeyframes {
                x: None, y: None, scale: None,
                opacity: Some(vec![Keyframe { t: 0.0, v: 1.0 }, Keyframe { t: 2.0, v: 0.0 }]),
            });
            let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
            build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc())
        };

        // over on width, over on height, over on both, and far past any of it
        for (w, h) in [(25000u32, 120u32), (120, 25000), (20000, 20000), (40000, 120)] {
            // `BuiltExport` is not Debug, so no `expect`
            let fc = match over(w, h) {
                Ok(b) => b.filter_complex,
                Err(e) => panic!("{w}x{h} must build, got: {e}"),
            };
            assert_eq!(generator_source_size(&fc), format!("{w}x{h}"), "synthesis size");
            assert_eq!(alpha_mask_size(&fc), format!("{w}:{h}"), "alpha mask size");
        }
    }

    #[test]
    fn the_generated_frame_and_its_alpha_mask_are_the_same_size() {
        // The invariant the clamp broke, stated directly, and the one that
        // actually mattered: the frame we synthesize and the mask `blend` pairs
        // it with are two derivations of ONE dimension and must never disagree.
        // Re-clamping either side — the tempting "fix", and the one that would
        // silently export the MIDDLE of a long text block because drawtext
        // centres lines in its box — breaks this at the oversized rows below
        // without breaking anything else.
        for (w, h) in [(400u32, 200u32), (1920, 1080), (8192, 240), (16384, 120), (25000, 120)] {
            let gm = gen_media("g1", Generator::Solid { color: "#00ff00".into() }, w, h);
            let mut c = clip("c1", "g1", 0.0, 0.0, 2.0);
            c.keyframes = Some(ClipKeyframes {
                x: None, y: None, scale: None,
                opacity: Some(vec![Keyframe { t: 0.0, v: 1.0 }, Keyframe { t: 2.0, v: 0.0 }]),
            });
            let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
            let b = build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
            let fc = &b.filter_complex;
            assert_eq!(generator_source_size(fc), format!("{w}x{h}"), "synthesis size");
            assert_eq!(alpha_mask_size(fc), format!("{w}:{h}"), "alpha mask size");
        }
    }

    #[test]
    fn an_oversized_generator_really_encodes_in_ffmpeg() {
        // "No cap" is only honest if the sizes a cap would have refused actually
        // reach the file. 25000x120 is over the withdrawn 16384 threshold, and
        // the opacity keyframe puts it down the alphamerge/blend path — that
        // exact combination is what used to abort during graph configuration.
        // Run the real sidecar: a string test cannot tell "the two numbers
        // match" from "ffmpeg accepts them".
        let gm = gen_media("g1", Generator::Solid { color: "#ffffff".into() }, 25000, 120);
        let mut c = clip("c1", "g1", 0.0, 0.0, 0.2);
        c.keyframes = Some(ClipKeyframes {
            x: None, y: None, scale: None,
            opacity: Some(vec![Keyframe { t: 0.0, v: 1.0 }, Keyframe { t: 0.2, v: 0.2 }]),
        });
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let out = geom_dir().join("oversized generator.mp4");
        let b = build(
            &spec(vec![gm], tl, preset("mp4", "h264"), &out.to_string_lossy()),
            &enc(),
        )
        .unwrap();
        // panics with ffmpeg's own stderr, so a regression names its own cause
        encode_built(&b, &out);
        // The clip is white on a black base, so SOMETHING must have been drawn —
        // and it must be the whole box scaled DOWN, not a clipped one: fit =
        // min(1920/25000, 1080/120) = 0.0768, so 25000x120 becomes 1920x8
        // (round_even(9.216) = 8), centred at y=536. Measured, that is exactly
        // what the file contains.
        let (_, _, w, h) = content_bbox(&out);
        assert!(w > 0 && h > 0, "the generated frame reached the output: {w}x{h}");
        assert_eq!(w, 1920, "the oversized box is fit to the canvas width, not clipped");
    }

    #[test]
    fn generator_source_uses_media_dims_not_canvas() {
        // 400x200 media on a 1920x1080 canvas: synthesize at 400x200, then let the
        // normal fit-scale do the enlarging. fit = min(1920/400, 1080/200) = 4.8
        // → 400*4.8 x 200*4.8 = 1920x960 (letterboxed, aspect preserved).
        let gm = gen_media("g1", Generator::Solid { color: "#0000ff".into() }, 400, 200);
        let c = clip("c1", "g1", 0.0, 0.0, 3.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        assert!(fc.contains("color=c=0x0000ff:s=400x200"), "{fc}");
        assert!(fc.contains("scale=1920:960"), "{fc}");
    }

    #[test]
    fn text_line_spacing_matches_preview_line_height() {
        // The preview's line pitch is a fixed `line-height: 1.25`; drawtext's is
        // `max_glyph_h + line_spacing`, and max_glyph_h is font-dependent. So
        // line_spacing must be the DIFFERENCE, per family — never a flat 0.25em.
        let size = 96.0_f64;
        for family in [
            "Segoe UI",
            "Arial",
            "Georgia",
            "Times New Roman",
            "Courier New",
            "Impact",
        ] {
            let gm = gen_media(
                "g1",
                Generator::Text {
                    text: "two\nlines".into(),
                    font_family: family.into(),
                    font_id: None,
                    size_px: size,
                    color: "#ffffff".into(),
                    bold: false,
                    italic: false,
                },
                620,
                240,
            );
            let c = clip("c1", "g1", 0.0, 0.0, 2.0);
            let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
            let b = build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
            let expect = (1.25 * size).round() as i64
                - (line_height_em(family) * size).round() as i64;
            assert!(
                b.filter_complex.contains(&format!("line_spacing={expect}:")),
                "{family}: expected line_spacing={expect} in {}",
                b.filter_complex
            );
        }

        // Segoe UI — the DEFAULT family — has a line height TALLER than 1.25em,
        // so its correct line_spacing is NEGATIVE. ffmpeg honours that; clamping
        // it to zero would over-space every default-font export.
        let segoe = (1.25 * size).round() as i64
            - (line_height_em("Segoe UI") * size).round() as i64;
        assert_eq!(segoe, -8, "Segoe UI line_spacing at 96px");
        assert!(segoe < 0, "Segoe UI must stay negative");
        // …while the other five stay positive, so the sign is genuinely per-font.
        for family in ["Arial", "Georgia", "Times New Roman", "Courier New", "Impact"] {
            let v = (1.25 * size).round() as i64
                - (line_height_em(family) * size).round() as i64;
            assert!(v > 0, "{family} line_spacing should be positive, got {v}");
        }
    }

    /* -------- library / installed fonts (0.9.4) -------- */

    fn text_gen(family: &str, font_id: Option<&str>, size: f64, bold: bool, italic: bool) -> Generator {
        Generator::Text {
            text: "two\nlines".into(),
            font_family: family.into(),
            font_id: font_id.map(String::from),
            size_px: size,
            color: "#ffffff".into(),
            bold,
            italic,
        }
    }

    /// One text clip per generator, each on its own track, so every
    /// generator reaches the graph.
    fn text_spec(gens: Vec<Generator>) -> ExportSpec {
        let mut media = Vec::new();
        let mut tracks = Vec::new();
        for (i, g) in gens.into_iter().enumerate() {
            media.push(gen_media(&format!("g{i}"), g, 620, 240));
            tracks.push(vtrack_id(&format!("v{i}"), vec![clip(&format!("c{i}"), &format!("g{i}"), 0.0, 0.0, 2.0)]));
        }
        spec(media, timeline(1920, 1080, Rational { num: 30, den: 1 }, tracks), preset("mp4", "h264"), r"C:\o.mp4")
    }

    fn face(path: &str, lhe: f64, bold: bool) -> crate::fonts::ResolvedFace {
        crate::fonts::ResolvedFace {
            path: std::path::PathBuf::from(path),
            line_height_em: lhe,
            bold,
            italic: false,
            embed: crate::fonts::Embed::Full,
        }
    }

    /// A table full of faces the project does not ask for.
    fn busy_table() -> FontTable {
        let mut t = FontTable::new();
        t.insert("Consolas", false, false, face(r"D:\Elsewhere\consola.ttf", 1.4, false));
        t.insert("lib:Inter", true, true, face(r"D:\Lib\inter-bi.ttf", 1.21, true));
        // The legacy names as ids: a generator's `font_family` must never be
        // looked up in the table, only its `font_id`.
        t.insert("Georgia", true, false, face(r"D:\Lib\not-georgia.ttf", 1.33, true));
        t
    }

    fn same_build(a: &BuiltExport, b: &BuiltExport) {
        assert_eq!(a.filter_complex, b.filter_complex);
        assert_eq!(a.args, b.args);
        assert_eq!(a.text_payloads, b.text_payloads);
        assert!(a.font_copies.is_empty() && b.font_copies.is_empty());
    }

    /// I1: a generator without a `font_id` builds byte for byte the same
    /// whether or not a font table is present.
    #[test]
    fn a_legacy_generator_builds_byte_identical_with_a_font_table_present() {
        let s = text_spec(vec![
            text_gen("Georgia", None, 96.0, true, false),
            text_gen("Courier New", None, 40.0, false, true),
        ]);
        let plain = build(&s, &enc()).unwrap();
        let with = build_with(&s, &enc(), &busy_table()).unwrap();
        same_build(&plain, &with);
        let georgia_b = escape_filter_value(&fonts_dir().join("georgiab.ttf").to_string_lossy());
        assert!(with.filter_complex.contains(&format!("fontfile={georgia_b}:")), "{}", with.filter_complex);
    }

    /// I1: an id that did not resolve (absent from the table, or present only
    /// for another style) falls back to the legacy family's exact arguments.
    #[test]
    fn an_unresolved_font_id_falls_back_to_the_legacy_family_exactly() {
        let legacy = text_spec(vec![
            text_gen("Segoe UI", None, 96.0, false, false),
            text_gen("Segoe UI", None, 72.0, false, false),
        ]);
        let missing = text_spec(vec![
            text_gen("Segoe UI", Some("lib:Nope"), 96.0, false, false),
            // In the table only as bold italic.
            text_gen("Segoe UI", Some("lib:Inter"), 72.0, false, false),
        ]);
        same_build(&build(&legacy, &enc()).unwrap(), &build_with(&missing, &enc(), &busy_table()).unwrap());
    }

    /// A face outside the Windows Fonts folder is named by a placeholder that
    /// `compose` turns into a bare temp name, with one copy entry; a face
    /// inside it (whatever case DirectWrite spells the folder in) is named by
    /// its absolute escaped path, with no copy.
    #[test]
    fn a_non_system_face_is_copied_and_a_system_face_is_named_in_place() {
        let user = r"C:\Users\o'brien\AppData\Local\Microsoft\Windows\Fonts\Inter-Regular.ttf";
        let mut t = FontTable::new();
        t.insert("lib:Inter", false, false, face(user, 1.21, false));
        let b = build_with(&text_spec(vec![text_gen("Segoe UI", Some("lib:Inter"), 96.0, false, false)]), &enc(), &t).unwrap();
        assert_eq!(b.font_copies, vec![(font_placeholder(0), std::path::PathBuf::from(user))]);
        assert!(b.filter_complex.contains(&format!("fontfile='{}':", font_placeholder(0))), "{}", b.filter_complex);
        assert!(!b.filter_complex.contains("brien"), "no part of the user's path in the graph");
        assert!(!b.filter_complex.contains("segoeui"), "the legacy fallback is not used");

        let system = fonts_dir().join("CONSOLA.TTF").to_string_lossy().to_uppercase();
        let mut t = FontTable::new();
        t.insert("Consolas", false, false, face(&system, 1.17, false));
        let b = build_with(&text_spec(vec![text_gen("Segoe UI", Some("Consolas"), 96.0, false, false)]), &enc(), &t).unwrap();
        assert!(b.font_copies.is_empty());
        assert!(b.filter_complex.contains(&format!("fontfile={}:", escape_filter_value(&system))), "{}", b.filter_complex);
    }

    /// The folder test is about the folder itself: a sibling folder whose
    /// name only starts the same, a subfolder, a `..` hop and a relative path
    /// are all "elsewhere".
    #[test]
    fn only_a_file_directly_in_the_fonts_folder_counts_as_a_system_face() {
        let dir = std::path::Path::new(r"C:\Windows\Fonts");
        let yes = |p: &str| is_in_fonts_dir(std::path::Path::new(p), dir);
        assert!(yes(r"C:\Windows\Fonts\consola.ttf"));
        assert!(yes(r"c:\WINDOWS\fonts\consola.ttf"));
        assert!(yes(r"C:/Windows/Fonts/consola.ttf"));
        assert!(!yes(r"C:\Windows\FontsX\consola.ttf"));
        assert!(!yes(r"C:\Windows\Fonts\sub\consola.ttf"));
        assert!(!yes(r"C:\Windows\Fonts\..\Temp\consola.ttf"));
        assert!(!yes(r"Windows\Fonts\consola.ttf"));
        assert!(!yes(r"C:\Windows\Fonts"));
        // Inside a Fonts folder whose own path has an apostrophe: copied, so
        // the build can never fail on it.
        let odd = std::path::Path::new(r"D:\O'Brien OS\Fonts");
        assert!(!is_in_fonts_dir(std::path::Path::new(r"D:\O'Brien OS\Fonts\consola.ttf"), odd));
        assert!(is_in_fonts_dir(std::path::Path::new(r"D:\OBrien OS\Fonts\consola.ttf"), std::path::Path::new(r"D:\OBrien OS\Fonts")));
    }

    /// `line_spacing` uses the table's line height in the existing formula:
    /// 1.4 at 96 px is round(120) - round(134.4) = -14, a value none of the
    /// six legacy ratios gives.
    #[test]
    fn line_spacing_follows_the_resolved_face() {
        let mut t = FontTable::new();
        t.insert("lib:Tall", false, false, face(r"D:\Lib\tall.ttf", 1.4, false));
        let b = build_with(&text_spec(vec![text_gen("Segoe UI", Some("lib:Tall"), 96.0, false, false)]), &enc(), &t).unwrap();
        assert!(b.filter_complex.contains("line_spacing=-14:"), "{}", b.filter_complex);
        for family in ["Segoe UI", "Arial", "Georgia", "Times New Roman", "Courier New", "Impact"] {
            assert_ne!(120 - (line_height_em(family) * 96.0).round() as i64, -14, "premise: {family}");
        }
    }

    /// Two generators whose requests resolve to the same file (a family with
    /// no bold face answers bold with its regular) copy it once and name the
    /// same placeholder; a different file is a second copy.
    #[test]
    fn generators_sharing_a_face_copy_it_once() {
        let inter = r"D:\Lib\inter.ttf";
        let mut t = FontTable::new();
        t.insert("lib:Inter", false, false, face(inter, 1.21, false));
        t.insert("lib:Inter", true, false, face(inter, 1.21, false));
        t.insert("lib:Mono", false, false, face(r"D:\Lib\mono.otf", 1.3, false));
        let b = build_with(
            &text_spec(vec![
                text_gen("Segoe UI", Some("lib:Inter"), 96.0, false, false),
                text_gen("Segoe UI", Some("lib:Inter"), 40.0, true, false),
                text_gen("Segoe UI", Some("lib:Mono"), 40.0, false, false),
            ]),
            &enc(),
            &t,
        )
        .unwrap();
        // The bottom track is built first, so the order is the graph's; what
        // matters is one entry per file.
        assert_eq!(b.font_copies.len(), 2, "{:?}", b.font_copies);
        let uses = |file: &str| {
            let (ph, _) = b.font_copies.iter().find(|(_, p)| *p == std::path::PathBuf::from(file)).expect(file);
            b.filter_complex.matches(&format!("fontfile='{ph}':")).count()
        };
        assert_eq!(uses(inter), 2);
        assert_eq!(uses(r"D:\Lib\mono.otf"), 1);
    }

    /// A face with a line height no real font has is not trusted: the
    /// generator exports with its legacy font.
    #[test]
    fn a_face_with_a_broken_line_height_is_treated_as_unresolved() {
        let legacy = build(&text_spec(vec![text_gen("Segoe UI", None, 96.0, false, false)]), &enc()).unwrap();
        for bad in [0.0, -1.2, f64::NAN, f64::INFINITY] {
            let mut t = FontTable::new();
            t.insert("lib:Bad", false, false, face(r"D:\Lib\bad.ttf", bad, false));
            let b = build_with(&text_spec(vec![text_gen("Segoe UI", Some("lib:Bad"), 96.0, false, false)]), &enc(), &t).unwrap();
            same_build(&legacy, &b);
        }
    }

    #[test]
    fn text_is_centred_in_its_intrinsic_box() {
        // drawtext now lays out inside a box the size of the MEASURED text box.
        // Without it, P1's tighter canvas clips the glyphs. L = left (the DOM's
        // `text-align: start`), M = middle (the DOM's half-leading).
        let gm = gen_media(
            "g1",
            Generator::Text {
                text: "Hi".into(),
                font_family: "Georgia".into(),
                font_id: None,
                size_px: 48.0,
                color: "#ffffff".into(),
                bold: false,
                italic: false,
            },
            318,
            126,
        );
        let c = clip("c1", "g1", 0.0, 0.0, 2.0);
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        assert!(fc.contains("boxw=318:boxh=126"), "{fc}");
        assert!(fc.contains("text_align=L+M"), "{fc}");
        // no drawn box — the box only positions.
        assert!(!fc.contains("box=1"), "{fc}");
    }

    #[test]
    fn opacity_keyframes_preserve_source_alpha() {
        // alphamerge REPLACES the alpha channel, so a text generator (or an alpha
        // PNG) with an opacity keyframe exported as a translucent black rectangle
        // with the text on it — an empty area read luma 128 instead of 255. The
        // ramp mask must MULTIPLY the source alpha instead.
        let gm = gen_media(
            "g1",
            Generator::Text {
                text: "fade".into(),
                font_family: "Georgia".into(),
                font_id: None,
                size_px: 48.0,
                color: "#ffffff".into(),
                bold: false,
                italic: false,
            },
            318,
            126,
        );
        let mut c = clip("c1", "g1", 0.0, 0.0, 3.0);
        c.keyframes = Some(ClipKeyframes {
            x: None, y: None, scale: None,
            opacity: Some(vec![Keyframe { t: 0.0, v: 0.0 }, Keyframe { t: 3.0, v: 1.0 }]),
        });
        let tl = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        let b = build(&spec(vec![gm], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let fc = &b.filter_complex;
        assert!(fc.contains("alphaextract"), "{fc}");
        assert!(fc.contains("blend=all_mode=multiply"), "{fc}");
        // the product, not the raw ramp, is what gets merged back in.
        assert!(fc.contains("alphamerge"), "{fc}");

        // A clip WITHOUT an opacity keyframe pays none of it (the perf veto).
        let gm2 = gen_media("g2", Generator::Solid { color: "#ff0000".into() }, 400, 200);
        let c2 = clip("c2", "g2", 0.0, 0.0, 3.0);
        let tl2 = timeline(1920, 1080, Rational { num: 30, den: 1 }, vec![vtrack(vec![c2])]);
        let b2 = build(&spec(vec![gm2], tl2, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        assert!(!b2.filter_complex.contains("alphaextract"), "{}", b2.filter_complex);
        assert!(!b2.filter_complex.contains("blend="), "{}", b2.filter_complex);
    }

    /* ------------------------------------------------------------------ */
    /* Preview <-> export placement parity (SHARED golden table)           */
    /* ------------------------------------------------------------------ */
    //
    // `placement()` above and `computeTransformInto` in
    // `src/editor/preview/transforms.ts` implement the same math twice. Both
    // files claim in a comment to mirror each other and, until this table,
    // nothing checked it — which is how GitHub issue #1 shipped: the preview and
    // the export disagreed about every text generator's size and the suite could
    // not see it.
    //
    // THE TABLE IS SHARED, one file asserted by two suites:
    //   * here, through `placement()`;
    //   * `src/editor/preview/export-parity.test.ts` (vitest), through the real
    //     `computeTransform`.
    // It lives on the TypeScript side because that is where the reference
    // implementation is, and `include_str!` is deliberate: moving or renaming
    // the JSON breaks THIS BUILD, not just the vitest run, so the two
    // implementations cannot drift apart quietly.
    //
    // The expected values were generated from `computeTransformInto` (the
    // preview is the arbiter — builder.rs's own header says this chain mirrors
    // it "so the export matches the preview") and are asserted here unchanged.
    // A failing row means one of the two implementations moved; it is never a
    // reason to edit the number.

    const PARITY_TABLE: &str =
        include_str!("../../../src/editor/preview/preview-export-parity.json");

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct ParityCrop { x: f64, y: f64, w: f64, h: f64 }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct ParityIn {
        media_w: Option<u32>,
        media_h: Option<u32>,
        /// PROJECT canvas — the px space x/y and the crop rect are authored in.
        canvas_w: u32,
        canvas_h: u32,
        /// EXPORT resolution — the px space ffmpeg is spoken to in. Equal to
        /// the canvas only for the "Original" preset.
        export_w: u32,
        export_h: u32,
        rotate: u32,
        flip_h: bool,
        flip_v: bool,
        crop: Option<ParityCrop>,
        scale: f64,
        x: f64,
        y: f64,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct ParityOut {
        /// even-rounded display size — ffmpeg `scale=dw:dh`
        dw: i64,
        dh: i64,
        /// integer overlay position — ffmpeg `overlay=ox:oy`
        ox: i64,
        oy: i64,
        /// the preview's exact, un-rounded extent and media shift, project px
        dw_exact: f64,
        dh_exact: f64,
        /// the same extent with the fit measured against the EXPORT box — what
        /// the export actually scales to. Equals dw_exact/dh_exact at Original.
        dw_exact_out: f64,
        dh_exact_out: f64,
        off_x_exact: f64,
        off_y_exact: f64,
        /// fit * userScale, project px per source px
        k: f64,
        src_w: i64,
        src_h: i64,
        post_crop_w: i64,
        post_crop_h: i64,
        /// ffmpeg `crop=cw:ch:cx:cy`, or null when nothing narrows
        crop_filter: Option<[i64; 4]>,
    }

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ParityCase {
        name: String,
        why: String,
        #[serde(rename = "in")]
        input: ParityIn,
        out: ParityOut,
    }

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ParityTable { cases: Vec<ParityCase> }

    /// Relative closeness. Only used where IEEE non-associativity makes bitwise
    /// equality unreachable — see the `fit_w` assertion below for the
    /// justification. Everything else is compared exactly.
    fn rel_close(a: f64, b: f64, rel: f64) -> bool {
        (a - b).abs() <= rel * a.abs().max(b.abs()).max(1.0)
    }

    #[test]
    fn placement_matches_the_shared_preview_parity_table() {
        let table: ParityTable =
            serde_json::from_str(PARITY_TABLE).expect("parity table must parse");
        // A truncated or emptied fixture must fail loudly rather than pass
        // vacuously — the whole point is that the rows exist.
        assert!(
            table.cases.len() >= 20,
            "parity table shrank to {} rows",
            table.cases.len()
        );

        for case in &table.cases {
            let n = &case.name;
            assert!(case.why.len() > 30, "{n}: every row states why it exists");
            let i = &case.input;
            let o = &case.out;

            let mut m = media("pm", r"C:\parity.mp4", 1, 1, false);
            m.width = i.media_w;
            m.height = i.media_h;
            let mut c = clip("pc", "pm", 0.0, 0.0, 1.0);
            c.transform = Some(ClipTransform {
                crop: i.crop.as_ref().map(|k| ClipCrop { x: k.x, y: k.y, w: k.w, h: k.h }),
                rotate: i.rotate,
                flip_h: i.flip_h,
                flip_v: i.flip_v,
                scale: i.scale,
                x: i.x,
                y: i.y,
                opacity: 1.0,
            });

            let p = placement(&c, &m, (i.canvas_w, i.canvas_h), (i.export_w, i.export_h));
            // canvas px -> output px, the conversion the offsets need.
            let sx = i.export_w as f64 / i.canvas_w as f64;
            let sy = i.export_h as f64 / i.canvas_h as f64;

            // --- the four values ffmpeg actually receives -------------------
            assert_eq!(p.dw, o.dw, "{n}: scale width");
            assert_eq!(p.dh, o.dh, "{n}: scale height");
            assert_eq!(p.ox, o.ox, "{n}: overlay x");
            assert_eq!(p.oy, o.oy, "{n}: overlay y");

            // --- the discretisation, re-derived from the PREVIEW's floats ---
            // This is the actual cross-implementation check: this crate's own
            // `round_even` applied to the number the preview produced must land
            // on the number `placement` emitted. The extent comes from the
            // preview math evaluated in the EXPORT box, because that is what
            // `placement` fits against; the OFFSETS come from the preview's own
            // box and are converted, because that is the space they are
            // authored in.
            assert_eq!(round_even(o.dw_exact_out), p.dw, "{n}: round_even(preview dw)");
            assert_eq!(round_even(o.dh_exact_out), p.dh, "{n}: round_even(preview dh)");

            // --- how far the integer export may sit from the preview --------
            // The preview positions its crop box continuously; the export must
            // land on integers with even extents. Pin the bound rather than
            // trusting it: round_even moves the extent by < 1.5 px, halved by
            // the centring (< 0.75), plus the final round (<= 0.5) → < 1.25.
            let preview_left = (i.export_w as f64 - o.dw_exact_out) / 2.0 + i.x * sx;
            let preview_top = (i.export_h as f64 - o.dh_exact_out) / 2.0 + i.y * sy;
            assert!((p.ox as f64 - preview_left).abs() < 1.25, "{n}: ox drift");
            assert!((p.oy as f64 - preview_top).abs() < 1.25, "{n}: oy drift");
            assert!((p.dw as f64 - o.dw_exact_out).abs() < 1.5, "{n}: dw drift");
            assert!((p.dh as f64 - o.dh_exact_out).abs() < 1.5, "{n}: dh drift");

            // --- pass-through fields ---------------------------------------
            assert_eq!(p.rotate, i.rotate, "{n}: rotate");
            assert_eq!(p.flip_h, i.flip_h, "{n}: flipH");
            assert_eq!(p.flip_v, i.flip_v, "{n}: flipV");
            // x/y leave `placement` in OUTPUT px (the keyframed overlay path
            // adds them to `(main_w-overlay_w)/2`, which is output px too).
            assert_eq!(p.x, i.x * sx, "{n}: x");
            assert_eq!(p.y, i.y * sy, "{n}: y");
            assert_eq!(p.sx, sx, "{n}: canvas->output x factor");
            assert_eq!(p.sy, sy, "{n}: canvas->output y factor");
            assert_eq!(p.opacity, 1.0, "{n}: opacity");

            // --- the sizes issue #1 got wrong -------------------------------
            // `src_w/src_h` is what a generator is synthesized at; the
            // `post_crop_*` pair is what sizes the opacity alpha mask. When
            // those disagree with the preview, alphamerge aborts the export.
            assert_eq!(p.src_w, o.src_w, "{n}: generator source width");
            assert_eq!(p.src_h, o.src_h, "{n}: generator source height");
            assert_eq!(p.post_crop_w, o.post_crop_w, "{n}: alpha-mask width");
            assert_eq!(p.post_crop_h, o.post_crop_h, "{n}: alpha-mask height");
            assert_eq!(
                p.crop,
                o.crop_filter.map(|a| (a[0], a[1], a[2], a[3])),
                "{n}: crop filter"
            );

            // --- the animated-scale path agrees with the static one ---------
            // `fit_w/fit_h` are pre-userScale (crop_w * fit) and feed the
            // keyframed `scale=` expression, so a divergence here would show up
            // only on animated clips. Compared with a relative tolerance
            // because Rust evaluates (crop_w * fit) * scale while the preview
            // evaluates crop_w * (fit * scale): IEEE multiplication is not
            // associative, so the two differ by a few ULP and nothing more.
            assert!(
                rel_close(p.fit_w * i.scale, o.dw_exact_out, 1e-9),
                "{n}: fit_w*scale {} vs preview {}", p.fit_w * i.scale, o.dw_exact_out
            );
            assert!(
                rel_close(p.fit_h * i.scale, o.dh_exact_out, 1e-9),
                "{n}: fit_h*scale {} vs preview {}", p.fit_h * i.scale, o.dh_exact_out
            );

            // --- the table's own derived columns stay self-consistent -------
            // k, dwExact and the offsets are all CANVAS px, so they check
            // against each other and never against the output columns.
            assert!(rel_close(o.post_crop_w as f64 * o.k, o.dw_exact, 1e-9), "{n}: k vs dwExact");
            assert!(rel_close(o.post_crop_h as f64 * o.k, o.dh_exact, 1e-9), "{n}: k vs dhExact");
            let crop_x = o.crop_filter.map_or(0.0, |a| a[2] as f64);
            let crop_y = o.crop_filter.map_or(0.0, |a| a[3] as f64);
            assert!(rel_close(-o.off_x_exact, crop_x * o.k, 1e-9), "{n}: offX vs crop x");
            assert!(rel_close(-o.off_y_exact, crop_y * o.k, 1e-9), "{n}: offY vs crop y");
        }
    }

    /// The table must keep rows that can SEE the canvas-vs-output distinction.
    /// A row exported at "Original" has one box wearing two hats and cannot
    /// tell the spaces apart — every row was such a row while the offsets were
    /// being added in the wrong units. Mirrors the vitest guard of the same
    /// name; both suites have to agree the fixture is still load-bearing.
    #[test]
    fn the_parity_table_keeps_rows_the_export_resolution_actually_moves() {
        let table: ParityTable =
            serde_json::from_str(PARITY_TABLE).expect("parity table must parse");

        // What a builder that added canvas-px x/y onto an output-px centring
        // term emits — the shipped bug, kept here so rows must diverge from it.
        let unscaled = |i: &ParityIn, o: &ParityOut| -> (i64, i64) {
            (
                ((i.export_w as f64 - o.dw as f64) / 2.0 + i.x).round() as i64,
                ((i.export_h as f64 - o.dh as f64) / 2.0 + i.y).round() as i64,
            )
        };
        let off_original = |c: &&ParityCase| {
            c.input.export_w != c.input.canvas_w || c.input.export_h != c.input.canvas_h
        };

        let rows: Vec<&ParityCase> = table.cases.iter().filter(off_original).collect();
        assert!(rows.len() >= 4, "only {} off-Original rows", rows.len());
        assert!(
            rows.iter().any(|c| c.input.export_w > c.input.canvas_w)
                && rows.iter().any(|c| c.input.export_w < c.input.canvas_w),
            "both an upscale and a downscale must appear"
        );
        // A non-aspect-preserving export: the only shape that catches one ratio
        // used for both axes, or the two swapped.
        assert!(
            rows.iter().any(|c| {
                let i = &c.input;
                i.export_w as f64 / i.canvas_w as f64 != i.export_h as f64 / i.canvas_h as f64
            }),
            "no row scales the two axes differently"
        );

        let moved = table
            .cases
            .iter()
            .filter(|c| {
                let (bx, by) = unscaled(&c.input, &c.out);
                (bx - c.out.ox).abs() >= 2 && (by - c.out.oy).abs() >= 2
            })
            .count();
        assert!(moved >= 2, "only {moved} rows move on both axes");

        // At Original the two formulas MUST agree: applying a ratio there would
        // mean converting between a space and itself.
        for c in table.cases.iter().filter(|c| !off_original(c)) {
            let (bx, by) = unscaled(&c.input, &c.out);
            assert_eq!((bx, by), (c.out.ox, c.out.oy), "{}: Original must not shift", c.name);
            assert_eq!(c.out.dw_exact_out, c.out.dw_exact, "{}: extent at Original", c.name);
            assert_eq!(c.out.dh_exact_out, c.out.dh_exact, "{}: extent at Original", c.name);
        }
    }

    /* ------------------------------------------------------------------ */
    /* Hardware encoding — the DEFAULT path                                */
    /* ------------------------------------------------------------------ */
    //
    // `DEFAULT_EXPORT_PRESET.useHardware` is `true` (src/core/types.ts), so the
    // hardware branch of `chosen_encoder` and every NVENC/QSV/AMF arm of
    // `push_quality` are what most exports actually run — and no test in the
    // tree set the flag: the `enc()` fixture built an nvenc-capable report and
    // then every case selected software anyway.
    //
    // These pin ARGUMENT CONSTRUCTION only. Nothing here encodes: real NVENC is
    // machine-dependent and unrepeatable, while the arg-building is pure.

    fn report(h264: &str, hevc: &str, av1: &str) -> EncoderReport {
        EncoderReport {
            h264: h264.into(),
            hevc: hevc.into(),
            av1: av1.into(),
            detail: vec![],
        }
    }

    fn hw_preset(format: &str, vcodec: &str) -> ExportPreset {
        let mut p = preset(format, vcodec);
        p.use_hardware = true;
        p
    }

    /// Media dims deliberately differ from the canvas on both axes — issue #1's
    /// lesson holds even in tests that are not about geometry.
    fn built_with(p: ExportPreset, encoders: &EncoderReport) -> BuiltExport {
        let out = format!(r"C:\o.{}", p.format);
        let m = media("m1", r"C:\v.mp4", 1918, 1078, false);
        let c = clip("c1", "m1", 0.0, 0.0, 2.0);
        let tl = timeline(1280, 720, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
        build(&spec(vec![m], tl, p, &out), encoders).unwrap()
    }

    /// Everything `push_video_codec` emits: `-c:v <enc>` plus the quality or
    /// bitrate run that follows it, up to the trailing `-pix_fmt`.
    fn vcodec_args(b: &BuiltExport) -> Vec<String> {
        let a = argstr(b);
        let i = a.iter().position(|s| s == "-c:v").expect("-c:v must be emitted");
        let j = a.iter().position(|s| s == "-pix_fmt").expect("-pix_fmt must follow");
        assert!(j > i, "-pix_fmt must come after -c:v: {a:?}");
        a[i..j].to_vec()
    }

    fn assert_vcodec_args(b: &BuiltExport, expect: &[&str]) {
        let want: Vec<String> = expect.iter().map(|s| (*s).to_string()).collect();
        assert_eq!(vcodec_args(b), want);
    }

    #[test]
    fn hardware_nvenc_is_selected_with_its_exact_args_per_codec() {
        let r = report("h264_nvenc", "hevc_nvenc", "av1_nvenc");
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "h264"), &r),
            &["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "23", "-b:v", "0"],
        );
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "hevc"), &r),
            // `-tag:v hvc1` rides along for every hevc-into-mp4/mov build
            &["-c:v", "hevc_nvenc", "-tag:v", "hvc1", "-preset", "p5", "-rc", "vbr", "-cq", "26", "-b:v", "0"],
        );
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "av1"), &r),
            &["-c:v", "av1_nvenc", "-cq", "30"],
        );
    }

    #[test]
    fn hardware_qsv_is_selected_with_its_exact_args_per_codec() {
        let r = report("h264_qsv", "hevc_qsv", "av1_qsv");
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "h264"), &r),
            &["-c:v", "h264_qsv", "-global_quality", "23"],
        );
        assert_vcodec_args(
            &built_with(hw_preset("mov", "hevc"), &r),
            &["-c:v", "hevc_qsv", "-tag:v", "hvc1", "-global_quality", "26"],
        );
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "av1"), &r),
            &["-c:v", "av1_qsv", "-global_quality", "30"],
        );
    }

    #[test]
    fn hardware_amf_is_selected_with_its_exact_args_per_codec() {
        let r = report("h264_amf", "hevc_amf", "av1_amf");
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "h264"), &r),
            &["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", "22", "-qp_p", "24"],
        );
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "hevc"), &r),
            &["-c:v", "hevc_amf", "-tag:v", "hvc1", "-quality", "quality", "-rc", "cqp", "-qp_i", "25", "-qp_p", "27"],
        );
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "av1"), &r),
            &["-c:v", "av1_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", "28", "-qp_p", "30"],
        );
    }

    #[test]
    fn the_use_hardware_flag_changes_the_encoder_for_every_codec() {
        // The flag has to be READ, not merely present: with the same report,
        // hardware and software must resolve to different encoders AND
        // different quality args for all three codecs. (A test that only
        // asserted the hardware side would still pass if the branch were
        // inverted and both arms returned the same thing.)
        let r = report("h264_nvenc", "hevc_nvenc", "av1_nvenc");
        for (codec, sw) in [("h264", "libx264"), ("hevc", "libx265"), ("av1", "libsvtav1")] {
            let hw = vcodec_args(&built_with(hw_preset("mp4", codec), &r));
            let soft = vcodec_args(&built_with(preset("mp4", codec), &r));
            assert_ne!(hw, soft, "{codec}: use_hardware changed nothing");
            assert_eq!(hw[1], format!("{codec}_nvenc"), "{codec}: hardware encoder");
            assert_eq!(soft[1], sw, "{codec}: software encoder");
        }
    }

    #[test]
    fn hardware_requested_but_only_software_probed_degrades_to_software() {
        // A machine with no GPU encoder: `hw::choose` falls through to the
        // software candidate for every family, so the report holds lib* names
        // even though the user asked for hardware. The args must then be the
        // SOFTWARE ones — never NVENC flags pinned onto libx264, which ffmpeg
        // rejects outright.
        let r = report("libx264", "libx265", "libsvtav1");
        // slices, not fixed arrays: the hevc row is two entries longer than its
        // siblings because mp4+hevc also carries `-tag:v hvc1`.
        for (codec, expect) in [
            ("h264", &["-c:v", "libx264", "-preset", "medium", "-crf", "20"][..]),
            ("hevc", &["-c:v", "libx265", "-tag:v", "hvc1", "-preset", "medium", "-crf", "23"][..]),
            ("av1", &["-c:v", "libsvtav1", "-preset", "8", "-crf", "32"][..]),
        ] {
            let hw = built_with(hw_preset("mp4", codec), &r);
            assert_vcodec_args(&hw, expect);
            // …and byte-identical to what use_hardware:false would emit.
            assert_eq!(
                vcodec_args(&hw),
                vcodec_args(&built_with(preset("mp4", codec), &r)),
                "{codec}: hardware fallback must equal the software path"
            );
        }
    }

    #[test]
    fn a_codec_with_no_hardware_option_degrades_without_dragging_its_siblings() {
        // The common real shape: the driver exposes h264 acceleration only.
        // Each codec resolves independently, so one fallback must not turn the
        // others off.
        let r = report("h264_nvenc", "libx265", "libsvtav1");
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "h264"), &r),
            &["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "23", "-b:v", "0"],
        );
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "hevc"), &r),
            &["-c:v", "libx265", "-tag:v", "hvc1", "-preset", "medium", "-crf", "23"],
        );
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "av1"), &r),
            &["-c:v", "libsvtav1", "-preset", "8", "-crf", "32"],
        );
    }

    #[test]
    fn an_unknown_video_codec_is_refused_instead_of_encoded_as_h264() {
        // `chosen_encoder` and `software_lib` still end in `_ => libx264`, and a
        // `.trt` carries the codec string verbatim, so a codec outside
        // h264/hevc/av1 ("vp9", a near-miss spelling, "") used to be written as
        // H.264 under a project that asked for something else. `build` now
        // stops it first, hardware or software, in every container.
        let r = report("h264_nvenc", "hevc_nvenc", "av1_nvenc");
        for format in ["mp4", "mov", "webm", "avi", "gif"] {
            for vcodec in ["vp9", "H264", "h264 ", "libx264", "h265", ""] {
                for hardware in [true, false] {
                    let mut p = preset(format, vcodec);
                    p.use_hardware = hardware;
                    let tl = timeline(
                        1280,
                        720,
                        Rational { num: 30, den: 1 },
                        vec![vtrack(vec![clip("c1", "m1", 0.0, 0.0, 2.0)])],
                    );
                    let m = media("m1", r"C:\v.mp4", 1918, 1078, true);
                    let err = build(&spec(vec![m], tl, p, r"C:\o.out"), &r)
                        .err()
                        .unwrap_or_else(|| panic!("{format}/{vcodec:?} must be refused"));
                    assert!(matches!(err, AppError::BadInput(_)), "{format}/{vcodec:?}: {err:?}");
                    let msg = err.to_string();
                    assert!(
                        msg.starts_with("This project asks for a video codec")
                            && msg.contains("H.264, H.265 or AV1"),
                        "{format}/{vcodec:?}: {msg}"
                    );
                }
            }
        }
    }

    #[test]
    fn an_unrecognised_encoder_name_gets_the_generic_quality_args() {
        // `encoders.json` is deserialized straight into `EncoderReport` with no
        // whitelist (`hw::read_cache`), so a stale or hand-edited cache can put
        // any string into `-c:v`. It must fall through to the generic `-crf`
        // rather than pairing an unknown encoder with NVENC-only flags.
        let r = report("h264_vaapi", "hevc_nvenc", "av1_nvenc");
        assert_vcodec_args(
            &built_with(hw_preset("mp4", "h264"), &r),
            &["-c:v", "h264_vaapi", "-crf", "23"],
        );
    }

    #[test]
    fn hardware_with_an_explicit_bitrate_replaces_the_quality_args() {
        let r = report("h264_nvenc", "hevc_nvenc", "av1_nvenc");
        let mut p = hw_preset("mp4", "h264");
        p.video_bitrate = BitratePreset::Kbps(12000);
        let b = built_with(p, &r);
        assert_vcodec_args(
            &b,
            &["-c:v", "h264_nvenc", "-b:v", "12000k", "-maxrate", "24000k", "-bufsize", "48000k"],
        );
        let a = argstr(&b);
        assert!(!a.contains(&"-cq".to_string()), "{a:?}");
        assert!(!a.contains(&"-rc".to_string()), "{a:?}");
    }

    #[test]
    fn hardware_av1_in_webm_keeps_both_the_encoder_and_the_container() {
        // webm is the one container that REJECTS h264/hevc, so it is the only
        // place the hardware av1 arm can be reached alongside a non-mp4 muxer.
        let r = report("h264_nvenc", "hevc_nvenc", "av1_qsv");
        let b = built_with(hw_preset("webm", "av1"), &r);
        assert_vcodec_args(&b, &["-c:v", "av1_qsv", "-global_quality", "30"]);
        let a = argstr(&b);
        assert!(a.windows(2).any(|w| w[0] == "-f" && w[1] == "webm"), "{a:?}");
    }

    /// Does the argv carry `-tag:v hvc1` as an adjacent pair?
    fn has_hvc1_tag(b: &BuiltExport) -> bool {
        argstr(b).windows(2).any(|w| w[0] == "-tag:v" && w[1] == "hvc1")
    }

    #[test]
    fn hevc_into_mp4_and_mov_is_tagged_hvc1_and_nothing_else_is() {
        // Both ISOBMFF muxers default the HEVC sample entry to `hev1`, which
        // QuickTime, Safari, iOS and macOS Photos will not decode — the file
        // plays everywhere except Apple. `-tag:v hvc1` is the fix, and it
        // belongs to the CODEC not the encoder, so it must appear for the
        // software and all three hardware HEVC encoders alike.
        for (h264, hevc, av1) in [
            ("libx264", "libx265", "libsvtav1"),
            ("h264_nvenc", "hevc_nvenc", "av1_nvenc"),
            ("h264_qsv", "hevc_qsv", "av1_qsv"),
            ("h264_amf", "hevc_amf", "av1_amf"),
        ] {
            let r = report(h264, hevc, av1);
            for hw in [false, true] {
                let p = |f: &str, c: &str| if hw { hw_preset(f, c) } else { preset(f, c) };
                let at = |f: &str, c: &str| has_hvc1_tag(&built_with(p(f, c), &r));

                // carried: hevc into either ISOBMFF container
                assert!(at("mp4", "hevc"), "{hevc} hw={hw}: mp4+hevc must be tagged");
                assert!(at("mov", "hevc"), "{hevc} hw={hw}: mov+hevc must be tagged");

                // not carried: same containers, other codecs. `hvc1` is an HEVC
                // sample entry — on an h264 or av1 stream it would mislabel it.
                for c in ["h264", "av1"] {
                    // mov+av1 is rejected by the muxer and unreachable from the
                    // dialog, but `build` still accepts it, so it is asserted.
                    for f in ["mp4", "mov"] {
                        assert!(!at(f, c), "{r:?} hw={hw}: {f}+{c} must NOT be tagged");
                    }
                }

                // not carried: hevc into a non-ISOBMFF container. avi wants a
                // fourcc, not a sample entry. (webm rejects hevc outright in
                // `build`, and gif never reaches `push_video_codec` at all —
                // see `gif_emits_no_video_codec_even_with_hardware_requested`,
                // which pins that separately; asserting the tag's absence on a
                // build that emits no `-c:v` would be vacuous.)
                assert!(!at("avi", "hevc"), "{hevc} hw={hw}: avi+hevc must NOT be tagged");
                assert!(!at("avi", "h264"), "{hevc} hw={hw}: avi+h264 must NOT be tagged");
            }
        }
    }

    /// `codec_name/codec_tag_string` of the first video stream, read back with
    /// the bundled ffprobe.
    fn probe_codec_and_tag(path: &std::path::Path) -> (String, String) {
        let out = crate::jobs::ffmpeg::command("ffprobe")
            .unwrap()
            .args([
                "-v", "error", "-select_streams", "v:0",
                "-show_entries", "stream=codec_name,codec_tag_string",
                "-of", "default=noprint_wrappers=1:nokey=1",
            ])
            .arg(path)
            .output()
            .unwrap();
        assert!(out.status.success(), "ffprobe: {}", String::from_utf8_lossy(&out.stderr));
        let text = String::from_utf8_lossy(&out.stdout);
        let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
        let name = lines.next().unwrap_or_default().to_string();
        let tag = lines.next().unwrap_or_default().to_string();
        (name, tag)
    }

    #[test]
    fn real_ffmpeg_writes_hvc1_into_mp4_and_mov_and_leaves_h264_alone() {
        // The argv assertion above cannot tell "we passed -tag:v" from "the
        // muxer honoured it". Encode for real and read the sample entry back:
        // this is the only check that would have caught the original bug, since
        // the shipped argv was perfectly well-formed and simply silent about the
        // tag. Without `-tag:v hvc1` both rows below come back `hev1`.
        for (fmt, codec, want_name, want_tag) in [
            ("mp4", "hevc", "hevc", "hvc1"),
            ("mov", "hevc", "hevc", "hvc1"),
            // the control: h264 must keep the muxer's own `avc1`, never hvc1
            ("mp4", "h264", "h264", "avc1"),
        ] {
            let r = report("libx264", "libx265", "libsvtav1");
            let out = geom_dir().join(format!("codec tag {fmt} {codec}.{fmt}"));
            let m = media("m1", &white_source(320, 240).to_string_lossy(), 320, 240, false);
            let c = clip("c1", "m1", 0.0, 0.0, 0.2);
            let tl = timeline(320, 240, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
            let b = build(
                &spec(vec![m], tl, preset(fmt, codec), &out.to_string_lossy()),
                &r,
            )
            .unwrap();
            encode_built(&b, &out);
            let (name, tag) = probe_codec_and_tag(&out);
            assert_eq!(name, want_name, "{fmt}+{codec}: codec_name");
            assert_eq!(tag, want_tag, "{fmt}+{codec}: codec_tag_string");
        }
    }

    #[test]
    fn gif_emits_no_video_codec_even_with_hardware_requested() {
        // The palette pipeline owns the gif output, so `push_video_codec` is
        // skipped entirely: an `-c:v h264_nvenc` leaking in here would make the
        // gif muxer fail.
        let r = report("h264_nvenc", "hevc_nvenc", "av1_nvenc");
        let a = argstr(&built_with(hw_preset("gif", "h264"), &r));
        assert!(!a.contains(&"-c:v".to_string()), "{a:?}");
        assert!(!a.contains(&"h264_nvenc".to_string()), "{a:?}");
        assert!(a.windows(2).any(|w| w[0] == "-f" && w[1] == "gif"), "{a:?}");
    }

    /* -------- every file input is opened as a file, and only as one -------- */

    /// Every `-i` the builder emits is preceded by `-protocol_whitelist file`:
    /// a video clip, a still, an audible clip's second input and a clip on an
    /// upper track. Media paths come from a shareable `.trt`, and the bundled
    /// ffmpeg has its network protocols built in, so one `-i` without the
    /// whitelist is one URL the export would connect to. Counted, so dropping
    /// it from any one input kind fails here.
    #[test]
    fn every_file_input_is_behind_the_file_only_whitelist() {
        let v = media("m1", r"C:\clips\a.mp4", 1918, 1078, true);
        let mut still = media("m2", r"C:\pics\b.png", 640, 480, false);
        still.kind = "image".into();
        still.container = Some("png_pipe".into());
        let mut voice = media("m3", r"C:\sound\c.m4a", 0, 0, true);
        voice.kind = "audio".into();
        let tl = timeline(
            1280,
            720,
            Rational { num: 30, den: 1 },
            vec![
                vtrack_id("top", vec![clip("t", "m2", 0.5, 0.0, 1.0)]),
                vtrack_id("bot", vec![clip("b", "m1", 0.0, 0.0, 2.0)]),
                Track {
                    id: "a".into(), kind: "audio".into(), name: "A".into(),
                    muted: false, clips: vec![clip("v", "m3", 0.25, 0.0, 1.0)], hidden: None,
                },
            ],
        );
        let b = build(&spec(vec![v, still, voice], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc()).unwrap();
        let a = argstr(&b);
        let inputs: Vec<usize> = a.iter().enumerate().filter(|(_, s)| *s == "-i").map(|(i, _)| i).collect();
        // the video, the still, the video's own audio, the voice memo
        assert_eq!(inputs.len(), 4, "{a:?}");
        for i in inputs {
            assert_eq!(&a[i - 2..i], INPUT_PROTOCOL_ARGS, "input {} is not behind the whitelist: {a:?}", a[i + 1]);
        }
    }

    /* -------- preset numbers from a crafted project -------- */

    /// The preset numbers a crafted `.trt` can carry are refused by name,
    /// before anything is spawned; each row changes ONE field of a project
    /// that otherwise builds, and the last rows are the dialog's own limits,
    /// which must still build.
    #[test]
    fn out_of_range_preset_numbers_are_refused_by_name() {
        let base = || {
            let m = media("m1", r"C:\v.mp4", 1918, 1078, true);
            let c = clip("c1", "m1", 0.0, 0.0, 2.0);
            let tl = timeline(1280, 720, Rational { num: 30, den: 1 }, vec![vtrack(vec![c])]);
            spec(vec![m], tl, preset("mp4", "h264"), r"C:\o.mp4")
        };
        let refused = |s: ExportSpec, needle: &str| match build(&s, &enc()) {
            Err(AppError::BadInput(m)) => assert!(m.contains(needle), "wanted {needle:?} in: {m}"),
            Err(e) => panic!("wrong variant for {needle}: {e:?}"),
            Ok(_) => panic!("must be refused: {needle}"),
        };
        let with = |f: &dyn Fn(&mut ExportSpec)| {
            let mut s = base();
            f(&mut s);
            s
        };
        build(&base(), &enc()).expect("premise: the base project builds");

        for fps in [0.0, 0.0004, 0.5, 240.5, 1e6, f64::NAN, f64::INFINITY, -30.0] {
            refused(with(&|s| s.preset.fps = FpsPreset::Custom(fps)), "frame rate");
        }
        refused(with(&|s| s.timeline.fps = Rational { num: 0, den: 1 }), "frame rate");
        refused(with(&|s| s.timeline.fps = Rational { num: 4_000_000, den: 1 }), "frame rate");
        for (w, h) in [(1, 720), (1280, 0), (16_386, 720), (1280, 20_000)] {
            refused(with(&|s| s.preset.resolution = ResolutionPreset::Custom { w, h }), "export size");
        }
        // A canvas no camera makes, under "Original": the size that would be
        // encoded is what is checked.
        refused(with(&|s| { s.timeline.width = 40_000; s.timeline.height = 720; }), "larger than 16384");
        for k in [0, 99, 500_001, u64::MAX] {
            refused(with(&|s| s.preset.video_bitrate = BitratePreset::Kbps(k)), "video bitrate");
        }
        for k in [0, 31, 500_001, u64::MAX] {
            refused(with(&|s| s.preset.audio_bitrate = BitratePreset::Kbps(k)), "audio bitrate");
        }

        // The dialog's own limits build.
        for fps in [1.0, 23.976, 240.0] {
            build(&with(&|s| s.preset.fps = FpsPreset::Custom(fps)), &enc()).unwrap_or_else(|e| panic!("{fps}: {e}"));
        }
        build(&with(&|s| s.preset.resolution = ResolutionPreset::Custom { w: 16_384, h: 2 }), &enc()).unwrap();
        let b = build(
            &with(&|s| {
                s.preset.video_bitrate = BitratePreset::Kbps(500_000);
                s.preset.audio_bitrate = BitratePreset::Kbps(32);
            }),
            &enc(),
        )
        .unwrap();
        let a = argstr(&b);
        assert!(a.windows(2).any(|w| w[0] == "-bufsize" && w[1] == "2000000k"), "{a:?}");
        // A 4320p portrait export is taller than 8192 and is legitimate.
        build(
            &with(&|s| {
                s.timeline.width = 1080;
                s.timeline.height = 2400;
                s.preset.resolution = ResolutionPreset::Named("4320p".into());
            }),
            &enc(),
        )
        .expect("4320x9600 is inside the bound");
    }

    /* -------- dropping frames before the per-frame filters -------- */

    /// The early `fps=` goes right after the speed head exactly when the
    /// clip delivers frames faster than the export runs, and never otherwise.
    /// Each row is one clip on its own; `true` rows must carry TWO `fps=`
    /// (the early one and the trailing one, which always stays).
    #[test]
    fn an_early_fps_is_emitted_only_where_frames_would_be_dropped() {
        let rows: [(&str, &str, (u32, u32), f64, Option<f64>, bool); 7] = [
            ("60 fps clip, 30 fps export", "mp4", (60, 1), 1.0, Some(30.0), true),
            ("60 fps clip, GIF capped at 30", "gif", (60, 1), 1.0, None, true),
            ("30 fps clip at speed 2", "mp4", (30, 1), 2.0, Some(30.0), true),
            ("60 fps slow-motion at 0.25", "mp4", (60, 1), 0.25, Some(30.0), false),
            ("24 fps clip, 30 fps export", "mp4", (24, 1), 1.0, Some(30.0), false),
            ("29.97 clip, 30 fps export", "mp4", (30000, 1001), 1.0, Some(30.0), false),
            ("60 fps clip, 60 fps export", "mp4", (60, 1), 1.0, Some(60.0), false),
        ];
        for (name, format, (num, den), speed, out_fps, early) in rows {
            let mut m = media("m1", r"C:\v.mp4", 1918, 1078, false);
            m.fps = Some(Rational { num, den });
            let mut c = clip("c1", "m1", 0.0, 0.0, 2.0);
            c.speed = speed;
            let tl = timeline(1280, 720, Rational { num: 60, den: 1 }, vec![vtrack(vec![c])]);
            let mut p = preset(format, "h264");
            if let Some(f) = out_fps {
                p.fps = FpsPreset::Custom(f);
            }
            let b = build(&spec(vec![m], tl, p, r"C:\o.mp4"), &enc()).unwrap();
            let chain = b.filter_complex.split(';').find(|s| s.starts_with("[0:v]")).unwrap().to_string();
            assert_eq!(chain.matches(",fps=").count(), if early { 2 } else { 1 }, "{name}: {chain}");
            if early {
                let speed_head = format!("[0:v]setpts=(PTS-STARTPTS)/{speed:.6},fps=");
                assert!(chain.starts_with(&speed_head), "{name}: the early fps comes first: {chain}");
            }
        }
        // A still never gets one, whatever its declared rate.
        let mut still = media("m1", r"C:\p.png", 640, 480, false);
        still.kind = "image".into();
        still.container = Some("png_pipe".into());
        still.fps = Some(Rational { num: 25, den: 1 });
        let tl = timeline(1280, 720, Rational { num: 30, den: 1 }, vec![vtrack(vec![clip("c1", "m1", 0.0, 0.0, 2.0)])]);
        let mut p = preset("mp4", "h264");
        p.fps = FpsPreset::Custom(10.0);
        let b = build(&spec(vec![still], tl, p, r"C:\o.mp4"), &enc()).unwrap();
        assert_eq!(b.filter_complex.matches(",fps=").count(), 1, "{}", b.filter_complex);
    }

    /* -------- H.264 hardware encoders stop at 4096 px -------- */

    /// Above 4096 px on either side the H.264 hardware encoders cannot
    /// encode, so libx264 takes the export; at 4096 the hardware encoder is
    /// kept, and HEVC hardware (whose limit is higher) is not touched. The
    /// same hardware report throughout, so each row differs in one thing.
    #[test]
    fn an_h264_hardware_export_wider_than_4096_falls_back_to_libx264() {
        let built_at = |vcodec: &str, w: u32, h: u32, r: &EncoderReport| {
            let mut p = hw_preset("mp4", vcodec);
            p.resolution = ResolutionPreset::Custom { w, h };
            built_with(p, r)
        };
        for hw in ["h264_nvenc", "h264_qsv", "h264_amf"] {
            let r = report(hw, "hevc_nvenc", "av1_nvenc");
            assert_eq!(built_at("h264", 4096, 2304, &r).encoder.as_deref(), Some(hw), "{hw} at 4096");
            assert_eq!(built_at("h264", 4098, 2306, &r).encoder.as_deref(), Some("libx264"), "{hw} wide");
            assert_eq!(built_at("h264", 2160, 4320, &r).encoder.as_deref(), Some("libx264"), "{hw} tall");
            let a = argstr(&built_at("h264", 7680, 4320, &r));
            assert!(a.windows(2).any(|w| w[0] == "-c:v" && w[1] == "libx264"), "{a:?}");
            assert!(a.windows(2).any(|w| w[0] == "-crf" && w[1] == "20"), "libx264's own quality args: {a:?}");
        }
        let r = report("h264_nvenc", "hevc_nvenc", "av1_nvenc");
        assert_eq!(built_at("hevc", 7680, 4320, &r).encoder.as_deref(), Some("hevc_nvenc"));
    }

    /* -------- real ffmpeg: surround audio and frame placement -------- */

    /// A private directory for one real-ffmpeg test, emptied first.
    fn case_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("taroting builder case {tag} {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn ffmpeg_ok(args: &[&str]) {
        let out = crate::jobs::ffmpeg::command("ffmpeg").unwrap().args(args).output().unwrap();
        assert!(out.status.success(), "ffmpeg: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// Peak level (dB) of the exported audio between `from` and `to` seconds.
    fn max_volume(path: &std::path::Path, from: f64, to: f64) -> f64 {
        let out = crate::jobs::ffmpeg::command("ffmpeg")
            .unwrap()
            .args(["-hide_banner", "-nostats", "-i"])
            .arg(path)
            .args(["-vn", "-af", &format!("atrim={from}:{to},volumedetect"), "-f", "null", "-"])
            .output()
            .unwrap();
        let err = String::from_utf8_lossy(&out.stderr);
        let line = err.lines().find(|l| l.contains("max_volume:")).unwrap_or_else(|| panic!("{err}"));
        let v = line.split("max_volume:").nth(1).unwrap().trim().trim_end_matches(" dB");
        if v == "-inf" { -200.0 } else { v.parse().unwrap() }
    }

    /// A 5.1 clip placed at 1.0 s with its tone ONLY in the centre channel
    /// (dialogue's channel). Before the clip starts the export must be
    /// silent. With `adelay={d}|{d}` only FL/FR are delayed, so wherever the
    /// chain still carries six channels the centre plays from zero.
    ///
    /// Measured with the bundled 8.1.1: the graph AS BUILT does not show the
    /// defect, because the input's `-ss/-to` makes ffmpeg insert a trim whose
    /// format negotiation downmixes to the stereo `amix` base BEFORE
    /// `adelay`. That is an accident of negotiation, not a guarantee, so the
    /// same argv is also run with the input seek removed — the six channels
    /// then reach `adelay`, and the old two-delay form is loud here
    /// (-6 dB, against -91 dB with `all=1`).
    #[test]
    fn real_ffmpeg_delays_every_channel_of_a_surround_clip() {
        let dir = case_dir("surround");
        let src = dir.join("centre only 5.1.m4a");
        ffmpeg_ok(&[
            "-y", "-hide_banner", "-f", "lavfi",
            "-i", "aevalsrc=0|0|0.5*sin(440*2*PI*t)|0|0|0:c=5.1:s=48000:d=2",
            "-c:a", "aac", src.to_str().unwrap(),
        ]);
        let mut m = media("m1", &src.to_string_lossy(), 0, 0, true);
        m.kind = "audio".into();
        m.fps = None;
        m.audio_channels = Some(6);
        let audio = Track {
            id: "a".into(), kind: "audio".into(), name: "A".into(),
            muted: false, clips: vec![clip("c1", "m1", 1.0, 0.0, 2.0)], hidden: None,
        };
        let tl = timeline(320, 180, Rational { num: 30, den: 1 }, vec![audio]);
        let out = dir.join("surround out.mp4");
        let mut b = build(&spec(vec![m], tl, preset("mp4", "h264"), &out.to_string_lossy()), &enc()).unwrap();
        encode_built(&b, &out);
        let during = max_volume(&out, 1.3, 2.7);
        assert!(during > -30.0, "premise: the centre tone reaches the export: {during} dB");
        let before = max_volume(&out, 0.0, 0.85);
        assert!(before < -60.0, "nothing may play before the clip starts: {before} dB");

        // The same argv with the input's `-ss 0 -to 2` taken out (the clip
        // covers the whole file, so the content is unchanged).
        let seek = b.args.iter().position(|a| a == "-ss").expect("the audio input seeks");
        assert_eq!(b.args[seek + 2], "-to");
        b.args.drain(seek..seek + 4);
        let unseeked = dir.join("surround unseeked.mp4");
        encode_built(&b, &unseeked);
        let during = max_volume(&unseeked, 1.3, 2.7);
        assert!(during > -30.0, "unseeked: premise: the centre tone reaches the export: {during} dB");
        let before = max_volume(&unseeked, 0.0, 0.85);
        assert!(before < -60.0, "unseeked: the centre channel must be delayed too: {before} dB");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Three back-to-back clips of non-frame-aligned lengths (1.01, 0.77 and
    /// 1.234 s at 30 fps) behind a 0.4 s gap, ending in a tail gap to 4 s,
    /// two of them real FILES (the `-ss/-to` path and its `tpad`) and one a
    /// generator. Each is a different colour, so every decoded frame says
    /// whose it is: each clip's first frame must be frame `round(start*30)`
    /// (12, 42, 65) and the file must hold `round(4*30) = 120` frames. The
    /// old per-segment rounding put them at 12, 43 and 67 and wrote 123.
    #[test]
    fn real_ffmpeg_places_every_clip_on_its_absolute_frame() {
        let dir = case_dir("frame grid");
        let solid_file = |name: &str, colour: &str| {
            let p = dir.join(name);
            ffmpeg_ok(&[
                "-y", "-hide_banner", "-f", "lavfi", "-i", &format!("color={colour}:s=160x90:r=30:d=3"),
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", p.to_str().unwrap(),
            ]);
            p
        };
        let red = solid_file("red clip.mp4", "red");
        let blue = solid_file("blue clip.mp4", "blue");
        let mut mr = media("r", &red.to_string_lossy(), 160, 90, false);
        let mut mb = media("b", &blue.to_string_lossy(), 160, 90, false);
        mr.duration = 3.0;
        mb.duration = 3.0;
        let green = gen_media("g", Generator::Solid { color: "#00ff00".into() }, 160, 90);
        // A silent audio-track clip sets the 4 s timeline end without adding
        // video to the bottom track.
        let mut quiet = media("q", &red.to_string_lossy(), 160, 90, false);
        quiet.kind = "audio".into();
        let audio = Track {
            id: "a".into(), kind: "audio".into(), name: "A".into(),
            muted: false, clips: vec![clip("q1", "q", 3.0, 0.0, 1.0)], hidden: None,
        };
        let bottom = vtrack(vec![
            clip("c1", "r", 0.4, 0.5, 1.51),
            clip("c2", "g", 1.41, 0.0, 0.77),
            clip("c3", "b", 2.18, 0.2, 1.434),
        ]);
        let tl = timeline(160, 90, Rational { num: 30, den: 1 }, vec![bottom, audio]);
        let out = dir.join("grid out.mp4");
        let b = build(&spec(vec![mr, mb, green, quiet], tl, preset("mp4", "h264"), &out.to_string_lossy()), &enc())
            .unwrap();
        encode_built(&b, &out);

        let raw = crate::jobs::ffmpeg::command("ffmpeg")
            .unwrap()
            .args(["-hide_banner", "-loglevel", "error", "-i"])
            .arg(&out)
            .args(["-vf", "scale=4:4", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
            .output()
            .unwrap()
            .stdout;
        let frame = 4 * 4 * 3;
        assert_eq!(raw.len() % frame, 0);
        let colours: Vec<char> = raw
            .chunks(frame)
            .map(|f| {
                let (r, g, b) = (f[15] as u32, f[16] as u32, f[17] as u32);
                match (r > 128, g > 128, b > 128) {
                    (true, false, false) => 'r',
                    (false, true, false) => 'g',
                    (false, false, true) => 'b',
                    (false, false, false) => 'k',
                    _ => '?',
                }
            })
            .collect();
        let seq: String = colours.iter().collect();
        assert_eq!(colours.len(), 120, "frame count: {seq}");
        let first = |c: char| colours.iter().position(|&x| x == c).unwrap_or_else(|| panic!("no {c}: {seq}"));
        assert_eq!((first('r'), first('g'), first('b')), (12, 42, 65), "{seq}");
        // And nothing bleeds: the tail after the blue clip's frame 102 is black.
        assert!(colours[102..].iter().all(|&c| c == 'k'), "{seq}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The early `fps=` drops the same frames the trailing one would: a
    /// 60 fps clip exported at 30 fps comes out at exactly 30 frames a second
    /// of timeline (2 s, 60 frames), with the early filter in the graph.
    #[test]
    fn real_ffmpeg_early_fps_keeps_the_frame_count() {
        let dir = case_dir("early fps");
        let src = dir.join("sixty.mp4");
        ffmpeg_ok(&[
            "-y", "-hide_banner", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=60:d=3",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", src.to_str().unwrap(),
        ]);
        let mut m = media("m1", &src.to_string_lossy(), 320, 180, false);
        m.fps = Some(Rational { num: 60, den: 1 });
        m.duration = 3.0;
        let tl = timeline(320, 180, Rational { num: 60, den: 1 }, vec![vtrack(vec![clip("c1", "m1", 0.0, 0.5, 2.5)])]);
        let mut p = preset("mp4", "h264");
        p.fps = FpsPreset::Custom(30.0);
        let out = dir.join("thirty.mp4");
        let b = build(&spec(vec![m], tl, p, &out.to_string_lossy()), &enc()).unwrap();
        assert!(b.filter_complex.contains("/1.000000,fps=30,"), "premise: the early fps is in the graph: {}", b.filter_complex);
        encode_built(&b, &out);
        let probe = crate::jobs::ffmpeg::run(
            "ffprobe",
            &["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames",
              "-of", "default=nw=1:nk=1", out.to_str().unwrap()],
        )
        .unwrap();
        assert_eq!(String::from_utf8_lossy(&probe.stdout).trim(), "60");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /* -------- styled text pictures (0.9.6) -------- */

    const RASTER: &str = r"C:\Temp\taroting-text-rasters\0123456789abcdef.png";

    fn rasters(entries: &[(&str, &str)]) -> RasterTable {
        let mut t = RasterTable::default();
        for (id, path) in entries {
            t.insert(id, std::path::PathBuf::from(path));
        }
        t
    }

    /// Everything a build hands on, for a byte-for-byte comparison.
    fn snapshot(b: &BuiltExport) -> (Vec<OsString>, String, Vec<(String, String)>, Vec<(String, std::path::PathBuf)>, Vec<OsString>) {
        (b.args.clone(), b.filter_complex.clone(), b.text_payloads.clone(), b.font_copies.clone(), b.sources.clone())
    }

    /// A table naming only media that are not text (a solid, a video, an id
    /// nothing has) builds exactly what the same project builds with no table.
    #[test]
    fn a_raster_table_without_a_text_picture_builds_byte_identically() {
        let mut fixtures = vec![
            text_spec(vec![text_gen("Georgia", None, 48.0, false, false), text_gen("Arial", None, 96.0, true, true)]),
        ];
        // a keyframed text over a video, and a solid on top
        let mut c = clip("c0", "g0", 0.0, 0.0, 3.0);
        c.keyframes = Some(ClipKeyframes {
            x: Some(vec![Keyframe { t: 0.0, v: -40.0 }, Keyframe { t: 3.0, v: 40.0 }]),
            y: None,
            scale: Some(vec![Keyframe { t: 0.0, v: 0.5 }, Keyframe { t: 3.0, v: 1.5 }]),
            opacity: Some(vec![Keyframe { t: 0.0, v: 0.0 }, Keyframe { t: 3.0, v: 1.0 }]),
        });
        fixtures.push(spec(
            vec![
                gen_media("g0", text_gen("Segoe UI", None, 64.0, false, true), 618, 242),
                gen_media("s1", Generator::Solid { color: "#00ff00".into() }, 300, 100),
                media("v1", r"C:\v.mp4", 1918, 1078, true),
            ],
            timeline(
                1280,
                720,
                Rational { num: 30000, den: 1001 },
                vec![
                    vtrack_id("top", vec![clip("cs", "s1", 1.0, 0.0, 1.0)]),
                    vtrack_id("mid", vec![c]),
                    vtrack_id("bot", vec![clip("cv", "v1", 0.0, 0.0, 3.0)]),
                ],
            ),
            preset("mp4", "h264"),
            r"C:\o.mp4",
        ));
        for s in &fixtures {
            let none = snapshot(&build_full(s, &enc(), &FontTable::new(), &RasterTable::default()).unwrap());
            let others = rasters(&[("s1", RASTER), ("v1", RASTER), ("nope", RASTER)]);
            let other = snapshot(&build_full(s, &enc(), &FontTable::new(), &others).unwrap());
            assert!(none == other, "a picture for a non-text media changed the build");
        }
    }

    /// One plain (unstyled) text over a video. Every value differs from its
    /// neighbours: text box, canvas and video sizes, clip start, trim, offset,
    /// scale and opacity.
    fn plain_text_spec() -> ExportSpec {
        let g = gen_media("t1", Generator::Text {
            text: "Hello there".into(),
            font_family: "Georgia".into(),
            font_id: None,
            size_px: 52.0,
            color: "#ffcc00".into(),
            bold: true,
            italic: false,
        }, 318, 74);
        let mut c = clip("c1", "t1", 0.5, 0.25, 2.75);
        c.transform = Some(ClipTransform {
            crop: None, rotate: 0, flip_h: false, flip_v: false, scale: 0.8, x: 120.0, y: -60.0, opacity: 0.9,
        });
        spec(
            vec![g, media("v1", r"C:\clips\under.mp4", 1918, 1078, true)],
            timeline(
                1280,
                720,
                Rational { num: 30000, den: 1001 },
                vec![
                    vtrack_id("top", vec![c]),
                    vtrack_id("bot", vec![clip("cv", "v1", 0.0, 1.5, 4.5)]),
                ],
            ),
            preset("mp4", "h264"),
            r"C:\out\plain.mp4",
        )
    }

    /// The graph with the machine's fonts folder written as `<fonts>`, so the
    /// literals below do not depend on where Windows lives.
    fn graph_with_fonts_token(fc: &str) -> String {
        let dir = fonts_dir().to_string_lossy().replace('\\', "/").replace(':', "\\:");
        fc.replace(&dir, "<fonts>")
    }

    /// The plain text's own source chain: from its drawtext canvas up to the
    /// label that ends it (the label itself is left out: it is numbered by
    /// the clip's place among the others).
    fn plain_chain(fc: &str) -> &str {
        let s = fc.find("color=black@0.0:s=318x74:").unwrap_or_else(|| panic!("no plain text source: {fc}"));
        let e = s + fc[s..].find('[').expect("its label");
        &fc[s..e]
    }

    /// The whole build of a plain text, pinned as a literal. The build before
    /// 0.9.6 produced exactly this: the styled-text pictures only add a branch
    /// that a text without a picture never takes.
    #[test]
    fn a_plain_text_export_is_pinned_argument_for_argument() {
        let b = build(&plain_text_spec(), &enc()).unwrap();
        let input = ["-ss", "1.500000", "-to", "4.500000", "-protocol_whitelist", "file", "-i", r"C:\clips\under.mp4"];
        let mut want: Vec<&str> = vec!["-y", "-hide_banner", "-nostats", "-loglevel", "error", "-progress", "pipe:1"];
        want.extend(input);
        want.extend(input);
        want.extend([
            "-filter_complex", FILTER_PLACEHOLDER,
            "-map", "[vout]", "-map", "[aout]",
            "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
            "-movflags", "+faststart", "-f", "mp4", r"C:\out\plain.mp4",
        ]);
        assert_eq!(argstr(&b), want);
        let want_fc = concat!(
            "[0:v]setpts=(PTS-STARTPTS)/1.000000,fps=30000/1001,scale=1280:718,setsar=1,fps=30000/1001[v0];",
            "[v0]tpad=stop_mode=clone:stop_duration=3.003000[p0];",
            "color=black:s=1280x720:r=30000/1001:d=2.986317[b0];",
            "[b0][p0]overlay=0:1:shortest=1[s0];",
            "[s0]concat=n=1:v=1:a=0[cc1];",
            "color=black@0.0:s=318x74:r=30000/1001:d=2.500000,format=rgba,",
            "drawtext=fontfile='<fonts>/georgiab.ttf':textfile='\u{0}TAROTING_TEXT_0\u{0}':fontsize=52:",
            "fontcolor=0xffcc00:x=0:y=0:boxw=318:boxh=74:text_align=L+M:line_spacing=6:expansion=none,",
            "trim=0:2.500000,setpts=(PTS-STARTPTS)/1.000000,scale=1024:238,setsar=1,fps=30000/1001,",
            "format=rgba,colorchannelmixer=aa=0.9000,setpts=PTS+0.500000/TB[ov2];",
            "[cc1][ov2]overlay=248:181:enable='gte(t,0.500000)*lt(t,3.000000)'[vout];",
            "[1:a]asetpts=PTS-STARTPTS,volume=1.0000,adelay=delays=0:all=1[a0];",
            "anullsrc=r=48000:cl=stereo,atrim=0:3.000000[ab];",
            "[ab][a0]amix=inputs=2:duration=first:normalize=0[aout]",
        );
        assert_eq!(graph_with_fonts_token(&b.filter_complex), want_fc);
        assert_eq!(b.text_payloads, vec![(text_placeholder(0), "Hello there".to_string())]);
        assert!(b.font_copies.is_empty(), "{:?}", b.font_copies);
        assert_eq!(b.sources, vec![OsString::from(r"C:\clips\under.mp4"), OsString::from(r"C:\clips\under.mp4")]);
        assert!((b.duration_sec - 3.0).abs() < 1e-9, "{}", b.duration_sec);
        assert_eq!(b.encoder.as_deref(), Some("libx264"));
        assert!(b.palette_pass.is_none());
        // and the app's own entry, with an empty picture table, is this build
        let full = build_full(&plain_text_spec(), &enc(), &FontTable::new(), &RasterTable::default()).unwrap();
        assert!(snapshot(&full) == snapshot(&b), "build_full with no pictures differs from the pinned build");
    }

    /// A styled text's picture beside the plain one leaves the plain text's
    /// part of the graph exactly as pinned above: same source chain, same
    /// textfile, same overlay position and window.
    #[test]
    fn a_picture_for_another_text_leaves_the_plain_text_alone() {
        let mut s = plain_text_spec();
        s.media.push(gen_media("t2", text_gen("Arial", None, 40.0, true, false), 401, 93));
        s.timeline.tracks.insert(0, vtrack_id("above", vec![clip("c2", "t2", 1.0, 0.0, 1.5)]));
        let before = build(&s, &enc()).unwrap();
        let after = build_full(&s, &enc(), &FontTable::new(), &rasters(&[("t2", RASTER)])).unwrap();
        // premise: the picture really went in, and the other text left drawtext
        assert!(argstr(&after).contains(&RASTER.to_string()), "{:?}", argstr(&after));
        assert_eq!(before.filter_complex.matches("drawtext=").count(), 2, "{}", before.filter_complex);
        assert_eq!(after.filter_complex.matches("drawtext=").count(), 1, "{}", after.filter_complex);
        let pinned = concat!(
            "color=black@0.0:s=318x74:r=30000/1001:d=2.500000,format=rgba,",
            "drawtext=fontfile='<fonts>/georgiab.ttf':textfile='\u{0}TAROTING_TEXT_0\u{0}':fontsize=52:",
            "fontcolor=0xffcc00:x=0:y=0:boxw=318:boxh=74:text_align=L+M:line_spacing=6:expansion=none,",
            "trim=0:2.500000,setpts=(PTS-STARTPTS)/1.000000,scale=1024:238,setsar=1,fps=30000/1001,",
            "format=rgba,colorchannelmixer=aa=0.9000,setpts=PTS+0.500000/TB",
        );
        for (what, b) in [("without the picture", &before), ("with the picture", &after)] {
            let fc = graph_with_fonts_token(&b.filter_complex);
            assert_eq!(plain_chain(&fc), pinned, "{what}: {fc}");
            assert!(fc.contains("overlay=248:181:enable='gte(t,0.500000)*lt(t,3.000000)'"), "{what}: {fc}");
            assert_eq!(b.text_payloads[0], (text_placeholder(0), "Hello there".to_string()), "{what}");
        }
        assert_eq!(after.text_payloads.len(), 1, "{:?}", after.text_payloads);
    }

    /// The `-i` index of the input that opens `path`, and the `n` argv entries
    /// before the path (its flags, ending in `-i`).
    fn input_of(a: &[String], path: &str, n: usize) -> (usize, Vec<String>) {
        let at = a.iter().position(|s| s == path).unwrap_or_else(|| panic!("{path} not in {a:?}"));
        assert_eq!(a[at - 1], "-i", "{a:?}");
        let idx = a[..at].iter().filter(|s| *s == "-i").count() - 1;
        (idx, a[at - n..at].to_vec())
    }

    /// The drawtext filter of a graph, from `drawtext=` to its `text_align`.
    fn drawtext_of(fc: &str) -> &str {
        let s = fc.find("drawtext=").expect("a drawtext");
        let e = s + fc[s..].find("text_align=L+M").expect("its text_align");
        &fc[s..e]
    }

    /// A styled text enters as its picture, read at the export's own rate; a
    /// plain text beside it keeps its drawtext, and a picture clip keeps its
    /// argv (no `-framerate`).
    #[test]
    fn a_styled_text_enters_as_its_picture_at_the_export_rate() {
        let styled = gen_media("g0", text_gen("Georgia", None, 48.0, true, false), 618, 242);
        let plain = gen_media("g1", Generator::Text {
            text: "plain words".into(),
            font_family: "Arial".into(),
            font_id: None,
            size_px: 40.0,
            color: "#ffffff".into(),
            bold: false,
            italic: false,
        }, 300, 70);
        let still = image_media("p1", r"C:\pics\still.png");
        let s = spec(
            vec![styled, plain, still],
            timeline(
                1280,
                720,
                Rational { num: 30000, den: 1001 },
                vec![
                    vtrack_id("top", vec![clip("c0", "g0", 0.5, 0.0, 2.5)]),
                    vtrack_id("mid", vec![clip("c1", "g1", 0.0, 0.0, 3.0)]),
                    vtrack_id("bot", vec![clip("c2", "p1", 0.0, 0.0, 3.0)]),
                ],
            ),
            preset("mp4", "h264"),
            r"C:\o.mp4",
        );
        let b = build_full(&s, &enc(), &FontTable::new(), &rasters(&[("g0", RASTER)])).unwrap();
        let a = argstr(&b);
        let (idx, flags) = input_of(&a, RASTER, 9);
        assert_eq!(
            flags,
            ["-framerate", "30000/1001", "-loop", "1", "-t", "2.500000", "-protocol_whitelist", "file", "-i"],
            "{a:?}"
        );
        let fc = &b.filter_complex;
        assert!(fc.contains(&format!("[{idx}:v]setpts=(PTS-STARTPTS)/1.000000")), "{fc}");
        // one drawtext, the plain text's, on textfile 0
        assert_eq!(fc.matches("drawtext=").count(), 1, "{fc}");
        assert_eq!(b.text_payloads.len(), 1);
        assert_eq!(b.text_payloads[0], (text_placeholder(0), "plain words".to_string()));
        assert!(fc.contains(&text_placeholder(0)) && !fc.contains(&text_placeholder(1)), "{fc}");
        // and that drawtext is exactly the one built without the picture (the
        // plain text is emitted first in both, so it is textfile 0 in both)
        let unstyled = build(&s, &enc()).unwrap();
        assert_eq!(unstyled.text_payloads[0], (text_placeholder(0), "plain words".to_string()));
        assert_eq!(drawtext_of(&unstyled.filter_complex), drawtext_of(fc), "the plain text's source changed");
        // the picture clip's argv is untouched: exactly what the same spec
        // builds without the table, and no -framerate but the picture's
        let (_, still_flags) = input_of(&a, r"C:\pics\still.png", 8);
        let (_, still_before) = input_of(&argstr(&unstyled), r"C:\pics\still.png", 8);
        assert_eq!(still_flags, still_before);
        assert_eq!(&still_flags[1..], ["-loop", "1", "-t", "3.000000", "-protocol_whitelist", "file", "-i"], "{a:?}");
        assert_eq!(a.iter().filter(|s| *s == "-framerate").count(), 1, "{a:?}");
        // the picture is a source to check before the export starts
        assert!(b.sources.contains(&OsString::from(RASTER)), "{:?}", b.sources);
        // the picture is used for ITS media only: the same table on a spec
        // where g0 is a solid builds the solid
        let mut s2 = s.clone();
        s2.media[0].generator = Some(Generator::Solid { color: "#123456".into() });
        let b2 = build_full(&s2, &enc(), &FontTable::new(), &rasters(&[("g0", RASTER)])).unwrap();
        assert!(!argstr(&b2).contains(&RASTER.to_string()));
    }

    /// A picture clip with an opacity keyframe, or a scale ramp, is read at the
    /// export's rate (image2 would read it at 25 fps against a 60 fps mask);
    /// the same picture without them, a single constant scale keyframe, and a
    /// video clip with the same keyframes keep their argv.
    #[test]
    fn a_still_with_opacity_keyframes_reads_at_the_export_rate() {
        let still = image_media("p1", r"C:\pics\fade.png");
        let video = media("v1", r"C:\clips\base.mp4", 1920, 1080, false);
        let fade = || ClipKeyframes {
            x: None, y: None, scale: None,
            opacity: Some(vec![Keyframe { t: 0.5, v: 0.2 }, Keyframe { t: 1.5, v: 0.9 }]),
        };
        let build_with = |top_kfs: Option<ClipKeyframes>, video_kfs: Option<ClipKeyframes>| {
            let mut top = clip("c0", "p1", 0.25, 0.5, 1.75);
            top.keyframes = top_kfs;
            let mut bot = clip("c1", "v1", 0.0, 2.0, 5.0);
            bot.keyframes = video_kfs;
            let s = spec(
                vec![still.clone(), video.clone()],
                timeline(1280, 720, Rational { num: 60, den: 1 },
                    vec![vtrack_id("top", vec![top]), vtrack_id("bot", vec![bot])]),
                preset("mp4", "h264"),
                r"C:\o.mp4",
            );
            argstr(&build(&s, &enc()).unwrap())
        };
        let plain_still = ["-loop", "1", "-t", "1.250000", "-protocol_whitelist", "file", "-i"];

        let a = build_with(Some(fade()), None);
        let (_, flags) = input_of(&a, r"C:\pics\fade.png", 9);
        assert_eq!(flags, ["-framerate", "60", "-loop", "1", "-t", "1.250000", "-protocol_whitelist", "file", "-i"], "{a:?}");
        assert_eq!(a.iter().filter(|s| *s == "-framerate").count(), 1, "{a:?}");

        // a scale ramp too; one scale keyframe is a constant size and is not
        let ramp = ClipKeyframes {
            x: None, y: None, opacity: None,
            scale: Some(vec![Keyframe { t: 0.5, v: 1.0 }, Keyframe { t: 1.5, v: 1.6 }]),
        };
        let a = build_with(Some(ramp), None);
        assert_eq!(input_of(&a, r"C:\pics\fade.png", 9).1[..2], ["-framerate", "60"], "{a:?}");
        let one = ClipKeyframes {
            x: None, y: None, opacity: None,
            scale: Some(vec![Keyframe { t: 0.5, v: 1.6 }]),
        };
        let a = build_with(Some(one), None);
        assert_eq!(input_of(&a, r"C:\pics\fade.png", 7).1, plain_still, "{a:?}");
        assert!(!a.iter().any(|s| s == "-framerate"), "{a:?}");

        // no keyframes, or only position ones: the argv of every earlier build
        let a = build_with(None, None);
        assert_eq!(input_of(&a, r"C:\pics\fade.png", 7).1, plain_still, "{a:?}");
        let moved = ClipKeyframes {
            x: Some(vec![Keyframe { t: 0.5, v: 0.0 }, Keyframe { t: 1.5, v: 90.0 }]),
            y: None, scale: None, opacity: None,
        };
        let a = build_with(Some(moved), None);
        assert_eq!(input_of(&a, r"C:\pics\fade.png", 7).1, plain_still, "{a:?}");

        // a video clip with the same fade keeps its -ss/-to window
        let a = build_with(None, Some(fade()));
        assert_eq!(
            input_of(&a, r"C:\clips\base.mp4", 7).1,
            ["-ss", "2.000000", "-to", "5.000000", "-protocol_whitelist", "file", "-i"],
            "{a:?}"
        );
        assert!(!a.iter().any(|s| s == "-framerate"), "{a:?}");
    }

    /// The animated opacity multiplies the picture's own alpha, exactly as it
    /// does a drawtext text's.
    #[test]
    fn a_styled_text_with_opacity_keyframes_keeps_the_alpha_multiply() {
        let g = gen_media("g0", text_gen("Georgia", None, 48.0, false, false), 318, 126);
        let mut c = clip("c0", "g0", 0.0, 0.0, 3.0);
        c.keyframes = Some(ClipKeyframes {
            x: None, y: None, scale: None,
            opacity: Some(vec![Keyframe { t: 0.0, v: 0.0 }, Keyframe { t: 3.0, v: 1.0 }]),
        });
        let s = spec(vec![g], timeline(1920, 1080, Rational { num: 60, den: 1 }, vec![vtrack(vec![c])]), preset("mp4", "h264"), r"C:\o.mp4");
        let b = build_full(&s, &enc(), &FontTable::new(), &rasters(&[("g0", RASTER)])).unwrap();
        let fc = &b.filter_complex;
        assert!(!fc.contains("drawtext="), "{fc}");
        assert!(fc.contains("[0:v]setpts="), "{fc}");
        for needed in ["alphaextract", "blend=all_mode=multiply", "alphamerge"] {
            assert!(fc.contains(needed), "{needed}: {fc}");
        }
        let a = argstr(&b);
        assert!(a.windows(2).any(|w| w[0] == "-framerate" && w[1] == "60"), "{a:?}");
    }

    /// Every `-i`, the picture's included, is behind the file-only whitelist.
    #[test]
    fn a_styled_texts_picture_is_behind_the_file_only_whitelist() {
        let g = gen_media("g0", text_gen("Arial", None, 48.0, false, false), 318, 126);
        let v = media("m1", r"C:\clips\a.mp4", 1918, 1078, false);
        let tl = timeline(
            1280,
            720,
            Rational { num: 30, den: 1 },
            vec![vtrack_id("top", vec![clip("t", "g0", 0.5, 0.0, 1.0)]), vtrack_id("bot", vec![clip("b", "m1", 0.0, 0.0, 2.0)])],
        );
        let b = build_full(&spec(vec![g, v], tl, preset("mp4", "h264"), r"C:\o.mp4"), &enc(), &FontTable::new(), &rasters(&[("g0", RASTER)]))
            .unwrap();
        let a = argstr(&b);
        let inputs: Vec<usize> = a.iter().enumerate().filter(|(_, s)| *s == "-i").map(|(i, _)| i).collect();
        assert_eq!(inputs.len(), 2, "{a:?}");
        assert!(inputs.iter().any(|&i| a[i + 1] == RASTER), "{a:?}");
        for i in inputs {
            assert_eq!(&a[i - 2..i], INPUT_PROTOCOL_ARGS, "input {} is not behind the whitelist: {a:?}", a[i + 1]);
        }
    }

    /// The rate-parity check on the real sidecar: a 160x40 picture, red on its
    /// left half and transparent on its right, fades 1 -> 0 over a second on a
    /// blue solid in a 60 fps export. The output is exactly a second long, the
    /// right half shows the solid throughout, the left half starts red and
    /// ends near the solid, and the fade changes on EVERY output frame: read
    /// at image2's default 25 fps the blend would repeat frames (at most 13
    /// distinct levels in the first 30 frames instead of 30).
    #[test]
    fn real_ffmpeg_a_styled_text_picture_fades_at_the_export_rate() {
        let dir = case_dir("styled text rate");
        let png = dir.join("styled text.png");
        ffmpeg_ok(&[
            "-y", "-hide_banner", "-f", "lavfi", "-i", "color=c=red:s=160x40",
            "-vf", "format=rgba,geq=r='255':g='0':b='0':a='if(lt(X,80),255,0)'",
            "-frames:v", "1", png.to_str().unwrap(),
        ]);
        let base = gen_media("base", Generator::Solid { color: "#0000ff".into() }, 640, 360);
        let text = gen_media("g0", text_gen("Arial", None, 30.0, false, false), 160, 40);
        let mut top = clip("t", "g0", 0.0, 0.0, 1.0);
        top.keyframes = Some(ClipKeyframes {
            x: None, y: None, scale: None,
            opacity: Some(vec![Keyframe { t: 0.0, v: 1.0 }, Keyframe { t: 1.0, v: 0.0 }]),
        });
        let tl = timeline(
            640,
            360,
            Rational { num: 60, den: 1 },
            vec![vtrack_id("top", vec![top]), vtrack_id("bot", vec![clip("b", "base", 0.0, 0.0, 1.0)])],
        );
        let out = dir.join("fade.mp4");
        let mut p = preset("mp4", "h264");
        p.fps = FpsPreset::Custom(60.0);
        let s = spec(vec![base, text], tl, p, &out.to_string_lossy());
        let table = rasters(&[("g0", &png.to_string_lossy())]);
        // the preset asks for software, so this does not depend on the GPU
        let b = build_full(&s, &enc(), &FontTable::new(), &table).unwrap();
        assert!(b.text_payloads.is_empty());
        encode_built(&b, &out);

        let dur: f64 = String::from_utf8_lossy(
            &crate::jobs::ffmpeg::run(
                "ffprobe",
                &["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration", "-of", "default=nw=1:nk=1", out.to_str().unwrap()],
            )
            .unwrap()
            .stdout,
        )
        .trim()
        .parse()
        .unwrap();
        assert!((dur - 1.0).abs() < 1.0 / 60.0 + 1e-6, "duration {dur}");

        // Every frame as rgb24.
        let raw = crate::jobs::ffmpeg::command("ffmpeg")
            .unwrap()
            .args(["-hide_banner", "-loglevel", "error", "-i"])
            .arg(&out)
            .args(["-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
            .output()
            .unwrap()
            .stdout;
        let frame = 640 * 360 * 3;
        assert_eq!(raw.len() % frame, 0);
        let frames: Vec<&[u8]> = raw.chunks(frame).collect();
        assert!(frames.len() >= 59, "{} frames", frames.len());
        // Where the red half landed on frame 0.
        let f0 = frames[0];
        let red = |px: &[u8], i: usize| px[i] > 200 && px[i + 1] < 80 && px[i + 2] < 80;
        let (mut x0, mut y0, mut x1, mut y1) = (640usize, 360usize, 0usize, 0usize);
        for y in 0..360 {
            for x in 0..640 {
                if red(f0, (y * 640 + x) * 3) {
                    x0 = x0.min(x);
                    y0 = y0.min(y);
                    x1 = x1.max(x);
                    y1 = y1.max(y);
                }
            }
        }
        assert!(x1 > x0 + 20 && y1 > y0 + 10, "no red half on frame 0: {x0},{y0} {x1},{y1}");
        let w = x1 - x0 + 1;
        // inset by 3 px against chroma bleed at the edges
        let mean = |px: &[u8], xs: std::ops::Range<usize>, ch: usize| -> f64 {
            let (mut sum, mut n) = (0u64, 0u64);
            for y in y0 + 3..y1 - 2 {
                for x in xs.clone() {
                    sum += px[(y * 640 + x) * 3 + ch] as u64;
                    n += 1;
                }
            }
            sum as f64 / n as f64
        };
        let left = x0 + 3..x1 - 2;
        let right = x1 + 4..(x1 + w - 3).min(640);
        for (i, f) in frames.iter().enumerate() {
            assert!(mean(f, right.clone(), 2) > 180.0 && mean(f, right.clone(), 0) < 60.0, "right half not the solid at frame {i}");
        }
        assert!(mean(frames[0], left.clone(), 0) > 200.0, "the left half starts red");
        let last = frames[frames.len() - 1];
        assert!(mean(last, left.clone(), 0) < 40.0 && mean(last, left.clone(), 2) > 180.0, "the left half ends near the solid");
        let levels: std::collections::BTreeSet<i64> =
            frames[..30].iter().map(|f| mean(f, left.clone(), 0).round() as i64).collect();
        assert!(levels.len() >= 24, "the fade repeats frames: {} distinct levels {levels:?}", levels.len());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
