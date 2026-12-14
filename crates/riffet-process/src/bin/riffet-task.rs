//! One detached host per background task. Only this parent reaps the command or signals
//! its private group. The server may exit and reconnect to the cancellation pipe.
#[path = "task/scope.rs"]
mod scope;
use scope::Scope;
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Child, Command, ExitStatus};
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

const TOKEN_BYTES: usize = 32;
const VERSION: &str = env!("CARGO_PKG_VERSION");
const BUILD_HASH: &str = env!("RIFFET_PROCESS_BUILD_HASH");
static WAKE: AtomicI32 = AtomicI32::new(-1);

extern "C" fn wake(_: libc::c_int) {
    // Async-signal-safe. A full pipe already guarantees a wake-up.
    unsafe {
        libc::write(WAKE.load(Ordering::Relaxed), [1u8].as_ptr().cast(), 1);
    }
}

fn check(n: i32) -> io::Result<i32> {
    if n < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(n)
    }
}

fn watch_exits() -> io::Result<File> {
    let mut fds = [-1; 2];
    unsafe {
        check(libc::pipe(fds.as_mut_ptr()))?;
        for fd in fds {
            check(libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC))?;
            check(libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK))?;
        }
        WAKE.store(fds[1], Ordering::Relaxed);
        if libc::signal(libc::SIGCHLD, wake as *const () as libc::sighandler_t) == libc::SIG_ERR {
            return Err(io::Error::last_os_error());
        }
        Ok(File::from_raw_fd(fds[0]))
    }
}

fn private_pipe(path: &Path) -> io::Result<File> {
    let name = CString::new(path.as_os_str().as_bytes())?;
    unsafe {
        check(libc::mkfifo(name.as_ptr(), 0o600))?;
    }
    // Keep a writer open as well, so disconnects between servers never signal EOF.
    OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(path)
}

// Called after setpgid and before exec. Only async-signal-safe operations here.
// The child cannot execute user code until the server persists its actual PID and
// returns the release byte. A broken connection before that point aborts the launch.
unsafe fn await_release(devnull: RawFd, scope: Option<(RawFd, u64, u64)>) -> io::Result<()> {
    let mut ready = [0u8; 20];
    ready[0..4].copy_from_slice(&libc::getpid().to_le_bytes());
    let length = if let Some((join, dev, ino)) = scope {
        // In pre_exec the child cannot yet fork. Writing 0 moves only this process.
        if libc::write(join, b"0".as_ptr().cast(), 1) != 1 {
            return Err(io::Error::last_os_error());
        }
        ready[4..12].copy_from_slice(&dev.to_le_bytes());
        ready[12..20].copy_from_slice(&ino.to_le_bytes());
        20
    } else {
        4
    };
    let mut release = [0u8];
    if libc::write(1, ready.as_ptr().cast(), length) != length as isize
        || libc::read(0, release.as_mut_ptr().cast(), 1) != 1
        || release[0] != 1
    {
        return Err(io::Error::from_raw_os_error(libc::ECANCELED));
    }
    check(libc::dup2(devnull, 0))?;
    check(libc::dup2(2, 1))?;
    Ok(())
}

fn readable(file: &File) -> libc::pollfd {
    libc::pollfd {
        fd: file.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    }
}

// A group may vanish between try_wait and kill. Only wait reports the outcome.
fn signal(group: i32, sig: i32) -> bool {
    if unsafe { libc::kill(group, sig) } == 0 {
        return true;
    }
    let e = io::Error::last_os_error();
    if e.raw_os_error() != Some(libc::ESRCH) {
        eprintln!("riffet-task: signal {sig} failed: {e}");
    }
    false
}

