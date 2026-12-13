//! What the viewer's menu and "Replace the original" do to a file outside the
//! app: send it to the Recycle Bin, or make a picture the desktop background.
//!
//! Both are the owner's files, so each starts with a plain check of the path
//! (spelled in full, not a device, an existing file) and only then asks
//! Windows. Neither ever shows a Windows window of its own: what went wrong
//! comes back as words for the app's toast.

use std::path::{Component, Path};

use crate::error::{AppError, Result};

/// The picture types Windows draws as a desktop background. One line, as the
/// viewer's menu compares its own list against this one.
pub const BACKGROUND_EXTENSIONS: [&str; 10] = ["jpg", "jpeg", "jpe", "jfif", "png", "bmp", "dib", "gif", "tif", "tiff"];

/// Move one file to the Recycle Bin, or fail and leave it exactly where it
/// is. Never deletes outright.
pub fn recycle(path: &Path) -> Result<()> {
    recycle_with(path, crate::debug::autotest_mode(), &crate::debug::autotest_root(), send_to_bin)
}

/// The viewer's Delete. On the blocking pool: the shell's file operation can
/// take a while on a slow drive, and the UI thread never waits on it.
#[tauri::command]
pub async fn recycle_file(path: String) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || recycle(Path::new(&path)))
        .await
        .map_err(|e| AppError::BadInput(format!("the delete could not start: {e}")))?
}

/// The viewer's "Set as desktop background".
#[tauri::command]
pub async fn set_desktop_background(path: String) -> Result<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = background_source(&path)?;
        apply_background(p)
    })
    .await
    .map_err(|e| AppError::BadInput(format!("the background could not be set: {e}")))?
}

/// `recycle`'s body with the two outside parts handed in, so a test never
/// reaches the real Recycle Bin: whether this is the in-app test run and
/// where its scratch folder is, and the call that really sends the file.
fn recycle_with(
    path: &Path,
    autotest: bool,
    root: &Path,
    send: impl FnOnce(&Path) -> Result<()>,
) -> Result<()> {
    check_file(path)?;
    if removes_outright(autotest, root, path) {
        return Ok(std::fs::remove_file(path)?);
    }
    send(path)?;
    // Whatever Windows answered, a file still at its path was not recycled.
    if std::fs::symlink_metadata(path).is_ok() {
        return Err(AppError::BadInput("Windows left it where it is".into()));
    }
    Ok(())
}

/// The in-app test run removes its own scratch files outright, so it never
/// fills the owner's Recycle Bin. Only there: any other file still goes to
/// the bin in that run. The same rule as the store's test-file removal:
/// lexical containment with case folded, and `.` or `..` refused so a path
/// cannot climb out of the folder.
fn removes_outright(autotest: bool, root: &Path, path: &Path) -> bool {
    if !autotest || !path.is_absolute() {
        return false;
    }
    if path.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return false;
    }
    inside_folded(&root.to_string_lossy(), &path.to_string_lossy())
}

/// Whether `path` is below `dir`, compared with `/` as `\` and case folded.
fn inside_folded(dir: &str, path: &str) -> bool {
    let fold = |s: &str| s.replace('/', "\\").to_lowercase();
    let dir = fold(dir);
    let dir = dir.trim_end_matches('\\');
    if dir.is_empty() {
        return false;
    }
    fold(path).starts_with(&format!("{dir}\\"))
}

/// The name a refusal shows: the file's own name, else the whole path.
fn shown(path: &Path) -> String {
    match path.file_name() {
        Some(name) => name.to_string_lossy().into_owned(),
        None => path.display().to_string(),
    }
}

