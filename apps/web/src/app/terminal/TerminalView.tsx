import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconArrowDown, IconArrowLeft, IconArrowRight, IconArrowUp, IconCornerDownLeft, IconLock } from '@/components/icons';
import { Terminal, type IDisposable } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { isAgentTerminalKind, TERMINAL_ACK_CHARS, TERMINAL_BUDGET, TERMINAL_KEPT_ROWS, type TerminalClientMessage as ClientMessage, type TerminalInfo, type TerminalServerMessage } from '@contracts';
import { Spinner } from '@/components/ui/controls';
import { api, HttpError, openWebSocket, terminalSocketUrl } from '@/lib/api';
import { boundedCache } from '@/lib/bounded-cache';
import { sameRecord } from '@/lib/reconcile';
import { confirmDialog } from '@/lib/dialogs';
import { handleTerminalDeviceAuth, handleTerminalUrlHandoff } from './terminal-external-intents';
import { isTerminalThemeDark, pageTerminalAppearance, resolveTerminalContrastRatio, resolveTerminalFontFamily, terminalTheme } from '@/lib/terminal-theme';
import { customThemeAnsi } from '@/lib/theme-library';
import { useTheme } from '@/lib/theme';
import { defaultDisplaySettings, getDisplaySettings, MAX_TERMINAL_FONT_SIZE, MIN_TERMINAL_FONT_SIZE, setDisplaySettings, useDisplaySettings, type TerminalMobileKeyId } from '@/lib/display-settings';
import { MOBILE_LAYOUT_QUERY } from '@/lib/use-media-query';
import { cn, downloadJson, errorMessage, formatBytes, reconnectDelay } from '@/lib/utils';
import { textOf } from '@/lib/errors';
import { useStores } from '../state/stores';
import { clipboardFiles, readUploadData, uploadName } from '../session/image-upload';
import { attachmentMimeType, planIntake } from '../session/composerAttachmentIntake';
import { canUseWebgl, disposeWebgl, trackTerminalPaint } from './terminal-renderer';
import { attachSmoothScroll } from './smooth-scroll';
import { trackCommandDecorations } from './command-decorations';
import { trackCommandOutput, type ReadCommandOutput } from './command-output';
import { readTerminalGrid } from './grid-diagnostics';
import { registerFilePathLinks } from './links';
import { TerminalChrome, type TerminalConnectionState, type TerminalLeaseMessage } from './TerminalChrome';
import { computeSelectionAnchor, TerminalSelectionBar, type SelectionAnchor } from './TerminalSelectionBar';
import { TerminalSearchBar, useTerminalSearch } from './TerminalSearchBar';
import { decodeServerBinaryFrame, encodeInputFrame, encodePingFrame, encodePongFrame } from './wire';
import { ASSEMBLY_MS, useLingering } from '../session/sessionLayout';
import { matches } from '../shortcuts';

async function handleClipboard(message: Extract<TerminalServerMessage, { type: 'clipboard' }>, isActive: () => boolean) {
  const policy = getDisplaySettings().terminalOsc52Policy;
  if (policy === 'deny' || !navigator.clipboard?.writeText) return;
  if (policy === 'ask') {
    if (!isActive()) return;
    const preview = message.text.slice(0, 120) + (message.text.length > 120 || message.truncated ? '…' : '');
    const allowed = await confirmDialog({
      title: i18n._(msg`允许终端写入剪贴板？`),
      description: formatBytes(message.byteLen),
      detail: preview,
      confirmLabel: i18n._(msg`写入剪贴板`),
      ifIdle: true,
    });
    if (!allowed || !isActive() || getDisplaySettings().terminalOsc52Policy === 'deny') return;
  }
  await navigator.clipboard.writeText(message.text).catch(() => undefined);
}

let audioContext: AudioContext | null = null;
function playTerminalBell(): void {
  try {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    audioContext ??= new Ctor();
    if (audioContext.state === 'suspended') void audioContext.resume();
    const osc = audioContext.createOscillator();
    const gain = audioContext.createGain();
    osc.type = 'sine';
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.06, audioContext.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioContext.currentTime + 0.09);
    osc.connect(gain);
    gain.connect(audioContext.destination);
    osc.start();
    osc.stop(audioContext.currentTime + 0.09);
  } catch { /* Audio blocked or unsupported */ }
}

