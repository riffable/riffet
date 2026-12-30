import type { ChannelAccountIdentity, ChannelCardCapabilities, ChannelCardOptions, ChannelConnectionStatus, ChannelFieldSpec, ChannelKind, ChannelProviderHints, LocalizedText, NativeInteraction } from '@riffet/contracts';
export type { ChannelAccountIdentity, ChannelCardCapabilities, ChannelConnectionStatus, ChannelFieldSpec, ChannelKind, ChannelProviderHints, };
/** One configured bot, with its private secrets. Secrets never leave the server. */
export interface ChannelAccount {
    id: string;
    kind: ChannelKind;
    /** Non-secret platform configuration values keyed by `ChannelFieldSpec.key`. */
    config: Record<string, string>;
    /** Secret values keyed by `ChannelFieldSpec.key`. */
    secrets: Record<string, string>;
    enabled: boolean;
    source: 'scan' | 'manual';
}
/** What a provider declares so the host can render setup forms, card toggles and hints without knowing the platform. */
export interface ChannelProviderMeta {
    /** Manual setup / credential fields; empty if the platform only uses `register`. */
    fields: ChannelFieldSpec[];
    /** Card customization toggles supported by this platform. Omitted when the platform has no card settings. */
    card?: ChannelCardCapabilities;
    /** Short platform-specific onboarding and management facts. */
    hints?: ChannelProviderHints;
}
/**
 * Where a conversation lives on the platform. `threadKey` is the platform's thread identity, or
 * absent for a chat-wide (flat) conversation. `aliases` are other keys the same thread is also
 * known by (a Feishu topic is first seen by `thread_id`, later by `root_id`); the core binds all.
 */
export interface ChannelAddress {
    account: string;
    chatId: string;
    chatType: 'p2p' | 'group';
    /** Human-readable chat or peer title learned from the platform, saved for the settings list. */
    chatName?: string;
    threadKey?: string;
    aliases?: string[];
}
/** What a reply attaches to: the platform message it answers, and whether to open/stay in a thread. */
export interface ReplyAnchor {
    messageId: string;
    inThread: boolean;
}
/** A message the provider sent, enough to edit or follow it after a restart. */
export interface SentRef {
    messageId: string;
    extra?: Record<string, string>;
}
export interface InboundAttachment {
    kind: 'image' | 'file';
    name?: string;
    /** Downloads the bytes from the platform; called only after the gate admitted the message. */
    download(): Promise<{
        data: Buffer;
        mimeType: string;
        name: string;
    }>;
}
export interface InboundMessage {
    account: string;
    /** The platform message id: the dedupe key and the run's commandId. */
    messageId: string;
    address: ChannelAddress;
    /** `bot`: sent by a bot or app, which the core never answers. */
    sender: {
        id: string;
        name?: string;
        bot?: boolean;
    };
    /** Plain text with the bot's own mention removed. */
    text: string;
    attachments: InboundAttachment[];
    mentionsBot: boolean;
    /** People explicitly tagged in this message, excluding this bot and broadcast mentions. */
    mentions?: Array<{
        id: string;
        name?: string;
    }>;
    /** Mentions someone other than this bot (a person, another bot, or everyone); `ambient` groups leave it alone. */
    mentionsOthers?: boolean;
    /** Already inside a thread/topic (a reply there continues it). */
    inThread: boolean;
    /** Where a reply to this message goes. */
    anchor: ReplyAnchor;
    /** Platform send time, ISO 8601. */
    time?: string;
    /** The message this one quotes: a reply outside a thread, or to a particular message inside one. */
    replyTo?: string;
    /** The platform thread the message is in, the `threadId` that `readMessages` takes. */
    threadId?: string;
    /** The body holds more than `text`, such as a forwarded bundle or a card: `readMessage` returns it in full. */
    nested?: boolean;
}
/**
 * One message read back from a chat, written for an Agent: rich text and cards as Markdown, images
 * and files as `[图片]` / `[文件 名称]` marks backed by `attachments`, a forwarded bundle's messages
 * as `children`. Read only after the gate admitted the conversation, and only from that chat.
 */
