use crate::ffi::*;
use crate::vt::VtEngine;
use serde::Serialize;
use std::ffi::c_void;

pub const FLAG_BOLD: u8 = 1;
pub const FLAG_DIM: u8 = 2;
pub const FLAG_INVERSE: u8 = 4;
pub const FLAG_UNDERLINE: u8 = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct EncodedStyle {
    fg_type: u8,
    fg_val: u32,
    bg_type: u8,
    bg_val: u32,
    flags: u8,
}

impl EncodedStyle {
    fn is_default(&self) -> bool {
        self.fg_type == 0 && self.bg_type == 0 && self.flags == 0
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceRow {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub columns: Option<Vec<i32>>,
    pub runs: Vec<[u32; 7]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub soft_wrapped: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub geometry_unknown: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceFrame {
    pub cols: u16,
    pub rows: u16,
    pub cursor_x: u16,
    pub cursor_y: u16,
    pub cursor_visible: bool,
    pub alternate_screen: bool,
    pub pane_dead: bool,
    pub output_revision: u64,
    pub captured_at_ms: u64,
    pub last_output_at_ms: u64,
    pub quiet_ms: u64,
    pub sync_active: bool,
    pub truncated: bool,
    pub rows_data: Vec<SurfaceRow>,
}

fn style_color_parts(c: GhosttyStyleColor) -> (u8, u32) {
    match c.tag {
        GHOSTTY_STYLE_COLOR_PALETTE => (1, c.value[0] as u32),
        GHOSTTY_STYLE_COLOR_RGB => (
            2,
            ((c.value[0] as u32) << 16) | ((c.value[1] as u32) << 8) | (c.value[2] as u32),
        ),
        _ => (0, 0),
    }
}

fn encode_cell_style(
    raw_cell: GhosttyCell,
    content_tag: i32,
    has_styling: bool,
    style: &GhosttyStyle,
) -> EncodedStyle {
    let mut out = EncodedStyle::default();
    if has_styling {
        let (ft, fv) = style_color_parts(style.fg_color);
        let (bt, bv) = style_color_parts(style.bg_color);
        out.fg_type = ft;
        out.fg_val = fv;
        out.bg_type = bt;
        out.bg_val = bv;
        if (style.flags & GHOSTTY_STYLE_FLAG_BOLD) != 0 {
            out.flags |= FLAG_BOLD;
        }
        if (style.flags & GHOSTTY_STYLE_FLAG_FAINT) != 0 {
            out.flags |= FLAG_DIM;
        }
        if (style.flags & GHOSTTY_STYLE_FLAG_INVERSE) != 0 {
            out.flags |= FLAG_INVERSE;
        }
        if ((style.flags & GHOSTTY_STYLE_UNDERLINE_MASK) >> GHOSTTY_STYLE_UNDERLINE_SHIFT) != 0 {
            out.flags |= FLAG_UNDERLINE;
        }
    }
    match content_tag {
        GHOSTTY_CELL_CONTENT_BG_COLOR_PALETTE => {
            let mut idx: u8 = 0;
            unsafe {
                ghostty_cell_get(
                    raw_cell,
                    GHOSTTY_CELL_DATA_COLOR_PALETTE,
                    &mut idx as *mut u8 as *mut c_void,
                );
            }
            out.bg_type = 1;
            out.bg_val = idx as u32;
        }
        GHOSTTY_CELL_CONTENT_BG_COLOR_RGB => {
            let mut rgb = GhosttyColorRgb::default();
            unsafe {
                ghostty_cell_get(
                    raw_cell,
                    GHOSTTY_CELL_DATA_COLOR_RGB,
                    &mut rgb as *mut GhosttyColorRgb as *mut c_void,
                );
            }
            out.bg_type = 2;
            out.bg_val = ((rgb.r as u32) << 16) | ((rgb.g as u32) << 8) | (rgb.b as u32);
        }
        _ => {}
    }
    out
}

struct CellSnapshot {
    text: String,
    wide: i32,
    has_content: bool,
    style: EncodedStyle,
}

pub fn capture_surface_frame(
    vt: &mut VtEngine,
    pane_dead: bool,
    output_revision: u64,
    captured_at_ms: u64,
    last_output_at_ms: u64,
    quiet_ms: u64,
) -> Result<SurfaceFrame, String> {
    let rc = unsafe { ghostty_render_state_update(vt.render_state, vt.terminal) };
    if rc != GHOSTTY_SUCCESS {
        return Err(format!("ghostty_render_state_update failed: {}", rc));
    }

    let mut cols: u16 = 0;
    let mut rows: u16 = 0;
    let mut cursor_visible = true;
    unsafe {
        ghostty_render_state_get(
            vt.render_state,
            GHOSTTY_RENDER_STATE_DATA_COLS,
            &mut cols as *mut u16 as *mut c_void,
        );
        ghostty_render_state_get(
            vt.render_state,
            GHOSTTY_RENDER_STATE_DATA_ROWS,
            &mut rows as *mut u16 as *mut c_void,
        );
        ghostty_render_state_get(
            vt.render_state,
            GHOSTTY_RENDER_STATE_DATA_CURSOR_VISIBLE,
            &mut cursor_visible as *mut bool as *mut c_void,
        );
        let it_rc = ghostty_render_state_get(
            vt.render_state,
            GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR,
            &mut vt.row_iter as *mut GhosttyRenderStateRowIterator as *mut c_void,
        );
        if it_rc != GHOSTTY_SUCCESS {
            return Err(format!("failed to get row iterator: {}", it_rc));
        }
    }

    let pending_wrap = vt.cursor_pending_wrap();
    let cursor_x = if pending_wrap {
        vt.cursor_x().saturating_add(1).min(cols)
    } else {
        vt.cursor_x()
    };
    let cursor_y = vt.cursor_y();
    let alternate_screen = vt.is_alternate_screen();
    let sync_active = vt.sync_active();

    let mut rows_data = Vec::with_capacity(rows as usize);
    let mut grapheme_buf = [0u8; 64];

    unsafe {
        while ghostty_render_state_row_iterator_next(vt.row_iter) {
            let mut raw_row: GhosttyRow = 0;
            let mut soft_wrapped = false;
            if ghostty_render_state_row_get(
                vt.row_iter,
                GHOSTTY_RENDER_STATE_ROW_DATA_RAW,
                &mut raw_row as *mut GhosttyRow as *mut c_void,
            ) == GHOSTTY_SUCCESS
            {
                let _ = ghostty_row_get(
                    raw_row,
                    GHOSTTY_ROW_DATA_WRAP,
                    &mut soft_wrapped as *mut bool as *mut c_void,
                );
            }

            let cells_rc = ghostty_render_state_row_get(
                vt.row_iter,
                GHOSTTY_RENDER_STATE_ROW_DATA_CELLS,
                &mut vt.row_cells as *mut GhosttyRenderStateRowCells as *mut c_void,
            );
            if cells_rc != GHOSTTY_SUCCESS {
                rows_data.push(SurfaceRow {
                    text: String::new(),
                    columns: None,
                    runs: Vec::new(),
                    soft_wrapped: if soft_wrapped { Some(true) } else { None },
                    geometry_unknown: Some(true),
                });
                continue;
            }

            let mut cells = Vec::with_capacity(cols as usize);
            let mut prev_style = EncodedStyle::default();
            while ghostty_render_state_row_cells_next(vt.row_cells) {
                let mut raw_cell: GhosttyCell = 0;
                let mut has_styling = false;
                let _ = ghostty_render_state_row_cells_get(
                    vt.row_cells,
                    GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW,
                    &mut raw_cell as *mut GhosttyCell as *mut c_void,
                );
                let _ = ghostty_render_state_row_cells_get(
                    vt.row_cells,
                    GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_HAS_STYLING,
                    &mut has_styling as *mut bool as *mut c_void,
                );

                let mut content_tag: i32 = GHOSTTY_CELL_CONTENT_CODEPOINT;
                let mut wide: i32 = GHOSTTY_CELL_WIDE_NARROW;
                let mut has_text = false;
                let _ = ghostty_cell_get(
                    raw_cell,
                    GHOSTTY_CELL_DATA_CONTENT_TAG,
                    &mut content_tag as *mut i32 as *mut c_void,
                );
                let _ = ghostty_cell_get(
                    raw_cell,
                    GHOSTTY_CELL_DATA_WIDE,
                    &mut wide as *mut i32 as *mut c_void,
                );
                let _ = ghostty_cell_get(
                    raw_cell,
                    GHOSTTY_CELL_DATA_HAS_TEXT,
                    &mut has_text as *mut bool as *mut c_void,
                );

                let style = if wide == GHOSTTY_CELL_WIDE_SPACER_TAIL {
                    prev_style
                } else {
                    let mut gstyle = GhosttyStyle::default();
                    if has_styling {
                        let _ = ghostty_render_state_row_cells_get(
                            vt.row_cells,
                            GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE,
                            &mut gstyle as *mut GhosttyStyle as *mut c_void,
                        );
                    }
                    encode_cell_style(raw_cell, content_tag, has_styling, &gstyle)
                };
                prev_style = style;

                let cell_text = if wide == GHOSTTY_CELL_WIDE_SPACER_TAIL {
                    String::new()
                } else if has_text {
                    match content_tag {
                        GHOSTTY_CELL_CONTENT_CODEPOINT => {
                            let mut cp: u32 = 0;
                            let _ = ghostty_cell_get(
                                raw_cell,
                                GHOSTTY_CELL_DATA_CODEPOINT,
                                &mut cp as *mut u32 as *mut c_void,
                            );
                            char::from_u32(cp)
                                .map(|c| c.to_string())
                                .unwrap_or_else(|| " ".into())
                        }
                        GHOSTTY_CELL_CONTENT_CODEPOINT_GRAPHEME => {
                            let mut gbuf = GhosttyBuffer {
                                ptr: grapheme_buf.as_mut_ptr(),
                                cap: grapheme_buf.len(),
                                len: 0,
                            };
                            let grc = ghostty_render_state_row_cells_get(
                                vt.row_cells,
                                GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8,
                                &mut gbuf as *mut GhosttyBuffer as *mut c_void,
                            );
                            if grc == GHOSTTY_SUCCESS && gbuf.len > 0 {
                                String::from_utf8_lossy(&grapheme_buf[..gbuf.len]).into_owned()
                            } else if grc == GHOSTTY_OUT_OF_SPACE && gbuf.len > 0 {
                                let mut dyn_buf = vec![0u8; gbuf.len];
                                let mut gbuf2 = GhosttyBuffer {
                                    ptr: dyn_buf.as_mut_ptr(),
                                    cap: dyn_buf.len(),
                                    len: 0,
                                };
                                if ghostty_render_state_row_cells_get(
                                    vt.row_cells,
                                    GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8,
                                    &mut gbuf2 as *mut GhosttyBuffer as *mut c_void,
                                ) == GHOSTTY_SUCCESS
                                {
                                    String::from_utf8_lossy(&dyn_buf[..gbuf2.len]).into_owned()
                                } else {
                                    " ".into()
                                }
                            } else {
                                " ".into()
                            }
                        }
                        _ => " ".into(),
                    }
                } else {
                    String::new()
                };

                let has_content =
                    has_text || !style.is_default() || wide == GHOSTTY_CELL_WIDE_SPACER_TAIL;
                cells.push(CellSnapshot {
                    text: cell_text,
                    wide,
                    has_content,
                    style,
                });
            }

            let row_len = cells.len();
            // Rightmost column carrying explicit text (including explicit spaces) or non-default styling
            let active_end = cells
                .iter()
                .rposition(|c| c.has_content)
                .map(|idx| idx + 1)
                .unwrap_or(0);

            let mut text = String::with_capacity(active_end);
            let mut columns = Vec::with_capacity(cols as usize);
            let mut utf16_offset: i32 = 0;
            let mut pure_ascii_1to1 = true;

            for (col, cell) in cells.iter().enumerate() {
                if col >= active_end {
                    columns.push(utf16_offset);
                    continue;
                }
                if cell.wide == GHOSTTY_CELL_WIDE_SPACER_TAIL {
                    columns.push(-1);
                    pure_ascii_1to1 = false;
                } else {
                    columns.push(utf16_offset);
                    if cell.text.is_empty() {
                        text.push(' ');
                        utf16_offset += 1;
                    } else {
                        let units = cell.text.encode_utf16().count() as i32;
                        if units != 1
                            || cell.wide == GHOSTTY_CELL_WIDE_WIDE
                            || !cell.text.is_ascii()
                        {
                            pure_ascii_1to1 = false;
                        }
                        text.push_str(&cell.text);
                        utf16_offset += units;
                    }
                }
            }
            while columns.len() < cols as usize {
                columns.push(utf16_offset);
            }

            // Build non-default style runs over physical columns
            let mut runs: Vec<[u32; 7]> = Vec::new();
            let mut col = 0;
            while col < row_len {
                let st = cells[col].style;
                if st.is_default() {
                    col += 1;
                    continue;
                }
                let start = col;
                col += 1;
                while col < row_len && cells[col].style == st {
                    col += 1;
                }
                runs.push([
                    start as u32,
                    col as u32,
                    st.fg_type as u32,
                    st.fg_val,
                    st.bg_type as u32,
                    st.bg_val,
                    st.flags as u32,
                ]);
            }

            rows_data.push(SurfaceRow {
                text,
                columns: if pure_ascii_1to1 { None } else { Some(columns) },
                runs,
                soft_wrapped: if soft_wrapped { Some(true) } else { None },
                geometry_unknown: None,
            });
        }
    }

    Ok(SurfaceFrame {
        cols,
        rows,
        cursor_x,
        cursor_y,
        cursor_visible,
        alternate_screen,
        pane_dead,
        output_revision,
        captured_at_ms,
        last_output_at_ms,
        quiet_ms,
        sync_active,
        truncated: false,
        rows_data,
    })
}
