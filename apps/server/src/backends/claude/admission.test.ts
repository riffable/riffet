import { describe, expect, it } from 'vitest';
import { admit, type AdmissionRejection } from './admission.js';

const main = { kind: 'composer', keyboard: 'main_composer', foreground: 'ready', background: 'none', draftKind: 'empty', draft: false } as const;
const busy = { ...main, foreground: 'busy' } as const;
const unknown = { ...main, foreground: 'unknown' } as const;
const draft = { ...main, draftKind: 'foreignDraft', draft: true } as const;
const unreadableDraft = { ...main, draftKind: 'unknown' } as const;
const work = { ...main, background: 'present' } as const;
const unknownBackground = { ...main, background: 'unknown' } as const;
const dialog = { ...main, kind: 'shared', keyboard: 'dialog', foreground: 'unknown' } as const;
const footer = { ...main, keyboard: 'footer', foreground: 'unknown' } as const;
const paste = { op: 'send', stage: 'paste', surface: main, frame: true, routeBlocked: false } as const;
const observed = { op: 'send', stage: 'observed', surface: main, process: 'alive' } as const;
const reconfigure = { op: 'reconfigure', surface: main, process: 'alive' } as const;
const stop = { op: 'interrupt_key', surface: main, allowMainDialog: true } as const;
const release = { op: 'release_input', stage: 'screen', surface: main } as const;

type Case = [string, Parameters<typeof admit>[0], AdmissionRejection['reason']?, AdmissionRejection['kind']?];

