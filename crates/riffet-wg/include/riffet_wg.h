/*
 * riffet_wg: generic userspace WireGuard + smoltcp loopback HTTP/CONNECT proxy.
 *
 * Platform-neutral C ABI consumed by iOS/macOS (Kotlin/Native cinterop or Swift).
 * Android uses the JNI symbols in jni.rs instead. All strings are UTF-8 and
 * NUL-terminated; the `reason` pointer passed to the down callback is valid only
 * for the duration of that call.
 */
#ifndef RIFFET_WG_H
#define RIFFET_WG_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Starts a session from the same JSON config as the Android JNI bridge.
 * Returns a non-zero handle, or 0 on failure. */
uint64_t riffet_wg_start(const char *config_json);

/* Loopback proxy port for a handle; 0 when the handle is unknown. */
uint32_t riffet_wg_port(uint64_t handle);

/* Stops a session. Safe with 0 or an unknown handle. */
void riffet_wg_stop(uint64_t handle);

/* Static NUL-terminated version string. */
const char *riffet_wg_version(void);

/* Invoked when a session's transport dies unexpectedly (not an explicit stop). */
typedef void (*riffet_wg_down_callback)(uint64_t handle,
                                       const char *reason,
                                       void *userdata);

/* Registers the process-wide down callback. Pass NULL to clear. */
void riffet_wg_set_down_callback(riffet_wg_down_callback callback, void *userdata);

/* Invoked once when a session completes its first handshake, i.e. when the
 * tunnel can first carry traffic. The loopback port answers before this. */
typedef void (*riffet_wg_up_callback)(uint64_t handle, void *userdata);

/* Registers the process-wide up callback. Pass NULL to clear. */
void riffet_wg_set_up_callback(riffet_wg_up_callback callback, void *userdata);

/* Invoked for each line the engine logs. `text` is UTF-8 and valid only for the
 * duration of the call; `severity` is 0 for info, 1 for a warning, 2 for an error.
 * The engine's log goes to stderr where there is one; a device has none that can be
 * read, so a host that needs the log takes it through this callback. */
typedef void (*riffet_wg_log_callback)(int severity,
                                       const char *text,
                                       void *userdata);

/* Registers the process-wide log callback. Pass NULL to clear. */
void riffet_wg_set_log_callback(riffet_wg_log_callback callback, void *userdata);

#ifdef __cplusplus
}
#endif

#endif /* RIFFET_WG_H */