fn supervise(
    child: Child,
    mut exits: File,
    mut cancel: File,
    token: [u8; TOKEN_BYTES],
    grace: Duration,
    mut scope: Option<&mut Scope>,
) -> io::Result<i32> {
    let group = -(child.id() as i32);
    let mut deadline: Option<Instant> = None;
    let mut requested = false;
    let mut primary = None;
    loop {
        // A tree host is a subreaper. Consume adopted orphans too, keeping the
        // original command's status distinct from the last descendant's.
        let drained = loop {
            let mut raw = 0;
            let pid = unsafe { libc::waitpid(-1, &mut raw, libc::WNOHANG) };
            if pid < 0 {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                if e.raw_os_error() == Some(libc::ECHILD) {
                    break true;
                }
                return Err(e);
            }
            if pid == 0 {
                break false;
            }
            if pid == -group && primary.is_none() {
                let status = ExitStatus::from_raw(raw);
                primary = Some(
                    status
                        .code()
                        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
                );
            }
        };
        let empty = match scope.as_mut() {
            Some(scope) => !scope.populated()?,
            None => true,
        };
        if let Some(code) = primary {
            if drained && empty {
                return Ok(code);
            }
        }
        if deadline.is_some_and(|at| at <= Instant::now()) {
            if let Some(scope) = scope.as_mut() {
                scope.stop()?;
            } else if primary.is_none() {
                signal(group, libc::SIGKILL);
            }
            deadline = None;
        }
        let timeout = deadline.map_or(-1, |at| {
            let ms = at.saturating_duration_since(Instant::now()).as_millis();
            ms.clamp(1, i32::MAX as u128) as i32
        });
        let mut fds = [
            readable(&exits),
            readable(&cancel),
            libc::pollfd {
                fd: scope.as_ref().map_or(-1, |s| s.event_fd()),
                events: libc::POLLPRI,
                revents: 0,
            },
        ];
        let result = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, timeout) };
        if result == -1 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
            continue;
        }
        check(result)?;
        if fds[0].revents != 0 {
            let _ = exits.read(&mut [0; 64]);
        }
        if fds[1].revents != 0 {
            let mut input = [0; TOKEN_BYTES];
            match cancel.read(&mut input) {
                Ok(n) if n == token.len() && input == token && !requested => {
                    if primary.is_none() {
                        if signal(group, libc::SIGTERM) {
                            requested = true;
                            deadline = Some(Instant::now() + grace);
                        } else if scope.is_some() {
                            // The leader's process group is already gone, so no SIGTERM was delivered.
                            // Stop any remaining cgroup descendants immediately.
                            requested = true;
                            deadline = Some(Instant::now());
                        }
                    } else if scope.is_some() {
                        // A reaped leader cannot authorise a PGID signal, and no SIGTERM was sent.
                        // Stop its pinned cgroup immediately instead of waiting out the full grace period.
                        requested = true;
                        deadline = Some(Instant::now());
                    }
                }
                Ok(_) => {}
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) => {}
                Err(e) => return Err(e),
            }
        }
    }
}

fn record(path: &Path, code: i32) -> io::Result<()> {
    let tmp = path.with_extension("tmp");
    let mut file = OpenOptions::new()
        .mode(0o600)
        .create_new(true)
        .write(true)
        .open(&tmp)?;
    writeln!(file, "{code}")?;
    file.sync_all()?;
    fs::rename(tmp, path)?;
    File::open(path.parent().unwrap())?.sync_all()
}