describe('Claude admission', () => {
  it.each<Case>([
    ['send to the main composer', paste],
    ['send with a background shell', { ...paste, surface: work }],
    ['send with unreadable background', { ...paste, surface: unknownBackground }],
    ['hold a conflicting write', { op: 'send', stage: 'write', writeInProgress: true }, 'write_in_progress', 'busy'],
    ['hold send during a native turn', { op: 'send', stage: 'turn', nativeTurnOpen: true }, 'foreground_busy', 'busy'],
    ['prioritize an interaction over the native turn', { op: 'send', stage: 'turn', nativeTurnOpen: true, attention: true }, 'interaction'],
    ['hold a blocking terminal route', { op: 'send', stage: 'route', routeBlocked: true }, 'interaction'],
    ['hold send while the foreground is busy', { ...paste, surface: busy }, 'foreground_busy', 'busy'],
    ['send into an empty composer under output the profile does not recognize', { ...paste, surface: unknown }],
    ['send over a suggestion under output the profile does not recognize', { ...paste, surface: { ...unknown, draftKind: 'placeholder' } }],
    ['hold send when an unrecognized foreground comes with an unreadable draft', { ...paste, surface: { ...unknown, draftKind: 'unknown' } }, 'surface_unknown'],
    ['hold send when the keyboard is on the footer', { ...paste, surface: footer }, 'surface_unknown'],
    ['hold send when the pane could not be captured', { ...paste, frame: false }, 'surface_unknown', 'busy'],
    ['hold send with a draft, even if the surface is also busy', { ...paste, surface: { ...draft, foreground: 'busy' } }, 'composer_draft'],
    ['hold send with unclear input', { ...paste, surface: unreadableDraft }, 'surface_unknown'],
    ['report an observed dialog as unreadable for dispatch', { ...observed, surface: dialog }, 'surface_unknown'],
    ['report observed busy before the draft for dispatch', { ...observed, surface: { ...draft, foreground: 'busy' } }, 'foreground_busy', 'busy'],
    ['permit Enter after matching a visible paste with ambiguous foreground', { op: 'enter', surface: { ...draft, foreground: 'unknown' }, nativeTurnOpen: false }],
    ['hold Enter during a native turn', { op: 'enter', surface: draft, nativeTurnOpen: true }, 'foreground_busy', 'busy'],
    ['hold Enter with an empty composer', { op: 'enter', surface: main, nativeTurnOpen: false }, 'surface_unknown'],
    ['apply config at an idle composer', reconfigure],
    ['hold config when the binding or revision changed', { ...reconfigure, bindingChanged: true }, 'binding_changed', 'busy'],
    ['hold config for a pending interaction', { ...reconfigure, interactionPending: true }, 'interaction'],
    ['hold config for screen attention', { ...reconfigure, screenAttention: true }, 'interaction'],
    ['hold config when the keyboard is on a dialog', { ...reconfigure, surface: dialog }, 'interaction'],
    ['hold config for another writer', { ...reconfigure, writeInProgress: true }, 'write_in_progress', 'busy'],
    ['hold config during a native turn even when ending background work', { ...reconfigure, nativeTurnOpen: true, endingBackground: true }, 'foreground_busy', 'busy'],
    ['hold config while starting', { ...reconfigure, process: 'starting' }, 'starting', 'busy'],
    ['hold config for a busy screen', { ...reconfigure, surface: busy }, 'foreground_busy', 'busy'],
    ['hold config for an unknown screen', { ...reconfigure, surface: unknown }, 'surface_unknown'],
    ['hold config for a draft', { ...reconfigure, surface: draft }, 'composer_draft'],
    ['hold config for a visible background shell', { ...reconfigure, surface: work }, 'live_background_work', 'busy'],
    ['hold config for background work in the ledger', { ...reconfigure, backgroundCount: 1 }, 'live_background_work', 'busy'],
    ['hold config for an unreadable background', { ...reconfigure, surface: unknownBackground }, 'background_unknown'],
    ['apply config when explicitly ending background work', { ...reconfigure, surface: work, backgroundCount: 1, endingBackground: true }],
    ['report live background work under unrecognized output', { ...reconfigure, surface: { ...unknown, background: 'present' } }, 'live_background_work', 'busy'],
    ['apply config with an empty composer when explicitly ending background work under unrecognized output',
      { ...reconfigure, surface: { ...unknown, background: 'present' }, endingBackground: true }],
    ['apply config with an unreadable background in explicit ending mode', { ...reconfigure, surface: unknownBackground, endingBackground: true }],
    ['permit Esc for a busy main composer', { ...stop, surface: busy }],
    ['permit Esc for an endorsed dialog', { ...stop, surface: dialog }],
    ['hold Ctrl+C at a dialog', { ...stop, surface: dialog, allowMainDialog: false }, 'surface_unknown'],
    ['hold the stop key when the keyboard is on the footer', { ...stop, surface: footer }, 'surface_unknown'],
    ['hold the stop key without a capture', { ...stop, surface: undefined }, 'surface_unknown'],
    ['accept idle stop confirmation with a draft still present', { op: 'interrupt_idle', stage: 'screen', surface: draft }],
    ['hold idle confirmation without evidence the turn has ended', { op: 'interrupt_idle', stage: 'screen', surface: unknown }, 'surface_unknown'],
    ['accept an empty composer when the stop hook proved the turn ended', { op: 'interrupt_idle', stage: 'screen', surface: unknown, turnEnded: true }],
    ['hold idle stop confirmation during screen attention', { op: 'interrupt_idle', stage: 'preflight', interactionPending: false, screenAttention: true }, 'interaction'],
    ['release unconfirmed input when the composer is empty', release],
    ['release unconfirmed input when there is only a placeholder', { ...release, surface: { ...main, draftKind: 'placeholder' } }],
    ['hold release while there is visible background work', { ...release, surface: work }, 'live_background_work', 'busy'],
    ['hold release when the draft is unreadable', { ...release, surface: unreadableDraft }, 'surface_unknown'],
    ['permit checking the ownership of a visible draft before clearing', { op: 'clear_input', surface: draft }],
    ['permit checking an owned draft under unrecognized output', { op: 'clear_input', surface: { ...draft, foreground: 'unknown' } }],
    ['hold clearing at an unreadable draft', { op: 'clear_input', surface: unreadableDraft }, 'surface_unknown'],
  ])('%s', (_name, facts, reason, kind = 'interaction') => {
    expect(admit(facts)).toEqual(reason ? { allow: false, reason, kind } : { allow: true });
  });

  it('defers passive dispatch when the footer has the keyboard', () => {
    expect(admit({ ...observed, surface: footer })).toEqual({ allow: true, defer: true });
  });

  it('defers passive send only on idle unwindable overlays and blocks during active turns or on non-send operations', () => {
    const unwindable = { ...main, keyboard: 'dialog' as const, foreground: 'unknown' as const, draftKind: 'unknown' as const, unwindable: true };
    const hardGate = { ...main, keyboard: 'dialog' as const, foreground: 'unknown' as const, draftKind: 'unknown' as const, unwindable: false };

    expect(admit({ ...observed, nativeTurnOpen: false, surface: unwindable })).toEqual({ allow: true, defer: true });
    // During an active turn, overlays are NEVER passively deferred for unwind.
    expect(admit({ ...observed, nativeTurnOpen: true, surface: unwindable })).toMatchObject({ allow: false, kind: 'interaction', reason: 'surface_unknown' });
    expect(admit({ ...observed, nativeTurnOpen: false, surface: hardGate })).toMatchObject({ allow: false, kind: 'interaction', reason: 'surface_unknown' });

    // Non-send operations never auto-unwind overlays.
    expect(admit({ op: 'send', stage: 'paste', frame: true, surface: { ...unwindable, kind: 'dismissible' }, routeBlocked: false })).toMatchObject({ allow: false });
    expect(admit({ op: 'enter', surface: unwindable, nativeTurnOpen: false })).toMatchObject({ allow: false });
    expect(admit({ op: 'reconfigure', surface: unwindable, process: 'alive', nativeTurnOpen: false })).toMatchObject({ allow: false, kind: 'interaction' });
    expect(admit({ op: 'release_input', stage: 'screen', surface: unwindable })).toMatchObject({ allow: false });
    expect(admit({ op: 'clear_input', surface: unwindable })).toMatchObject({ allow: false });
  });
});
