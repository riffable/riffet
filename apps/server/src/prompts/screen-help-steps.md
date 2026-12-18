# Steps (`device_act`)
- `tap` / `long_press`: `{action, ref}` or `{action, x, y}` (0–999). Prefer `ref`; use coordinates only when no node exists.
- `type`: `{action: "type", text, ref?, submit?}`. Replaces the field's content (or the currently focused field when `ref` is omitted) and reads it back: `verified` match | `mismatch` mismatch | `unknown` unknown. `submit: true` presses Enter / Send afterward.
- `swipe`: `{action, direction, ref?}`: direction the finger moves, inside `ref` or screen center. `scroll`: `{action, direction, ref?}`: direction toward the content you want (`down` = content further down), inside `ref` or the largest scrollable area.
- `back`, `home`: system keys. `wait_stable`: `{action, timeoutMs?}`: wait until the screen is idle for 500 ms (default 3000, max 10000); use after launching an app and after steps that load content.
- Steps execute sequentially; the first failure stops the batch: `stoppedAt` is its 0-based index, later steps do not run, and the tool result is an error starting with `"CODE: message"`.
- Step result: `{action, ok: true, effect, verified?, target?, category?, authorizedBy?}` or `{action, ok: false, code, message?}`.
- `effect`: `place_changed` (another app or screen came to the foreground), `done` (screen changed), `small_change` (at most 3 nodes changed, e.g., filling a field), `no_effect` (nothing changed: likely missed; re-observe instead of blindly repeating).
- `observe: true` attaches the screen after the batch (diff against the previous one), saving a `device_observe` call.
- `category` marks irreversible steps (`send`, `delete`, `submit`…); `authorizedBy` explains why it ran: `policy` (user allowed this app), `owner` (user just confirmed on the phone), or `grant:<id>`.
