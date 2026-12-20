use super::{Event, Scope, INCOMPLETE, ROOT_CHANGED};
use crate::watcher::{mark_degraded, run_fallback, WatchCallback, WatchMsg};
use std::collections::BTreeSet;
use std::ffi::{c_char, c_void, CStr, CString, OsStr};
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{self, NonNull};
use std::slice;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, Mutex};
use std::thread::{self, Thread};

const SINCE_NOW: u64 = u64::MAX;
const NO_DEFER: u32 = 0x0000_0002;
const WATCH_ROOT: u32 = 0x0000_0004;
const FILE_EVENTS: u32 = 0x0000_0010;
const EVENT_LATENCY_SECONDS: f64 = 0.050;

type CfRef = *const c_void;
type StreamRef = *mut c_void;
type QueueRef = *mut c_void;
type StreamCallback =
    unsafe extern "C" fn(*const c_void, *mut c_void, usize, *mut c_void, *const u32, *const u64);

#[repr(C)]
struct StreamContext {
    version: isize,
    info: *mut c_void,
    retain: Option<unsafe extern "C" fn(*const c_void) -> *const c_void>,
    release: Option<unsafe extern "C" fn(*const c_void)>,
    copy_description: Option<unsafe extern "C" fn(*const c_void) -> CfRef>,
}

#[link(name = "CoreServices", kind = "framework")]
extern "C" {
    fn FSEventStreamCreate(
        allocator: CfRef,
        callback: StreamCallback,
        context: *mut StreamContext,
        paths: CfRef,
        since: u64,
        latency: f64,
        flags: u32,
    ) -> StreamRef;
    fn FSEventStreamSetDispatchQueue(stream: StreamRef, queue: QueueRef);
    fn FSEventStreamStart(stream: StreamRef) -> u8;
    fn FSEventStreamStop(stream: StreamRef);
    fn FSEventStreamInvalidate(stream: StreamRef);
    fn FSEventStreamRelease(stream: StreamRef);
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFStringCreateWithFileSystemRepresentation(allocator: CfRef, path: *const c_char) -> CfRef;
    fn CFArrayCreate(
        allocator: CfRef,
        values: *const CfRef,
        count: isize,
        callbacks: CfRef,
    ) -> CfRef;
    fn CFRelease(object: CfRef);
}

extern "C" {
    fn dispatch_queue_create(label: *const c_char, attributes: CfRef) -> QueueRef;
    fn dispatch_sync_f(queue: QueueRef, context: *mut c_void, work: extern "C" fn(*mut c_void));
    fn dispatch_release(object: QueueRef);
}

struct CfOwned(CfRef);

impl CfOwned {
    fn new(object: CfRef) -> io::Result<Self> {
        if object.is_null() {
            return Err(io::Error::other("could not create FSEvents paths"));
        }
        Ok(Self(object))
    }
}

impl Drop for CfOwned {
    fn drop(&mut self) {
        // The successful Create call returned this owned reference.
        unsafe { CFRelease(self.0) };
    }
}

struct Stream {
    stream: NonNull<c_void>,
    queue: NonNull<c_void>,
    started: bool,
}