fn run() -> io::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let dir = std::path::PathBuf::from(args.next().ok_or(io::ErrorKind::InvalidInput)?);
    let first = args.next().ok_or(io::ErrorKind::InvalidInput)?;
    let tree = first == "--tree-v1";
    let grace = (if tree { args.next() } else { Some(first) })
        .and_then(|s| s.to_str()?.parse::<u32>().ok())
        .ok_or(io::ErrorKind::InvalidInput)?;
    let mut scope = if tree {
        let root = args.next().ok_or(io::ErrorKind::InvalidInput)?;
        Some(scope::create_task_scope(Path::new(&root), &dir)?)
    } else {
        None
    };
    let file = args.next().ok_or(io::ErrorKind::InvalidInput)?;
    let mut token = [0; TOKEN_BYTES];
    io::stdin().read_exact(&mut token)?;
    let channel = dir.join("cancel");
    let cancel = private_pipe(&channel)?;
    // A restarted server can subscribe to EOF even if the host is killed before
    // it can write an exit file. The descriptor is close-on-exec in the command.
    let lifetime = dir.join("lifetime");
    let _lifetime = private_pipe(&lifetime)?;
    let exits = watch_exits()?;
    let devnull = File::open("/dev/null")?;
    let mut command = Command::new(file);
    command.args(args).process_group(0);
    let input = devnull.as_raw_fd();
    let registration = scope.as_ref().map(Scope::registration).transpose()?;
    unsafe {
        command.pre_exec(move || await_release(input, registration));
    }
    if let Some(scope) = &mut scope {
        scope.preserve_evidence(true);
    }
    let child = command.spawn();
    // Drop the server connection. Logs go directly to the already-open file.
    unsafe {
        libc::dup2(devnull.as_raw_fd(), 0);
        libc::dup2(2, 1);
    }
    let code = match child {
        Ok(child) => supervise(
            child,
            exits,
            cancel,
            token,
            Duration::from_millis(grace.into()),
            scope.as_mut(),
        )?,
        Err(error) => {
            eprintln!("Could not start the command: {error}");
            127
        }
    };
    let _ = fs::remove_file(channel);
    // The main command can already have succeeded when its descendants are
    // cancelled. Keep its real code and record the scope stop separately.
    if scope.as_ref().is_some_and(|scope| scope.stopped) {
        record(&dir.join("tree-stopped"), 1)?;
    }
    record(&dir.join("exit"), code)?;
    if let Some(scope) = &mut scope {
        scope.preserve_evidence(false);
    }
    let _ = fs::remove_file(lifetime);
    Ok(())
}

fn version_output(args: &[std::ffi::OsString]) -> Option<String> {
    match args {
        [flag] if flag == "--version" || flag == "-V" || flag == "version" => {
            Some(format!("riffet-task {VERSION} (build {BUILD_HASH})"))
        }
        [flag, mode]
            if (flag == "version" || flag == "--version" || flag == "-V") && mode == "--json" =>
        {
            Some(format!(
                "{{\"version\":\"{VERSION}\",\"buildHash\":\"{BUILD_HASH}\"}}"
            ))
        }
        _ => None,
    }
}

fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let Some(output) = version_output(&args) {
        println!("{output}");
        return;
    }
    if let Err(e) = run() {
        eprintln!("riffet-task: {e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    fn os(items: &[&str]) -> Vec<OsString> {
        items.iter().map(OsString::from).collect()
    }

    #[test]
    fn version_cli_formats_plain_and_json() {
        let plain = format!("riffet-task {VERSION} (build {BUILD_HASH})");
        assert_eq!(version_output(&os(&["--version"])).as_deref(), Some(plain.as_str()));
        assert_eq!(version_output(&os(&["-V"])).as_deref(), Some(plain.as_str()));
        assert_eq!(version_output(&os(&["version"])).as_deref(), Some(plain.as_str()));

        let json = format!("{{\"version\":\"{VERSION}\",\"buildHash\":\"{BUILD_HASH}\"}}");
        assert_eq!(
            version_output(&os(&["version", "--json"])).as_deref(),
            Some(json.as_str())
        );
        assert_eq!(
            version_output(&os(&["--version", "--json"])).as_deref(),
            Some(json.as_str())
        );
        assert_eq!(
            version_output(&os(&["-V", "--json"])).as_deref(),
            Some(json.as_str())
        );

        assert_eq!(BUILD_HASH.len(), 64);
        assert!(BUILD_HASH
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        assert!(version_output(&os(&[])).is_none());
        assert!(version_output(&os(&["/tmp/dir", "100", "/bin/sh"])).is_none());
        assert!(version_output(&os(&["version", "100", "/bin/sh"])).is_none());
    }
}
