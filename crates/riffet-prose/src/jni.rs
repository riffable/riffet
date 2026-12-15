//! Dependency-free C-ABI JNI bridge for Android (`.so`) and JVM tests (`:shared:jvmTest`).
//! Compiled only when `--features jni-bridge` is enabled.

#![cfg(feature = "jni-bridge")]
#![allow(non_snake_case, non_camel_case_types, clippy::missing_safety_doc)]

use std::ffi::{c_char, c_void};
use std::panic::catch_unwind;
use std::ptr;

type jint = i32;
type jlong = i64;
type jsize = i32;
type jboolean = u8;
type jbyte = i8;
type jobject = *mut c_void;
type jclass = jobject;
type jstring = jobject;
type jbyteArray = jobject;

#[repr(C)]
pub struct JNINativeInterface {
    _reserved: [*const c_void; 4],
    _pad0: [*const c_void; 163],
    // Index 167: NewStringUTF
    NewStringUTF: unsafe extern "C" fn(*mut JNIEnv, *const c_char) -> jstring,
    _pad1: [*const c_void; 3],
    // Index 171: GetArrayLength
    GetArrayLength: unsafe extern "C" fn(*mut JNIEnv, jobject) -> jsize,
    _pad2: [*const c_void; 4],
    // Index 176: NewByteArray
    NewByteArray: unsafe extern "C" fn(*mut JNIEnv, jsize) -> jbyteArray,
    _pad3: [*const c_void; 7],
    // Index 184: GetByteArrayElements
    GetByteArrayElements:
        unsafe extern "C" fn(*mut JNIEnv, jbyteArray, *mut jboolean) -> *mut jbyte,
    _pad4: [*const c_void; 7],
    // Index 192: ReleaseByteArrayElements
    ReleaseByteArrayElements: unsafe extern "C" fn(*mut JNIEnv, jbyteArray, *mut jbyte, jint),
    _pad5: [*const c_void; 15],
    // Index 208: SetByteArrayRegion
    SetByteArrayRegion: unsafe extern "C" fn(*mut JNIEnv, jbyteArray, jsize, jsize, *const jbyte),
}

type JNIEnv = *const JNINativeInterface;

const JNI_ABORT: jint = 2;

unsafe fn read_bytes(env: *mut JNIEnv, arr: jbyteArray) -> Vec<u8> {
    if env.is_null() || arr.is_null() {
        return Vec::new();
    }
    let funcs = &**env;
    let len = (funcs.GetArrayLength)(env, arr);
    if len <= 0 {
        return Vec::new();
    }
    let ptr = (funcs.GetByteArrayElements)(env, arr, ptr::null_mut());
    if ptr.is_null() {
        return Vec::new();
    }
    let slice = std::slice::from_raw_parts(ptr as *const u8, len as usize);
    let out = slice.to_vec();
    (funcs.ReleaseByteArrayElements)(env, arr, ptr, JNI_ABORT);
    out
}

