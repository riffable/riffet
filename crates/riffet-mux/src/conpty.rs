//! Native Win32 ConPTY backend (`CreatePseudoConsole` / `ResizePseudoConsole` / Job Object).
//!
//! Uses direct `kernel32.dll` FFI with zero external crate dependencies so both MSVC and GNU
//! Windows toolchains compile offline out of the box.

#![cfg(windows)]

use std::ffi::{c_void, OsStr};
use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

type Handle = *mut c_void;
type Hpcon = *mut c_void;
type Bool = i32;
type Dword = u32;
type Word = u16;
type Hresult = i32;

const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
const STARTF_USESTDHANDLES: Dword = 0x0000_0100;
const CREATE_SUSPENDED: Dword = 0x0000_0004;
const EXTENDED_STARTUPINFO_PRESENT: Dword = 0x0008_0000;
const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;
const WAIT_OBJECT_0: Dword = 0x0000_0000;
const WAIT_TIMEOUT: Dword = 0x0000_0102;
const INFINITE: Dword = 0xFFFF_FFFF;
const STILL_ACTIVE: Dword = 259;
const ERROR_BROKEN_PIPE: i32 = 109;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: Dword = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: Dword = 0x0000_2000;

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct Coord {
    x: i16,
    y: i16,
}

#[repr(C)]
struct SecurityAttributes {
    n_length: Dword,
    lp_security_descriptor: *mut c_void,
    b_inherit_handle: Bool,
}

#[repr(C)]
struct StartupInfoW {
    cb: Dword,
    lp_reserved: *mut u16,
    lp_desktop: *mut u16,
    lp_title: *mut u16,
    dw_x: Dword,
    dw_y: Dword,
    dw_x_size: Dword,
    dw_y_size: Dword,
    dw_x_count_chars: Dword,
    dw_y_count_chars: Dword,
    dw_fill_attribute: Dword,
    dw_flags: Dword,
    w_show_window: Word,
    cb_reserved2: Word,
    lp_reserved2: *mut u8,
    h_std_input: Handle,
    h_std_output: Handle,
    h_std_error: Handle,
}

#[repr(C)]
struct StartupInfoExW {
    startup_info: StartupInfoW,
    lp_attribute_list: *mut c_void,
}

#[repr(C)]
struct ProcessInformation {
    h_process: Handle,
    h_thread: Handle,
    dw_process_id: Dword,
    dw_thread_id: Dword,
}

#[repr(C)]
struct JobObjectBasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: Dword,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: Dword,
    affinity: usize,
    priority_class: Dword,
    scheduling_class: Dword,
}

