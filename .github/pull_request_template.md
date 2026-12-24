## Summary

For a workbench feature, note the owner question it answers, the existing or new assistant capability, and which conversations may use it.

If the change adds a second writer to existing state, a second layout or presentation mode, cross-server target selection, a new persisted or async lifecycle, a new assumption about a CLI, hook or SQLite schema, a second sibling implementation, a retry/polling/timer/regex fallback window, or a transitional dual-write/bridge layer, answer in four lines ([AIF §5.1.1–§5.1.2](../docs/guide/aif.md)): the `file#symbol` it reuses; who owns the new state and when it is released; the existing scenario or replay that verifies it; whether an upstream deterministic signal or shared sibling layer can replace downstream fallbacks, timers, or special cases, and which old path was removed (or its exit condition).

## Checks

- [ ] `pnpm typecheck` and `pnpm test` pass
- [ ] Generated files updated when affected (`pnpm gen:*`)
- [ ] Multi-server: classified per `docs/guide/multi-server.md`; new routes declare link handling (delete if no server or client behavior changed)

## Interface changes

Delete this section if the change has no visible interface.

- [ ] Read `docs/design/DECISIONS.md` and the matching chapter of `docs/design/system/`
- [ ] Built from existing components and patterns; a new one is specified in `docs/design/system/` and shown on the design page
- [ ] `pnpm check:design` and `pnpm check:motion` pass; new strings extracted and translated
- [ ] Compared against the design page: states, light and dark, narrow width
Attach a full-screen screenshot and describe what you checked. For changes to lists, labels, or actions, include a case that could expose a mistake in the design, such as similar items from different sources. Note any unverified states.
