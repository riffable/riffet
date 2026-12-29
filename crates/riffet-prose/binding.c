// Dependency-free Node-API binding for `riffet-prose`, matching `crates/riffet-process/binding.c`.
#include <math.h>
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    uint8_t *ptr;
    size_t len;
    size_t cap;
} RiffetProseBuf;

extern const char *riffet_prose_build_hash(void);
extern void riffet_prose_free_buf(uint8_t *ptr, size_t len, size_t cap);
extern RiffetProseBuf riffet_prose_parse(const uint8_t *ptr, size_t len, uint32_t flags);
extern uint64_t riffet_prose_stream_new(uint32_t flags);
extern RiffetProseBuf riffet_prose_stream_update(uint64_t handle, const uint8_t *ptr, size_t len, uint32_t is_streaming);
extern void riffet_prose_stream_free(uint64_t handle);
extern RiffetProseBuf riffet_prose_highlight(const uint8_t *lang_ptr, size_t lang_len, const uint8_t *code_ptr, size_t code_len);
extern RiffetProseBuf riffet_prose_math_layout(const uint8_t *tex_ptr, size_t tex_len, uint32_t display_mode);
extern RiffetProseBuf riffet_prose_visible_text(const uint8_t *ptr, size_t len);
extern RiffetProseBuf riffet_prose_preview(const uint8_t *ptr, size_t len, const uint8_t *request, size_t request_len);
extern RiffetProseBuf riffet_prose_excerpt(const uint8_t *ptr, size_t len, uint32_t max_visible, uint32_t max_raw);
extern RiffetProseBuf riffet_prose_slice_selection(const uint8_t *ptr, size_t len, uint32_t vis_start, uint32_t vis_end);

static char *read_utf8(napi_env env, napi_value val, size_t *out_len) {
    size_t len = 0;
    if (napi_get_value_string_utf8(env, val, NULL, 0, &len) != napi_ok) return NULL;
    char *buf = malloc(len + 1);
    if (!buf) return NULL;
    if (napi_get_value_string_utf8(env, val, buf, len + 1, &len) != napi_ok) {
        free(buf);
        return NULL;
    }
    *out_len = len;
    return buf;
}

static napi_value to_node_buffer(napi_env env, RiffetProseBuf res) {
    napi_value out = NULL;
    void *data = NULL;
    napi_status st;
    if (!res.ptr || res.len == 0) {
        st = napi_create_buffer(env, 0, &data, &out);
    } else {
        st = napi_create_buffer_copy(env, res.len, res.ptr, &data, &out);
    }
    riffet_prose_free_buf(res.ptr, res.len, res.cap);
    return st == napi_ok ? out : NULL;
}

static napi_value to_node_string(napi_env env, RiffetProseBuf res) {
    napi_value out = NULL;
    napi_status st;
    if (!res.ptr || res.len == 0) {
        st = napi_create_string_utf8(env, "", 0, &out);
    } else {
        st = napi_create_string_utf8(env, (const char *)res.ptr, res.len, &out);
    }
    riffet_prose_free_buf(res.ptr, res.len, res.cap);
    return st == napi_ok ? out : NULL;
}

static napi_value js_parse(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected markdown string");
        return NULL;
    }
    size_t len = 0;
    char *text = read_utf8(env, args[0], &len);
    if (!text) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected markdown string");
        return NULL;
    }
    uint32_t flags = 0x2E;
    if (argc >= 2) {
        napi_valuetype t;
        if (napi_typeof(env, args[1], &t) == napi_ok && t == napi_number) {
            if (napi_get_value_uint32(env, args[1], &flags) != napi_ok) {
                free(text);
                return NULL;
            }
        }
    }
    RiffetProseBuf res = riffet_prose_parse((const uint8_t *)text, len, flags);
    free(text);
    return to_node_buffer(env, res);
}

static napi_value js_highlight(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected (lang, code)");
        return NULL;
    }
    size_t l_len = 0, c_len = 0;
    char *lang = read_utf8(env, args[0], &l_len);
    char *code = read_utf8(env, args[1], &c_len);
    if (!lang || !code) {
        free(lang);
        free(code);
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected strings (lang, code)");
        return NULL;
    }
    RiffetProseBuf res = riffet_prose_highlight((const uint8_t *)lang, l_len, (const uint8_t *)code, c_len);
    free(lang);
    free(code);
    return to_node_buffer(env, res);
}

static napi_value js_math_layout(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected tex string");
        return NULL;
    }
    size_t t_len = 0;
    char *tex = read_utf8(env, args[0], &t_len);
    if (!tex) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected tex string");
        return NULL;
    }
    bool display = false;
    if (argc >= 2) {
        napi_valuetype t;
        if (napi_typeof(env, args[1], &t) == napi_ok && t == napi_boolean) {
            if (napi_get_value_bool(env, args[1], &display) != napi_ok) {
                free(tex);
                return NULL;
            }
        }
    }
    RiffetProseBuf res = riffet_prose_math_layout((const uint8_t *)tex, t_len, display ? 1 : 0);
    free(tex);
    return to_node_buffer(env, res);
}

static napi_value js_preview(napi_env env, napi_callback_info info) {
    size_t argc = 2, len = 0, request_len = 0;
    napi_value args[2];
    void *data = NULL;
    bool is_buffer = false;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2 ||
        napi_is_buffer(env, args[0], &is_buffer) != napi_ok || !is_buffer ||
        napi_get_buffer_info(env, args[0], &data, &len) != napi_ok) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected preview buffer and request");
        return NULL;
    }
    char *request = read_utf8(env, args[1], &request_len);
    if (!request) return NULL;
    RiffetProseBuf res = riffet_prose_preview(data, len, (const uint8_t *)request, request_len);
    free(request);
    return to_node_string(env, res);
}