impl Stream {
    fn open(paths: &CfOwned, context: &Arc<Receiver>) -> io::Result<Self> {
        let mut c_context = StreamContext {
            version: 0,
            info: Arc::as_ptr(context).cast_mut().cast(),
            retain: Some(retain_context),
            release: Some(release_context),
            copy_description: None,
        };
        // CoreServices copies the context and retains its info while the stream owns it.
        let stream = unsafe {
            FSEventStreamCreate(
                ptr::null(),
                receive_events,
                &mut c_context,
                paths.0,
                SINCE_NOW,
                EVENT_LATENCY_SECONDS,
                NO_DEFER | WATCH_ROOT | FILE_EVENTS,
            )
        };
        let stream =
            NonNull::new(stream).ok_or_else(|| io::Error::other("FSEventStreamCreate failed"))?;
        // Null attributes create a serial queue.
        let queue =
            unsafe { dispatch_queue_create(c"com.riffet.index.fsevents".as_ptr(), ptr::null()) };
        let Some(queue) = NonNull::new(queue) else {
            // The stream was never scheduled, so no invalidation is needed.
            unsafe { FSEventStreamRelease(stream.as_ptr()) };
            return Err(io::Error::other("could not create the FSEvents queue"));
        };
        // From scheduling onward the guard owns cleanup, including failed starts.
        unsafe { FSEventStreamSetDispatchQueue(stream.as_ptr(), queue.as_ptr()) };
        let mut stream = Self {
            stream,
            queue,
            started: false,
        };
        stream.started = unsafe { FSEventStreamStart(stream.stream.as_ptr()) } != 0;
        if !stream.started {
            return Err(io::Error::other("FSEventStreamStart failed"));
        }
        Ok(stream)
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        extern "C" fn drain(_context: *mut c_void) {}
        // The watcher owner is separate from its serial callback queue. Stop
        // production, invalidate scheduling, then drain any dispatched callbacks.
        unsafe {
            if self.started {
                FSEventStreamStop(self.stream.as_ptr());
            }
            FSEventStreamInvalidate(self.stream.as_ptr());
            dispatch_sync_f(self.queue.as_ptr(), ptr::null_mut(), drain);
            FSEventStreamRelease(self.stream.as_ptr());
            dispatch_release(self.queue.as_ptr());
        }
    }
}

struct Receiver {
    scope: Mutex<Scope>,
    callback: WatchCallback,
    stop: Arc<AtomicBool>,
    retired: AtomicBool,
    degraded: Arc<AtomicBool>,
    reason: Arc<Mutex<Option<String>>>,
    owner: Thread,
    max_events: usize,
    max_bytes: usize,
}

unsafe extern "C" fn retain_context(info: *const c_void) -> *const c_void {
    // `info` comes from Arc::as_ptr of the live Receiver given to Stream::open.
    unsafe { Arc::increment_strong_count(info.cast::<Receiver>()) };
    info
}

unsafe extern "C" fn release_context(info: *const c_void) {
    // Balances one call to retain_context by the stream.
    unsafe { Arc::decrement_strong_count(info.cast::<Receiver>()) };
}

unsafe extern "C" fn receive_events(
    _stream: *const c_void,
    info: *mut c_void,
    count: usize,
    paths: *mut c_void,
    flags: *const u32,
    _ids: *const u64,
) {
    // CoreServices holds a retained Receiver for this callback and provides
    // `count` flags and C path pointers for the duration of the call.
    let receiver = unsafe { &*info.cast::<Receiver>() };
    if count == 0
        || receiver.stop.load(Ordering::Acquire)
        || receiver.retired.load(Ordering::Acquire)
    {
        return;
    }
    if paths.is_null()
        || flags.is_null()
        || count > isize::MAX as usize / std::mem::size_of::<*const c_char>()
    {
        (receiver.callback)(WatchMsg::Rescan);
        return;
    }
    let flags = unsafe { slice::from_raw_parts(flags, count) };
    if flags.iter().any(|flags| flags & ROOT_CHANGED != 0) {
        mark_degraded(
            &receiver.degraded,
            &receiver.reason,
            "FSEvents watch root changed",
        );
        receiver.retired.store(true, Ordering::Release);
        (receiver.callback)(WatchMsg::Rescan);
        receiver.owner.unpark();
        return;
    }
    if count > receiver.max_events || flags.iter().any(|flags| flags & INCOMPLETE != 0) {
        (receiver.callback)(WatchMsg::Rescan);
        return;
    }
    let paths = unsafe { slice::from_raw_parts(paths.cast::<*const c_char>(), count) };
    let changes = {
        let mut scope = receiver.scope.lock().unwrap();
        let mut dirty = BTreeSet::new();
        let mut bytes = 0;
        let mut rescan = false;
        for (&path, &flags) in paths.iter().zip(flags) {
            if path.is_null() {
                rescan = true;
                continue;
            }
            let path = Path::new(OsStr::from_bytes(
                unsafe { CStr::from_ptr(path) }.to_bytes(),
            ));
            match scope.classify(path, flags) {
                Event::Ignore => {}
                Event::Dirty(relative) if !rescan => {
                    if dirty.insert(relative) {
                        bytes += 6 * relative.len() + 3;
                        if bytes > receiver.max_bytes {
                            rescan = true;
                        }
                    }
                }
                Event::Dirty(_) => {}
                Event::Rescan | Event::Retire => rescan = true,
            }
        }
        if rescan {
            Some(WatchMsg::Rescan)
        } else if dirty.is_empty() {
            None
        } else {
            Some(WatchMsg::Dirty(
                dirty.into_iter().map(str::to_owned).collect(),
            ))
        }
    };
    if let Some(changes) = changes.filter(|_| !receiver.stop.load(Ordering::Acquire)) {
        (receiver.callback)(changes);
    }
}