unsafe fn make_byte_array(env: *mut JNIEnv, bytes: &[u8]) -> jbyteArray {
    if env.is_null() || bytes.len() > i32::MAX as usize {
        return ptr::null_mut();
    }
    let funcs = &**env;
    let arr = (funcs.NewByteArray)(env, bytes.len() as jsize);
    if arr.is_null() {
        return ptr::null_mut();
    }
    if !bytes.is_empty() {
        (funcs.SetByteArrayRegion)(
            env,
            arr,
            0,
            bytes.len() as jsize,
            bytes.as_ptr() as *const jbyte,
        );
    }
    arr
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_prose_RiffetProseJni_nativeBuildHash(
    env: *mut JNIEnv,
    _cls: jclass,
) -> jstring {
    if env.is_null() {
        return ptr::null_mut();
    }
    let funcs = &**env;
    (funcs.NewStringUTF)(env, crate::riffet_prose_build_hash())
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_prose_RiffetProseJni_nativeParse(
    env: *mut JNIEnv,
    _cls: jclass,
    input: jbyteArray,
    flags: jint,
) -> jbyteArray {
    let bytes = read_bytes(env, input);
    let encoded = catch_unwind(|| {
        let text = String::from_utf8_lossy(&bytes);
        let doc = crate::parser::parse_document(&text, flags as u32);
        crate::wire::encode_document(&doc)
    })
    .unwrap_or_default();
    make_byte_array(env, &encoded)
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_prose_RiffetProseJni_nativeHighlight(
    env: *mut JNIEnv,
    _cls: jclass,
    lang: jbyteArray,
    code: jbyteArray,
) -> jbyteArray {
    let lang_b = read_bytes(env, lang);
    let code_b = read_bytes(env, code);
    let encoded = catch_unwind(|| {
        let l = String::from_utf8_lossy(&lang_b);
        let c = String::from_utf8_lossy(&code_b);
        let hl = crate::highlight::highlight_doc(&l, &c);
        crate::wire::encode_highlight(&hl)
    })
    .unwrap_or_default();
    make_byte_array(env, &encoded)
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_prose_RiffetProseJni_nativeMathLayout(
    env: *mut JNIEnv,
    _cls: jclass,
    tex: jbyteArray,
    display_mode: jint,
) -> jbyteArray {
    let tex_b = read_bytes(env, tex);
    let encoded = catch_unwind(|| {
        let t = String::from_utf8_lossy(&tex_b);
        let scene = crate::math_layout::layout_math(&t, display_mode != 0);
        crate::wire::encode_math_scene(&scene)
    })
    .unwrap_or_default();
    make_byte_array(env, &encoded)
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_prose_RiffetProseJni_nativeVisibleText(
    env: *mut JNIEnv,
    _cls: jclass,
    input: jbyteArray,
) -> jbyteArray {
    let bytes = read_bytes(env, input);
    let out = catch_unwind(|| {
        let text = String::from_utf8_lossy(&bytes);
        crate::preprocess::visible_text_fast(&text).into_bytes()
    })
    .unwrap_or_default();
    make_byte_array(env, &out)
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_prose_RiffetProseJni_nativeExcerpt(
    env: *mut JNIEnv,
    _cls: jclass,
    input: jbyteArray,
    max_visible: jint,
    max_raw: jint,
) -> jbyteArray {
    let bytes = read_bytes(env, input);
    let out = catch_unwind(|| {
        let text = String::from_utf8_lossy(&bytes);
        let res = crate::excerpt::excerpt_markdown(
            &text,
            max_visible.max(0) as u32,
            max_raw.max(0) as u32,
        );
        serde_json::to_vec(&res).unwrap_or_default()
    })
    .unwrap_or_default();
    make_byte_array(env, &out)
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_prose_RiffetProseJni_nativeSliceSelection(
    env: *mut JNIEnv,
    _cls: jclass,
    input: jbyteArray,
    vis_start: jint,
    vis_end: jint,
) -> jbyteArray {
    let bytes = read_bytes(env, input);
    let out = catch_unwind(|| {
        let text = String::from_utf8_lossy(&bytes);
        let res = crate::parser::slice_selection(
            &text,
            vis_start.max(0) as u32,
            vis_end.max(0) as u32,
        );
        serde_json::to_vec(&res).unwrap_or_default()
    })
    .unwrap_or_default();
    make_byte_array(env, &out)
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_prose_RiffetProseJni_nativeStreamNew(
    _env: *mut JNIEnv,
    _cls: jclass,
    flags: jint,
) -> jlong {
    catch_unwind(|| crate::stream::stream_new(flags as u32) as jlong).unwrap_or(0)
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_prose_RiffetProseJni_nativeStreamUpdate(
    env: *mut JNIEnv,
    _cls: jclass,
    handle: jlong,
    input: jbyteArray,
    is_streaming: jint,
) -> jbyteArray {
    let bytes = read_bytes(env, input);
    let out = catch_unwind(|| {
        let text = String::from_utf8_lossy(&bytes);
        let doc = crate::stream::stream_update(handle as u64, &text, is_streaming != 0);
        crate::wire::encode_document(&doc)
    })
    .unwrap_or_default();
    make_byte_array(env, &out)
}

#[no_mangle]
pub unsafe extern "C" fn Java_riffet_prose_RiffetProseJni_nativeStreamFree(
    _env: *mut JNIEnv,
    _cls: jclass,
    handle: jlong,
) {
    let _ = catch_unwind(|| crate::stream::stream_free(handle as u64));
}