static napi_value js_visible_text(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected markdown string");
        return NULL;
    }
    size_t len = 0;
    char *text = read_utf8(env, args[0], &len);
    if (!text) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected markdown string");
        return NULL;
    }
    RiffetProseBuf res = riffet_prose_visible_text((const uint8_t *)text, len);
    free(text);
    return to_node_string(env, res);
}

static napi_value js_excerpt(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected markdown string");
        return NULL;
    }
    size_t len = 0;
    char *text = read_utf8(env, args[0], &len);
    if (!text) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected markdown string");
        return NULL;
    }
    uint32_t max_vis = 12000, max_raw = 48000;
    if (argc >= 2) {
        napi_valuetype t;
        if (napi_typeof(env, args[1], &t) == napi_ok && t == napi_number) {
            if (napi_get_value_uint32(env, args[1], &max_vis) != napi_ok) {
                free(text);
                return NULL;
            }
        }
    }
    if (argc >= 3) {
        napi_valuetype t;
        if (napi_typeof(env, args[2], &t) == napi_ok && t == napi_number) {
            if (napi_get_value_uint32(env, args[2], &max_raw) != napi_ok) {
                free(text);
                return NULL;
            }
        }
    }
    RiffetProseBuf res = riffet_prose_excerpt((const uint8_t *)text, len, max_vis, max_raw);
    free(text);
    return to_node_string(env, res);
}

static napi_value js_slice_selection(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 3) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected (markdown, start, end)");
        return NULL;
    }
    size_t len = 0;
    char *text = read_utf8(env, args[0], &len);
    if (!text) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected markdown string");
        return NULL;
    }
    uint32_t vis_start = 0, vis_end = 0;
    if (napi_get_value_uint32(env, args[1], &vis_start) != napi_ok ||
        napi_get_value_uint32(env, args[2], &vis_end) != napi_ok) {
        free(text);
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected numeric selection offsets (start, end)");
        return NULL;
    }
    RiffetProseBuf res = riffet_prose_slice_selection((const uint8_t *)text, len, vis_start, vis_end);
    free(text);
    return to_node_string(env, res);
}

static napi_value js_stream_new(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    uint32_t flags = 0x2E;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) == napi_ok && argc >= 1) {
        napi_valuetype t;
        if (napi_typeof(env, args[0], &t) == napi_ok && t == napi_number) {
            if (napi_get_value_uint32(env, args[0], &flags) != napi_ok) {
                return NULL;
            }
        }
    }
    uint64_t handle = riffet_prose_stream_new(flags);
    napi_value out = NULL;
    if (napi_create_double(env, (double)handle, &out) != napi_ok) {
        riffet_prose_stream_free(handle);
        return NULL;
    }
    return out;
}

static napi_value js_stream_update(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected (handle, markdown, isStreaming?)");
        return NULL;
    }
    double h = 0.0;
    if (napi_get_value_double(env, args[0], &h) != napi_ok ||
        !isfinite(h) || h < 0.0 || h > 9007199254740991.0) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected valid numeric stream handle");
        return NULL;
    }
    size_t len = 0;
    char *text = read_utf8(env, args[1], &len);
    if (!text) {
        napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected markdown string");
        return NULL;
    }
    bool streaming = true;
    if (argc >= 3) {
        napi_valuetype t;
        if (napi_typeof(env, args[2], &t) == napi_ok && t == napi_boolean) {
            if (napi_get_value_bool(env, args[2], &streaming) != napi_ok) {
                free(text);
                return NULL;
            }
        }
    }
    RiffetProseBuf res = riffet_prose_stream_update((uint64_t)h, (const uint8_t *)text, len, streaming ? 1 : 0);
    free(text);
    return to_node_buffer(env, res);
}

static napi_value js_stream_free(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) == napi_ok && argc >= 1) {
        double h = 0.0;
        if (napi_get_value_double(env, args[0], &h) == napi_ok &&
            isfinite(h) && h >= 0.0 && h <= 9007199254740991.0) {
            riffet_prose_stream_free((uint64_t)h);
        }
    }
    napi_value undef = NULL;
    if (napi_get_undefined(env, &undef) != napi_ok) {
        return NULL;
    }
    return undef;
}

static void export_fn(napi_env env, napi_value obj, const char *name, napi_callback cb) {
    napi_value fn = NULL;
    if (napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, NULL, &fn) == napi_ok) {
        (void)napi_set_named_property(env, obj, name, fn);
    }
}

NAPI_MODULE_INIT() {
    napi_value build_hash = NULL;
    if (napi_create_string_utf8(env, riffet_prose_build_hash(), NAPI_AUTO_LENGTH, &build_hash) == napi_ok) {
        (void)napi_set_named_property(env, exports, "buildHash", build_hash);
    }
    export_fn(env, exports, "parse", js_parse);
    export_fn(env, exports, "highlight", js_highlight);
    export_fn(env, exports, "mathLayout", js_math_layout);
    export_fn(env, exports, "visibleText", js_visible_text);
    export_fn(env, exports, "preview", js_preview);
    export_fn(env, exports, "excerpt", js_excerpt);
    export_fn(env, exports, "sliceSelection", js_slice_selection);
    export_fn(env, exports, "streamNew", js_stream_new);
    export_fn(env, exports, "streamUpdate", js_stream_update);
    export_fn(env, exports, "streamFree", js_stream_free);
    return exports;
}