export interface ChannelMessage {
    id: string;
    /** ISO 8601. */
    time: string;
    /** `self`: sent by this bot. `name` is the platform's display name when it could be resolved. */
    sender: {
        id: string;
        name?: string;
        bot?: boolean;
        self?: boolean;
    };
    markdown: string;
    attachments: InboundAttachment[];
    /** A forwarded bundle's messages in order. Their attachments download through the outermost message. */
    children?: ChannelMessage[];
    /** Children left out by the read limits. */
    omitted?: number;
    /** Holds content that only `readMessage` returns (a page of `readMessages` does not expand bundles). */
    nested?: boolean;
    replyTo?: string;
    threadId?: string;
    /** Withdrawn or deleted on the platform; `markdown` is then a short mark. */
    deleted?: boolean;
}
/** A page of a chat's messages, newest first. */
export interface ChannelReadQuery {
    /** A thread of the chat; the chat's top level otherwise, where a thread shows only its first message. */
    threadId?: string;
    limit: number;
    /** From the previous page. */
    cursor?: string;
    /** ISO 8601 bounds for the chat's top level; a thread is read whole. */
    since?: string;
    until?: string;
}
export interface ChannelReadPage {
    messages: ChannelMessage[];
    cursor?: string;
}
/**
 * Why a read failed, thrown as an `Error` with this under `readFailure`. `permission`: the bot lacks
 * `scopes` (named as the platform names them); `absent`: the message or thread is not in that chat,
 * or no longer exists.
 */
export interface ChannelReadFailure {
    reason: 'permission' | 'absent' | 'failed';
    scopes?: string[];
}
/**
 * A press on something the core rendered. `ref` is the opaque id the core put on the control
 * (see `ActionSpec`); `value` is the chosen option ids / typed text for forms.
 */
export interface InboundAction {
    account: string;
    /** Platform callback id: idempotency key for answering an interaction. */
    eventId: string;
    operator: {
        id: string;
    };
    ref: string;
    action: string;
    selectedIds?: string[];
    otherText?: string;
}
/** What the platform shows right away in reply to an action (a toast, and/or the card redrawn). */
export interface ActionReply {
    toast?: {
        tone: 'info' | 'success' | 'warning' | 'error';
        text: string;
    };
    /** Redraw the pressed message with this state; the provider renders it. */
    redraw?: InteractionView | ProjectPickerView | PanelView;
}
/** Canonical tool category a channel provider maps to its own icon set. */
export type TurnToolIcon = 'read' | 'write' | 'edit' | 'search' | 'bash' | 'doc' | 'calendar' | 'meeting' | 'task' | 'default';
/** One step of the process, keyed by the timeline row it came from; text only ever grows. */
export interface TurnStep {
    id: string;
    kind: 'thought' | 'narration' | 'tool' | 'plan';
    /** Tool: its one-line label ("Read · src/app.ts"); plan: "计划". */
    title?: string;
    /** Tool: short verb or canonical tool name ("Read", "Run", "Agent"), separate from its target detail. */
    toolName?: string;
    /** Tool: canonical icon hint derived from the tool's structured kind. */
    toolIcon?: TurnToolIcon;
    text: string;
    state: 'running' | 'done' | 'failed';
    /** Tool output, already trimmed and redacted by the core. */
    output?: string;
}
/** What the card's footer may show; the provider lays it out and `card.footer` picks the parts. */
export interface TurnFooter {
    /** The Agent's display name ("Claude Code", "Cursor", "Codex"). */
    agent?: string;
    /** The model's display name ("Opus 5.5"), never the raw selection string. */
    model?: string;
    /** Marks of the model selection worth showing beside it: "fast", an effort like "high". */
    modelMarks?: string[];
    elapsedMs?: number;
    /** Context window use in tokens, when the backend reports it. */
    context?: {
        used: number;
        size: number;
    };
    /** Context window use, 0-100, when the backend reports it. */
    contextPercent?: number;
    /** Lines added / removed by the turn's edits, when it made any. */
    changes?: {
        added: number;
        removed: number;
    };
}
/** Summary of one subagent spawned during the turn, for COT details and card disclosure. */
export interface TurnSubagent {
    id: string;
    /** Display name or short task description ("Inspect workspace layout and skills"). */
    title: string;
    /** Subagent role or type when reported ("explore", "general", "plan"). */
    type?: string;
    /** Model display name or id used by the subagent, when reported. */
    model?: string;
    state: 'running' | 'done' | 'failed' | 'cancelled';
    /** Number of steps/rows recorded on the subagent's lane, when available. */
    steps?: number;
    elapsedMs?: number;
    /** Net lines added / removed by the subagent's edits, when it made any. */
    changes?: {
        added: number;
        removed: number;
    };
    /** Recent key tool calls inside the subagent (compact one-line labels, bounded). */
    recentTools?: string[];
}
/** Everything a provider needs to draw one turn. Rebuilt whole on every change; providers diff. */
export interface TurnView {
    /** Verified recipients for this card only. Never infer a platform mention from model text. */
    mentionUserIds?: string[];
    /** Candidates only. A completed group answer must explicitly match both name and ref. */
    inlineMentions?: Array<{
        ref: string;
        id: string;
        name: string;
    }>;
    sessionId: string;
    runId: string;
    title: string;
    status: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
    /** `other-client`: the turn was sent from Web/Mac/mobile, so the prompt is shown with it. */
    source: 'channel' | 'other-client';
    prompt?: string;
    steps: TurnStep[];
    /** Subagents spawned during this turn, in appearance order; absent when none. */
    subagents?: TurnSubagent[];
    /** Markdown. */
    answer: string;
    error?: string;
    footer: TurnFooter;
    /** The bot's card options at the time of this view; providers honour them on every render. */
    card: ChannelCardOptions;
    /** Opaque ref for the stop control; absent once the turn ended. */
    stopRef?: string;
    /**
     * Local files the answer names, on the final view of a completed turn only; already checked
     * against what the conversation may share. Absent otherwise.
     */
    files?: TurnFile[];
}
/**
 * A local file named in `answer`. `image`: an `![…](ref)` target, shown in place. `file`: a
 * `[…](ref)` target, sent after the answer as its own message, the link kept as its label.
 */
