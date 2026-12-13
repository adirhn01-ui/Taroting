//! A styled text's picture for the video export (0.9.6). The WebView paints
//! the text with the preview's own layout and sends the PNG here as a RAW
//! body. It is written under %TEMP%\taroting-text-rasters\ and answered with
//! a key. `start_export` names keys only; every path is built here, so no
//! project string reaches a path. Zero cost unused: an empty map and a
//! timestamp; the folder is read for leftovers only on the first put of a run.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use tauri::http::HeaderMap;
use tauri::ipc::InvokeBody;
use tauri::State;
use xxhash_rust::xxh3::xxh3_64;

use crate::error::{AppError, Result};
use crate::export::builder::RasterTable;
use crate::export::model::ExportSpec;
use crate::project::schema::Generator;

/// The largest picture one call may carry. 8 MiB, the chunk size the image
/// saves already send through this WebView's raw IPC body; a styled caption's
/// PNG is tens of KB and a full-frame 4K one a few hundred KB.
pub const MAX_RASTER_BYTES: usize = 8 * 1024 * 1024;
/// = RASTER_MAX_SIDE in src/editor/media/styled-text.ts
pub const MAX_SIDE: u32 = 16_384;
/// = RASTER_MAX_AREA in src/editor/media/styled-text.ts
pub const MAX_AREA: u64 = 32_000_000;
/// How many pictures may wait for an export at once.
const MAX_HELD: usize = 4_096;
/// The bytes all WAITING pictures (put, not yet taken by an export) may add
/// up to. The command can be called at any time, so without a total a
/// misbehaving page could fill %TEMP% (4,096 x 8 MiB). An ordinary export
/// holds tens of KB per text.
const MAX_HELD_BYTES: u64 = 1024 * 1024 * 1024;
/// A file in the folder is a leftover only when it is older than this
/// process AND older than a day: a dev build and the installed app share
/// %TEMP%, and image2 reopens a looped still on every frame, so deleting
/// another live process's picture would break its running export.
const LEFTOVER_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const HEADER: &str = "x-taroting-raster";

const NOT_RAW: &str = "A styled text couldn't be prepared for the export: its picture must arrive as raw bytes.";
const TOO_LARGE: &str = "A styled text couldn't be prepared for the export: its picture is larger than 8 MB.";
const NOT_PNG: &str = "A styled text couldn't be prepared for the export: its picture isn't a PNG of the text's size.";
const TOO_MANY: &str =
    "A styled text couldn't be prepared for the export: too many pictures are waiting. Export again.";
const MISSING: &str = "A styled text's picture for this export is missing. Export again.";

/// A styled text's picture as `start_export` names it (`textRasters`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRasterRef {
    pub media_id: String,
    pub key: String,
}

struct Held {
    path: PathBuf,
    w: u32,
    h: u32,
    bytes: u64,
}

/// The pictures written and not yet taken by an export, by key.
pub struct TextRasters {
    held: Mutex<HashMap<String, Held>>,
    next: AtomicU64,
    /// Leftovers are older than this (and than LEFTOVER_AGE).
    started: SystemTime,
    swept: AtomicBool,
    dir: PathBuf,
    max_held_bytes: u64,
}

impl Default for TextRasters {
    fn default() -> Self {
        Self::with(folder(), MAX_HELD_BYTES)
    }
}

fn folder() -> PathBuf {
    std::env::temp_dir().join("taroting-text-rasters")
}

fn bad(msg: &str) -> AppError {
    AppError::BadInput(msg.to_string())
}

/// Lock that never panics: a poisoned lock only means another call panicked
/// mid-update, which `panic = "abort"` rules out in a release build. The map
/// is still a list of files this process wrote, so it stays usable.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// "<w>x<h>", each 1..=MAX_SIDE, w*h <= MAX_AREA.
fn parse_size(headers: &HeaderMap) -> Result<(u32, u32)> {
    let text = headers.get(HEADER).and_then(|v| v.to_str().ok()).ok_or_else(|| bad(NOT_PNG))?;
    let (w, h) = text.split_once('x').ok_or_else(|| bad(NOT_PNG))?;
    // `u32::from_str` takes a leading '+'; only plain digits are a size.
    let side = |s: &str| -> Option<u32> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse::<u32>().ok().filter(|v| (1..=MAX_SIDE).contains(v))
    };
    let (w, h) = (side(w).ok_or_else(|| bad(NOT_PNG))?, side(h).ok_or_else(|| bad(NOT_PNG))?);
    if u64::from(w) * u64::from(h) > MAX_AREA {
        return Err(bad(NOT_PNG));
    }
    Ok((w, h))
}