/// The shape of the path before anything reads it: spelled in full, on a
/// drive or a share, not a device, no `.` or `..` in it.
fn check_shape(path: &Path) -> Result<()> {
    let text = path.to_string_lossy();
    if text.is_empty() {
        return Err(AppError::BadInput("no file was given".into()));
    }
    if text.contains('\0') || crate::media::source::is_device_path(&text) {
        return Err(AppError::BadInput(format!("{} is not a file", shown(path))));
    }
    let climbs = path.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir));
    if !path.is_absolute() || climbs || !crate::media::source::is_file_namespace(path) {
        return Err(AppError::BadInput(format!("{} is not a full path to a file", path.display())));
    }
    Ok(())
}

/// The gate before a recycle: the shape, then an existing plain file. A link
/// is refused even when it points at a file, so what goes to the bin is
/// always the file the viewer showed, never a link standing in for it.
fn check_file(path: &Path) -> Result<()> {
    check_shape(path)?;
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(()),
        Ok(meta) if meta.is_dir() => Err(AppError::BadInput(format!("{} is a folder, not a file", shown(path)))),
        Ok(_) => Err(AppError::BadInput(format!("{} is a link to another place, not a file", shown(path)))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Err(AppError::BadInput(format!("{} is no longer there", shown(path))))
        }
        Err(e) => Err(e.into()),
    }
}

/// The gate before a background: an existing file of a type Windows draws.
fn background_source(path: &str) -> Result<&Path> {
    let p = Path::new(path);
    check_shape(p)?;
    let ext = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !BACKGROUND_EXTENSIONS.contains(&ext.as_str()) {
        return Err(AppError::BadInput(
            "only JPEG, PNG, BMP, GIF and TIFF pictures can be a desktop background".into(),
        ));
    }
    match std::fs::metadata(p) {
        Ok(meta) if meta.is_file() => Ok(p),
        Ok(_) => Err(AppError::BadInput(format!("{} is a folder, not a picture", shown(p)))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Err(AppError::BadInput(format!("{} is no longer there", shown(p))))
        }
        Err(e) => Err(e.into()),
    }
}

/// The real send to the Recycle Bin. No test calls this.
#[cfg(windows)]
fn send_to_bin(path: &Path) -> Result<()> {
    // The shell's file operation works only in a single-threaded apartment,
    // and a pool thread may already be in the other kind. So it gets a
    // thread of its own, whose apartment is ours to set up and tear down.
    let owned = path.to_path_buf();
    std::thread::Builder::new()
        .name("recycle".into())
        .spawn(move || win::recycle_on_sta(&owned))
        .map_err(AppError::Io)?
        .join()
        .map_err(|_| AppError::BadInput("the delete stopped unexpectedly".into()))?
}

#[cfg(not(windows))]
fn send_to_bin(_path: &Path) -> Result<()> {
    Err(AppError::BadInput("there is no Recycle Bin on this system".into()))
}

/// The real background change. No test calls this.
#[cfg(windows)]
fn apply_background(path: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPIF_SENDCHANGE, SPIF_UPDATEINIFILE, SPI_SETDESKWALLPAPER,
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    // SAFETY: `wide` is a NUL-terminated UTF-16 path that outlives the call;
    // Windows only reads it.
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_SETDESKWALLPAPER,
            0,
            wide.as_ptr() as *mut core::ffi::c_void,
            SPIF_UPDATEINIFILE | SPIF_SENDCHANGE,
        )
    };
    if ok == 0 {
        return Err(AppError::BadInput("Windows did not accept it as the desktop background".into()));
    }
    Ok(())
}

#[cfg(not(windows))]
fn apply_background(_path: &Path) -> Result<()> {
    Err(AppError::BadInput("setting the desktop background is not available on this system".into()))
}