pub(crate) fn run(
    root: &Path,
    state_dir: Option<&Path>,
    stop: Arc<AtomicBool>,
    degraded: Arc<AtomicBool>,
    reason: Arc<Mutex<Option<String>>>,
    callback: WatchCallback,
    ready: SyncSender<()>,
) {
    let run_stream = || -> io::Result<()> {
        let canonical = std::fs::canonicalize(root)?;
        let scope = Scope::new(
            canonical.clone(),
            state_dir,
            crate::trigram::detect_git_info(&canonical),
        );
        let mut paths = vec![canonical.as_path()];
        if let Some(git_dir) = scope
            .git_dir
            .as_deref()
            .filter(|path| !path.starts_with(&canonical))
        {
            // Linked worktrees have a per-checkout admin directory outside the
            // workspace. Require Git metadata before subscribing to that folder.
            if crate::scope::is_regular_file_no_follow(&git_dir.join("HEAD"))
                && (crate::scope::is_regular_file_no_follow(&git_dir.join("commondir"))
                    || git_dir.join("objects").is_dir())
            {
                paths.push(git_dir);
            }
        }
        let cf_strings = paths
            .into_iter()
            .map(|path| {
                let path = CString::new(path.as_os_str().as_bytes())?;
                // CFStringCreateWithFileSystemRepresentation understands native paths.
                CfOwned::new(unsafe {
                    CFStringCreateWithFileSystemRepresentation(ptr::null(), path.as_ptr())
                })
            })
            .collect::<io::Result<Vec<_>>>()?;
        let values = cf_strings.iter().map(|value| value.0).collect::<Vec<_>>();
        // The array has no retain callbacks, so `cf_strings` stays alive alongside it.
        let cf_paths = CfOwned::new(unsafe {
            CFArrayCreate(
                ptr::null(),
                values.as_ptr(),
                values.len() as isize,
                ptr::null(),
            )
        })?;
        let receiver = Arc::new(Receiver {
            scope: Mutex::new(scope),
            callback: Arc::clone(&callback),
            stop: Arc::clone(&stop),
            retired: AtomicBool::new(false),
            degraded: Arc::clone(&degraded),
            reason: Arc::clone(&reason),
            owner: thread::current(),
            max_events: crate::change_log::replay_path_limit(),
            max_bytes: crate::change_log::replay_byte_limit(),
        });
        let _stream = Stream::open(&cf_paths, &receiver)?;
        let _ = ready.send(());
        while !stop.load(Ordering::Acquire) && !receiver.retired.load(Ordering::Acquire) {
            thread::park();
        }
        Ok(())
    };
    if let Err(error) = run_stream() {
        mark_degraded(
            &degraded,
            &reason,
            format!("FSEvents unavailable, using Git-mtime fallback: {error}"),
        );
        let _ = ready.send(());
        run_fallback(root, stop, degraded, reason, callback);
    }
}
