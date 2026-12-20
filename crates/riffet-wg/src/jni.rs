//! Dependency-free C-ABI JNI bridge for `riffet.netcap.WgNative`.
//!
//! Exported symbols:
//! - `Java_riffet_netcap_WgNative_nativeStartProxy(configJson: String): Long`
//! - `Java_riffet_netcap_WgNative_nativeProxyPort(handle: Long): Int`
//! - `Java_riffet_netcap_WgNative_nativeStop(handle: Long)`
//! - `Java_riffet_netcap_WgNative_nativeVersion(): String`
//!
//! Native -> Kotlin death callback:
//! - `riffet/netcap/WgNative.onNativeDown(JLjava/lang/String;)V`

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
    _pad_18_112: [*const c_void; 95],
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
    assert!(std::mem::offset_of!(JNINativeInterface, GetStaticMethodID) == 113 * P);
    assert!(std::mem::offset_of!(JNINativeInterface, CallStaticVoidMethodA) == 143 * P);
    assert!(std::mem::offset_of!(JNINativeInterface, NewStringUTF) == 167 * P);
    assert!(std::mem::offset_of!(JNINativeInterface, GetStringUTFChars) == 169 * P);
    assert!(std::mem::offset_of!(JNIInvokeInterface, AttachCurrentThread) == 4 * P);
    assert!(std::mem::offset_of!(JNIInvokeInterface, DetachCurrentThread) == 5 * P);
    assert!(std::mem::offset_of!(JNIInvokeInterface, GetEnv) == 6 * P);
};

static JAVA_VM: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());

pub fn install_sigpipe_ignore() {
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
}

pub fn notify_native_down(handle: jlong, reason: &str) {
    let vm_obj = JAVA_VM.load(Ordering::Acquire);
    if vm_obj.is_null() {
        return;
    }
    let table = unsafe { *(vm_obj as *const *const JNIInvokeInterface) };
    if table.is_null() {
        return;
    }
    let funcs = unsafe { &*table };

    let mut env: *mut JNIEnv = ptr::null_mut();
    let get_env_rc = unsafe { (funcs.GetEnv)(vm_obj, &mut env, JNI_VERSION_1_6) };
    let attached_here = if get_env_rc == JNI_OK && !env.is_null() {
        false
    } else {
        let mut attached: *mut JNIEnv = ptr::null_mut();
        let rc = unsafe { (funcs.AttachCurrentThread)(vm_obj, &mut attached, ptr::null_mut()) };
        if rc != JNI_OK || attached.is_null() {
            crate::log::warn(&format!("onNativeDown: AttachCurrentThread failed rc={rc}"));
            return;
        }
        env = attached;
        true
    };

    unsafe {
        let env_table = &**env;
        let class_name = b"riffet/netcap/WgNative\0";
        let class = (env_table.FindClass)(env, class_name.as_ptr() as *const c_char);
        if class.is_null() {
            (env_table.ExceptionClear)(env);
            detach_if_needed(funcs, vm_obj, attached_here);
            return;
        }
        let method_name = b"onNativeDown\0";
        let signature = b"(JLjava/lang/String;)V\0";
        let mid = (env_table.GetStaticMethodID)(
            env,
            class,
            method_name.as_ptr() as *const c_char,
            signature.as_ptr() as *const c_char,
        );
        if mid.is_null() {
            (env_table.ExceptionClear)(env);
            detach_if_needed(funcs, vm_obj, attached_here);
            return;
        }
        let reason_c = CString::new(reason).unwrap_or_else(|_| CString::new("unknown").unwrap());
        let reason_j = (env_table.NewStringUTF)(env, reason_c.as_ptr());
        let mut args = [0u64; 2];
        args[0] = handle as u64;
        args[1] = reason_j as u64;
        (env_table.CallStaticVoidMethodA)(env, class, mid, args.as_ptr() as *const c_void);
        (env_table.ExceptionClear)(env);
    }

    detach_if_needed(funcs, vm_obj, attached_here);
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
    JNI_VERSION_1_6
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