export interface TurnFile {
    kind: 'image' | 'file';
    /** The Markdown target as parsed (mdast `url`), to find the image or link in `answer`. */
    ref: string;
    name: string;
    mimeType: string;
    size: number;
    /** Pixel size of an image as `read()` returns it (already shrunk to the send limit); absent when unknown. */
    width?: number;
    height?: number;
    read(): Promise<Buffer>;
}
export interface TurnSurface {
    /** Coalesced and throttled by the provider; never throws. */
    update(view: TurnView): void;
    /** Must be called on every terminal path; renders the final state and releases resources. */
    finish(view: TurnView): Promise<void>;
    /** Persisted by the core so a restart can take the surface over again (`resumeTurn`). */
    state(): SurfaceState;
}
export interface SurfaceState {
    kind: ChannelKind;
    data: Record<string, unknown>;
}
export interface InteractionView {
    /** Verified recipients for this card only. Never infer a platform mention from model text. */
    mentionUserIds?: string[];
    kind: 'interaction';
    interaction: NativeInteraction;
    /** Opaque ref the provider puts on every control of this card. */
    ref: string;
    /** Set once answered elsewhere, expired, or the turn ended. */
    closed?: {
        outcome: 'answered' | 'answered-elsewhere' | 'expired' | 'cancelled';
        label?: string;
    };
}
export interface ProjectPickerView {
    kind: 'project-picker';
    ref: string;
    projects: Array<{
        id: string;
        name: string;
        path?: string;
    }>;
    selectedId?: string;
    /** Set once picked. */
    closed?: boolean;
}
/**
 * `/model`: the model of the current conversation (`scope: 'session'`) or of this chat's new
 * conversations (`'chat'`, where the agent can be chosen too). Each control's choices are already
 * narrowed to what the selected model offers; a press redraws the card in place.
 */
