// Keep blocking kernel reads off the JS thread. No V8 objects cross the work queue.
#include <node_api.h>
#include <stdlib.h>
#include <string.h>

extern char *riffet_query(const char *);
extern void riffet_release(char *);

struct request {
    napi_async_work work;
    napi_deferred result;
    char *response;
    char input[];
};

static void execute(napi_env env, void *data) {
    (void)env;
    struct request *req = data;
    req->response = riffet_query(req->input);
}

static void finish(napi_env env, napi_status status, void *data) {
    struct request *req = data;
    napi_value value;
    if (status != napi_ok || !req->response ||
        napi_create_string_utf8(env, req->response, NAPI_AUTO_LENGTH, &value) != napi_ok) {
        napi_get_undefined(env, &value);
    }
    if (req->response) riffet_release(req->response);
    napi_resolve_deferred(env, req->result, value);
    napi_delete_async_work(env, req->work);
    free(req);
}

static napi_value query(napi_env env, napi_callback_info info) {
    napi_value input, name, promise;
    size_t count = 1, len;
    if (napi_get_cb_info(env, info, &count, &input, NULL, NULL) != napi_ok || !count ||
        napi_get_value_string_utf8(env, input, NULL, 0, &len) != napi_ok) return NULL;
    struct request *req = calloc(1, sizeof *req + len + 1);
    if (!req) return NULL;
    if (napi_get_value_string_utf8(env, input, req->input, len + 1, &len) != napi_ok ||
        napi_create_promise(env, &req->result, &promise) != napi_ok ||
        napi_create_string_utf8(env, "riffet-process", NAPI_AUTO_LENGTH, &name) != napi_ok ||
        napi_create_async_work(env, NULL, name, execute, finish, req, &req->work) != napi_ok ||
        napi_queue_async_work(env, req->work) != napi_ok) {
        if (req->work) napi_delete_async_work(env, req->work);
        free(req);
        return NULL;
    }
    return promise;
}

NAPI_MODULE_INIT() {
    napi_value fn;
    if (napi_create_function(env, "query", NAPI_AUTO_LENGTH, query, NULL, &fn) != napi_ok) return NULL;
    // Probe this kernel and sandbox, not just the platform name.
    char *support = riffet_query("{\"op\":\"supported\"}");
    napi_value available;
    napi_get_boolean(env, support && strcmp(support, "true") == 0, &available);
    if (support) riffet_release(support);
    napi_set_named_property(env, fn, "canSignal", available);
    return fn;
}
