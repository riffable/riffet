//! Optional whole-task completion. The configured directory is a service operator's
//! grant to create private leaves. Never migrate or signal the delegation itself.
use std::io;
use std::path::Path;

pub use riffet_proc_core::cgroup::Scope;

pub fn create_task_scope(root: &Path, dir: &Path) -> io::Result<Scope> {
    let id = dir
        .file_name()
        .and_then(|v| v.to_str())
        .ok_or(io::ErrorKind::InvalidInput)?;
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Scope::create(root, &format!("riffet-task-{id}"), true)
}
