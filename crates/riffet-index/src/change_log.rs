//! Per-workspace replay window. Entries are written before best-effort subscriber wakeups.
//! A missing interval requires a fresh scan, never an empty successful delta.
use crate::watcher::WatchMsg;
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, VecDeque},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

fn limit(key: &str, default: usize) -> usize {
    std::env::var(key)
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
        .clamp(1, default)
}

pub(crate) fn replay_byte_limit() -> usize {
    limit("RIFFET_INDEX_REPLAY_BYTES", 4 * 1024 * 1024)
}

pub(crate) fn replay_path_limit() -> usize {
    limit("RIFFET_INDEX_REPLAY_PATHS", 8192)
}

pub struct ChangeLog {
    generation: String,
    seq: u64,
    paths: usize,
    entries: VecDeque<(Vec<String>, usize)>,
    bytes: usize,
    max_bytes: usize,
    max_entries: usize,
    max_paths: usize,
}
impl ChangeLog {
    pub fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let generation = format!(
            "{}-{now}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        Self {
            generation,
            seq: 0,
            paths: 0,
            entries: VecDeque::new(),
            bytes: 0,
            max_bytes: replay_byte_limit(),
            max_entries: limit("RIFFET_INDEX_REPLAY_EVENTS", 512),
            max_paths: replay_path_limit(),
        }
    }
    pub fn stamp(&self, payload: &mut Value) {
        payload["generation"] = json!(self.generation);
        payload["seq"] = json!(self.seq);
    }
    pub fn append(&mut self, paths: Option<&[String]>, payload: &mut Value) {
        self.record(paths);
        self.stamp(payload);
    }

    pub(crate) fn sequence(&self) -> u64 {
        self.seq
    }

    fn record(&mut self, paths: Option<&[String]>) {
        self.seq += 1;
        // Six bytes per source byte covers JSON escaping. Include the quotes
        // and separator so replay stays smaller than the socket frame limit.
        let accounted = paths.map_or(0, |paths| paths.iter().map(|path| 6 * path.len() + 3).sum());
        if let Some(paths) =
            paths.filter(|paths| paths.len() <= self.max_paths && accounted <= self.max_bytes)
        {
            self.paths += paths.len();
            self.bytes += accounted;
            self.entries.push_back((paths.to_vec(), accounted));
            while self.entries.len() > self.max_entries
                || self.paths > self.max_paths
                || self.bytes > self.max_bytes
            {
                let (paths, bytes) = self.entries.pop_front().expect("replay entry");
                self.paths -= paths.len();
                self.bytes -= bytes;
            }
        } else {
            self.entries.clear();
            self.paths = 0;
            self.bytes = 0;
        }
    }

    pub fn since(&self, req: &Value) -> Value {
        let after = req["after"].as_u64().unwrap_or(u64::MAX);
        let gap = req["generation"] != self.generation
            || after > self.seq
            || self.seq - after > self.entries.len() as u64;
        let mut result = json!({"ok":true,"rescan":gap});
        if !gap {
            let paths: BTreeSet<_> = self
                .entries
                .iter()
                .rev()
                .take((self.seq - after) as usize)
                .flat_map(|(paths, _)| paths)
                .collect();
            result["paths"] = json!(paths);
        }
        self.stamp(&mut result);
        result
    }
}
/// The watch thread publishes the replay interval before enqueueing one wakeup.
/// Search may lag behind a rebuild without accumulating an unbounded event queue.
pub(crate) struct WatchChanges {
    pub(crate) log: ChangeLog,
    pending: Option<WatchMsg>,
}

impl WatchChanges {
    pub(crate) fn new() -> Self {
        Self {
            log: ChangeLog::new(),
            pending: None,
        }
    }

    pub(crate) fn push(&mut self, event: WatchMsg) -> bool {
        self.log.record(match &event {
            WatchMsg::Dirty(paths) => Some(paths),
            WatchMsg::Rescan => None,
        });
        self.enqueue(event)
    }

    pub(crate) fn enqueue(&mut self, event: WatchMsg) -> bool {
        let wake = self.pending.is_none();
        let event = match event {
            WatchMsg::Dirty(paths) if paths.len() > self.log.max_paths => WatchMsg::Rescan,
            event => event,
        };
        self.pending = Some(match (self.pending.take(), event) {
            (None, event) => event,
            (Some(WatchMsg::Dirty(mut pending)), WatchMsg::Dirty(paths))
                if pending.len() + paths.len() <= self.log.max_paths =>
            {
                pending.extend(paths);
                WatchMsg::Dirty(pending)
            }
            _ => WatchMsg::Rescan,
        });
        wake
    }

    pub(crate) fn take(&mut self) -> Option<WatchMsg> {
        match self.pending.take() {
            Some(WatchMsg::Dirty(mut paths)) => {
                paths.sort_unstable();
                paths.dedup();
                Some(WatchMsg::Dirty(paths))
            }
            event => event,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replays_even_if_the_wakeup_was_truncated_and_signals_lost_ranges() {
        let mut log = ChangeLog::new();
        let mut req = json!({"after":0,"generation":log.generation});
        let paths: Vec<_> = (0..257).map(|i| format!("{i}.txt")).collect();
        log.append(Some(&paths), &mut json!({}));
        assert_eq!(log.since(&req)["paths"].as_array().unwrap().len(), 257);
        log.append(None, &mut json!({}));
        assert_eq!(log.since(&req)["rescan"], true);
        req["after"] = json!(2);
        assert_eq!(log.since(&req)["rescan"], false);
        assert_eq!(ChangeLog::new().since(&req)["rescan"], true);
    }
}