#[cfg(windows)]
mod win {
    use std::path::Path;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, Ordering};
    use std::sync::Arc;

    use windows::core::{IUnknown, IUnknown_Vtbl, Interface, GUID, HRESULT, HSTRING, PCWSTR};
    use windows::Win32::Foundation::{
        E_ABORT, E_NOINTERFACE, E_POINTER, ERROR_ACCESS_DENIED, S_OK, ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
        COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{
        FileOperation, IFileOperation, IFileOperationProgressSink,
        IFileOperationProgressSink_Vtbl,
        IShellItem, SHCreateItemFromParsingName, COPYENGINE_E_ACCESS_DENIED_SRC,
        COPYENGINE_E_RECYCLE_BIN_NOT_FOUND, COPYENGINE_E_RECYCLE_FORCE_NUKE,
        COPYENGINE_E_RECYCLE_PATH_TOO_LONG, COPYENGINE_E_RECYCLE_SIZE_TOO_BIG,
        COPYENGINE_E_SHARING_VIOLATION_SRC, FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE, FOF_ALLOWUNDO,
        FOF_NO_UI, TSF_DELETE_RECYCLE_IF_POSSIBLE,
    };

    use crate::error::{AppError, Result};

    /// Why the bin refused, as the user reads it.
    const NO_BIN: &str = "this drive has no Recycle Bin, or the file is too big for it, so it was not deleted";
    const IN_USE: &str = "it is open in another program";
    const NOT_ALLOWED: &str = "Windows does not allow deleting it";

    /// Watches the one delete. The shell asks `PreDeleteItem` before it
    /// touches the file and says in the flags whether the file will go to the
    /// bin; without that flag it would be deleted for good (a drive with no
    /// bin, a file larger than the bin), so the sink stops it there.
    ///
    /// A COM object built by hand (the crate's `implement` macro needs the
    /// `windows-core` crate named as a dependency of its own): the vtable
    /// pointer first, so the interface pointer is the object's address, and
    /// a reference count that frees the box when the shell lets go of it.
    #[repr(C)]
    struct Sink {
        vtable: *const IFileOperationProgressSink_Vtbl,
        count: AtomicU32,
        refused: Arc<AtomicBool>,
        result: Arc<AtomicI32>,
    }

    static SINK_VTABLE: IFileOperationProgressSink_Vtbl = IFileOperationProgressSink_Vtbl {
        base__: IUnknown_Vtbl { QueryInterface: query_interface, AddRef: add_ref, Release: release },
        StartOperations: nothing,
        FinishOperations: finish_operations,
        PreRenameItem: pre_rename,
        PostRenameItem: post_rename,
        PreMoveItem: pre_move_or_copy,
        PostMoveItem: post_move_or_copy,
        PreCopyItem: pre_move_or_copy,
        PostCopyItem: post_move_or_copy,
        PreDeleteItem: pre_delete,
        PostDeleteItem: post_delete,
        PreNewItem: pre_new,
        PostNewItem: post_new,
        UpdateProgress: update_progress,
        ResetTimer: nothing,
        PauseTimer: nothing,
        ResumeTimer: nothing,
    };

    impl Sink {
        fn new_interface(refused: Arc<AtomicBool>, result: Arc<AtomicI32>) -> IFileOperationProgressSink {
            let raw = Box::into_raw(Box::new(Sink { vtable: &SINK_VTABLE, count: AtomicU32::new(1), refused, result }));
            // SAFETY: `raw` is a live Sink whose first field is its vtable, and
            // the one reference counted at birth is the one handed over here.
            unsafe { IFileOperationProgressSink::from_raw(raw as *mut c_void) }
        }
    }

    unsafe extern "system" fn query_interface(this: *mut c_void, iid: *const GUID, out: *mut *mut c_void) -> HRESULT {
        if out.is_null() {
            return E_POINTER;
        }
        // SAFETY: COM hands over a live object of ours and valid pointers.
        unsafe {
            if !iid.is_null() && (*iid == IUnknown::IID || *iid == IFileOperationProgressSink::IID) {
                add_ref(this);
                *out = this;
                S_OK
            } else {
                *out = std::ptr::null_mut();
                E_NOINTERFACE
            }
        }
    }

    unsafe extern "system" fn add_ref(this: *mut c_void) -> u32 {
        // SAFETY: `this` is a live Sink (see `new_interface`).
        unsafe { (*(this as *const Sink)).count.fetch_add(1, Ordering::Relaxed) + 1 }
    }

    unsafe extern "system" fn release(this: *mut c_void) -> u32 {
        // SAFETY: `this` is a Sink made by `new_interface`; the last release
        // frees it, and nothing touches it after that.
        unsafe {
            let left = (*(this as *const Sink)).count.fetch_sub(1, Ordering::AcqRel).wrapping_sub(1);
            if left == 0 {
                drop(Box::from_raw(this as *mut Sink));
            }
            left
        }
    }

    unsafe extern "system" fn pre_delete(this: *mut c_void, flags: u32, _item: *mut c_void) -> HRESULT {
        if flags & TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32 == 0 {
            // SAFETY: `this` is a live Sink.
            unsafe { (*(this as *const Sink)).refused.store(true, Ordering::SeqCst) };
            return E_ABORT;
        }
        S_OK
    }

    unsafe extern "system" fn post_delete(
        this: *mut c_void,
        _flags: u32,
        _item: *mut c_void,
        hr: HRESULT,
        _created: *mut c_void,
    ) -> HRESULT {
        // SAFETY: `this` is a live Sink.
        unsafe { (*(this as *const Sink)).result.store(hr.0, Ordering::SeqCst) };
        S_OK
    }

    // The rest of the interface: nothing to watch, so each says go on.
    unsafe extern "system" fn nothing(_this: *mut c_void) -> HRESULT {
        S_OK
    }
    unsafe extern "system" fn finish_operations(_this: *mut c_void, _hr: HRESULT) -> HRESULT {
        S_OK
    }
    unsafe extern "system" fn pre_rename(_this: *mut c_void, _f: u32, _i: *mut c_void, _n: PCWSTR) -> HRESULT {
        S_OK
    }
    unsafe extern "system" fn post_rename(
        _this: *mut c_void,
        _f: u32,
        _i: *mut c_void,
        _n: PCWSTR,
        _hr: HRESULT,
        _c: *mut c_void,
    ) -> HRESULT {
        S_OK
    }
    unsafe extern "system" fn pre_move_or_copy(
        _this: *mut c_void,
        _f: u32,
        _i: *mut c_void,
        _d: *mut c_void,
        _n: PCWSTR,
    ) -> HRESULT {
        S_OK
    }
    unsafe extern "system" fn post_move_or_copy(
        _this: *mut c_void,
        _f: u32,
        _i: *mut c_void,
        _d: *mut c_void,
        _n: PCWSTR,
        _hr: HRESULT,
        _c: *mut c_void,
    ) -> HRESULT {
        S_OK
    }
    unsafe extern "system" fn pre_new(_this: *mut c_void, _f: u32, _d: *mut c_void, _n: PCWSTR) -> HRESULT {
        S_OK
    }
    #[allow(clippy::too_many_arguments)]
    unsafe extern "system" fn post_new(
        _this: *mut c_void,
        _f: u32,
        _d: *mut c_void,
        _n: PCWSTR,
        _t: PCWSTR,
        _a: u32,
        _hr: HRESULT,
        _i: *mut c_void,
    ) -> HRESULT {
        S_OK
    }
    unsafe extern "system" fn update_progress(_this: *mut c_void, _total: u32, _done: u32) -> HRESULT {
        S_OK
    }

    /// Runs on the "recycle" thread only: its first and only COM init, and
    /// every interface is released inside `delete_to_bin` before the
    /// matching CoUninitialize.
    pub(super) fn recycle_on_sta(path: &Path) -> Result<()> {
        // SAFETY: a fresh thread, see above.
        if unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) }.is_err() {
            return Err(AppError::BadInput("Windows could not start the delete".into()));
        }
        let out = delete_to_bin(path);
        unsafe { CoUninitialize() };
        out
    }

    fn delete_to_bin(path: &Path) -> Result<()> {
        let refused = Arc::new(AtomicBool::new(false));
        let result = Arc::new(AtomicI32::new(0));
        let sink = Sink::new_interface(Arc::clone(&refused), Arc::clone(&result));
        let start_failed = |_| AppError::BadInput("Windows could not start the delete".into());

        // SAFETY: plain COM calls on this thread's apartment; every pointer
        // passed is an owned interface or a string that outlives its call.
        let performed = unsafe {
            let op: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL).map_err(start_failed)?;
            // No window of any kind; allowed to undo and to recycle; stop at
            // the first error rather than ask what to do about it.
            op.SetOperationFlags(FOF_NO_UI | FOF_ALLOWUNDO | FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE)
                .map_err(start_failed)?;
            let wide = HSTRING::from(path.as_os_str());
            let item: IShellItem = SHCreateItemFromParsingName(&wide, None)
                .map_err(|_| AppError::BadInput("Windows could not find it".into()))?;
            let cookie = op.Advise(&sink).map_err(start_failed)?;
            let queued = op.DeleteItem(&item, None);
            let performed = queued.and_then(|()| op.PerformOperations());
            let aborted = op.GetAnyOperationsAborted().map(|b| b.as_bool()).unwrap_or(false);
            let _ = op.Unadvise(cookie);
            performed.map(|()| aborted)
        };

        if refused.load(Ordering::SeqCst) {
            return Err(AppError::BadInput(NO_BIN.into()));
        }
        let item_hr = HRESULT(result.load(Ordering::SeqCst));
        if item_hr.is_err() {
            return Err(explain(item_hr));
        }
        match performed {
            Err(e) => Err(explain(e.code())),
            Ok(true) => Err(AppError::BadInput("the delete was stopped".into())),
            Ok(false) => Ok(()),
        }
    }

    /// An HRESULT as the words the toast shows.
    fn explain(hr: HRESULT) -> AppError {
        let win32 = |e: windows::Win32::Foundation::WIN32_ERROR| HRESULT::from_win32(e.0);
        let text = if hr == COPYENGINE_E_SHARING_VIOLATION_SRC
            || hr == win32(ERROR_SHARING_VIOLATION)
            || hr == win32(ERROR_LOCK_VIOLATION)
        {
            IN_USE.to_owned()
        } else if hr == COPYENGINE_E_ACCESS_DENIED_SRC || hr == win32(ERROR_ACCESS_DENIED) {
            NOT_ALLOWED.to_owned()
        } else if hr == COPYENGINE_E_RECYCLE_BIN_NOT_FOUND
            || hr == COPYENGINE_E_RECYCLE_FORCE_NUKE
            || hr == COPYENGINE_E_RECYCLE_SIZE_TOO_BIG
            || hr == COPYENGINE_E_RECYCLE_PATH_TOO_LONG
        {
            NO_BIN.to_owned()
        } else {
            format!("Windows could not move it to the Recycle Bin (error {:#010x})", hr.0 as u32)
        };
        AppError::BadInput(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::path::PathBuf;

    /// A scratch folder of the test's own, named so two tests never share one.
    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("taroting-file-actions-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn file_in(dir: &Path, name: &str) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, b"x").unwrap();
        p
    }

    /// A root no test file is ever under, for the cases where only the gate
    /// or the sender matters.
    fn elsewhere() -> PathBuf {
        PathBuf::from(r"C:\taroting-no-such-root")
    }

    fn refused_without_sending(path: &Path) -> String {
        let sent = Cell::new(0);
        let out = recycle_with(path, false, &elsewhere(), |_| {
            sent.set(sent.get() + 1);
            Ok(())
        });
        assert_eq!(sent.get(), 0, "the sender ran for {}", path.display());
        match out {
            Err(AppError::BadInput(m)) => m,
            other => panic!("expected a refusal for {}, got {other:?}", path.display()),
        }
    }

    #[test]
    fn a_relative_path_is_refused() {
        let m = refused_without_sending(Path::new(r"photos\cat.png"));
        assert_eq!(m, r"photos\cat.png is not a full path to a file");
    }

    #[test]
    fn a_folder_is_refused() {
        let dir = scratch("folder");
        let sub = dir.join("album.png");
        std::fs::create_dir(&sub).unwrap();
        assert_eq!(refused_without_sending(&sub), "album.png is a folder, not a file");
        assert!(sub.is_dir());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_missing_file_is_refused() {
        let dir = scratch("missing");
        assert_eq!(refused_without_sending(&dir.join("gone.jpg")), "gone.jpg is no longer there");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_device_path_is_refused() {
        assert_eq!(refused_without_sending(Path::new(r"\\.\C:")), r"\\.\C: is not a file");
        // The object namespace behind `\\?\` is not a drive or a share.
        assert_eq!(
            refused_without_sending(Path::new(r"\\?\pipe\x")),
            r"\\?\pipe\x is not a full path to a file"
        );
    }

    #[test]
    fn a_climb_is_refused_before_it_resolves() {
        let dir = scratch("climb-gate");
        let real = file_in(&dir, "kept.txt");
        let spelled = dir.join("sub").join("..").join("kept.txt");
        std::fs::create_dir(dir.join("sub")).unwrap();
        assert!(spelled.exists(), "the fixture must name a real file");
        let m = refused_without_sending(&spelled);
        assert!(m.ends_with("is not a full path to a file"), "{m}");
        assert!(real.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_real_file_reaches_the_sender_once_with_its_path() {
        let dir = scratch("send");
        let f = file_in(&dir, "beach.jpeg");
        let seen = std::cell::RefCell::new(Vec::new());
        let out = recycle_with(&f, false, &elsewhere(), |p| {
            seen.borrow_mut().push(p.to_path_buf());
            std::fs::remove_file(p)?; // stands in for the bin taking it
            Ok(())
        });
        assert!(out.is_ok(), "{out:?}");
        assert_eq!(*seen.borrow(), vec![f.clone()]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_sender_error_comes_back_and_the_file_stays() {
        let dir = scratch("send-error");
        let f = file_in(&dir, "busy.png");
        let out = recycle_with(&f, false, &elsewhere(), |_| Err(AppError::BadInput("it is open in another program".into())));
        match out {
            Err(AppError::BadInput(m)) => assert_eq!(m, "it is open in another program"),
            other => panic!("{other:?}"),
        }
        assert!(f.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_sender_that_says_yes_but_leaves_the_file_is_a_failure() {
        let dir = scratch("send-lie");
        let f = file_in(&dir, "still.gif");
        let out = recycle_with(&f, false, &elsewhere(), |_| Ok(()));
        match out {
            Err(AppError::BadInput(m)) => assert_eq!(m, "Windows left it where it is"),
            other => panic!("{other:?}"),
        }
        assert!(f.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Runs `recycle_with` with a sender that only counts; returns how often
    /// it ran and whether the file is still there.
    fn run(path: &Path, autotest: bool, root: &Path) -> (u32, bool) {
        let sent = Cell::new(0);
        let _ = recycle_with(path, autotest, root, |_| {
            sent.set(sent.get() + 1);
            Ok(())
        });
        (sent.get(), path.exists())
    }

    #[test]
    fn the_test_run_removes_its_own_files_outright() {
        let root = scratch("root-in");
        let f = file_in(&root, "fixture.png");
        assert_eq!(run(&f, true, &root), (0, false));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn outside_the_test_run_the_root_is_no_exception() {
        let root = scratch("root-off");
        let f = file_in(&root, "fixture.png");
        assert_eq!(run(&f, false, &root), (1, true));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn in_the_test_run_a_file_outside_the_root_still_goes_to_the_sender() {
        let root = scratch("root-out-a");
        let other = scratch("root-out-b");
        let f = file_in(&other, "owners.png");
        assert_eq!(run(&f, true, &root), (1, true));
        std::fs::remove_dir_all(&root).unwrap();
        std::fs::remove_dir_all(&other).unwrap();
    }

    #[test]
    fn a_climb_out_of_the_root_is_never_removed_outright() {
        let base = scratch("root-climb");
        let root = base.join("root");
        std::fs::create_dir(&root).unwrap();
        let f = file_in(&base, "outside.png");
        let spelled = root.join("..").join("outside.png");
        assert_eq!(run(&spelled, true, &root), (0, true));
        // The rule itself, without the gate in front of it.
        assert!(!removes_outright(true, &root, &spelled));
        assert!(f.exists());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_root_matches_in_any_case_and_either_separator() {
        let root = Path::new(r"C:\Users\Me\AppData\Local\Temp\taroting-autotest");
        assert!(removes_outright(true, root, Path::new(r"c:\users\me\appdata\local\temp\TAROTING-AUTOTEST\a.png")));
        assert!(removes_outright(true, root, Path::new("C:/Users/Me/AppData/Local/Temp/taroting-autotest/a.png")));
        // A sibling whose name only starts like the root is outside it.
        assert!(!removes_outright(true, root, Path::new(r"C:\Users\Me\AppData\Local\Temp\taroting-autotest-2\a.png")));
        // The root itself is not a file inside it.
        assert!(!removes_outright(true, root, root));
        assert!(!removes_outright(false, root, Path::new(r"C:\Users\Me\AppData\Local\Temp\taroting-autotest\a.png")));
    }

    fn refusal(path: &str) -> String {
        match background_source(path) {
            Err(AppError::BadInput(m)) => m,
            other => panic!("expected a refusal for {path}, got {other:?}"),
        }
    }

    #[test]
    fn every_listed_type_can_be_a_background_in_any_case() {
        let dir = scratch("bg-ok");
        for ext in BACKGROUND_EXTENSIONS {
            // Mixed case: every other letter upper, starting with the first.
            let mixed: String = ext
                .chars()
                .enumerate()
                .map(|(i, c)| if i % 2 == 0 { c.to_ascii_uppercase() } else { c })
                .collect();
            assert_ne!(mixed, ext);
            let f = file_in(&dir, &format!("pic.{mixed}"));
            let got = background_source(f.to_str().unwrap());
            assert_eq!(got.ok(), Some(f.as_path()), "{mixed}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn other_types_are_not_a_background() {
        let dir = scratch("bg-type");
        let types = "only JPEG, PNG, BMP, GIF and TIFF pictures can be a desktop background";
        for name in ["pic.webp", "notes.txt", "noext"] {
            let f = file_in(&dir, name);
            assert_eq!(refusal(f.to_str().unwrap()), types, "{name}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_folder_named_like_a_picture_is_not_a_background() {
        let dir = scratch("bg-folder");
        let sub = dir.join("x.png");
        std::fs::create_dir(&sub).unwrap();
        assert_eq!(refusal(sub.to_str().unwrap()), "x.png is a folder, not a picture");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_missing_picture_is_not_a_background() {
        let dir = scratch("bg-missing");
        assert_eq!(refusal(dir.join("gone.bmp").to_str().unwrap()), "gone.bmp is no longer there");
        assert_eq!(refusal(r"wallpapers\a.jpg"), r"wallpapers\a.jpg is not a full path to a file");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Sends a real file to this machine's Recycle Bin. Run by hand only,
    /// then empty that one file out of the bin.
    #[test]
    #[ignore]
    fn really_recycles_a_file() {
        let f = std::env::temp_dir().join(format!("taroting-recycle-test-{}.txt", std::process::id()));
        std::fs::write(&f, b"recycle me").unwrap();
        assert!(!removes_outright(true, &crate::debug::autotest_root(), &f));
        recycle(&f).unwrap();
        assert!(!f.exists());
    }
}