/// Raw body, <= MAX_RASTER_BYTES (a JSON body is refused, as image_save does).
fn accept(body: &InvokeBody) -> Result<&[u8]> {
    match body {
        InvokeBody::Raw(bytes) if bytes.len() <= MAX_RASTER_BYTES => Ok(bytes),
        InvokeBody::Raw(_) => Err(bad(TOO_LARGE)),
        InvokeBody::Json(_) => Err(bad(NOT_RAW)),
    }
}

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n'];

/// PNG signature + first chunk IHDR (length 13) with width/height == (w, h).
fn check_png(bytes: &[u8], w: u32, h: u32) -> Result<()> {
    let be = |at: usize| -> Option<u32> {
        let b: [u8; 4] = bytes.get(at..at + 4)?.try_into().ok()?;
        Some(u32::from_be_bytes(b))
    };
    let ok = bytes.get(..8) == Some(&PNG_SIGNATURE[..])
        && be(8) == Some(13)
        && bytes.get(12..16) == Some(&b"IHDR"[..])
        && be(16) == Some(w)
        && be(20) == Some(h);
    if ok {
        Ok(())
    } else {
        Err(bad(NOT_PNG))
    }
}

/// ^[0-9a-f]{16}$
fn is_key(s: &str) -> bool {
    s.len() == 16 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl TextRasters {
    fn with(dir: PathBuf, max_held_bytes: u64) -> Self {
        Self {
            held: Mutex::new(HashMap::new()),
            next: AtomicU64::new(0),
            started: SystemTime::now(),
            swept: AtomicBool::new(false),
            dir,
            max_held_bytes,
        }
    }

    /// A picture store in its own folder with its own total (the tests).
    #[cfg(test)]
    pub(crate) fn in_dir(dir: PathBuf, max_held_bytes: u64) -> Self {
        Self::with(dir, max_held_bytes)
    }

    /// The key of the `n`th put of this run. Only unique: it is never used as
    /// a capability, the map lookup is what authorises.
    fn key_for(&self, n: u64) -> String {
        let nanos = self.started.duration_since(UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
        let seed = [nanos.to_le_bytes(), n.to_le_bytes()].concat();
        format!("{:016x}", xxh3_64(&seed))
    }

    /// Writes <dir>\<key>.png.part, then renames it to <key>.png; a failure
    /// removes the .part. The lock is held throughout, so the limits cannot be
    /// overshot by two puts at once (the export dialog sends one at a time).
    fn put(&self, bytes: &[u8], w: u32, h: u32) -> Result<String> {
        check_png(bytes, w, h)?;
        self.sweep_once();
        let mut held = lock(&self.held);
        let waiting: u64 = held.values().map(|p| p.bytes).sum();
        if held.len() >= MAX_HELD || waiting + bytes.len() as u64 > self.max_held_bytes {
            return Err(bad(TOO_MANY));
        }
        let key = loop {
            let k = self.key_for(self.next.fetch_add(1, Ordering::Relaxed));
            if !held.contains_key(&k) {
                break k;
            }
        };
        std::fs::create_dir_all(&self.dir)?;
        let path = self.dir.join(format!("{key}.png"));
        let part = self.dir.join(format!("{key}.png.part"));
        let written = std::fs::File::create(&part)
            .and_then(|mut f| f.write_all(bytes))
            .and_then(|()| std::fs::rename(&part, &path));
        if let Err(e) = written {
            let _ = std::fs::remove_file(&part);
            return Err(e.into());
        }
        held.insert(key.clone(), Held { path, w, h, bytes: bytes.len() as u64 });
        Ok(key)
    }

    /// Forget pictures and delete their files. Unknown or ill-shaped keys are
    /// ignored: only a file this store wrote is ever deleted.
    pub fn discard(&self, keys: &[String]) {
        let gone: Vec<Held> = {
            let mut held = lock(&self.held);
            keys.iter().filter(|k| is_key(k)).filter_map(|k| held.remove(k.as_str())).collect()
        };
        for p in gone {
            let _ = std::fs::remove_file(&p.path);
        }
    }

    /// Moves the picture out of the map: the export owns it from here.
    pub(crate) fn take(&self, key: &str) -> Option<(PathBuf, u32, u32)> {
        if !is_key(key) {
            return None;
        }
        lock(&self.held).remove(key).map(|p| (p.path, p.w, p.h))
    }

    /// First put of the run: delete `*.png` / `*.png.part` files in the folder
    /// modified before both `started` and now - LEFTOVER_AGE.
    fn sweep_once(&self) {
        if self.swept.swap(true, Ordering::AcqRel) {
            return;
        }
        let Ok(entries) = std::fs::read_dir(&self.dir) else { return };
        let cutoff = SystemTime::now().checked_sub(LEFTOVER_AGE);
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !(name.ends_with(".png") || name.ends_with(".png.part")) {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            let Ok(modified) = meta.modified() else { continue };
            let old = modified < self.started && cutoff.is_some_and(|c| modified < c);
            if meta.is_file() && old {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }

    /// `put` for the export's own tests, which must hold a real picture.
    #[cfg(test)]
    pub(crate) fn put_for_test(&self, bytes: &[u8], w: u32, h: u32) -> String {
        self.put(bytes, w, h).expect("a test picture")
    }

    #[cfg(test)]
    fn dir(&self) -> &std::path::Path {
        &self.dir
    }
}

/// Every step touches the disk, so none of it runs on the async runtime's own
/// threads.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| AppError::BadInput(format!("A styled text couldn't be prepared for the export: {e}")))?
}

/// Take a styled text's PNG (raw body, its size in the `x-taroting-raster`
/// header as "<w>x<h>") and answer its key.
#[tauri::command]
pub async fn export_text_raster(
    state: State<'_, Arc<TextRasters>>,
    request: tauri::ipc::Request<'_>,
) -> Result<String> {
    let (w, h) = parse_size(request.headers())?;
    // The one copy: the write runs on a blocking thread that must own it.
    let bytes = accept(request.body())?.to_vec();
    let rasters = Arc::clone(&state);
    blocking(move || rasters.put(&bytes, w, h)).await
}

/// Forget pictures that will not be exported. Idempotent.
#[tauri::command]
pub async fn export_text_raster_discard(state: State<'_, Arc<TextRasters>>, keys: Vec<String>) -> Result<()> {
    let rasters = Arc::clone(&state);
    blocking(move || {
        rasters.discard(&keys);
        Ok(())
    })
    .await
}

/// start_export's step: every ref resolved, or a BadInput with everything it
/// took deleted again. Checks: key shape; the key is held; no media id twice;
/// the media exists and is a Text generator; the picture is exactly
/// media.width x media.height. On a refusal the refs not reached yet are
/// discarded too: a refused export leaves no picture waiting.
pub(crate) fn resolve(state: &TextRasters, spec: &ExportSpec, refs: &[TextRasterRef]) -> Result<RasterTable> {
    let mut table = RasterTable::default();
    let mut seen: HashSet<&str> = HashSet::new();
    for (i, r) in refs.iter().enumerate() {
        let ok = is_key(&r.key)
            && match state.take(&r.key) {
                Some((path, w, h)) => {
                    let first = seen.insert(r.media_id.as_str());
                    if first {
                        // Into the table at once, so a refusal below deletes it too.
                        table.insert(&r.media_id, path);
                    } else {
                        // A second picture for one media: the first stays in the
                        // table (and is deleted with it), this one goes now.
                        let _ = std::fs::remove_file(&path);
                    }
                    let fits = spec.media.iter().find(|m| m.id == r.media_id).is_some_and(|m| {
                        matches!(m.generator, Some(Generator::Text { .. }))
                            && m.width == Some(w)
                            && m.height == Some(h)
                    });
                    fits && first
                }
                None => false,
            };
        if !ok {
            table.remove_files();
            let rest: Vec<String> = refs[i + 1..].iter().map(|r| r.key.clone()).collect();
            state.discard(&rest);
            return Err(bad(MISSING));
        }
    }
    Ok(table)
}

/// None / empty: an empty table, the state untouched (every unstyled export).
pub(crate) fn rasters_for(state: &TextRasters, spec: &ExportSpec, refs: Option<Vec<TextRasterRef>>) -> Result<RasterTable> {
    match refs {
        Some(refs) if !refs.is_empty() => resolve(state, spec, &refs),
        _ => Ok(RasterTable::default()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::export::model::*;
    use crate::project::schema::*;
    use std::path::Path;
    use tauri::http::HeaderValue;

    /// A private, empty folder for one test.
    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("taroting text raster {tag} {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// The first 33 bytes of a PNG of `w x h` (signature + IHDR) and a tail:
    /// all `check_png` reads.
    pub(crate) fn png_head(w: u32, h: u32) -> Vec<u8> {
        let mut b = PNG_SIGNATURE.to_vec();
        b.extend(13u32.to_be_bytes());
        b.extend(b"IHDR");
        b.extend(w.to_be_bytes());
        b.extend(h.to_be_bytes());
        b.extend([8, 6, 0, 0, 0]);
        b.extend([0, 0, 0, 0]); // crc, unread
        b.extend(b"rest of the file");
        b
    }

    fn headers(v: Option<&str>) -> HeaderMap {
        let mut h = HeaderMap::new();
        if let Some(v) = v {
            h.insert(HEADER, HeaderValue::from_str(v).unwrap());
        }
        h
    }

    fn msg<T: std::fmt::Debug>(r: Result<T>) -> String {
        r.expect_err("must be refused").to_string()
    }

    fn files_in(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(dir)
            .map(|e| e.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default();
        v.sort();
        v
    }

    #[test]
    fn text_raster_parse_size_takes_only_a_sane_box() {
        assert_eq!(parse_size(&headers(Some("4x2"))).unwrap(), (4, 2));
        assert_eq!(parse_size(&headers(Some("16384x1"))).unwrap(), (16384, 1));
        assert_eq!(parse_size(&headers(Some("5000x6400"))).unwrap(), (5000, 6400), "exactly 32 Mpx");
        for bad in [None, Some("0x5"), Some("5x0"), Some("16385x1"), Some("8000x8000"), Some("ax2"), Some("+4x2"),
            Some("4x-2"), Some("4 x2"), Some("4x2x3"), Some("4"), Some(""), Some("x"), Some("99999999999x1")]
        {
            assert_eq!(msg(parse_size(&headers(bad))), NOT_PNG, "{bad:?}");
        }
    }

    #[test]
    fn text_raster_accept_takes_a_raw_body_of_at_most_eight_mib() {
        assert_eq!(accept(&InvokeBody::Raw(vec![1, 2, 3])).unwrap(), &[1, 2, 3]);
        assert!(accept(&InvokeBody::Raw(vec![0; MAX_RASTER_BYTES])).is_ok());
        assert_eq!(msg(accept(&InvokeBody::Raw(vec![0; MAX_RASTER_BYTES + 1]))), TOO_LARGE);
        assert_eq!(msg(accept(&InvokeBody::Json(serde_json::json!([137, 80, 78, 71])))), NOT_RAW);
        assert!(TOO_LARGE.ends_with("larger than 8 MB."));
    }

    #[test]
    fn text_raster_check_png_reads_the_signature_and_the_first_ihdr() {
        let good = png_head(160, 40);
        check_png(&good, 160, 40).unwrap();
        let mut sig = good.clone();
        sig[1] = b'J';
        assert_eq!(msg(check_png(&sig, 160, 40)), NOT_PNG, "signature");
        let mut chunk = good.clone();
        chunk[12..16].copy_from_slice(b"tEXt");
        assert_eq!(msg(check_png(&chunk, 160, 40)), NOT_PNG, "first chunk not IHDR");
        let mut len = good.clone();
        len[11] = 14;
        assert_eq!(msg(check_png(&len, 160, 40)), NOT_PNG, "IHDR length");
        for (w, h) in [(161, 40), (159, 40), (160, 41), (160, 39), (40, 160)] {
            assert_eq!(msg(check_png(&good, w, h)), NOT_PNG, "{w}x{h}");
        }
        for n in 0..24 {
            assert!(check_png(&good[..n], 160, 40).is_err(), "truncated at {n}");
        }
    }

    #[test]
    fn text_raster_keys_are_sixteen_lowercase_hex() {
        assert!(is_key("0123456789abcdef"));
        for k in ["0123456789ABCDEF", "0123456789abcde", "0123456789abcdef0", "..\\x", "0123456789abcdeg", ""] {
            assert!(!is_key(k), "{k}");
        }
        let s = TextRasters::in_dir(scratch("keys"), MAX_HELD_BYTES);
        assert!(is_key(&s.key_for(0)) && is_key(&s.key_for(u64::MAX)));
        assert_ne!(s.key_for(0), s.key_for(1));
        let _ = std::fs::remove_dir_all(s.dir());
    }

    #[test]
    fn text_raster_put_then_take_moves_the_file_out() {
        let s = TextRasters::in_dir(scratch("put take"), MAX_HELD_BYTES);
        let bytes = png_head(4, 2);
        let key = s.put(&bytes, 4, 2).unwrap();
        assert!(is_key(&key));
        let (path, w, h) = s.take(&key).expect("held");
        assert_eq!((w, h), (4, 2));
        assert_eq!(path, s.dir().join(format!("{key}.png")));
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert!(s.take(&key).is_none(), "moved: a second take finds nothing");
        assert_eq!(files_in(s.dir()), [format!("{key}.png")], "no .part left");
        // a put of the wrong size writes nothing
        assert_eq!(msg(s.put(&bytes, 4, 3)), NOT_PNG);
        assert_eq!(files_in(s.dir()).len(), 1);
        let _ = std::fs::remove_dir_all(s.dir());
    }

    #[test]
    fn text_raster_discard_deletes_and_ignores_strangers() {
        let s = TextRasters::in_dir(scratch("discard"), MAX_HELD_BYTES);
        let a = s.put(&png_head(4, 2), 4, 2).unwrap();
        let b = s.put(&png_head(4, 2), 4, 2).unwrap();
        // A file of the right shape this store never wrote must survive.
        let stranger = "00000000000000aa";
        std::fs::write(s.dir().join(format!("{stranger}.png")), b"x").unwrap();
        s.discard(&[a.clone(), "..\\x".into(), "ABCDEF0123456789".into(), stranger.into(), a.clone()]);
        assert!(s.take(&a).is_none());
        assert_eq!(files_in(s.dir()), [format!("{stranger}.png"), format!("{b}.png")]);
        s.discard(&[b.clone()]);
        s.discard(&[b.clone()]); // idempotent
        assert_eq!(files_in(s.dir()), [format!("{stranger}.png")]);
        let _ = std::fs::remove_dir_all(s.dir());
    }

    #[test]
    fn text_raster_a_failed_put_leaves_no_part() {
        let s = TextRasters::in_dir(scratch("failed put"), MAX_HELD_BYTES);
        // The next key's final name is taken by a folder, so the rename fails
        // after the .part was written.
        let next = s.key_for(0);
        std::fs::create_dir_all(s.dir().join(format!("{next}.png"))).unwrap();
        assert!(s.put(&png_head(4, 2), 4, 2).is_err());
        assert_eq!(files_in(s.dir()), [format!("{next}.png")], "only the blocking folder");
        assert!(s.take(&next).is_none(), "a failed put holds nothing");
        // the store still works afterwards
        let k = s.put(&png_head(4, 2), 4, 2).unwrap();
        assert!(s.take(&k).is_some());
        let _ = std::fs::remove_dir_all(s.dir());
    }

    #[test]
    fn text_raster_sweep_once_spares_live_files_and_runs_once() {
        let s = TextRasters::in_dir(scratch("sweep"), MAX_HELD_BYTES);
        let set = |name: &str, age: Duration| {
            let p = s.dir().join(name);
            std::fs::write(&p, b"x").unwrap();
            let f = std::fs::File::options().write(true).open(&p).unwrap();
            f.set_modified(SystemTime::now() - age).unwrap();
            p
        };
        let day = 24 * 60 * 60;
        let old_png = set("0000000000000001.png", Duration::from_secs(2 * day));
        let old_part = set("0000000000000002.png.part", Duration::from_secs(2 * day));
        // An hour before this store started: another live process's picture.
        let live = s.dir().join("0000000000000003.png");
        std::fs::write(&live, b"x").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&live)
            .unwrap()
            .set_modified(s.started - Duration::from_secs(3600))
            .unwrap();
        let other = set("notes.txt", Duration::from_secs(2 * day));
        s.sweep_once();
        assert!(!old_png.exists() && !old_part.exists(), "{:?}", files_in(s.dir()));
        assert!(live.exists(), "a picture younger than a day is kept");
        assert!(other.exists(), "only pictures are swept");
        // Only the first call reads the folder.
        let later = set("0000000000000004.png", Duration::from_secs(2 * day));
        s.sweep_once();
        let _ = s.put(&png_head(4, 2), 4, 2).unwrap();
        assert!(later.exists(), "the sweep ran once");
        let _ = std::fs::remove_dir_all(s.dir());
    }

    #[test]
    fn text_raster_waiting_pictures_have_a_total() {
        let one = png_head(4, 2).len() as u64;
        let s = TextRasters::in_dir(scratch("held bytes"), 2 * one);
        let a = s.put(&png_head(4, 2), 4, 2).unwrap();
        let _b = s.put(&png_head(4, 2), 4, 2).unwrap();
        let before = files_in(s.dir());
        assert_eq!(msg(s.put(&png_head(4, 2), 4, 2)), TOO_MANY);
        assert_eq!(files_in(s.dir()), before, "a refused put writes nothing");
        // A take hands the bytes to the export: the next put fits again.
        assert!(s.take(&a).is_some());
        assert!(s.put(&png_head(4, 2), 4, 2).is_ok());
        let _ = std::fs::remove_dir_all(s.dir());
    }

    fn text_media(id: &str, w: u32, h: u32) -> MediaRef {
        MediaRef {
            id: id.into(), path: "Text".into(), size: 0, mtime_ms: 0,
            kind: "image".into(), duration: 0.0, fps: None,
            width: Some(w), height: Some(h),
            container: None, vcodec: None, acodec: None, pix_fmt: None,
            bit_depth: None, has_audio: false, audio_rate: None, audio_channels: None,
            generator: Some(Generator::Text {
                text: "Hello world".into(), font_family: "Arial".into(), font_id: None, size_px: 48.0,
                color: "#ffffff".into(), bold: false, italic: false,
            }),
            no_autorotate: None,
            drop_inband_headers: None,
        }
    }

    fn spec_with(media: Vec<MediaRef>) -> ExportSpec {
        ExportSpec {
            kind: None,
            replace_original: false,
            media,
            timeline: Timeline { fps: Rational { num: 30, den: 1 }, width: 640, height: 360, tracks: vec![], markers: vec![] },
            preset: ExportPreset {
                format: "mp4".into(),
                vcodec: "h264".into(),
                resolution: ResolutionPreset::Named("original".into()),
                fps: FpsPreset::Original("original".into()),
                video_bitrate: BitratePreset::Auto(AutoTag::Auto),
                audio_bitrate: BitratePreset::Auto(AutoTag::Auto),
                use_hardware: false,
            },
            out_path: r"C:\o.mp4".into(),
        }
    }

    fn r(media_id: &str, key: &str) -> TextRasterRef {
        TextRasterRef { media_id: media_id.into(), key: key.into() }
    }

    #[test]
    fn text_raster_resolve_hands_over_exactly_the_named_pictures() {
        let s = TextRasters::in_dir(scratch("resolve ok"), MAX_HELD_BYTES);
        let mut solid = text_media("s", 4, 2);
        solid.generator = Some(Generator::Solid { color: "#000000".into() });
        let spec = spec_with(vec![text_media("t1", 4, 2), text_media("t2", 6, 3), solid]);
        let k1 = s.put(&png_head(4, 2), 4, 2).unwrap();
        let k2 = s.put(&png_head(6, 3), 6, 3).unwrap();
        let table = resolve(&s, &spec, &[r("t1", &k1), r("t2", &k2)]).unwrap();
        assert_eq!(table.get("t1"), Some(&s.dir().join(format!("{k1}.png"))));
        assert_eq!(table.get("t2"), Some(&s.dir().join(format!("{k2}.png"))));
        assert!(table.get("s").is_none());
        assert!(s.take(&k1).is_none() && s.take(&k2).is_none(), "the export owns them now");
        table.remove_files();
        assert!(files_in(s.dir()).is_empty());
        let _ = std::fs::remove_dir_all(s.dir());
    }

    #[test]
    fn text_raster_resolve_refuses_and_deletes_what_it_took() {
        let s = TextRasters::in_dir(scratch("resolve bad"), MAX_HELD_BYTES);
        let mut solid = text_media("s", 4, 2);
        solid.generator = Some(Generator::Solid { color: "#000000".into() });
        let spec = spec_with(vec![text_media("t1", 4, 2), text_media("t2", 4, 2), text_media("t3", 4, 2), solid]);
        // (why, a crafted key, or the size of a real picture; the media it
        // names). The ref after it names t3, which no case names, so each case
        // is refused for its own reason and not for a duplicate it makes.
        let cases: [(&str, std::result::Result<&str, (u32, u32)>, &str); 8] = [
            ("a path for a key", Ok("..\\x"), "t2"),
            ("an uppercase key", Ok("ABCDEF0123456789"), "t2"),
            ("an unknown key", Ok("0123456789abcdef"), "t2"),
            ("a solid", Err((4, 2)), "s"),
            ("a missing media", Err((4, 2)), "nope"),
            ("the same media twice", Err((4, 2)), "t1"),
            ("a width that is not the media's", Err((5, 2)), "t2"),
            ("a height that is not the media's", Err((4, 3)), "t2"),
        ];
        for (why, key, media) in cases {
            let first = s.put(&png_head(4, 2), 4, 2).unwrap();
            let bad_key = match key {
                Ok(k) => k.to_string(),
                Err((w, h)) => s.put(&png_head(w, h), w, h).unwrap(),
            };
            let after = s.put(&png_head(4, 2), 4, 2).unwrap();
            let refs = [r("t1", &first), r(media, &bad_key), r("t3", &after)];
            assert_eq!(msg(resolve(&s, &spec, &refs)), MISSING, "{why}");
            assert!(files_in(s.dir()).is_empty(), "{why}: left {:?}", files_in(s.dir()));
            assert!(s.take(&first).is_none() && s.take(&after).is_none(), "{why}: nothing waits");
        }
        let _ = std::fs::remove_dir_all(s.dir());
    }

    #[test]
    fn text_raster_rasters_for_without_refs_touches_nothing() {
        let s = TextRasters::in_dir(scratch("rasters for"), MAX_HELD_BYTES);
        let spec = spec_with(vec![text_media("t1", 4, 2)]);
        let k = s.put(&png_head(4, 2), 4, 2).unwrap();
        assert!(rasters_for(&s, &spec, None).unwrap().is_empty());
        assert!(rasters_for(&s, &spec, Some(vec![])).unwrap().is_empty());
        assert!(s.take(&k).is_some(), "a held picture stays held");
        let _ = std::fs::remove_dir_all(s.dir());
    }

    #[test]
    fn text_raster_refs_arrive_in_camel_case() {
        let v: Vec<TextRasterRef> =
            serde_json::from_str(r#"[{"mediaId":"m1","key":"0123456789abcdef"}]"#).unwrap();
        assert_eq!((v[0].media_id.as_str(), v[0].key.as_str()), ("m1", "0123456789abcdef"));
    }
}