#[repr(C)]
struct IoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[repr(C)]
struct JobObjectExtendedLimitInformation {
    basic_limit_information: JobObjectBasicLimitInformation,
    io_info: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreatePipe(
        h_read_pipe: *mut Handle,
        h_write_pipe: *mut Handle,
        lp_pipe_attributes: *mut SecurityAttributes,
        n_size: Dword,
    ) -> Bool;
    fn CloseHandle(h_object: Handle) -> Bool;
    fn ReadFile(
        h_file: Handle,
        lp_buffer: *mut c_void,
        n_number_of_bytes_to_read: Dword,
        lp_number_of_bytes_read: *mut Dword,
        lp_overlapped: *mut c_void,
    ) -> Bool;
    fn WriteFile(
        h_file: Handle,
        lp_buffer: *const c_void,
        n_number_of_bytes_to_write: Dword,
        lp_number_of_bytes_written: *mut Dword,
        lp_overlapped: *mut c_void,
    ) -> Bool;
    fn CreatePseudoConsole(
        size: Coord,
        h_input: Handle,
        h_output: Handle,
        dw_flags: Dword,
        ph_pc: *mut Hpcon,
    ) -> Hresult;
    fn ResizePseudoConsole(h_pc: Hpcon, size: Coord) -> Hresult;
    fn ClosePseudoConsole(h_pc: Hpcon);
    fn InitializeProcThreadAttributeList(
        lp_attribute_list: *mut c_void,
        dw_attribute_count: Dword,
        dw_flags: Dword,
        lp_size: *mut usize,
    ) -> Bool;
    fn UpdateProcThreadAttribute(
        lp_attribute_list: *mut c_void,
        dw_flags: Dword,
        attribute: usize,
        lp_value: *mut c_void,
        cb_size: usize,
        lp_previous_value: *mut c_void,
        lp_return_size: *mut usize,
    ) -> Bool;
    fn DeleteProcThreadAttributeList(lp_attribute_list: *mut c_void);
    fn CreateProcessW(
        lp_application_name: *const u16,
        lp_command_line: *mut u16,
        lp_process_attributes: *mut SecurityAttributes,
        lp_thread_attributes: *mut SecurityAttributes,
        b_inherit_handles: Bool,
        dw_creation_flags: Dword,
        lp_environment: *mut c_void,
        lp_current_directory: *const u16,
        lp_startup_info: *mut StartupInfoW,
        lp_process_information: *mut ProcessInformation,
    ) -> Bool;
    fn WaitForSingleObject(h_handle: Handle, dw_milliseconds: Dword) -> Dword;
    fn GetExitCodeProcess(h_process: Handle, lp_exit_code: *mut Dword) -> Bool;
    fn TerminateProcess(h_process: Handle, u_exit_code: u32) -> Bool;
    fn ResumeThread(h_thread: Handle) -> Dword;
    fn CreateJobObjectW(lp_job_attributes: *mut SecurityAttributes, lp_name: *const u16)
        -> Handle;
    fn SetInformationJobObject(
        h_job: Handle,
        job_object_information_class: Dword,
        lp_job_object_information: *const c_void,
        cb_job_object_information_length: Dword,
    ) -> Bool;
    fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> Bool;
    fn TerminateJobObject(h_job: Handle, u_exit_code: u32) -> Bool;
}

fn to_wide_nul(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

/// Quotes one argument according to Windows `CommandLineToArgvW` / MSVCRT rules.
pub fn quote_win_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(ch);
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

pub fn build_command_line(command: &str, args: &[String]) -> String {
    let mut parts = Vec::with_capacity(1 + args.len());
    parts.push(quote_win_arg(command));
    for arg in args {
        parts.push(quote_win_arg(arg));
    }
    parts.join(" ")
}

struct OwnedHandle(Handle);
unsafe impl Send for OwnedHandle {}
unsafe impl Sync for OwnedHandle {}

impl OwnedHandle {
    fn new(raw: Handle) -> Option<Self> {
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self(raw))
        }
    }

    fn raw(&self) -> Handle {
        self.0
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
            self.0 = ptr::null_mut();
        }
    }
}

/// Thread-safe handle wrapper for writing bytes into ConPTY input.
pub struct ConPtyWriter {
    handle: Arc<Mutex<Option<OwnedHandle>>>,
}