export interface ModelPickerView {
    kind: 'model-picker';
    ref: string;
    scope: 'session' | 'chat';
    /** The agent (backend); `backends` only when `scope` is 'chat'. */
    backend: {
        id: string;
        name: string;
    };
    backends?: Array<{
        id: string;
        name: string;
    }>;
    models: Array<{
        id: string;
        name: string;
    }>;
    modelId: string;
    /** Effort, context window, speed… of the selected model; a control the model lacks is absent. */
    params: Array<{
        id: string;
        label: string;
        value: string;
        options: Array<{
            value: string;
            label: string;
        }>;
    }>;
    /** The selection as the footer shows it: "Opus 5.5 · fast · high". */
    summary: string;
    /** A short note under the summary, e.g. that the change applies from the next turn. */
    note?: string;
    error?: string;
}
/** `/` or `/help`: the commands by group, then a few quick buttons; a button press runs its command as if typed. */
export interface CommandPanelView {
    kind: 'command-panel';
    ref: string;
    sections: Array<{
        title: string;
        commands: Array<{
            usage: string;
            description: string;
        }>;
    }>;
    quick: Array<{
        action: string;
        label: string;
    }>;
    note?: string;
}
/**
 * Someone not allowed yet asked to use the bot (`access: 'request'`); sent to a bound identity's private chat.
 * Presses come back as `action: 'approve-chat' | 'approve-account' | 'deny'`.
 */
