#ifndef RIFFET_PROSE_H
#define RIFFET_PROSE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct RiffetProseBuf {
    uint8_t *ptr;
    size_t len;
    size_t cap;
} RiffetProseBuf;

enum RiffetProseFlags {
    RIFFET_PROSE_FLAG_STREAMING         = 1 << 0,
    RIFFET_PROSE_FLAG_HIGHLIGHT_CODE    = 1 << 1,
    RIFFET_PROSE_FLAG_MATH_LAYOUT       = 1 << 2,
    RIFFET_PROSE_FLAG_WORD_DIFF         = 1 << 3,
    RIFFET_PROSE_FLAG_USER_QUOTE_CHIP   = 1 << 4,
    RIFFET_PROSE_FLAG_EXTRACT_ARTIFACTS = 1 << 5
};

const char *riffet_prose_build_hash(void);
size_t riffet_prose_build_hash_len(void);
void riffet_prose_free_buf(uint8_t *ptr, size_t len, size_t cap);

RiffetProseBuf riffet_prose_parse(const uint8_t *ptr, size_t len, uint32_t flags);
uint64_t riffet_prose_stream_new(uint32_t flags);
RiffetProseBuf riffet_prose_stream_update(uint64_t handle, const uint8_t *ptr, size_t len, uint32_t is_streaming);
void riffet_prose_stream_free(uint64_t handle);

RiffetProseBuf riffet_prose_highlight(const uint8_t *lang_ptr, size_t lang_len, const uint8_t *code_ptr, size_t code_len);
RiffetProseBuf riffet_prose_math_layout(const uint8_t *tex_ptr, size_t tex_len, uint32_t display_mode);
RiffetProseBuf riffet_prose_visible_text(const uint8_t *ptr, size_t len);
RiffetProseBuf riffet_prose_excerpt(const uint8_t *ptr, size_t len, uint32_t max_visible, uint32_t max_raw);
RiffetProseBuf riffet_prose_slice_selection(const uint8_t *ptr, size_t len, uint32_t vis_start, uint32_t vis_end);

#ifdef __cplusplus
}
#endif

#endif /* RIFFET_PROSE_H */
