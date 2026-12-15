//! A lease covers one connection and one PTY. No other client input is buffered
//! for later replay. The VT's automatic replies still use the normal PTY FIFO.
use super::{Frame, MuxHost};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

const MAX_INPUT_LEASE_MS: u64 = 60_000;

pub(super) struct InputLease {
    client: u64,
    id: u64,
    pub(super) deadline: Instant,
    // Only one request can be outstanding. It always starts on an empty FIFO,
    // so until its last byte is written it is the head, ahead of any VT replies.
    pending: Option<u32>,
}

fn busy() -> Value {
    json!({"ok":false, "code":"TERMINAL_INTERACTION_BUSY", "error":"Terminal input is busy"})
}

fn stale() -> Value {
    json!({"ok":false, "code":"TERMINAL_INTERACTION_STALE", "error":"Terminal input lease expired or changed"})
}

fn incomplete(n: usize) -> Value {
    json!({
        "ok": false,
        "code": "TERMINAL_WRITE_INCOMPLETE",
        "bytesWritten": n,
        "writeComplete": false,
        "error": "Incomplete PTY write. Restart the terminal before sending more input."
    })
}

impl MuxHost {
    pub(super) fn expire_input_lease(&mut self) {
        if let Some(lease) = &self.input_lease {
            if Instant::now() >= lease.deadline
                || !self
                    .clients
                    .iter()
                    .any(|c| c.id == lease.client && !c.closing && !c.peer_eof)
            {
                self.revoke_input_lease();
            }
        }
    }

    pub(super) fn revoke_input_lease(&mut self) {
        let Some(lease) = self.input_lease.take() else {
            return;
        };
        if let Some(req_id) = lease.pending {
            let written = self.pty_write_offset;
            if let Some(chunk) = self.pty_write_queue.pop_front() {
                self.pty_write_queued_bytes -= chunk.len() - written;
            }
            self.pty_write_offset = 0;
            // A truncated bracketed paste can absorb subsequent keystrokes.
            // Do not hand a half-written request to the next owner.
            self.input_incomplete |= written != 0;
            if let Some(c) = self.clients.iter_mut().find(|c| c.id == lease.client) {
                c.enqueue_control(&Frame::res_json(req_id, &incomplete(written)));
            }
        }
    }

    pub(super) fn lease_rpc(&mut self, i: usize, req: &Value, acquire: bool) -> Value {
        self.expire_input_lease();
        if self.input_incomplete {
            return incomplete(0);
        }
        let client = &self.clients[i];
        if !acquire {
            if !self
                .input_lease
                .as_ref()
                .is_some_and(|l| l.client == client.id && Some(l.id) == req["leaseId"].as_u64())
            {
                return stale();
            }
            self.revoke_input_lease();
            return if self.input_incomplete {
                incomplete(0)
            } else {
                json!({"ok":true})
            };
        }
        if self.input_lease.is_some() || !self.pty_write_queue.is_empty() {
            return busy();
        }
        if client.peer_eof
            || self.pty.as_ref().is_none_or(|p| p.closed)
            || self.child_exited
            || self.pending_kill.is_some()
        {
            return stale();
        }
        let Some(ms) = req["timeoutMs"]
            .as_u64()
            .filter(|ms| (1..=MAX_INPUT_LEASE_MS).contains(ms))
        else {
            return json!({"ok":false,"error":"Invalid input lease timeoutMs"});
        };
        self.next_lease_id += 1;
        self.input_lease = Some(InputLease {
            client: client.id,
            id: self.next_lease_id,
            deadline: Instant::now() + Duration::from_millis(ms),
            pending: None,
        });
        json!({"ok":true, "leaseId":self.next_lease_id})
    }