export interface AccessRequestView {
    kind: 'access-request';
    ref: string;
    requester: {
        id: string;
        name?: string;
    };
    chat: {
        name?: string;
        chatType: 'p2p' | 'group';
    };
    /** The start of the message that asked. */
    preview: string;
    /** Set once decided, here or in Riffet. */
    closed?: {
        outcome: 'approved' | 'denied' | 'expired';
        label: string;
    };
}
export type PanelView = ModelPickerView | CommandPanelView | AccessRequestView;
export interface ChannelContext {
    inbound(message: InboundMessage): void;
    action(action: InboundAction): Promise<ActionReply>;
    /** The provider reports connection changes here; the core shows them in settings. */
    status(status: ChannelConnectionStatus): void;
    signal: AbortSignal;
    log: {
        info(message: string, data?: unknown): void;
        warn(message: string, data?: unknown): void;
    };
}
export interface ChannelConnection {
    /** Best-effort names after admission, scoped to this account and chat. */
    resolveSenderName?(chatId: string, userId: string): Promise<string | undefined>;
    resolveChatName?(chatId: string): Promise<string | undefined>;
    /** The bot's display name on the platform, once known. */
    readonly botName?: string;
    readonly avatarUrl?: string;
    /** Optional copyable identifier learned after connecting (e.g. Telegram `@bot_username`). */
    readonly identity?: ChannelAccountIdentity;
    /**
     * Optional platform user already authenticated by this connection (for user-scoped or local-CLI
     * channels that act as the signed-in owner without a `/bind` code flow). Automatically bound to
     * this account once connected; does not open access to other senders.
     */
    readonly ownerIdentity?: {
        id: string;
        name?: string;
    };
    /** Optional deep links learned after connecting (merged over `provider.links`). */
    readonly links?: {
        open?: string;
        console?: string;
    };
    openTurn(address: ChannelAddress, view: TurnView, anchor?: ReplyAnchor): Promise<TurnSurface>;
    /** Takes a surface persisted before a restart over again; undefined when it cannot. */
    resumeTurn(address: ChannelAddress, state: SurfaceState): Promise<TurnSurface | undefined>;
    showInteraction(address: ChannelAddress, view: InteractionView, anchor?: ReplyAnchor): Promise<SentRef>;
    updateInteraction(sent: SentRef, view: InteractionView): Promise<void>;
    showProjectPicker(address: ChannelAddress, view: ProjectPickerView, anchor: ReplyAnchor): Promise<SentRef>;
    /**
     * A model picker or command panel. Presses come back as `InboundAction`s on `view.ref`: a command
     * button as `action: <command action>`; a picker select as `action: 'backend' | 'model' | 'param:<id>'`
     * with the chosen value in `selectedIds[0]`.
     */
    showPanel(address: ChannelAddress, view: PanelView, anchor?: ReplyAnchor): Promise<SentRef>;
    /** Redraws a panel after work done outside the callback (e.g. a change that failed later). */
    updatePanel(sent: SentRef, view: PanelView): Promise<void>;
    /** A short markdown notice (command results, errors, bind confirmations). */
    send(address: ChannelAddress, markdown: string, anchor?: ReplyAnchor): Promise<SentRef>;
    /** Marks the user's message as received / queued / done / failed (Feishu: a reaction). Best effort. */
    acknowledge(anchor: ReplyAnchor, state: 'received' | 'queued' | 'done' | 'failed'): Promise<void>;
    /**
     * Reads one message of `chatId` with its nested content expanded; fails with a `ChannelReadFailure`
     * (`absent` when it belongs to another chat). Optional, as is `readMessages`: a platform without
     * them gets no quotes, thread catch-up or chat-reading tools.
     */
    readMessage?(chatId: string, messageId: string): Promise<ChannelMessage>;
    /** A page of `chatId`'s messages, newest first; fails with a `ChannelReadFailure`. */
    readMessages?(chatId: string, query: ChannelReadQuery): Promise<ChannelReadPage>;
    close(): Promise<void>;
}
/** What a provider reports for the checklist; undefined fields are checks it could not make. */
export interface ProviderHealth {
    activated?: boolean;
    missingScopes?: string[];
    /** Scopes the bot works without but reads less, typically ones a tenant admin must approve; `title` says what each adds. */
    optionalScopes?: Array<{
        scope: string;
        granted: boolean;
        title?: LocalizedText;
    }>;
    botName?: string;
    avatarUrl?: string;
}
/** The result of a platform's scan-to-create (or re-authorize) flow. */
export interface ProviderRegistration {
    /** Stable platform identifier for deduplicating re-authorization of the same bot (e.g. Feishu App ID). */
    externalId?: string;
    config?: Record<string, string>;
    secrets?: Record<string, string>;
    /** @deprecated Legacy Feishu registration fields; prefer `externalId` / `config` / `secrets`. */
    appId?: string;
    /** @deprecated */
    appSecret?: string;
    /** @deprecated */
    domain?: string;
    /** The platform user who scanned: becomes a bound identity of the new bot. */
    userId?: string;
}
/** One IM platform, keyed in `Contributions.imChannels` by the id declared in `contributes.imChannels`. */
export interface ImChannelProvider {
    capabilities: {
        edit: boolean;
        actions: 'forms' | 'buttons' | 'none';
        threads: boolean;
        /**
         * Whether turns started from Web/Mac/mobile on a bound conversation are mirrored back to this IM.
         * Defaults to `true`. Set to `false` for channels that should only reply to explicit IM triggers
         * (e.g. user-scoped or shared-chat proxies).
         */
        mirrorOtherClients?: boolean;
        /**
         * Whether `acknowledge(anchor, 'queued')` is understood distinctly from `'received'`.
         * Absent or false keeps core calling `'received'` so older plugins never mistake `'queued'` for `'failed'`.
         */
        queuedAck?: boolean;
    };
    /** Describes manual fields, card options and platform hints for the settings UI. */
    meta?: ChannelProviderMeta;
    connect(account: ChannelAccount, context: ChannelContext): Promise<ChannelConnection>;
    /** Scan-to-create: calls `ready` with the URL to show, resolves once the user confirmed. `externalId` re-authorizes that bot. */
    register?(input: {
        externalId?: string;
        appId?: string;
        ownerName?: string;
        signal: AbortSignal;
        ready: (url: string, expiresInSeconds: number) => void;
    }): Promise<ProviderRegistration>;
    /** Live checks with the stored credentials; never throws. */
    health?(account: ChannelAccount): Promise<ProviderHealth>;
    links?(account: Pick<ChannelAccount, 'id' | 'config' | 'source'>, missingScopes?: string[]): {
        open?: string;
        console?: string;
        grant?: string;
    };
    /** Optional short badge shown beside the bot name in the list (e.g. "Lark"). */
    badge?(account: Pick<ChannelAccount, 'config'>): string | undefined;
    /** Optional copyable identifier shown under the bot name on the detail page (e.g. Feishu App ID). */
    identity?(account: Pick<ChannelAccount, 'config'>, connection?: ChannelConnection): ChannelAccountIdentity | undefined;
}
