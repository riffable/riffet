use std::ffi::CStr;
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};

#[allow(dead_code)]
#[path = "../../riffet-index/src/scope.rs"]
mod index_scope;

// These names take the same protected-home paths out of history when a project
// contains a home directory. Credential file patterns also follow Index scope.
const PROTECTED: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".docker",
    ".riffet",
    ".trae",
    ".config/gcloud",
    ".config/gh",
    ".local/share/riffet",
    ".netrc",
    ".git-credentials",
    ".npmrc",
    ".pypirc",
    ".claude.json",
    ".codex/auth.json",
    ".claude/.credentials.json",
    ".config/cursor/auth.json",
    ".factory/auth.json",
    ".claude/settings.json",
    ".cursor/cli-config.json",
    ".traecli.toml",
    ".gemini/oauth_creds.json",
    ".gemini/google_accounts.json",
    ".gemini/antigravity-cli/settings.json",
];

pub fn path_syntax(path: &str) -> bool {
    path.len() <= 4096
        && !path.contains(['\\', '\0'])
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
        && path.split('/').count() <= 128
}

pub fn safe_relative(path: &str) -> bool {
    path_syntax(path)
        && index_scope::is_safe_relative(path)
        && !(0..path.len()).any(|index| {
            (index == 0 || path.as_bytes()[index - 1] == b'/')
                && PROTECTED.iter().any(|protected| {
                    path.get(index..)
                        .is_some_and(|suffix| crate::within(suffix, protected))
                })
        })
}

pub(crate) fn open_at(parent: &File, name: &CStr, flags: libc::c_int) -> io::Result<File> {
    let fd = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}