    pub(super) fn check_input(&mut self, i: usize, req: &Value) -> Result<(), Value> {
        self.expire_input_lease();
        if self.input_incomplete {
            return Err(incomplete(0));
        }
        match (&self.input_lease, req.get("leaseId")) {
            (Some(l), Some(id)) if l.client == self.clients[i].id && Some(l.id) == id.as_u64() => {
                if !self.pty_write_queue.is_empty() {
                    return Err(busy());
                }
            }
            (_, Some(_)) => return Err(stale()),
            (Some(_), None) => return Err(busy()),
            (None, None) => (),
        }
        Ok(())
    }

    // RPCs are processed before the PTY read batch in each poll tick. A ready
    // master can therefore already have a newer prompt than output_revision.
    fn unread_pty_output(&self) -> bool {
        let Some(pty) = &self.pty else { return true };
        let mut fd = libc::pollfd {
            fd: pty.master_fd,
            events: libc::POLLIN,
            revents: 0,
        };
        unsafe { libc::poll(&mut fd, 1, 0) != 0 }
    }

    pub(super) fn write_encoded_input(
        &mut self,
        i: usize,
        req_id: u32,
        req: &Value,
        bytes: Vec<u8>,
    ) -> bool {
        // Check again at the write boundary after potentially lengthy encoding.
        if let Err(err) = self.check_input(i, req) {
            self.clients[i].enqueue_control(&Frame::res_json(req_id, &err));
            return false;
        }
        if req
            .get("expectSurfaceEpoch")
            .is_some_and(|v| v.as_u64() != Some(self.surface_epoch))
            || req.get("expectOutputRevision").is_some_and(|v| {
                v.as_u64() != Some(self.output_revision) || self.unread_pty_output()
            })
        {
            let err = json!({
                "ok": false,
                "code": "SURFACE_EPOCH_MISMATCH",
                "error": "Terminal output or surface changed before input",
                "surfaceEpoch": self.surface_epoch,
                "outputRevision": self.output_revision,
                "bytesWritten": 0
            });
            self.clients[i].enqueue_control(&Frame::res_json(req_id, &err));
            return false;
        }
        let n = bytes.len();
        if !self.enqueue_pty_write(bytes) {
            let err = json!({"ok":false,"code":"E_BUSY","message":"PTY write queue full"});
            self.clients[i].enqueue_control(&Frame::res_json(req_id, &err));
            return false;
        }
        let leased = self.input_lease.is_some();
        if let Some(lease) = self.input_lease.as_mut() {
            lease.pending = Some(req_id);
        }
        if n > 0 {
            self.flush_pty_writes();
            self.note_activity();
        }
        if self.refresh_password_input() {
            self.broadcast_meta_event();
        }
        if !leased {
            let reply = json!({
                "ok": true, "bytesWritten": n,
                "outputRevision": self.output_revision, "surfaceEpoch": self.surface_epoch
            });
            self.clients[i].enqueue_control(&Frame::res_json(req_id, &reply));
            return true;
        }
        let Some(lease) = &mut self.input_lease else {
            // A closed PTY or a deadline reached inside flush revoked the request.
            return false;
        };
        if n == 0 {
            self.complete_leased_input(0);
        } else if self.pty_write_offset == 0 && lease.pending.is_some() {
            // WouldBlock before the first byte. Never defer a checked Enter
            // until the target of that key may have changed.
            self.pty_write_queue.pop_front();
            self.pty_write_queued_bytes -= n;
            lease.pending = None;
            self.clients[i].enqueue_control(&Frame::res_json(req_id, &busy()));
            return false;
        }
        true
    }

    pub(super) fn complete_leased_input(&mut self, n: usize) {
        let Some(lease) = &mut self.input_lease else {
            return;
        };
        let Some(req_id) = lease.pending.take() else {
            return;
        };
        if let Some(c) = self.clients.iter_mut().find(|c| c.id == lease.client) {
            let receipt = json!({
                "ok": true, "bytesWritten": n, "writeComplete": true,
                "outputRevision": self.output_revision, "surfaceEpoch": self.surface_epoch
            });
            c.enqueue_control(&Frame::res_json(req_id, &receipt));
        }
    }
}