impl ConPtyWriter {
    pub fn write_all(&self, mut data: &[u8]) -> io::Result<()> {
        while !data.is_empty() {
            let guard = self.handle.lock().unwrap();
            let Some(ref handle) = *guard else {
                return Err(io::Error::new(io::ErrorKind::BrokenPipe, "ConPTY input closed"));
            };
            let chunk_len = data.len().min(Dword::MAX as usize) as Dword;
            let mut written: Dword = 0;
            let ok = unsafe {
                WriteFile(
                    handle.raw(),
                    data.as_ptr().cast(),
                    chunk_len,
                    &mut written,
                    ptr::null_mut(),
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            if written == 0 {
                return Err(io::Error::new(io::ErrorKind::WriteZero, "ConPTY short write"));
            }
            data = &data[written as usize..];
        }
        Ok(())
    }

    pub fn close(&self) {
        let mut guard = self.handle.lock().unwrap();
        *guard = None;
    }
}

/// Owning reader for ConPTY output pipe.
pub struct ConPtyReader {
    handle: OwnedHandle,
}

impl ConPtyReader {
    pub fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
        let mut n: Dword = 0;
        let ok = unsafe {
            ReadFile(
                self.handle.raw(),
                buf.as_mut_ptr().cast(),
                buf.len().min(Dword::MAX as usize) as Dword,
                &mut n,
                ptr::null_mut(),
            )
        };
        if ok != 0 {
            return Ok(n as usize);
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(ERROR_BROKEN_PIPE) {
            return Ok(0);
        }
        Err(err)
    }
}

struct PseudoConsoleInner {
    hpc: Hpcon,
}
unsafe impl Send for PseudoConsoleInner {}

impl Drop for PseudoConsoleInner {
    fn drop(&mut self) {
        if !self.hpc.is_null() {
            unsafe {
                ClosePseudoConsole(self.hpc);
            }
            self.hpc = ptr::null_mut();
        }
    }
}

/// Thread-safe control handle to resize, wait on, or terminate a running ConPTY session.
#[derive(Clone)]
pub struct ConPtyControl {
    hpc: Arc<Mutex<Option<PseudoConsoleInner>>>,
    process: Arc<OwnedHandle>,
    job: Arc<Mutex<Option<OwnedHandle>>>,
    input: Arc<Mutex<Option<OwnedHandle>>>,
    terminated: Arc<AtomicBool>,
    pid: u32,
}

impl ConPtyControl {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        let guard = self.hpc.lock().unwrap();
        let Some(ref pc) = *guard else {
            return Ok(());
        };
        let coord = Coord {
            x: cols.clamp(1, i16::MAX as u16) as i16,
            y: rows.clamp(1, i16::MAX as u16) as i16,
        };
        let hr = unsafe { ResizePseudoConsole(pc.hpc, coord) };
        if hr < 0 {
            return Err(io::Error::from_raw_os_error(hr));
        }
        Ok(())
    }

    pub fn try_wait(&self) -> io::Result<Option<i32>> {
        let wait = unsafe { WaitForSingleObject(self.process.raw(), 0) };
        if wait == WAIT_TIMEOUT {
            return Ok(None);
        }
        if wait != WAIT_OBJECT_0 {
            return Err(io::Error::last_os_error());
        }
        let mut code: Dword = 0;
        if unsafe { GetExitCodeProcess(self.process.raw(), &mut code) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if code == STILL_ACTIVE {
            return Ok(None);
        }
        Ok(Some(code as i32))
    }

    pub fn wait(&self) -> io::Result<i32> {
        let wait = unsafe { WaitForSingleObject(self.process.raw(), INFINITE) };
        if wait != WAIT_OBJECT_0 {
            return Err(io::Error::last_os_error());
        }
        let mut code: Dword = 0;
        if unsafe { GetExitCodeProcess(self.process.raw(), &mut code) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(code as i32)
    }

    /// Closes the pseudo console so the reader sees EOF after the child exits.
    ///
    /// Drops `hpc` (`ClosePseudoConsole`) FIRST so `conhost.exe` closes `pty_in_read` and
    /// immediately unblocks any in-flight `WriteFile` holding `self.input`'s mutex with
    /// `ERROR_BROKEN_PIPE`, preventing deadlock before dropping `self.input`.
    pub fn close_console(&self) {
        {
            let mut hpc = self.hpc.lock().unwrap();
            *hpc = None;
        }
        let mut input = self.input.lock().unwrap();
        *input = None;
    }

    /// Terminates the entire ConPTY job tree and closes the pseudo console.
    pub fn terminate(&self) {
        if self.terminated.swap(true, Ordering::SeqCst) {
            return;
        }
        {
            let job_guard = self.job.lock().unwrap();
            if let Some(ref job) = *job_guard {
                unsafe {
                    TerminateJobObject(job.raw(), 1);
                }
            }
        }
        unsafe {
            TerminateProcess(self.process.raw(), 1);
        }
        self.close_console();
        let mut job_guard = self.job.lock().unwrap();
        *job_guard = None;
    }
}

pub struct SpawnedConPty {
    pub control: ConPtyControl,
    pub writer: ConPtyWriter,
    pub reader: ConPtyReader,
}

fn create_pipe_pair() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let mut rd: Handle = ptr::null_mut();
    let mut wr: Handle = ptr::null_mut();
    if unsafe { CreatePipe(&mut rd, &mut wr, ptr::null_mut(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let read_h = OwnedHandle::new(rd)
        .ok_or_else(|| io::Error::new(io::ErrorKind::Other, "CreatePipe returned null read handle"))?;
    let write_h = OwnedHandle::new(wr)
        .ok_or_else(|| io::Error::new(io::ErrorKind::Other, "CreatePipe returned null write handle"))?;
    Ok((read_h, write_h))
}

fn create_kill_on_close_job() -> Option<OwnedHandle> {
    let job = OwnedHandle::new(unsafe { CreateJobObjectW(ptr::null_mut(), ptr::null()) })?;
    let mut info: JobObjectExtendedLimitInformation = unsafe { zeroed() };
    info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let ok = unsafe {
        SetInformationJobObject(
            job.raw(),
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            (&info as *const JobObjectExtendedLimitInformation).cast(),
            size_of::<JobObjectExtendedLimitInformation>() as Dword,
        )
    };
    if ok == 0 {
        return None;
    }
    Some(job)
}

/// Spawns `command` with `args` attached to a fresh Win32 ConPTY of size `(cols, rows)`.
pub fn spawn_conpty(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    cols: u16,
    rows: u16,
) -> io::Result<SpawnedConPty> {
    let (pty_in_read, pty_in_write) = create_pipe_pair()?;
    let (pty_out_read, pty_out_write) = create_pipe_pair()?;

    let coord = Coord {
        x: cols.clamp(1, i16::MAX as u16) as i16,
        y: rows.clamp(1, i16::MAX as u16) as i16,
    };
    let mut hpc: Hpcon = ptr::null_mut();
    let hr = unsafe { CreatePseudoConsole(coord, pty_in_read.raw(), pty_out_write.raw(), 0, &mut hpc) };
    if hr < 0 || hpc.is_null() {
        return Err(io::Error::new(
            io::ErrorKind::Other,
            format!("CreatePseudoConsole failed: HRESULT 0x{:08x}", hr as u32),
        ));
    }
    let pc_inner = PseudoConsoleInner { hpc };

    // Close the ConPTY-side pipe ends in the parent immediately so ClosePseudoConsole produces EOF.
    drop(pty_in_read);
    drop(pty_out_write);

    let mut attr_size: usize = 0;
    unsafe {
        InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut attr_size);
    }
    if attr_size == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut attr_buf = vec![0usize; (attr_size + size_of::<usize>() - 1) / size_of::<usize>()];
    let attr_ptr = attr_buf.as_mut_ptr().cast::<c_void>();
    if unsafe { InitializeProcThreadAttributeList(attr_ptr, 1, 0, &mut attr_size) } == 0 {
        return Err(io::Error::last_os_error());
    }

    struct AttrListGuard(*mut c_void);
    impl Drop for AttrListGuard {
        fn drop(&mut self) {
            unsafe {
                DeleteProcThreadAttributeList(self.0);
            }
        }
    }
    let _attr_guard = AttrListGuard(attr_ptr);

    if unsafe {
        UpdateProcThreadAttribute(
            attr_ptr,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
            pc_inner.hpc.cast(),
            size_of::<Hpcon>(),
            ptr::null_mut(),
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }

    let mut si: StartupInfoExW = unsafe { zeroed() };
    si.startup_info.cb = size_of::<StartupInfoExW>() as Dword;
    // Force child stdio to attach to the ConPTY rather than inheriting a redirected parent pipe.
    si.startup_info.dw_flags = STARTF_USESTDHANDLES;
    si.lp_attribute_list = attr_ptr;

    let cmdline = build_command_line(command, args);
    let mut cmdline_w = to_wide_nul(&cmdline);
    let cwd_w = cwd.map(to_wide_nul);
    let cwd_ptr = cwd_w.as_ref().map_or(ptr::null(), |v| v.as_ptr());

    let mut pi: ProcessInformation = unsafe { zeroed() };
    let ok = unsafe {
        CreateProcessW(
            ptr::null(),
            cmdline_w.as_mut_ptr(),
            ptr::null_mut(),
            ptr::null_mut(),
            0,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED,
            ptr::null_mut(),
            cwd_ptr,
            &mut si.startup_info as *mut StartupInfoW,
            &mut pi,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }

    let thread_h = OwnedHandle::new(pi.h_thread);
    let process = OwnedHandle::new(pi.h_process)
        .ok_or_else(|| io::Error::new(io::ErrorKind::Other, "CreateProcessW returned null process handle"))?;

    let job = create_kill_on_close_job();
    if let Some(ref job_h) = job {
        let _ = unsafe { AssignProcessToJobObject(job_h.raw(), process.raw()) };
    }

    if let Some(th) = thread_h {
        unsafe {
            ResumeThread(th.raw());
        }
        drop(th);
    }

    let input_arc = Arc::new(Mutex::new(Some(pty_in_write)));
    let control = ConPtyControl {
        hpc: Arc::new(Mutex::new(Some(pc_inner))),
        process: Arc::new(process),
        job: Arc::new(Mutex::new(job)),
        input: Arc::clone(&input_arc),
        terminated: Arc::new(AtomicBool::new(false)),
        pid: pi.dw_process_id,
    };

    Ok(SpawnedConPty {
        control,
        writer: ConPtyWriter { handle: input_arc },
        reader: ConPtyReader {
            handle: pty_out_read,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::{Duration, Instant};

    #[test]
    fn quote_win_arg_handles_spaces_and_quotes() {
        assert_eq!(quote_win_arg("cmd.exe"), "cmd.exe");
        assert_eq!(quote_win_arg("hello world"), "\"hello world\"");
        assert_eq!(quote_win_arg("a\"b"), "\"a\\\"b\"");
        assert_eq!(quote_win_arg("C:\\Program Files\\"), "\"C:\\Program Files\\\\\"");
    }

    #[test]
    fn conpty_spawns_runs_command_resizes_and_exits_cleanly() {
        let spawned = spawn_conpty(
            "cmd.exe",
            &["/c".into(), "echo RIFFET_CONPTY_HELLO".into()],
            None,
            100,
            30,
        )
        .expect("spawn_conpty failed");

        assert!(spawned.control.pid() > 0);
        spawned.control.resize(120, 40).expect("resize failed");

        let reader = spawned.reader;
        let out_thread = thread::spawn(move || {
            let mut collected = Vec::new();
            let mut buf = [0u8; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                collected.extend_from_slice(&buf[..n]);
            }
            collected
        });

        let code = spawned.control.wait().expect("wait failed");
        spawned.control.close_console();
        let output = out_thread.join().expect("reader thread panicked");
        let text = String::from_utf8_lossy(&output);
        assert_eq!(code, 0);
        assert!(
            text.contains("RIFFET_CONPTY_HELLO"),
            "expected marker in ConPTY output, got: {:?}",
            text
        );
    }

    #[test]
    fn conpty_interactive_input_and_terminate_kills_tree() {
        let spawned = spawn_conpty("cmd.exe", &[], None, 80, 24).expect("spawn cmd failed");
        let reader = spawned.reader;
        let collected = Arc::new(Mutex::new(Vec::<u8>::new()));
        let collected_bg = Arc::clone(&collected);
        let out_thread = thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                collected_bg.lock().unwrap().extend_from_slice(&buf[..n]);
            }
        });

        spawned
            .writer
            .write_all(b"echo INTERACTIVE_CONPTY_99\r\n")
            .expect("write_all failed");

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut saw = false;
        while Instant::now() < deadline {
            let text = String::from_utf8_lossy(&collected.lock().unwrap()).into_owned();
            if text.contains("INTERACTIVE_CONPTY_99") {
                saw = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert!(saw, "did not observe interactive ConPTY echo");

        spawned.control.terminate();
        let _ = spawned.control.wait();
        let _ = out_thread.join();
    }
}
