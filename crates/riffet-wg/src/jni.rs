//! Dependency-free C-ABI JNI bridge for `riffet.netcap.WgNative`.
//!
//! Exported symbols:
//! - `Java_riffet_netcap_WgNative_nativeStartProxy(configJson: String): Long`
//! - `Java_riffet_netcap_WgNative_nativeProxyPort(handle: Long): Int`
//! - `Java_riffet_netcap_WgNative_nativeStop(handle: Long)`
//! - `Java_riffet_netcap_WgNative_nativeVersion(): String`
//!
//! Native -> Kotlin callbacks:
//! - `riffet/netcap/WgNative.onNativeDown(JLjava/lang/String;)V` (transport died)
//! - `riffet/netcap/WgNative.onNativeUp(J)V` (first handshake completed)

#![allow(non_snake_case, non_camel_case_types, clippy::missing_safety_doc)]

use std::ffi::{c_char, c_void, CStr, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::sync::atomic::{AtomicPtr, Ordering};

use crate::config::TunnelConfig;
use crate::error::WgError;
use crate::proxy::{self, handles};

type jint = i32;
type jlong = i64;
type jsize = i32;
type jboolean = u8;
type jobject = *mut c_void;
type jclass = jobject;
type jstring = jobject;
type jmethodID = *mut c_void;

const JNI_VERSION_1_6: jint = 0x0001_0006;
const JNI_OK: jint = 0;

#[repr(C)]
pub struct JNINativeInterface {
    _reserved: [*const c_void; 4],
    _get_version: *const c_void,
    _define_class: *const c_void,
    FindClass: unsafe extern "C" fn(*mut JNIEnv, *const c_char) -> jclass,
    _pad_7_13: [*const c_void; 7],
    ThrowNew: unsafe extern "C" fn(*mut JNIEnv, jclass, *const c_char) -> jint,
    _pad_15_16: [*const c_void; 2],
    ExceptionClear: unsafe extern "C" fn(*mut JNIEnv),
    _pad_18_20: [*const c_void; 3],
    NewGlobalRef: unsafe extern "C" fn(*mut JNIEnv, jobject) -> jobject,
    _pad_22_112: [*const c_void; 91],
    GetStaticMethodID: unsafe extern "C" fn(
        *mut JNIEnv,
        jclass,
        *const c_char,
        *const c_char,
    ) -> jmethodID,
    _pad_114_142: [*const c_void; 29],
    CallStaticVoidMethodA:
        unsafe extern "C" fn(*mut JNIEnv, jclass, jmethodID, *const c_void),
    _pad_144_166: [*const c_void; 23],
    NewStringUTF: unsafe extern "C" fn(*mut JNIEnv, *const c_char) -> jstring,
    GetStringUTFLength: unsafe extern "C" fn(*mut JNIEnv, jstring) -> jsize,
    GetStringUTFChars:
        unsafe extern "C" fn(*mut JNIEnv, jstring, *mut jboolean) -> *const c_char,
    ReleaseStringUTFChars:
        unsafe extern "C" fn(*mut JNIEnv, jstring, *const c_char),
}

type JNIEnv = *const JNINativeInterface;

#[repr(C)]
pub struct JNIInvokeInterface {
    _reserved: [*const c_void; 3],
    _destroy_java_vm: *const c_void,
    AttachCurrentThread: unsafe extern "C" fn(
        *mut c_void,
        *mut *mut JNIEnv,
        *mut c_void,
    ) -> jint,
    DetachCurrentThread: unsafe extern "C" fn(*mut c_void) -> jint,
    GetEnv: unsafe extern "C" fn(*mut c_void, *mut *mut JNIEnv, jint) -> jint,
    _attach_as_daemon: *const c_void,
}

const _: () = {
    const P: usize = std::mem::size_of::<*const ()>();
    assert!(std::mem::offset_of!(JNINativeInterface, FindClass) == 6 * P);
    assert!(std::mem::offset_of!(JNINativeInterface, ThrowNew) == 14 * P);
    assert!(std::mem::offset_of!(JNINativeInterface, ExceptionClear) == 17 * P);
    assert!(std::mem::offset_of!(JNINativeInterface, NewGlobalRef) == 21 * P);
    assert!(std::mem::offset_of!(JNINativeInterface, GetStaticMethodID) == 113 * P);
    assert!(std::mem::offset_of!(JNINativeInterface, CallStaticVoidMethodA) == 143 * P);
    assert!(std::mem::offset_of!(JNINativeInterface, NewStringUTF) == 167 * P);
    assert!(std::mem::offset_of!(JNINativeInterface, GetStringUTFChars) == 169 * P);
    assert!(std::mem::offset_of!(JNIInvokeInterface, AttachCurrentThread) == 4 * P);
    assert!(std::mem::offset_of!(JNIInvokeInterface, DetachCurrentThread) == 5 * P);
    assert!(std::mem::offset_of!(JNIInvokeInterface, GetEnv) == 6 * P);
};

static JAVA_VM: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());