const createClientId = () => `web-${crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
/** Above the server's 2M allowance, so a client whose parser lags is reseeded by the server first. */
const MAX_PENDING_TERMINAL_CHARS = TERMINAL_BUDGET.webPendingWriteChars;
const KEY_REPEAT_DELAY_MS = 400;
const KEY_REPEAT_MS = 80;
/** Longer than this in the background and a phone has usually dropped the socket underneath us. */
const SOCKET_AWAY_MS = 20_000;

/** How many conversations' last requested colours are remembered. */
const REQUESTED_APPEARANCE_LIMIT = 6;

/**
 * xterm.js emits DECSET ?1004 focus-in (`ESC[I`) and focus-out (`ESC[O`) reports through `onData`
 * without `onUserInput`. Under protocol 5 the host answers terminal queries itself, so non-user
 * `onData` drops parser replies (DA, DSR/CPR, DECRQM, OSC colour replies, etc.) and forwards only
 * these focus reports while this client holds control.
 */
export function isTerminalFocusReport(data: string): boolean {
  return data === '\x1b[I' || data === '\x1b[O';
}

/** The colours this page last asked each conversation's pane for. */
const requestedAppearances = boundedCache<string, { key: string } | null>({ limit: REQUESTED_APPEARANCE_LIMIT });

interface Props {
  terminal: TerminalInfo;
  active: boolean;
  /** Whether this terminal surface is currently shown; hidden keep-alive instances release WebGL. */
  visible?: boolean;
  onChanged: (terminal: TerminalInfo) => void;
  onClose?: (terminal: TerminalInfo) => void;
  onError: (message: string) => void;
  toolbar?: boolean;
  toolbarSlot?: HTMLElement | null;
  showTitle?: boolean;
  /** Leave the touch keyboard closed until the user interacts with the terminal surface. */
  autoFocus?: boolean;
  /** Leave room at the bottom center for floating view-switcher dots. */
  floatingDots?: boolean;
  className?: string;
  /** Extra toolbar buttons, rendered before the built-in ones. */
  actions?: ReactNode;
  /** Rendered at the toolbar's start, before the connection state. */
  leading?: ReactNode;
  onQuoteToChat?: (text: string) => void;
  commandOutputRef?: Ref<ReadCommandOutput>;
}

export function TerminalView({ terminal, active, visible = true, onChanged, onClose, onError, toolbar = true, toolbarSlot, showTitle = true, autoFocus = true, floatingDots = false, className, actions, leading, onQuoteToChat, commandOutputRef }: Props) {
  const { t } = useLingui();
  // Key names are UI labels for the on-screen keyboard; the key data stays exactly as xterm expects.
  const space = t`空格`;
  const up = t`上`;
  const down = t`下`;
  const left = t`左`;
  const right = t`右`;
  const enter = t`回车`;
  const mobileKeyCatalog: Record<TerminalMobileKeyId, { label: ReactNode; name: string; data: string; repeat?: boolean }> = {
    esc: { label: 'Esc', name: 'Esc', data: '\x1b' },
    tab: { label: 'Tab', name: 'Tab', data: '\t' },
    shiftTab: { label: '⇧Tab', name: 'Shift+Tab', data: '\x1b[Z' },
    ctrlC: { label: '^C', name: 'Ctrl+C', data: '\x03' },
    ctrlD: { label: '^D', name: 'Ctrl+D', data: '\x04' },
    ctrlL: { label: '^L', name: 'Ctrl+L', data: '\x0c' },
    ctrlR: { label: '^R', name: 'Ctrl+R', data: '\x12' },
    space: { label: space, name: space, data: ' ' },
    up: { label: <IconArrowUp className="size-3.5" />, name: up, data: '\x1b[A', repeat: true },
    down: { label: <IconArrowDown className="size-3.5" />, name: down, data: '\x1b[B', repeat: true },
    left: { label: <IconArrowLeft className="size-3.5" />, name: left, data: '\x1b[D', repeat: true },
    right: { label: <IconArrowRight className="size-3.5" />, name: right, data: '\x1b[C', repeat: true },
    slash: { label: '/', name: '/', data: '/' },
    pipe: { label: '|', name: '|', data: '|' },
    tilde: { label: '~', name: '~', data: '~' },
    dash: { label: '-', name: '-', data: '-' },
    enter: { label: <IconCornerDownLeft className="size-3.5" />, name: enter, data: '\r' },
  };
  const surfaceRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const agentTerminalRef = useRef(isAgentTerminalKind(terminal.kind));
  agentTerminalRef.current = isAgentTerminalKind(terminal.kind);
  /** True once the current socket receives a protocol 4+ binary frame; older linked servers stay on JSON. */
  const binaryProtocolRef = useRef(false);
  const pendingWriteCharsRef = useRef(0);
  const clientId = useMemo(createClientId, [terminal.id]);
  const {
    terminalFontFamily, terminalCjkFontFamily, terminalLigatures,
    terminalColorScheme, terminalCustomScheme,
    terminalMinimumContrastRatio, terminalDrawBoldInBrightColors,
    terminalFontSize, terminalPaddingHorizontal, terminalPaddingVertical,
    terminalCursorStyle, terminalCursorBlink, terminalLineHeight,
    terminalLetterSpacing, terminalFontWeight, terminalFontWeightBold,
    terminalCopyOnSelect, terminalRightClick,
    terminalScrollOnInput, terminalScrollOnOutput, terminalScrollSensitivity,
    terminalRenderer, terminalMacOptionIsMeta, terminalBell, terminalMobileKeys,
  } = useDisplaySettings();
  const { themeId, resolved, revision, pluginAnsi } = useTheme();
  const terminalDark = resolved === 'dark';
  const effectiveDark = isTerminalThemeDark(terminalColorScheme, terminalCustomScheme, terminalDark);
  const effectiveMinimumContrast = resolveTerminalContrastRatio(terminalMinimumContrastRatio, effectiveDark);
  const mobileKeys = terminalMobileKeys.map((id) => ({ id, ...mobileKeyCatalog[id] }));
  const resolvedFontFamily = resolveTerminalFontFamily(terminalFontFamily, terminalCjkFontFamily);
  /**
   * The options the terminal was built with. Read through refs so a later change does not re-run the
   * construction effect — that would dispose the socket and the pane's scrollback.
   */
  const terminalOptionsRef = useRef({
    fontFamily: resolvedFontFamily,
    fontSize: terminalFontSize,
    cursorStyle: terminalCursorStyle,
    cursorBlink: terminalCursorBlink,
    lineHeight: terminalLineHeight,
    letterSpacing: terminalLetterSpacing,
    fontWeight: terminalFontWeight,
    fontWeightBold: terminalFontWeightBold,
    minimumContrastRatio: effectiveMinimumContrast,
    drawBoldInBrightColors: terminalDrawBoldInBrightColors,
    macOptionIsMeta: terminalMacOptionIsMeta,
    copyOnSelect: terminalCopyOnSelect,
    rightClick: terminalRightClick,
    scrollOnInput: terminalScrollOnInput,
    scrollOnOutput: terminalScrollOnOutput,
    scrollSensitivity: terminalScrollSensitivity,
    bell: terminalBell,
  });
  terminalOptionsRef.current = {
    fontFamily: resolvedFontFamily,
    fontSize: terminalFontSize,
    cursorStyle: terminalCursorStyle,
    cursorBlink: terminalCursorBlink,
    lineHeight: terminalLineHeight,
    letterSpacing: terminalLetterSpacing,
    fontWeight: terminalFontWeight,
    fontWeightBold: terminalFontWeightBold,
    minimumContrastRatio: effectiveMinimumContrast,
    drawBoldInBrightColors: terminalDrawBoldInBrightColors,
    macOptionIsMeta: terminalMacOptionIsMeta,
    copyOnSelect: terminalCopyOnSelect,
    rightClick: terminalRightClick,
    scrollOnInput: terminalScrollOnInput,
    scrollOnOutput: terminalScrollOnOutput,
    scrollSensitivity: terminalScrollSensitivity,
    bell: terminalBell,
  };
  const [bellFlash, setBellFlash] = useState(false);
  const bellTimerRef = useRef<number | undefined>(undefined);
  const stores = useStores();
  const [selectionAnchor, setSelectionAnchor] = useState<SelectionAnchor | null>(null);
  const terminalMetaRef = useRef(terminal);
  terminalMetaRef.current = terminal;
  const commandOutput = useRef<ReturnType<typeof trackCommandOutput> | null>(null);
  const commandDecorationsRef = useRef<ReturnType<typeof trackCommandDecorations> | null>(null);
  useImperativeHandle(commandOutputRef, () => async (block) => {
    if (terminalMetaRef.current.passwordInput) return undefined;
    const output = await commandOutput.current?.read(block);
    return terminalMetaRef.current.passwordInput ? undefined : output;
  }, [terminal.id]);
  const clearPromptMarkers = useCallback(() => {
    commandDecorationsRef.current?.reset();
  }, []);
  const [lastExitCode, setLastExitCode] = useState<number | null>(() => terminal.lastExitCode ?? null);
  const prevTerminalIdRef = useRef(terminal.id);
  useEffect(() => {
    if (prevTerminalIdRef.current !== terminal.id) {
      prevTerminalIdRef.current = terminal.id;
      setLastExitCode(terminal.lastExitCode ?? null);
      return;
    }
    if (terminal.lastExitCode !== undefined) {
      setLastExitCode(terminal.lastExitCode);
    }
  }, [terminal.id, terminal.lastExitCode]);
  // Only this socket knows which epoch it claimed. List updates can arrive out of order.
  const epochRef = useRef(terminal.epoch);
  const terminalStateRef = useRef(terminal.state);
  terminalStateRef.current = terminal.state;
  const controlRef = useRef(false);
  const lastResizeRef = useRef<{ cols: number; rows: number } | undefined>(undefined);
  const fitCallbackRef = useRef<() => void>(() => undefined);
  const resizeRetryRef = useRef<number | undefined>(undefined);
  const onChangedRef = useRef(onChanged);
  const onErrorRef = useRef(onError);
  const retryRef = useRef<number | undefined>(undefined);
  const retryCount = useRef(0);
  const remoteSizeRef = useRef({ cols: terminal.cols, rows: terminal.rows });
  const [uploading, setUploading] = useState(false);
  const intakeRef = useRef(false);
  const viewGenerationRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const [showBackToLive, setShowBackToLive] = useState(false);
  const [scrolledFromTop, setScrolledFromTop] = useState(false);
  const [verticalSlackShift, setVerticalSlackShift] = useState(0);
  const verticalPaddingRef = useRef(terminalPaddingVertical);
  verticalPaddingRef.current = terminalPaddingVertical;
  /** Typed input and pastes waiting for control, in the order they were made. */
  const pendingInputRef = useRef<Array<{ paste: boolean; data: string }>>([]);
  const claimingRef = useRef(false);
  /** The claim on the wire was asked for by the user (typing, pasting, 获取控制权), not by connecting. */
  const userClaimRef = useRef(false);
  const inputRevisionRef = useRef(0);
  const leaseWaiterRef = useRef<{ resolve: (epoch: number) => void; reject: (error: Error) => void; timer: number } | undefined>(undefined);
  const repeatTimers = useRef<{ delay?: number; interval?: number }>({});
  const [connection, setConnection] = useState<TerminalConnectionState>('connecting');
  const [leaseMessage, setLeaseMessage] = useState<TerminalLeaseMessage>('checking');
  const [hasControl, setHasControl] = useState(false);
  const [painted, setPainted] = useState(false);
  const loading = useLingering(!painted && terminal.state !== 'exited' && connection !== 'closed' && connection !== 'reconnecting', ASSEMBLY_MS);
  // Compare requests against the pane's own stream: the list copy can lag behind a colour change.
  const [streamAppearance, setStreamAppearance] = useState<{ value: TerminalInfo['appearance'] }>();
  const [agentPaneTitle, setAgentPaneTitle] = useState<{ id: string; title?: string }>();
  const appearance = streamAppearance ? streamAppearance.value : terminal.appearance;
  // Paint with this page's current theme (or independent terminal scheme) immediately.
  const palette = useMemo(
    () => terminalTheme(
      themeId,
      terminalDark,
      pluginAnsi ? pluginAnsi[terminalDark ? 'dark' : 'light'] : customThemeAnsi(themeId, terminalDark),
      terminalColorScheme,
      terminalCustomScheme,
    ),
    [themeId, terminalDark, revision, pluginAnsi, terminalColorScheme, terminalCustomScheme],
  );
  const paletteRef = useRef(palette);
  paletteRef.current = palette;
  const { open: searchOpen, setOpen: setSearchOpen, close: closeSearch, attach: attachSearch, bar: searchBar } = useTerminalSearch(palette, termRef);

  // Sync the actually rendered terminal palette (including any independent terminal scheme) back to
  // `riffet-mux` so OSC 10/11 replies and COLORFGBG stay polarity-matched for CLI SGR/dim detection.
  useEffect(() => {
    if (!active || terminal.state === 'exited') return;
    const wanted = pageTerminalAppearance();
    const target = terminal.sessionId ?? terminal.id;
    const key = `${wanted.foreground};${wanted.background}`;
    const known = requestedAppearances.get(target)?.key === key;
    if (known) return;
    const request = { key };
    requestedAppearances.set(target, request);
    if (appearance?.foreground === wanted.foreground && appearance.background === wanted.background) return;
    void api.setTerminalAppearance(terminal.id, wanted).then((info) => onChangedRef.current(info)).catch(() => {
      if (requestedAppearances.get(target) === request) requestedAppearances.set(target, null);
    });
  }, [active, connection, terminal.id, terminal.state, appearance?.foreground, appearance?.background, themeId, resolved, revision, terminalColorScheme, terminalCustomScheme]);

  useEffect(() => { onChangedRef.current = onChanged; onErrorRef.current = onError; }, [onChanged, onError]);
  // Updating xterm's theme repaints in place, preserving the socket and scrollback.
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = palette;
    commandDecorationsRef.current?.refreshTheme();
  }, [palette]);

  const send = useCallback((message: ClientMessage) => {
    const socket = socketRef.current;
    if (socket?.readyState !== WebSocket.OPEN) return;
    if (message.type === 'input' && binaryProtocolRef.current) {
      socket.send(encodeInputFrame(message.clientId, message.epoch, message.data));
      return;
    }
    socket.send(JSON.stringify(message));
  }, []);

  /** Typing, a key tap or a paste from a device without control takes the terminal over, then delivers it. */
  const deliver = useCallback((data: string, paste: boolean) => {
    inputRevisionRef.current += 1;
    if (terminalOptionsRef.current.scrollOnInput) termRef.current?.scrollToBottom();
    if (controlRef.current) { send({ type: paste ? 'paste' : 'input', clientId, epoch: epochRef.current, data }); return; }
    const pending = pendingInputRef.current;
    const last = pending[pending.length - 1];
    if (last && !last.paste && !paste) last.data += data;
    else pending.push({ paste, data });
    if (claimingRef.current) return;
    claimingRef.current = true;
    userClaimRef.current = true;
    send({ type: 'claim', clientId, takeover: true });
  }, [clientId, send]);
  const sendInput = useCallback((data: string) => deliver(data, false), [deliver]);
  const deliverRef = useRef(deliver);
  deliverRef.current = deliver;
  const sendInputRef = useRef(sendInput);
  sendInputRef.current = sendInput;

  const pasteAttachmentsRef = useRef<(files: File[], text: string) => Promise<void>>(async () => undefined);
  pasteAttachmentsRef.current = async (files, text) => {
    if (intakeRef.current) { onErrorRef.current(t`附件正在上传`); return; }
    const plan = planIntake(files, 0, new Set(), true);
    if (plan.kind === 'rejected') { onErrorRef.current(plan.reason); return; }
    if (plan.kind === 'empty') return;
    const generation = viewGenerationRef.current;
    const inputRevision = inputRevisionRef.current;
    const socket = socketRef.current;
    const current = () => generation === viewGenerationRef.current && inputRevision === inputRevisionRef.current && activeRef.current && socket === socketRef.current && socket?.readyState === WebSocket.OPEN;
    if (!current()) { onErrorRef.current(t`终端正在重连，请稍后再试。`); return; }
    intakeRef.current = true;
    setUploading(true);
    let pasteSent = false;
    try {
      // Claim at the user's gesture, before uploading. An expired lease is never reacquired later.
      let epoch = epochRef.current;
      if (!controlRef.current) {
        epoch = await new Promise<number>((resolve, reject) => {
          const timer = window.setTimeout(() => {
            leaseWaiterRef.current = undefined;
            reject(new Error(t`终端正在重连，请稍后再试。`));
          }, 10_000);
          leaseWaiterRef.current = { resolve, reject, timer };
          userClaimRef.current = true;
          send({ type: 'claim', clientId, takeover: true });
        });
        if (!current()) throw new Error(t`终端控制权或输入位置已变更，请重新粘贴。`);
      }
      const attachmentIds: string[] = [];
      for (const entry of plan.entries) {
        if (!current() || epochRef.current > epoch) throw new Error(t`终端控制权或输入位置已变更，请重新粘贴。`);
        const original = files[entry.index]!;
        const mimeType = attachmentMimeType(original);
        const file = mimeType === original.type ? original : new File([original], original.name, { type: mimeType, lastModified: original.lastModified });
        const data = await readUploadData(file);
        const attachment = await api.upload(terminal.projectId, { name: uploadName(file, data.mimeType), ...data });
        attachmentIds.push(attachment.id);
      }
      if (!current() || epochRef.current > epoch) throw new Error(t`终端控制权或输入位置已变更，请重新粘贴。`);
      pasteSent = true;
      const result = await api.pasteTerminalAttachments(terminal.id, { clientId, epoch, requestId: crypto.randomUUID(), attachmentIds, ...(text ? { text } : {}) });
      if (result.status === 'unknown' && current()) onErrorRef.current(t`粘贴结果待确认，请检查终端。`);
    } catch (error) {
      if (generation === viewGenerationRef.current) onErrorRef.current(pasteSent && !(error instanceof HttpError) ? t`粘贴结果待确认，请检查终端。` : errorMessage(error, t`无法粘贴附件`));
    } finally {
      if (generation === viewGenerationRef.current) { intakeRef.current = false; setUploading(false); }
    }
  };

  // Leaving the target invalidates an upload even if the user returns before it finishes.
  useEffect(() => { if (!active) inputRevisionRef.current += 1; }, [active]);
  useEffect(() => { if (!visible) setSelectionAnchor(null); }, [visible]);

  useLayoutEffect(() => {
    intakeRef.current = false;
    setUploading(false);
  }, [terminal.id]);

  const fit = useCallback(() => {
    const term = termRef.current;
    const fitAddon = fitRef.current;
    if (!term || !fitAddon || !active || !visible || document.visibilityState === 'hidden' || !hostRef.current?.clientWidth) return;
    try {
      if (controlRef.current) fitAddon.fit();
      else {
        const remote = remoteSizeRef.current;
        if (term.cols !== remote.cols || term.rows !== remote.rows) term.resize(remote.cols, remote.rows);
      }
      // FitAddon floors to whole rows; split the leftover vertical slack between top and bottom
      // while keeping (paddingTop + paddingBottom) constant so host height and row count stay put.
      const hostHeight = hostRef.current.clientHeight;
      const core = term as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { height?: number } } } } } };
      const cellHeight = core._core?._renderService?.dimensions?.css?.cell?.height ?? 0;
      const nextShift = controlRef.current && cellHeight > 0 && hostHeight > 0
        ? Math.min(verticalPaddingRef.current, Math.floor(Math.max(0, hostHeight - term.rows * cellHeight) / 2))
        : 0;
      setVerticalSlackShift((prev) => (prev === nextShift ? prev : nextShift));
      if (term.hasSelection()) {
        const nextAnchor = computeSelectionAnchor(term, surfaceRef.current);
        setSelectionAnchor((prev) => (prev?.top === nextAnchor?.top && prev?.left === nextAnchor?.left ? prev : nextAnchor));
      }
      const { cols, rows } = term;
      const lastSize = lastResizeRef.current;
      if (cols > 0 && rows > 0 && controlRef.current && (!lastSize || lastSize.cols !== cols || lastSize.rows !== rows)) {
        // A pane being dragged would resize the PTY every frame, and a full-screen CLI redraws each
        // time: the size it settles at goes out once the drag has ended.
        if (document.documentElement.dataset.resizing) {
          window.clearTimeout(resizeRetryRef.current);
          resizeRetryRef.current = window.setTimeout(() => fitCallbackRef.current(), 150);
          return;
        }
        lastResizeRef.current = { cols, rows };
        send({ type: 'resize', clientId, epoch: epochRef.current, cols, rows });
      }
    } catch (error) {
      onErrorRef.current(errorMessage(error, t`无法调整终端尺寸`));
    }
  }, [active, visible, clientId, send]);
  fitCallbackRef.current = fit;
  useEffect(() => () => window.clearTimeout(resizeRetryRef.current), []);
  useEffect(() => {
    if (!hostRef.current || termRef.current) return;
    const initial = terminalOptionsRef.current;
    const term = new Terminal({
      cursorStyle: initial.cursorStyle,
      cursorInactiveStyle: 'outline',
      cursorBlink: initial.cursorBlink,
      customGlyphs: true,
      rescaleOverlappingGlyphs: true,
      drawBoldTextInBrightColors: initial.drawBoldInBrightColors,
      overviewRuler: { width: 6 },
      macOptionIsMeta: initial.macOptionIsMeta,
      scrollOnUserInput: initial.scrollOnInput,
      cols: remoteSizeRef.current.cols,
      rows: remoteSizeRef.current.rows,
      minimumContrastRatio: initial.minimumContrastRatio,
      fontFamily: initial.fontFamily,
      fontSize: initial.fontSize,
      lineHeight: initial.lineHeight,
      letterSpacing: initial.letterSpacing,
      fontWeight: initial.fontWeight,
      fontWeightBold: initial.fontWeightBold,
      // The server's snapshot carries the pane's history, so the emulator owns scrollback.
      scrollback: window.matchMedia(MOBILE_LAYOUT_QUERY).matches ? TERMINAL_KEPT_ROWS.phone : TERMINAL_KEPT_ROWS.web,
      convertEol: false,
      allowProposedApi: true,
      theme: paletteRef.current,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    const unicode11 = new Unicode11Addon();
    term.loadAddon(unicode11);
    term.unicode.activeVersion = '11';
    const detachSearch = attachSearch(term);
    const webLinks = new WebLinksAddon((_event, uri) => {
      window.open(uri, '_blank', 'noopener,noreferrer');
    });
    term.loadAddon(webLinks);
    const fileLinks = registerFilePathLinks(
      term,
      (path, line) => stores.ui.preview(path, line),
      () => {
        const meta = terminalMetaRef.current;
        const projectCwd = stores.lists.get().projects.find((item) => item.id === meta.projectId)?.cwd;
        return { projectCwd, terminalCwd: meta.cwd };
      },
    );
    const info = terminalMetaRef.current;
    const isShellLike = info.kind === 'shell' || info.kind === 'login';
    const decorations = trackCommandDecorations(term, () => paletteRef.current, isShellLike);
    commandDecorationsRef.current = decorations;
    const osc133Subscription = term.parser.registerOscHandler(133, (data) => {
      const code = data.charAt(0);
      if (code === 'A') {
        decorations.onPromptStart();
      } else if (code === 'C') {
        decorations.onCommandStart();
        commandOutput.current?.begin();
      } else if (code === 'D') {
        const parts = data.split(';');
        const parsed = parts[1] !== undefined ? Number.parseInt(parts[1], 10) : NaN;
        const exitCode = Number.isFinite(parsed) ? parsed : undefined;
        decorations.onCommandEnd(exitCode);
        commandOutput.current?.finish(exitCode);
        if (exitCode !== undefined) setLastExitCode(exitCode);
      }
      return true;
    });
    term.open(hostRef.current);
    commandOutput.current = isShellLike ? trackCommandOutput(term, info.id) : null;
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      // Let global terminal toggle and command palette bubble out to the workbench.
      if (matches(event, 'toggleTerminal') || matches(event, 'commandPalette')) return false;
      // Use Cmd+<key> on macOS and Ctrl+Shift+<key> on other platforms so plain Ctrl+F / Ctrl+- / Ctrl+Up/Down reach shells and TUIs.
      const isCmdPlain = event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
      const isCtrlShift = event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey;
      const isTerminalShortcut = isCmdPlain || isCtrlShift;
      // Open terminal search on Cmd+F (macOS) or Ctrl+Shift+F.
      if (event.code === 'KeyF' && isTerminalShortcut) {
        event.preventDefault();
        setSearchOpen(true);
        return false;
      }
      // Clear scrollback and screen on Cmd+K (macOS) or Ctrl+Shift+K.
      if (event.code === 'KeyK' && isTerminalShortcut) {
        event.preventDefault();
        clearPromptMarkers();
        commandOutput.current?.reset();
        term.clear();
        setShowBackToLive(false);
        setScrolledFromTop(false);
        return false;
      }
      // Jump between OSC 133 shell prompt boundaries on Cmd+Up/Down (macOS) or Ctrl+Shift+Up/Down.
      if ((event.code === 'ArrowUp' || event.code === 'ArrowDown') && isTerminalShortcut) {
        if (decorations.jumpPrompt(event.code === 'ArrowUp' ? -1 : 1)) {
          event.preventDefault();
          return false;
        }
      }
      // Zoom terminal font size with Cmd + =/-/0 (macOS) or Ctrl+Shift + =/-/0.
      // On macOS allow Shift with Equal so Cmd++ works on US keyboards.
      const isZoomMod = (event.metaKey && !event.ctrlKey && !event.altKey) || isCtrlShift;
      if (isZoomMod) {
        if (event.code === 'Equal' || event.code === 'NumpadAdd') {
          event.preventDefault();
          const next = Math.min(MAX_TERMINAL_FONT_SIZE, Math.round((terminalOptionsRef.current.fontSize + 1) * 2) / 2);
          setDisplaySettings({ terminalFontSize: next });
          return false;
        }
        if ((event.code === 'Minus' || event.code === 'NumpadSubtract') && (!event.metaKey || !event.shiftKey)) {
          event.preventDefault();
          const next = Math.max(MIN_TERMINAL_FONT_SIZE, Math.round((terminalOptionsRef.current.fontSize - 1) * 2) / 2);
          setDisplaySettings({ terminalFontSize: next });
          return false;
        }
        if ((event.code === 'Digit0' || event.code === 'Numpad0') && (!event.metaKey || !event.shiftKey)) {
          event.preventDefault();
          setDisplaySettings({ terminalFontSize: defaultDisplaySettings.terminalFontSize });
          return false;
        }
      }
      // Copy active selection on Ctrl+Shift+C (all platforms) or Cmd+C (macOS) without sending SIGINT.
      if (event.code === 'KeyC' && term.hasSelection() && ((event.metaKey && !event.ctrlKey && !event.altKey) || (event.ctrlKey && event.shiftKey && !event.altKey))) {
        const selected = term.getSelection();
        if (selected) void navigator.clipboard?.writeText(selected).catch(() => undefined);
        event.preventDefault();
        return false;
      }
      return true;
    });
    termRef.current = term;
    fitRef.current = fitAddon;
    let copyTimer: number | undefined;
    const syncSelection = () => {
      const next = term.hasSelection() ? computeSelectionAnchor(term, surfaceRef.current) : null;
      setSelectionAnchor((prev) => (prev?.top === next?.top && prev?.left === next?.left ? prev : next));
    };
    const selectionSubscription = term.onSelectionChange(() => {
      syncSelection();
      if (!terminalOptionsRef.current.copyOnSelect) return;
      window.clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => {
        const selected = term.getSelection();
        if (selected) void navigator.clipboard?.writeText(selected).catch(() => undefined);
      }, 120);
    });
    const bellSubscription = term.onBell(() => {
      const mode = terminalOptionsRef.current.bell;
      if (mode === 'sound') {
        playTerminalBell();
      } else if (mode === 'visual' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        setBellFlash(true);
        window.clearTimeout(bellTimerRef.current);
        bellTimerRef.current = window.setTimeout(() => setBellFlash(false), 180);
      }
    });
    const syncScroll = () => {
      const { viewportY, baseY } = term.buffer.active;
      setShowBackToLive(baseY - viewportY > 1);
      setScrolledFromTop(viewportY > 0);
      if (term.hasSelection()) syncSelection();
    };
    const scrollSubscription = term.onScroll(syncScroll);
    // xterm 6's public onData merges parser replies and ?1004 focus reports with user input. Its
    // pinned CoreService emits onUserInput synchronously immediately before user onData, including
    // delayed IME commits. Under protocol 5 the host answers terminal queries itself, so non-user
    // data forwards only focus reports while this client holds control.
    const inputSource = (term as unknown as { _core: { coreService: { onUserInput: (listener: () => void) => IDisposable } } })._core.coreService;
    let userInput = false;
    const sourceSubscription = inputSource.onUserInput(() => { userInput = true; });
    const inputSubscription = term.onData((data) => {
      const fromUser = userInput;
      userInput = false;
      if (fromUser) sendInputRef.current(data);
      else if (controlRef.current && isTerminalFocusReport(data) && !(agentTerminalRef.current && data === '\x1b[O')) {
        send({ type: 'input', clientId, epoch: epochRef.current, data });
      }
    });
    const onPaste = (event: ClipboardEvent) => {
      const files = clipboardFiles(event.clipboardData);
      const text = event.clipboardData?.getData('text/plain') ?? '';
      event.preventDefault();
      event.stopPropagation();
      if (files.length) void pasteAttachmentsRef.current(files, text);
      else if (text) deliverRef.current(text, true);
    };
    hostRef.current.addEventListener('paste', onPaste, true);
    const smoothScroll = attachSmoothScroll(term, hostRef.current, () => terminalOptionsRef.current.scrollSensitivity);
    const host = hostRef.current;
    const resizeObserver = new ResizeObserver(() => fitCallbackRef.current());
    resizeObserver.observe(host);
    return () => {
      window.clearTimeout(copyTimer);
      window.clearTimeout(bellTimerRef.current);
      detachSearch();
      fileLinks.dispose();
      osc133Subscription.dispose();
      selectionSubscription.dispose();
      commandOutput.current?.reset();
      commandOutput.current = null;
      bellSubscription.dispose();
      inputSubscription.dispose();
      sourceSubscription.dispose();
      scrollSubscription.dispose();
      host.removeEventListener('paste', onPaste, true);
      smoothScroll.dispose();
      resizeObserver.disconnect();
      const webgl = webglRef.current;
      webglRef.current = null;
      if (webgl) disposeWebgl(webgl);
      decorations.dispose();
      commandDecorationsRef.current = null;
      term.dispose();
      pendingWriteCharsRef.current = 0;
      termRef.current = null;
      fitRef.current = null;
    };
  }, [attachSearch, clientId, send, stores, setSearchOpen]);

  /**
   * Local display options are applied in place and re-measured. Rebuilding the terminal would drop
   * the socket, the claim and the scrollback just to change a font size, line height, or cursor.
   */
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = resolvedFontFamily;
    term.options.fontSize = terminalFontSize;
    term.options.lineHeight = terminalLineHeight;
    term.options.letterSpacing = terminalLetterSpacing;
    term.options.fontWeight = terminalFontWeight;
    term.options.fontWeightBold = terminalFontWeightBold;
    term.options.minimumContrastRatio = effectiveMinimumContrast;
    term.options.drawBoldTextInBrightColors = terminalDrawBoldInBrightColors;
    term.options.cursorStyle = terminalCursorStyle;
    term.options.cursorBlink = terminalCursorBlink;
    term.options.macOptionIsMeta = terminalMacOptionIsMeta;
    term.options.scrollOnUserInput = terminalScrollOnInput;
    try { webglRef.current?.clearTextureAtlas(); } catch { /* context lost */ }
    fitCallbackRef.current();
  }, [
    resolvedFontFamily, terminalFontSize, terminalLineHeight, terminalLetterSpacing,
    terminalFontWeight, terminalFontWeightBold, effectiveMinimumContrast, terminalDrawBoldInBrightColors,
    terminalCursorStyle, terminalCursorBlink, terminalMacOptionIsMeta, terminalScrollOnInput,
  ]);

  useEffect(() => {
    fitCallbackRef.current();
  }, [terminalPaddingHorizontal, terminalPaddingVertical]);

  useEffect(() => {
    const textarea = termRef.current?.textarea;
    if (!textarea) return;
    if (terminal.passwordInput) {
      textarea.setAttribute('autocomplete', 'new-password');
      textarea.setAttribute('autocorrect', 'off');
      textarea.setAttribute('autocapitalize', 'off');
      textarea.setAttribute('spellcheck', 'false');
      textarea.setAttribute('data-form-type', 'other');
    } else {
      textarea.setAttribute('autocomplete', 'off');
      textarea.setAttribute('autocorrect', 'off');
      textarea.setAttribute('autocapitalize', 'off');
      textarea.setAttribute('spellcheck', 'false');
      textarea.removeAttribute('data-form-type');
    }
  }, [terminal.passwordInput, clientId, send, stores]);

  /**
   * Attach WebGL once the terminal becomes visible and keep it alive across hidden keep-alive
   * dock tab switches (bounded by `TERMINAL_BUDGET.keepAliveLimit`). Disposing `WebglAddon` on
   * every tab switch forces xterm.js to fall back to `DomRenderer` and synchronously rebuild every
   * row into DOM spans (`_innerRefresh` -> `_renderRows`), stalling tab switches for >1 s.
   * WebGL is still released when the user chooses DOM rendering, when the browser tab itself is
   * backgrounded, or on terminal unmount (line 685).
   */
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    let rafId: number | undefined;
    const cancelRefresh = () => {
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      rafId = undefined;
    };
    const scheduleRefresh = () => {
      cancelRefresh();
      rafId = requestAnimationFrame(() => {
        rafId = undefined;
        if (termRef.current !== term || document.visibilityState === 'hidden') return;
        fitCallbackRef.current();
        term.refresh(0, term.rows - 1);
      });
    };
    const detach = () => {
      const webgl = webglRef.current;
      webglRef.current = null;
      if (webgl) disposeWebgl(webgl);
    };
    if (terminalRenderer === 'dom') {
      detach();
      if (visible) scheduleRefresh();
      return cancelRefresh;
    }
    const ensureWebgl = () => {
      if (webglRef.current) return;
      let webgl: WebglAddon | undefined;
      try {
        if (!canUseWebgl()) return;
        const addon = new WebglAddon();
        webgl = addon;
        addon.onContextLoss(() => {
          if (webglRef.current !== addon) return;
          detach();
          if (visible) scheduleRefresh();
        });
        term.loadAddon(addon);
        webglRef.current = addon;
      } catch {
        if (webgl) disposeWebgl(webgl);
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        cancelRefresh();
        detach();
        return;
      }
      if (visible) {
        ensureWebgl();
        scheduleRefresh();
      }
    };
    if (visible && document.visibilityState !== 'hidden') {
      ensureWebgl();
      scheduleRefresh();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      cancelRefresh();
    };
  }, [visible, terminalRenderer, clientId, send, stores]);

  useEffect(() => {
    viewGenerationRef.current += 1;
    let closed = false;
    let connectedOnce = false;
    const paint = trackTerminalPaint(() => setPainted(true));
    let exited = terminalStateRef.current === 'exited';
    let socket: WebSocket | null = null;
    let watchdogTimer: number | undefined;
    const clearWatchdog = () => {
      if (watchdogTimer !== undefined) { window.clearTimeout(watchdogTimer); watchdogTimer = undefined; }
    };
    const armWatchdog = (target: WebSocket) => {
      clearWatchdog();
      if (!binaryProtocolRef.current || closed || exited) return;
      const staleMs = TERMINAL_BUDGET.heartbeatMs * 2 + TERMINAL_BUDGET.heartbeatTimeoutMs;
      watchdogTimer = window.setTimeout(() => {
        watchdogTimer = undefined;
        if (closed || exited || document.visibilityState !== 'visible') return;
        if (socketRef.current === target && target.readyState === WebSocket.OPEN) {
          target.close(4000, 'Heartbeat timeout');
        }
      }, staleMs);
    };
    const connect = () => {
      if (closed) return;
      // A fresh connection starts with a full snapshot, so nothing is left half-parsed.
      if (pendingWriteCharsRef.current > 0) {
        // Let writes from the previous connection finish before its replacement snapshot
        // resets the terminal. Otherwise queued old bytes could be applied after that reset.
        retryRef.current = window.setTimeout(connect, 100);
        return;
      }
      setConnection(retryCount.current ? 'reconnecting' : 'connecting');
      binaryProtocolRef.current = false;
      clearWatchdog();
      let ready = false;
      let streamId: string | undefined;
      const retiredStreams = new Set<string>();
      let sequence = -1;
      let listedState: TerminalInfo | undefined;
      let initialClaim = true;
      socket = openWebSocket(terminalSocketUrl(terminal.id));
      socket.binaryType = 'arraybuffer';
      socketRef.current = socket;
      let overloaded = false;
      // Characters written since the last ack; the server reseeds a listener that falls far behind.
      let unacked = 0;
      // A seed can be megabytes of scrollback; only output queued behind it counts as falling behind.
      let seedPending = 0;
      let reseed: { rowsFromBottom: number } | undefined;
      const writeOutput = (data: string, seed?: { rowsFromBottom: number }) => {
        const term = termRef.current;
        if (!term || overloaded) return;
        if (!seed && pendingWriteCharsRef.current - seedPending + data.length > MAX_PENDING_TERMINAL_CHARS) {
          // xterm parses writes asynchronously. Drop this connection once its parser falls
          // behind; the next subscription starts with a pane snapshot, while other viewers
          // continue to receive the live stream.
          overloaded = true;
          socket?.close(1013, 'Terminal parser is behind');
          return;
        }
        pendingWriteCharsRef.current += data.length;
        if (seed) seedPending += data.length;
        const tail = seed ? paint.queueHistory(term, data) : data;
        term.write(tail, () => {
          if (closed || termRef.current !== term) return;
          pendingWriteCharsRef.current = Math.max(0, pendingWriteCharsRef.current - data.length);
          if (seed) {
            seedPending -= data.length;
            if (reseed === seed) {
              reseed = undefined;
              fitCallbackRef.current();
              if (seed.rowsFromBottom > 0) term.scrollToLine(Math.max(0, term.buffer.active.baseY - seed.rowsFromBottom));
              setShowBackToLive(term.buffer.active.baseY - term.buffer.active.viewportY > 1);
              setScrolledFromTop(term.buffer.active.viewportY > 0);
            }
          } else if (terminalOptionsRef.current.scrollOnOutput) term.scrollToBottom();
          if (!reseed) paint.complete(term);
          unacked += data.length;
          if (unacked >= TERMINAL_ACK_CHARS && socket?.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'ack', chars: unacked } satisfies ClientMessage));
            unacked = 0;
          }
        });
      };
      const applySnapshot = (nextStreamId: string, nextSeq: number, cols: number, rows: number, data: string) => {
        if (retiredStreams.has(nextStreamId) || (streamId === nextStreamId && nextSeq < sequence)) return;
        if (streamId && streamId !== nextStreamId) retiredStreams.add(streamId);
        streamId = nextStreamId;
        sequence = nextSeq;
        ready = true;
        retryCount.current = 0;
        remoteSizeRef.current = { cols, rows };
        const term = termRef.current;
        if (term) {
          const { baseY, viewportY } = term.buffer.active;
          reseed = { rowsFromBottom: reseed?.rowsFromBottom ?? baseY - viewportY };
          clearPromptMarkers();
          commandOutput.current?.reset();
          setSelectionAnchor(null);
          // xterm can parse the first write after user input synchronously. Geometry must
          // therefore be established before enqueueing the replacement, not after write().
          if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
          // The seed starts with a reset; it runs in the parser queue after preceding writes.
          writeOutput(data.startsWith('\x1bc') ? data : `\x1bc${data}`, reseed);
        }
      };
      const applyOutput = (nextStreamId: string | undefined, nextSeq: number, data: string) => {
        if (!ready && !nextStreamId) { ready = true; termRef.current?.write('\x1bc'); }
        if (!ready || (nextStreamId && nextStreamId !== streamId) || nextSeq <= sequence) return;
        sequence = nextSeq;
        writeOutput(data);
      };
      socket.onopen = () => {
        setConnection('connected');
        // Opening a terminal takes it over from a device left open elsewhere; a reconnect does not steal it back.
        userClaimRef.current = false;
        setLeaseMessage('checking');
        // Include the measured grid before the server captures history. Older peers still
        // report their original grid and get the usual resize after granting the lease.
        const size = activeRef.current && hostRef.current?.clientWidth ? fitRef.current?.proposeDimensions() : undefined;
        const grid = size && size.cols >= 2 && size.rows >= 2 && size.cols <= 1000 && size.rows <= 1000 ? size : undefined;
        socket?.send(JSON.stringify({ type: 'claim', clientId, ...grid, ...(connectedOnce ? {} : { takeover: true }) } satisfies ClientMessage));
        connectedOnce = true;
      };
      socket.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) {
          binaryProtocolRef.current = true;
          if (socket) armWatchdog(socket);
          const frame = decodeServerBinaryFrame(event.data);
          if (!frame) return;
          if (frame.type === 'ping') {
            if (socket?.readyState === WebSocket.OPEN) socket.send(encodePongFrame(frame.timestamp));
            return;
          }
          if (frame.type === 'pong') return;
          if (frame.type === 'snapshot') applySnapshot(frame.streamId, frame.sequence, frame.cols, frame.rows, frame.data);
          else if (frame.type === 'output') applyOutput(frame.streamId, frame.sequence, frame.data);
          return;
        }
        if (socket) armWatchdog(socket);
        let message: TerminalServerMessage;
        try { message = JSON.parse(String(event.data)) as TerminalServerMessage; }
        catch { return; }
        if (message.type === 'snapshot') {
          applySnapshot(message.streamId, message.sequence, message.cols, message.rows, message.data);
        } else if (message.type === 'output') {
          applyOutput(message.streamId, message.sequence, message.data);
        } else if (message.type === 'commandBlock') {
          commandOutput.current?.onCommandBlock(message.block);
        } else if (message.type === 'clipboard') {
          void handleClipboard(message, () => !closed && !exited && activeRef.current && document.visibilityState === 'visible');
        } else if (message.type === 'urlHandoff') {
          void handleTerminalUrlHandoff(message, () => !closed && !exited && activeRef.current && document.visibilityState === 'visible');
        } else if (message.type === 'deviceAuth') {
          void handleTerminalDeviceAuth(message, () => !closed && !exited && activeRef.current && document.visibilityState === 'visible');
        } else if (message.type === 'state') {
          const next = message.terminal;
          epochRef.current = next.epoch;
          setStreamAppearance(current => current && current.value?.foreground === next.appearance?.foreground && current.value?.background === next.appearance?.background
            ? current : { value: next.appearance });
          remoteSizeRef.current = { cols: next.cols, rows: next.rows };
          if (next.kind === 'shell') {
            listedState = next;
            onChangedRef.current(next);
          } else {
            const { paneTitle, ...listed } = next;
            setAgentPaneTitle(current => current?.id === next.id && current.title === paneTitle ? current : { id: next.id, title: paneTitle });
            if (!listedState || !sameRecord(listedState, listed)) {
              listedState = listed;
              onChangedRef.current(listed);
            }
          }
          const ownsControl = next.ownerId === clientId;
          if (controlRef.current !== ownsControl) lastResizeRef.current = ownsControl ? remoteSizeRef.current : undefined;
          controlRef.current = ownsControl;
          if (ownsControl) {
            const waiter = leaseWaiterRef.current;
            if (waiter) { window.clearTimeout(waiter.timer); leaseWaiterRef.current = undefined; waiter.resolve(next.epoch); }
            claimingRef.current = false;
            userClaimRef.current = false;
            const pending = pendingInputRef.current;
            pendingInputRef.current = [];
            for (const item of pending) send({ type: item.paste ? 'paste' : 'input', clientId, epoch: next.epoch, data: item.data });
          }
          setHasControl(ownsControl);
          if (ownsControl) initialClaim = false;
          if (!initialClaim) setLeaseMessage(ownsControl ? 'control' : next.ownerId ? 'other-device' : 'readonly');
          requestAnimationFrame(() => fitCallbackRef.current());
        } else if (message.type === 'error') {
          // An opening failure can leave the socket alive without a stream to paint.
          // A rejected claim, in contrast, still gets a read-only snapshot.
          if (!ready && !listedState && !message.request) {
            socket?.close();
            return;
          }
          // Only what the user did reports a failure (patterns §5.1). Resizes and the claim made on connecting
          // also fail while a terminal is being replaced; the next state, or the replacement, says what holds.
          const ownAction = message.request === 'input' || message.request === 'paste' || message.request === 'release'
            || (message.request === 'claim' && userClaimRef.current);
          const text = textOf({ code: message.code }, message.message) ?? message.message;
          // A server that does not name the request (an older linked one, or opening the stream) may be refusing a claim.
          const answersClaim = message.request === 'claim' || message.request === undefined;
          // A paste waiting for this claim reports the failure itself.
          const waiter = answersClaim ? leaseWaiterRef.current : undefined;
          if (answersClaim) {
            initialClaim = false;
            if (!ownAction) setLeaseMessage(listedState?.ownerId || message.code === 'TERMINAL_CONTROLLED' ? 'other-device' : 'readonly');
            userClaimRef.current = false;
            claimingRef.current = false;
            pendingInputRef.current = [];
            if (waiter) { window.clearTimeout(waiter.timer); leaseWaiterRef.current = undefined; waiter.reject(new Error(text)); }
          }
          if (ownAction) {
            setLeaseMessage({ text });
            if (!waiter) onErrorRef.current(text);
          }
        } else if (message.type === 'exit') {
          exited = true;
          clearWatchdog();
          setConnection('closed');
          if (!ready) setPainted(true);
          const label = message.exitCode === undefined ? i18n._(msg`[进程已退出]`) : i18n._(msg`[进程已退出，退出码 ${message.exitCode}]`);
          termRef.current?.write(`\r\n\x1b[90m${label}\x1b[0m\r\n`);
        }
      };
      socket.onerror = () => setConnection('reconnecting');
      socket.onclose = () => {
        clearWatchdog();
        binaryProtocolRef.current = false;
        if (closed) return;
        const waiter = leaseWaiterRef.current;
        if (waiter) { window.clearTimeout(waiter.timer); leaseWaiterRef.current = undefined; waiter.reject(new Error(i18n._(msg`终端正在重连，请稍后再试。`))); }
        if (exited || terminalStateRef.current === 'exited') { setConnection('closed'); return; }
        setConnection('reconnecting');
        controlRef.current = false;
        claimingRef.current = false;
        pendingInputRef.current = [];
        lastResizeRef.current = undefined;
        setHasControl(false);
        retryCount.current += 1;
        retryRef.current = window.setTimeout(connect, reconnectDelay(retryCount.current));
      };
    };
    // A phone freezes a background page with its socket. On return, retry now instead of waiting
    // out a backoff that grew meanwhile, and replace a socket that sat frozen long enough to be dead.
    let hiddenAt: number | undefined;
    const revive = () => {
      if (closed || exited || terminalStateRef.current === 'exited' || document.visibilityState !== 'visible') return;
      const away = hiddenAt !== undefined && Date.now() - hiddenAt > SOCKET_AWAY_MS;
      hiddenAt = undefined;
      const current = socketRef.current;
      if (current?.readyState === WebSocket.CONNECTING) return;
      if (current?.readyState === WebSocket.OPEN && !away) {
        // If the watchdog expired while hidden and bailed out, re-arm it and probe the socket now.
        if (binaryProtocolRef.current && watchdogTimer === undefined) {
          armWatchdog(current);
          try { current.send(encodePingFrame()); } catch { /* close handler will reconnect */ }
        }
        return;
      }
      if (current) {
        // A dead socket can take minutes to report its close; drop it without waiting.
        clearWatchdog();
        binaryProtocolRef.current = false;
        current.onopen = current.onmessage = current.onerror = current.onclose = null;
        current.close();
        controlRef.current = false;
        claimingRef.current = false;
        pendingInputRef.current = [];
        lastResizeRef.current = undefined;
        setHasControl(false);
      }
      if (retryRef.current !== undefined) window.clearTimeout(retryRef.current);
      retryCount.current = 1;
      connect();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') hiddenAt ??= Date.now();
      else revive();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', revive);
    window.addEventListener('online', revive);
    connect();
    return () => {
      closed = true;
      paint.dispose();
      viewGenerationRef.current += 1;
      const waiter = leaseWaiterRef.current;
      if (waiter) { window.clearTimeout(waiter.timer); leaseWaiterRef.current = undefined; waiter.reject(new Error(i18n._(msg`终端已关闭`))); }
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', revive);
      window.removeEventListener('online', revive);
      if (retryRef.current !== undefined) window.clearTimeout(retryRef.current);
      clearWatchdog();
      binaryProtocolRef.current = false;
      const current = socketRef.current;
      if (current?.readyState === WebSocket.OPEN && controlRef.current) current.send(JSON.stringify({ type: 'release', clientId, epoch: epochRef.current } satisfies ClientMessage));
      current?.close();
      socketRef.current = null;
    };
  }, [clearPromptMarkers, clientId, terminal.id]);

  useEffect(() => {
    if (!active || !visible) return;
    const rafId = requestAnimationFrame(() => {
      if (document.visibilityState === 'hidden') return;
      fit();
      if (autoFocus) termRef.current?.focus();
    });
    return () => cancelAnimationFrame(rafId);
  }, [active, visible, autoFocus, fit]);

  const claim = (takeover: boolean) => {
    if (socketRef.current?.readyState !== WebSocket.OPEN) { onError(t`终端正在重连，请稍后再试。`); return; }
    userClaimRef.current = true;
    send({ type: 'claim', clientId, ...(takeover ? { takeover: true } : {}) });
    setLeaseMessage(takeover ? 'takeover' : 'requesting');
  };
  const release = () => {
    send({ type: 'release', clientId, epoch: epochRef.current });
    controlRef.current = false;
    lastResizeRef.current = undefined;
    setHasControl(false);
    setLeaseMessage('readonly');
  };
  const interrupt = async () => {
    const ok = await confirmDialog({ title: t`中断当前进程？`, description: t`会向终端发送 Ctrl+C。Agent CLI 会停止当前任务，并可能接着发送它自己排队的消息。`, confirmLabel: t({ message: '中断', context: 'terminal-interrupt-action' }), destructive: true });
    if (ok) await api.interruptTerminal(terminal.id).catch((error) => onError(errorMessage(error, t`无法中断进程`)));
  };
  const stopRepeat = () => {
    window.clearTimeout(repeatTimers.current.delay);
    window.clearInterval(repeatTimers.current.interval);
    repeatTimers.current = {};
  };
  useEffect(() => stopRepeat, []);
  // Keys act on pointer down without taking focus, so a tap neither opens nor closes the phone keyboard.
  const pressKey = (data: string, repeat?: boolean) => {
    stopRepeat();
    sendInput(data);
    if (repeat) repeatTimers.current.delay = window.setTimeout(() => {
      // perf-rules: allow held-key repeat must keep firing for the gesture and is cleared on release/unmount
      repeatTimers.current.interval = window.setInterval(() => sendInput(data), KEY_REPEAT_MS);
    }, KEY_REPEAT_DELAY_MS);
  };
  const backToLive = () => {
    const term = termRef.current;
    term?.scrollToBottom();
    setShowBackToLive(false);
    setScrolledFromTop(Boolean(term && term.buffer.active.viewportY > 0));
  };
  const exportGridDiagnostics = async () => {
    const term = termRef.current;
    if (!term) return;
    // Sample before the round trip. fit() would resize the very grid we want to inspect.
    const sampledAt = new Date().toISOString();
    const browser = {
      ...readTerminalGrid(term),
      containerCapacity: fitRef.current?.proposeDimensions() ?? null,
      containerHeightPx: hostRef.current?.clientHeight ?? null,
      rowsScrolledBack: term.buffer.active.baseY - term.buffer.active.viewportY,
      hasControl: controlRef.current,
      lastRequestedSize: lastResizeRef.current ?? null,
      lastReportedSize: remoteSizeRef.current,
    };
    const mux = await api.terminalGridDiagnostics(terminal.id).catch((error: unknown) => ({
      unavailable: true, httpStatus: error instanceof HttpError ? error.status : null,
    }));
    downloadJson('riffet-terminal-grid.json', { sampledAt, receivedAt: new Date().toISOString(), browser, mux });
  };

  const paneTitle = agentPaneTitle?.id === terminal.id ? agentPaneTitle.title : terminal.paneTitle;
  const displayTitle = paneTitle || terminal.foregroundCommand || terminal.title;
  const connectionLabel = { connecting: t`连接中`, connected: t`已连接`, reconnecting: t`重连中`, closed: t`已退出` }[connection];
  const appliedVerticalShift = Math.min(terminalPaddingVertical, verticalSlackShift);
  const chromeElement = toolbar ? (
    <TerminalChrome
      terminal={terminal}
      connection={connection}
      connectionLabel={connectionLabel}
      leaseMessage={leaseMessage}
      hasControl={hasControl}
      uploading={uploading}
      searchOpen={searchOpen}
      lastExitCode={lastExitCode}
      showTitle={showTitle}
      displayTitle={displayTitle}
      leading={leading}
      actions={actions}
      onClaim={claim}
      onRelease={release}
      onReconnect={() => { retryCount.current = 0; socketRef.current?.close(); }}
      onInterrupt={() => void interrupt()}
      onToggleSearch={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
      onExportDiagnostics={() => void exportGridDiagnostics()}
      onClose={onClose ? () => onClose(terminal) : undefined}
    />
  ) : null;

  const hasCommandGutter = terminal.kind === 'shell' || terminal.kind === 'login';
  const outerPaddingLeft = hasCommandGutter ? Math.max(0, terminalPaddingHorizontal - 12) : terminalPaddingHorizontal;

  return (
    <section
      data-terminal
      data-terminal-ligatures={terminalLigatures ? 'true' : 'false'}
      data-terminal-gutter={hasCommandGutter ? 'true' : 'false'}
      aria-busy={uploading}
      onDragOver={(event) => { if (Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault(); }}
      onDrop={(event) => {
        const files = clipboardFiles(event.dataTransfer);
        if (!files.length) return;
        event.preventDefault();
        event.stopPropagation();
        void pasteAttachmentsRef.current(files, '');
      }}
      className={cn('flex min-h-0 flex-1 flex-col bg-bg', className)} aria-label={t`${terminal.title} 终端`}
    >
      {toolbarSlot ? createPortal(chromeElement, toolbarSlot) : chromeElement}
      <div
        ref={surfaceRef}
        className={cn('relative min-h-0 flex-1 transition-shadow duration-150', bellFlash && 'ring-2 ring-inset ring-accent')}
        style={{
          backgroundColor: palette.background,
          color: palette.foreground,
          paddingTop: `${terminalPaddingVertical + appliedVerticalShift}px`,
          paddingBottom: `${terminalPaddingVertical - appliedVerticalShift}px`,
          paddingLeft: `${outerPaddingLeft}px`,
          paddingRight: `${terminalPaddingHorizontal}px`,
        }}
      >
        {loading && <div role="status" className="pointer-events-none absolute inset-0 grid place-items-center"><Spinner /></div>}
        {scrolledFromTop && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 z-10 h-4"
            style={{ background: `linear-gradient(to bottom, ${palette.background}, transparent)` }}
          />
        )}
        {searchOpen && visible && <TerminalSearchBar terminalId={terminal.id} {...searchBar} />}
        {selectionAnchor && active && visible && !searchOpen && !terminal.passwordInput && (
          <TerminalSelectionBar
            anchor={selectionAnchor}
            onCopy={() => {
              const selected = termRef.current?.getSelection();
              if (selected) void navigator.clipboard?.writeText(selected).catch(() => undefined);
              termRef.current?.clearSelection();
            }}
            onQuote={onQuoteToChat ? () => {
              const selected = termRef.current?.getSelection();
              if (selected?.trim()) onQuoteToChat(selected);
              termRef.current?.clearSelection();
            } : undefined}
          />
        )}
        {/* xterm scrolls its own history. The wrapper only moves sideways (or both ways for a remote grid
            larger than this view); a one-finger vertical swipe is handled by the touch listeners above. */}
        <div className="h-full touch-pan-x overflow-auto overscroll-contain">
          <div
            className={cn("h-full no-hover:[&_.xterm]:pointer-events-none", !hasControl && leaseMessage !== 'checking' && "min-w-max")}
            onClick={() => termRef.current?.focus()}
            onContextMenu={(event) => {
              const term = termRef.current;
              if (!term || terminalOptionsRef.current.rightClick !== 'copyPaste' || term.modes.mouseTrackingMode !== 'none') return;
              event.preventDefault();
              if (term.hasSelection()) {
                const selected = term.getSelection();
                if (selected) void navigator.clipboard?.writeText(selected).catch(() => undefined);
                term.clearSelection();
              } else {
                void navigator.clipboard?.readText().then((text) => {
                  if (text) deliverRef.current(text, true);
                }).catch(() => undefined);
              }
            }}
          >
            <div ref={hostRef} className={cn("h-full w-full", !painted && "opacity-0")} />
          </div>
        </div>
        {/* Without the toolbar, only states that need the reader's patience surface, over the grid. */}
        {!toolbar && !searchOpen && (connection === 'reconnecting' || uploading || terminal.passwordInput) && (
          <span
            role="status"
            aria-label={connection === 'reconnecting' ? connectionLabel : terminal.passwordInput && !uploading ? t`密码输入中` : undefined}
            className={cn(
              'pointer-events-none absolute right-3 top-2 inline-flex h-7 items-center justify-center gap-1.5 rounded-container bg-elevated text-xs text-fg-2 shadow-md',
              connection === 'reconnecting' ? 'px-3' : uploading && terminal.passwordInput ? 'px-2' : 'w-7',
            )}
          >
            {(connection === 'reconnecting' || uploading) && <Spinner className="size-3.5" />}
            {connection === 'reconnecting' && connectionLabel}
            {connection !== 'reconnecting' && terminal.passwordInput && <IconLock className="size-3.5 text-warning" />}
          </span>
        )}
        {showBackToLive && (
          <button
            type="button"
            onClick={backToLive}
            className={cn(
              'absolute left-1/2 z-10 inline-flex h-7 no-hover:h-11 -translate-x-1/2 items-center gap-1.5 rounded-full bg-elevated/95 px-3 text-xs font-medium text-fg-2 shadow-soft ring-[0.5px] ring-line-strong backdrop-blur transition-colors hover:text-fg',
              floatingDots ? 'bottom-7' : 'bottom-3',
            )}
          >
            <IconArrowDown className="size-3.5" /><Trans>回到实时</Trans>
          </button>
        )}
      </div>
      {active && (
        <div className="flex h-12 shrink-0 touch-none items-center gap-1 overflow-x-auto edge-t px-1.5 md:hidden">
          {mobileKeys.map((key) => (
            <button
              key={key.id}
              type="button"
              aria-label={key.name}
              onPointerDown={(event) => { event.preventDefault(); pressKey(key.data, key.repeat); }}
              onPointerUp={stopRepeat}
              onPointerLeave={stopRepeat}
              onPointerCancel={stopRepeat}
              onContextMenu={(event) => event.preventDefault()}
              onClick={(event) => { if (event.detail === 0) sendInput(key.data); }}
              className="grid h-10 min-w-10 flex-1 shrink-0 select-none place-items-center rounded-md border border-line bg-elevated px-1.5 font-mono text-xs text-fg-2 active:bg-hover"
            >
              {key.label}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