/// `riffet/netcap/WgNative` as a global reference, resolved once in `JNI_OnLoad`.
///
/// `FindClass` only sees application classes when called from a thread whose context class
/// loader is the app's. That holds for the thread that loads the library, and for none of the
/// proxy threads this crate spawns: on those it returns null. The method ids are resolved per
/// call, which is cheap and needs only the class.
static CALLBACK_CLASS: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());

pub fn install_sigpipe_ignore() {
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
}

/// Calls a static callback on `riffet/netcap/WgNative` from a proxy thread, attaching the
/// thread to the JVM for the call when it is not already a Java thread.
///
/// `method` takes `(long)` and, when `reason` is given, a trailing `String`.
fn call_static(method: &[u8], handle: jlong, reason: Option<&str>) {
    let method_text = String::from_utf8_lossy(method);
    let name = method_text.trim_end_matches('\0');
    let vm_obj = JAVA_VM.load(Ordering::Acquire);
    let class = CALLBACK_CLASS.load(Ordering::Acquire) as jclass;
    if vm_obj.is_null() || class.is_null() {
        crate::log::error(&format!(
            "{name}: the JVM or the callback class is not available"
        ));
        return;
    }
    let funcs = unsafe { &**(vm_obj as *const *const JNIInvokeInterface) };

    // A thread that was already attached is left attached; one attached here is detached below,
    // which also frees the local references this frame created.
    let (env, attached_here) = match env_of_current_thread(vm_obj) {
        Some(env) => (env, false),
        None => {
            let mut attached: *mut JNIEnv = ptr::null_mut();
            let rc = unsafe { (funcs.AttachCurrentThread)(vm_obj, &mut attached, ptr::null_mut()) };
            if rc != JNI_OK || attached.is_null() {
                crate::log::warn(&format!("{name}: AttachCurrentThread failed rc={rc}"));
                return;
            }
            (attached, true)
        }
    };

    unsafe {
        let env_table = &**env;
        let signature: &[u8] = if reason.is_some() {
            b"(JLjava/lang/String;)V\0"
        } else {
            b"(J)V\0"
        };
        let mid = (env_table.GetStaticMethodID)(
            env,
            class,
            method.as_ptr() as *const c_char,
            signature.as_ptr() as *const c_char,
        );
        if mid.is_null() {
            // A pending exception would make the next JNI call on this thread fail.
            (env_table.ExceptionClear)(env);
            let sig_text = String::from_utf8_lossy(signature);
            let sig = sig_text.trim_end_matches('\0');
            crate::log::error(&format!("{name}: no static method with signature {sig}"));
        } else {
            // `jvalue` is a union whose largest member is a pointer or a 64-bit integer, so an
            // array of `u64` has the same size, alignment and layout for these argument types.
            let mut args = [0u64; 2];
            args[0] = handle as u64;
            if let Some(reason) = reason {
                let reason_c =
                    CString::new(reason).unwrap_or_else(|_| CString::new("unknown").unwrap());
                args[1] = (env_table.NewStringUTF)(env, reason_c.as_ptr()) as u64;
            }
            (env_table.CallStaticVoidMethodA)(env, class, mid, args.as_ptr() as *const c_void);
            (env_table.ExceptionClear)(env);
        }
    }

    if attached_here {
        detach_if_needed(funcs, vm_obj, attached_here);
    }
}

/// The tunnel completed its first handshake and can carry traffic.
pub fn notify_native_up(handle: jlong) {
    call_static(b"onNativeUp\0", handle, None);
}

/// The tunnel's transport died without an explicit stop. `reason` names the cause.
pub fn notify_native_down(handle: jlong, reason: &str) {
    call_static(b"onNativeDown\0", handle, Some(reason));
}

fn detach_if_needed(funcs: &JNIInvokeInterface, vm_obj: *mut c_void, attached_here: bool) {
    if attached_here {
        let rc = unsafe { (funcs.DetachCurrentThread)(vm_obj) };
        if rc != JNI_OK {
            crate::log::warn(&format!("DetachCurrentThread failed rc={rc}"));
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn JNI_OnLoad(vm: *mut c_void, _reserved: *mut c_void) -> jint {
    if !vm.is_null() {
        JAVA_VM.store(vm, Ordering::Release);
    }
    install_sigpipe_ignore();
    if catch_unwind(AssertUnwindSafe(|| cache_callback_class(vm))).is_err() {
        crate::log::error("JNI_OnLoad: caching the callback class panicked");
    }
    JNI_VERSION_1_6
}

/// Looks up the callback class on the loading thread and keeps it for the proxy threads.
fn cache_callback_class(vm: *mut c_void) {
    let Some(env) = env_of_current_thread(vm) else {
        crate::log::error("JNI_OnLoad: cannot obtain a JNIEnv on the loading thread");
        return;
    };
    let env_table = unsafe { &**env };
    let class = unsafe { (env_table.FindClass)(env, c"riffet/netcap/WgNative".as_ptr()) };
    if class.is_null() {
        unsafe { (env_table.ExceptionClear)(env) };
        crate::log::error("JNI_OnLoad: FindClass(riffet/netcap/WgNative) failed");
        return;
    }
    // A local reference dies with the loading thread's frame; promote it so it stays valid.
    let global = unsafe { (env_table.NewGlobalRef)(env, class) };
    unsafe { (env_table.ExceptionClear)(env) };
    if global.is_null() {
        crate::log::error("JNI_OnLoad: NewGlobalRef for the callback class failed");
        return;
    }
    CALLBACK_CLASS.store(global, Ordering::Release);
    crate::log::info("callback class cached");
}

/// `JNIEnv` for a thread that is already attached to the JVM, or `None` otherwise.
fn env_of_current_thread(vm: *mut c_void) -> Option<*mut JNIEnv> {
    let table = unsafe { *(vm as *const *const JNIInvokeInterface) };
    if table.is_null() {
        return None;
    }
    let funcs = unsafe { &*table };
    let mut env: *mut JNIEnv = ptr::null_mut();
    let rc = unsafe { (funcs.GetEnv)(vm, &mut env, JNI_VERSION_1_6) };
    (rc == JNI_OK && !env.is_null()).then_some(env)
}

unsafe fn jstring_to_string(env: *mut JNIEnv, value: jstring) -> Option<String> {
    if env.is_null() || value.is_null() {
        return None;
    }
    let funcs = &**env;
    let ptr = (funcs.GetStringUTFChars)(env, value, ptr::null_mut());
    if ptr.is_null() {
        return None;
    }
    let text = CStr::from_ptr(ptr).to_string_lossy().into_owned();
    (funcs.ReleaseStringUTFChars)(env, value, ptr);
    Some(text)
}

unsafe fn new_java_string(env: *mut JNIEnv, text: &str) -> jstring {
    if env.is_null() {
        return ptr::null_mut();
    }
    let funcs = &**env;
    let c = CString::new(text).unwrap_or_else(|_| CString::new("").unwrap());
    (funcs.NewStringUTF)(env, c.as_ptr())
}

unsafe fn throw_runtime(env: *mut JNIEnv, message: &str) {
    if env.is_null() {
        return;
    }
    let funcs = &**env;
    let class_name = b"java/lang/RuntimeException\0";
    let class = (funcs.FindClass)(env, class_name.as_ptr() as *const c_char);
    if class.is_null() {
        (funcs.ExceptionClear)(env);
        return;
    }
    let msg = CString::new(message).unwrap_or_else(|_| CString::new("native error").unwrap());
    (funcs.ThrowNew)(env, class, msg.as_ptr());
}

fn panic_message(payload: &Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&'static str>() {
        s.to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic".to_string()
    }
}

unsafe fn start_proxy_inner(env: *mut JNIEnv, config_json: jstring) -> Result<jlong, WgError> {
    let json = jstring_to_string(env, config_json)
        .ok_or_else(|| WgError::Config("configJson was null".into()))?;
    let parsed = TunnelConfig::parse(&json).and_then(TunnelConfig::into_parsed)?;
    let handle = handles().alloc_id();
    let session = proxy::spawn(handle, parsed)?;
    handles().insert(handle, session);
    Ok(handle as jlong)
}

fn stop_inner(handle: jlong) {
    if handle != 0 {
        let _ = handles().stop(handle);
    }
}

fn version_inner() -> String {
    let engine = if cfg!(feature = "boringtun") {
        "boringtun-smoltcp"
    } else {
        "skeleton-smoltcp"
    };
    format!("{}-{engine}", env!("CARGO_PKG_VERSION"))
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_netcap_WgNative_nativeStartProxy(
    env: *mut JNIEnv,
    _obj: jobject,
    config_json: jstring,
) -> jlong {
    let outcome = catch_unwind(AssertUnwindSafe(|| start_proxy_inner(env, config_json)));
    match outcome {
        Ok(Ok(handle)) => handle,
        Ok(Err(err)) => {
            crate::log::error(&format!("nativeStartProxy failed: {err}"));
            throw_runtime(env, &err.to_string());
            0
        }
        Err(payload) => {
            let msg = panic_message(&payload);
            crate::log::error(&format!("nativeStartProxy panic: {msg}"));
            throw_runtime(env, &format!("riffet-wg panic: {msg}"));
            0
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_netcap_WgNative_nativeProxyPort(
    _env: *mut JNIEnv,
    _obj: jobject,
    handle: jlong,
) -> jint {
    handles().port(handle).map(jint::from).unwrap_or(0)
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_netcap_WgNative_nativeStop(
    env: *mut JNIEnv,
    _obj: jobject,
    handle: jlong,
) {
    let outcome = catch_unwind(AssertUnwindSafe(|| stop_inner(handle)));
    if let Err(payload) = outcome {
        let msg = panic_message(&payload);
        crate::log::error(&format!("nativeStop panic: {msg}"));
        throw_runtime(env, &format!("riffet-wg panic: {msg}"));
    }
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_netcap_WgNative_nativeVersion(
    env: *mut JNIEnv,
    _obj: jobject,
) -> jstring {
    let version =
        catch_unwind(AssertUnwindSafe(version_inner)).unwrap_or_else(|_| "unknown".into());
    new_java_string(env, &version)
}
