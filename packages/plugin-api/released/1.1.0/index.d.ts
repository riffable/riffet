import type { AccountUsageSummary, UsageWindow, ModelSourceStatus, ActionStep, PluginDescriptor, PluginField, PluginPage, PluginPageButton, PluginPageItem, PluginPageOption, PluginPageRef, PluginPageSection, PluginPageTone, PluginStatus, LocalizedText, ModelConfigOption, ModelInfo, CommandMessage, CommandSelection, DeviceInfo, LinkInfo, LinkJoinRequest, LinkUpdateRequest, NativeBackendId, NativeBackendUsage, NativeRuntimeControl, PluginCommandResult, PluginDeclarations, PluginRequirement, ServerInfo, ShareCapability, Task, TaskActionPresentation, TaskDiagnostic, TaskParamField, TaskParams, TextParams } from '@riffet/contracts';
import type { AgentBackend, AgentProfile } from './agent.js';
import type { ImChannelProvider } from './im-channel.js';
import type { MailProvider } from './mail-provider.js';
import type { CodeHostingProvider } from './code-hosting-provider.js';
import type { BranchInfo, CodeDefinitions, CodeIndexStatus, CodeOutline, CodeReferences, CodeSymbolResults, FileEntry, GatewayProtocol, GitDiff, GitHead, GitStatus, PluginApprovalRequest, PluginApprovalResult, SearchResults } from '@riffet/contracts';
export type { ModelSourceStatus, ActionStep, PluginField, PluginPage, PluginPageButton, PluginPageItem, PluginPageOption, PluginPageRef, PluginPageSection, PluginPageTone, PluginStatus, TaskActionPresentation, TaskDiagnostic, TaskParamField, TaskParams };
export type { TaskActionIcon, TaskLogRecords, TaskLogRule, TaskLogTone } from '@riffet/contracts';
export type { PluginApprovalAction, PluginApprovalRequest, PluginApprovalTone } from '@riffet/contracts';
export type { CommandMessage, CommandSelection, LinkInfo, LinkJoinRequest, LinkUpdateRequest, PluginCommandResult, ServerInfo };
export type * from './speech.js';
export { SPEECH_OUTPUT_BUDGET } from '@riffet/contracts';
export { SpeechMeter } from './speech-meter.js';
export type * from './im-channel.js';
export type * from './mail-provider.js';
export type * from './code-hosting-provider.js';
/**
 * The plugin API version this host provides. A manifest's `apiVersion` is accepted when it lies in
 * [`PLUGIN_API_MIN_VERSION`, `PLUGIN_API_VERSION`]. Raising the minimum is the only breaking step and is done
 * separately from adding a version.
 */
export declare const PLUGIN_API_VERSION = 1;
/** The oldest manifest `apiVersion` this host still loads. */
export declare const PLUGIN_API_MIN_VERSION = 1;
export interface PluginManifest {
    /** `<vendor>.<name>`, lowercase. Also the plugin's key in `plugins.json`. */
    id: `${string}.${string}`;
    vendor: string;
    name: string;
    /** An integer from `PLUGIN_API_MIN_VERSION` to `PLUGIN_API_VERSION`: the API the package was written against. */
    apiVersion: number;
    /** Used while the user has not chosen. `auto` asks `detect()`. */
    defaultEnabled: 'auto' | boolean;
    /** Requires explicit local trust to use in-process host APIs; this never grants execution trust. */
    requiresTrustedHost?: boolean;
    /** Editable while the plugin is off. A secret's value is readable only through `host.secrets`. */
    settings?: Array<Pick<PluginField, 'key' | 'label' | 'kind'>>;
    /** Package semver. It does not take part in contribution ids. */
    version?: string;
    /** Shown instead of `name` in the client's language; `name` is the fallback. */
    title?: LocalizedText;
    description?: LocalizedText;
    /** The package's mark in the plugin center, a relative path to a small SVG. */
    icon?: PluginDescriptor['icon'];
    /** Static declarations, read without running the plugin, so they are listed while it is off. The registry validates them and rejects the plugin if they are invalid. */
    contributes?: PluginDeclarations;
    /** Plugins that must be on first. A missing or off required one keeps this plugin off (`requires <id>`); cycles are rejected. */
    requires?: PluginRequirement[];
    /** Semver ranges the package needs of this host, per entry: `server` against `PLUGIN_API_VERSION`, `web` against the web plugin SDK version, `agent` against `AGENT_PROTOCOL_VERSION`. An entry that does not match is not used and shows why. */
    hostApi?: {
        server?: string;
        web?: string;
        agent?: string;
    };
    /** The version of the data this package keeps in its state directory. A higher one than recorded backs the directory up first; a lower one refuses to activate. */
    dataVersion?: number;
    /** Missing means startup for API-v1 compatibility. Other kinds activate only on matching declared contribution use. */
    activation?: Array<'startup' | 'command' | 'model-source' | 'task' | 'view'>;
    /** What an installed package asks for (`PLUGIN_CAPABILITIES`); the user grants exactly this set at install. Not a sandbox for in-process built-in, development or explicitly trusted installed code. */
    capabilities?: string[];
    /**
     * With `process.exec`: bare names of the commands the package may run through `host.runProcess`, at most 8. They run outside the
     * sandbox, as the user who runs Riffet, with whatever arguments the package chooses; this is a consent boundary, not containment
     * (an interpreter such as `python3` gives the package arbitrary code execution). The user sees the names before granting.
     */
    executables?: string[];
}
export interface Plugin {
    manifest: PluginManifest;
    /** Whether this machine is one the plugin serves. Runs on start, after a settings change and on an explicit refresh, never when the list is read; keep it a cheap local check. */
    detect?(host: PluginHost): Promise<boolean>;
    /**
     * Called each time the plugin is turned on. Contributions are staged: they take effect only
     * once this resolves and the activation is still wanted. A throw or rejection discards them, and
     * `scope` disposers run.
     */
    activate(host: PluginHost, scope: ActivationScope): Contributions | Promise<Contributions>;
}
/** One activation of an integration: what it opens belongs to it and is released when it ends. */
export interface ActivationScope {
    /** Increases with each activation of this plugin; a late result tagged with an older one is stale. */
    readonly generation: number;
    /** Aborts when the activation is turned off or replaced; stop starting new work then. */
    readonly signal: AbortSignal;
    /**
     * Runs `fn` when the activation ends, last registered first, each bounded to about five seconds.
     * Registered after the end it runs at once. Release what only this plugin holds (timers,
     * watchers, observation of a sidecar); a process that outlives Riffet is detached, not stopped.
     */
    onDispose(fn: () => void | Promise<void>): void;
}
/**
 * Restricted to a host-bound account page. Only display data, never credentials, account IDs,
 * redemption keys or the original provider response. New providers can add a details variant.
 */
export interface AccountUsageSnapshot {
    /** Opaque reference, valid for one confirmed action on this reading. */
    actionRef?: string;
    usage: NativeBackendUsage;
    details: {
        kind: 'codex.v1';
        groups: Array<{
            id: string;
            name?: string;
            windows: UsageWindow[];
        }>;
        resetCredits?: {
            availableCount: number;
            credits?: Array<{
                title?: string;
                description?: string;
                status: string;
                grantedAt?: string;
                expiresAt?: string | null;
            }>;
        };
        ordinaryUsageAllowed?: boolean;
        limitReason?: string;
    };
}
export interface Contributions {
    /** Synchronous display projection. The host supplies the detail link for the selected profile. */
    accountSummary?(snapshot: AccountUsageSnapshot): AccountUsageSummary['items'];
    /** Runs when the activation ends, before the scope's disposers. */
    dispose?(): void | Promise<void>;
    modelSources?: ModelSourceProvider[];
    sharePublisher?: SharePublisher;
    /** One hook per backend per plugin. Across plugins they are tried in registration order; the first whose `prepare` returns an attachment serves the native process. */
    runtimeHooks?: NativeRuntimeHook[];
    actions?: Record<string, ActionHandler>;
    status?(): Promise<PluginStatus>;
    doctorChecks?(): Promise<DoctorCheck[]>;
    /** Each id is declared in the manifest's `contributes.tasks`. The host runs the tasks, so turning the plugin off never stops one that is running. */
    taskProviders?: TaskProvider[];
    /** Experimental (see `agent.ts`). Each id is declared in the manifest's `contributes.agentBackends`. Turning the plugin off stops new sessions and deliveries; native processes that outlive Riffet keep running. */
    agentBackends?: AgentBackend[];
    /** Keyed by command id; each is declared in the manifest's `contributes.commands`. Run by `POST /api/integrations/:id/commands/:name` after the server has checked the caller, the scope, `when` and the arguments. */
    commands?: Record<string, CommandHandler>;
    /** Keyed by query id; each is declared in the manifest's `contributes.queries`. Run by `POST /api/integrations/:id/queries/:name` for this plugin's views. */
    queries?: Record<string, PluginQueryHandler>;
    /**
     * Services other plugins can use, by name (`/^[a-z0-9][a-z0-9.-]{0,63}$/`), each with a semver `version` and its methods. A
     * consumer must list this plugin in its `requires` and asks `host.services.get`. In-process packages only, including explicitly trusted installs: an
     * isolated package cannot share these objects, so its services are not offered and it gets none.
     */
    services?: Record<string, PluginService>;
    /** Keyed by style id; each is declared in the manifest's `contributes.avatarStyles`. Installed isolated packages can provide them too. */
    avatarStyles?: Record<string, AvatarStyleProvider>;
    /** Keyed by group id; each is declared in the manifest's `contributes.agentTools`. In-process packages only. */
    agentTools?: Record<string, AgentToolGroup>;
    /** Keyed by channel id; each is declared in the manifest's `contributes.channels`. In-process packages only. */
    channels?: Record<string, PluginChannelHandler>;
    /** The plugin's own page in its details, declared by the manifest's `contributes.page`. */
    page?: PluginPageProvider;
    /** Transcribes dictation (docs/VOICE.md §3), declared by the manifest's `contributes.speechRecognizer`. In-process packages only. */
    speechRecognizer?: SpeechRecognizer;
    /** Decides the approvals this plugin asked for with `host.approvals.request`. In-process packages only (built-in, development, explicitly trusted installs). */
    approvals?: PluginApprovalHandler;
    /** Keyed by declaration id; each is declared in the manifest's `contributes.imChannels`. The channel layer connects its accounts while the plugin is on. In-process packages only. */
    imChannels?: Record<string, ImChannelProvider>;
    /** Keyed by declaration id; each is declared in the manifest's `contributes.mailProviders`. In-process packages only. */
    mailProviders?: Record<string, MailProvider>;
    /** Keyed by declaration id; each is declared in the manifest's `contributes.codeHostingProviders`. In-process packages only. */
    codeHostingProviders?: Record<string, CodeHostingProvider>;
}
/** Whether dictation can start now; `reason` is shown to the user as is, in their language when the plugin can tell. */
export type SpeechRecognizerStatus = {
    ready: true;
    streaming: boolean;
} | {
    ready: false;
    reason: string;
};
/** One sentence. A `final` segment no longer changes; the last one may still. */
export interface SpeechSegment {
    text: string;
    final: boolean;
}
export interface SpeechSessionOptions {
    /** A BCP-47 hint such as `zh`; absent lets the recognizer detect it. */
    readonly language?: string;
    /** Aborts when the dictation is cancelled, its connection drops or the plugin is turned off; release the session then. */
    readonly signal: AbortSignal;
    /** Every segment so far, each call replacing the last. Only a streaming recognizer calls it. */
    onPartial(segments: SpeechSegment[]): void;
}
/** One dictation. Audio arrives as 16 kHz mono PCM16, in order, in frames of up to 100 ms. */
export interface SpeechSession {
    append(pcm: Int16Array): void;
    /** No more audio: resolves with the whole text. An empty string means nothing was said. */
    finish(): Promise<string>;
}
export interface SpeechRecognizer {
    status(): SpeechRecognizerStatus | Promise<SpeechRecognizerStatus>;
    /** Throw `host.error(...)` when it cannot open; its message reaches the user. */
    open(options: SpeechSessionOptions): SpeechSession | Promise<SpeechSession>;
}
export interface PluginApprovalContext {
    /** Aborts when the plugin is turned off while the decision runs. */
    readonly signal: AbortSignal;
}
export interface PluginApprovalHandler {
    /**
     * The owner chose `actionId` on the approval `id`. Do the write, then return; `message` is shown to the owner. Throw
     * `host.error(...)` to refuse: its message is shown, the approval stays open and the owner may choose again. Returning
     * removes the approval. A restart in between keeps it open, so a decision must be safe to run again.
     */
    decide(id: string, actionId: string, context: PluginApprovalContext): Promise<PluginApprovalResult | void>;
}
export interface PluginQueryContext {
    /** Authenticated peer that forwarded this query over a server link. Only available in process. Absent for direct requests. */
    readonly linkedServerId?: string;
    readonly projectId?: string;
    readonly sessionId?: string;
    /** Plain JSON parameters sent by the view; validated by the query handler. */
    readonly params: Readonly<Record<string, unknown>>;
    /** The client's language as a BCP-47 tag, when sent. */
    readonly locale?: string;
    /** Aborts when the client disconnects, the call times out, or the plugin is turned off. */
    readonly signal: AbortSignal;
}
export interface PluginQueryHandler {
    /** Returns plain JSON-serializable data (at most 1 MB serialized). */
    run(context: PluginQueryContext): Promise<unknown> | unknown;
}
export type AccountActionResult = 'applied' | 'nothingToReset' | 'unavailable' | 'changed' | 'unknown' | 'failed';
export interface PluginPageContext {
    /** A direct administrator request on the owning server. Only provided to built-in pages. */
    readonly canManageServer?: boolean;
    /** The host grants this per request only to a bound account page on the owning server. */
    readonly canManageAccount?: boolean;
    /** Only on a button submission, scoped to that button's item and the current activation. */
    readonly runAccountAction?: (profileId: string) => Promise<AccountActionResult>;
    /** The client's language, a BCP-47 tag such as `zh-Hans` or `en`. */
    readonly locale: string;
    /** The subpage shown, as a `link` item named it; absent on the page itself. */
    readonly path?: string;
}
/**
 * Builds the page each time a client shows it and after each change. A keyed item names one of the manifest's `settings`;
 * the host saves a change there and reads the page again, so `read` only reports what `host.settings()` holds. Keep it cheap:
 * slow facts (sizes, probes) belong in a cache the plugin refreshes.
 */
export interface PluginPageProvider {
    read(context: PluginPageContext): PluginPage | Promise<PluginPage>;
    /** A button. Work that outlasts a request runs on after this returns; the page shows it, with `refreshMs` while it runs. */
    run?(context: PluginPageContext, action: string, item?: string): Promise<{
        message?: string;
        refreshedAccount?: string;
    } | void>;
    /**
     * A change to a keyed item whose key is not one of the manifest's settings: a value the plugin keeps itself, such as
     * one object's on a subpage (`context.path` says which). `value` is stored the way a setting would be: text, `true` or
     * `false`, a list as a JSON array (`listSetting` reads it), or `null` to clear. Without it such keys are refused.
     */
    set?(context: PluginPageContext, key: string, value: string | null): Promise<{
        message?: string;
    } | void>;
}
/** A `list` item's setting: a JSON array of strings, or a comma-separated line written by hand or before the page existed. */
export declare function listSetting(value: string | undefined): string[];
/** One MCP tool. The list a group gives must not change while the plugin is on: a running CLI keeps the list it started with. */
export interface AgentToolDefinition {
    /** Starts with the group's declared `toolPrefix`. */
    name: string;
    description: string;
    /** JSON Schema of the arguments, an `object`. */
    inputSchema: Record<string, unknown>;
}
export type AgentToolContent = {
    type: 'text';
    text: string;
} | {
    type: 'image';
    data: string;
    mimeType: string;
};
export interface AgentToolResult {
    content: AgentToolContent[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
}
/** What one call runs with. The host has checked that the conversation selected this group and is not archived. */
export interface AgentToolContext {
    readonly sessionId: string;
    readonly projectId?: string;
    /** The project's directory on this machine, when the conversation has one. */
    readonly projectPath?: string;
    /** Unique per call. */
    readonly callId: string;
    /** Aborts when the CLI's request ends or the plugin is turned off. */
    readonly signal: AbortSignal;
}
export interface AgentToolGroup {
    tools: readonly AgentToolDefinition[];
    /** A thrown `host.error` below 500 reaches the Agent as `CODE: message`; anything else is a server error. */
    call(context: AgentToolContext, name: string, args: Record<string, unknown>): Promise<AgentToolResult>;
}
export interface PluginChannelSocket {
    send(data: string | Uint8Array): void;
    close(code?: number, reason?: string): void;
    /** Bytes queued and not yet sent; a producer of frames skips while this is high. */
    readonly bufferedAmount: number;
}
/** One client connection. The host has checked the user, the session and that the plugin is on. */
export interface PluginChannelContext {
    readonly sessionId: string;
    readonly projectId?: string;
    /** Whether this viewer may change shared workbench data. */
    readonly canChat?: boolean;
    /** A conversation this viewer can open, omitting unavailable or hidden sources. */
    visibleSessionTitle?(id: string): string | undefined;
    /** Aborts when the socket closes or the plugin is turned off. */
    readonly signal: AbortSignal;
}
export interface PluginChannelHandler {
    /** Opt in to a linked server's session. Its id is namespaced by authenticated peer and has no local project. */
    openPeer?(context: PluginChannelContext & {
        linkedServerId: string;
    }, socket: PluginChannelSocket): {
        message?(data: string | Uint8Array, binary: boolean): void;
    } | void;
    open(context: PluginChannelContext, socket: PluginChannelSocket): {
        message?(data: string | Uint8Array, binary: boolean): void;
    } | void;
}
/** A conversation as a plugin with agent tools or channels sees it. */
export interface PluginSessionView {
    /** Servers granted by this conversation's current tool selection. */
    serverIds?: readonly string[];
    id: string;
    title?: string;
    projectId?: string;
    projectPath?: string;
    archived: boolean;
}
/** What a generated avatar is drawn from (docs/OWNER.md「随机头像」). */
export interface AvatarStyleRequest {
    /** The same request must give the same picture. */
    seed: string;
    /** Side of the square, in pixels; the core rasterizes at this size. */
    size: number;
    /** `#rrggbb` of the client's text color; draw lines and glyphs with it. */
    ink: string;
    /** `#rrggbb` of the client's background color; fill the square with it. */
    paper: string;
    /** The owner's name, passed only to a style declared `needsName`. */
    name?: string;
}
/** One style of generated avatar. Returns an SVG document; the core checks it (size, no script, no external reference) before it draws it, and never serves it. */
export interface AvatarStyleProvider {
    generate(request: AvatarStyleRequest): string | Promise<string>;
}
/** Bytes received across all model files in this installation, excluding runtime dependencies. */
export interface ModelInstallProgress {
    phase: 'preparing' | 'dependencies' | 'downloading' | 'verifying';
    receivedBytes: number;
}
/** Optional management surface. A hosted service needs no local installer. */
export interface ModelRuntime {
    readonly downloadBytes: number;
    /** Read on demand while install is running. */
    readonly installProgress?: Readonly<ModelInstallProgress>;
    install(signal: AbortSignal): Promise<void>;
    remove(): Promise<void>;
}
/** A service a plugin offers other plugins in the server process: the host hands the object over as it is, with no permission of its own. */
export interface PluginService {
    version: string;
    /** Bind an extension point to the dependent plugin's identity and activation lifetime. */
    forConsumer?(id: string, signal: AbortSignal): PluginService;
    [member: string]: unknown;
}
export interface ProcessOptions {
    cwd: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
    env?: NodeJS.ProcessEnv;
}
export interface ProcessResult {
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    truncated: boolean;
}
export interface GatewayModelsRequest {
    baseUrl: string;
    apiKey?: string;
    /** `anthropic` sends `x-api-key`; otherwise `Authorization: Bearer`. */
    auth?: 'bearer' | 'anthropic';
    timeoutMs?: number;
    signal?: AbortSignal;
    /** Expose the gateway's declared reasoning ladder as an `effort` option. */
    reasoningLevels?: boolean;
    /** When the listing is not at `<base>/v1/models`. */
    modelsPath?: string;
    headers?: Record<string, string>;
    select?: (entry: Record<string, unknown>) => boolean;
    /** Read the standard model directory of this protocol at `baseUrl` (its path, key header and entry shape); absent means `GET /v1/models`. */
    protocol?: GatewayProtocol;
}
export interface GatewayTextRequest {
    url: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
    maxBytes?: number;
    signal?: AbortSignal;
}
export interface GatewayTextResponse {
    status: number;
    text: string;
}
/** One file the phone uploaded for a plugin call, materialized onto this server's disk. */
export interface PluginDeviceCallFile {
    fileId: string;
    /** Absolute path of a durable, named copy the plugin may read or pass on. */
    path: string;
    mimeType: string;
    name: string;
}
/** The settled outcome of a `plugin.call` forwarded to a paired phone. */
export interface PluginDeviceCallResult {
    /** Phone dispatch and wait evidence for main-screen operations. A wait alone cannot verify an outcome. */
    receipt?: Record<string, unknown>;
    ok: boolean;
    /** The device the call actually went to, even when the request named none. */
    deviceId: string;
    /** The plugin's JSON result when the call succeeded. */
    result?: Record<string, unknown>;
    /** Machine code for a refused, unreachable or failed call. */
    code?: string;
    message?: string;
    /** Files the device attached; their bytes are already materialized at `path`. */
    files?: PluginDeviceCallFile[];
}
/** Which physical display a virtual-display op targets: the phone's main screen or the background virtual display. */
export type VirtualDisplayTarget = 'main' | 'virtual';
/** Quick-settings/shade surface an `action` op can open on the main screen. */
export type VirtualDisplayActionName = 'notifications' | 'quick_settings';
/** Live status of an Android phone's R4/T2 hidden background virtual display. */
export interface PluginVirtualDisplayStatus {
    deviceId: string;
    adbState: 'ready' | 'no-adb' | 'absent' | 'unauthorized';
    dexReady: boolean;
    running: boolean;
    displayId?: number;
    width?: number;
    height?: number;
    dpi?: number;
    trusted?: boolean;
    ownFocus?: boolean;
}
/** One captured frame from an Android phone's hidden background virtual display. */
export interface PluginVirtualDisplayFrame {
    deviceId: string;
    displayId: number;
    width: number;
    height: number;
    jpegBase64: string;
    timestampMs: number;
    secure: boolean;
    /**
     * True when the display has not rendered a frame newer than the request's `sinceTimestampMs`.
     * Such a result carries no JPEG (`width`/`height` are 0 and `jpegBase64` is empty).
     */
    unchanged?: boolean;
}
/** One launchable app the on-device virtual-screen plugin can list. */
export interface PluginVirtualDisplayApp {
    packageName: string;
    label: string;
}
/** Lifecycle state of a pushed VS2 stream, mirrored to the plugin channel. */
export type PluginVstreamState = 'live' | 'lost' | 'unavailable' | 'revoked';
/** Dimensions/codec of a live VS2 source. */
export interface PluginVstreamStateMeta {
    width: number;
    height: number;
    fps?: number;
    codec?: string;
}
/** Parameters for attaching to a pushed H.264 stream. */
export interface PluginVstreamRequest {
    deviceId?: string;
    target: VirtualDisplayTarget;
    maxEdge?: number;
    fps?: number;
    bitrate?: number;
}
/** Sink for VS2 frames and source state. `bufferedAmount` drives per-viewer backpressure. */
export interface PluginVstreamCallbacks {
    onFrame(vs2Bytes: Uint8Array): void;
    onState(state: PluginVstreamState, meta?: PluginVstreamStateMeta): void;
    bufferedAmount(): number;
}
/** Handle returned by {@link PluginVirtualDisplayHost.stream}; detach stops watching. */
export interface PluginVstreamHandle {
    detach(): void;
    requestIdr(): void;
}
/** A real-time pointer event sent over the low-latency input lane. Coordinates are 0..999. */
export interface PluginVstreamPointerRequest {
    deviceId?: string;
    target?: VirtualDisplayTarget;
    phase: 'down' | 'move' | 'up' | 'cancel';
    x: number;
    y: number;
}
/** Session-scoped R4/T2 background virtual display controls exposed to in-process plugins. */
export interface PluginVirtualDisplayHost {
    status(sessionId: string, deviceId?: string): Promise<PluginVirtualDisplayStatus>;
    launch(sessionId: string, req: {
        deviceId?: string;
        target?: VirtualDisplayTarget;
        packageName: string;
        component?: string;
        width?: number;
        height?: number;
        dpi?: number;
    }): Promise<{
        deviceId: string;
        displayId: number;
        packageName: string;
    }>;
    capture(sessionId: string, req?: {
        deviceId?: string;
        target?: VirtualDisplayTarget;
        maxEdge?: number;
        quality?: number;
        sinceTimestampMs?: number;
    }): Promise<PluginVirtualDisplayFrame>;
    tap(sessionId: string, req: {
        deviceId?: string;
        target?: VirtualDisplayTarget;
        x: number;
        y: number;
        holdMs?: number;
    }): Promise<void>;
    drag(sessionId: string, req: {
        deviceId?: string;
        target?: VirtualDisplayTarget;
        points: Array<{
            x: number;
            y: number;
        }>;
        durationMs?: number;
    }): Promise<void>;
    key(sessionId: string, req: {
        deviceId?: string;
        target?: VirtualDisplayTarget;
        keyCode: number;
    }): Promise<void>;
    /** Type text into the focused field on the target display. */
    text?(sessionId: string, req: {
        deviceId?: string;
        target?: VirtualDisplayTarget;
        text: string;
    }): Promise<void>;
    /** Rotate the target display; returns its new dimensions. */
    rotate?(sessionId: string, req?: {
        deviceId?: string;
        target?: VirtualDisplayTarget;
    }): Promise<{
        displayId: number;
        width: number;
        height: number;
    }>;
    /** Open a system surface such as the notification shade or quick settings. */
    action?(sessionId: string, req: {
        deviceId?: string;
        target?: VirtualDisplayTarget;
        name: VirtualDisplayActionName;
    }): Promise<void>;
    /** List launchable apps on the phone (package + display label) via the virtual-screen plugin. */
    listApps(sessionId: string, deviceId?: string): Promise<PluginVirtualDisplayApp[]>;
    /**
     * Attach to the zero-copy VS2 H.264 push fan-out for one target. Optional for backward
     * compatibility: hosts without a MediaHub leave it undefined and plugins keep the JPEG path.
     */
    stream?(sessionId: string, req: PluginVstreamRequest, callbacks: PluginVstreamCallbacks): Promise<PluginVstreamHandle>;
    /**
     * Send a real-time pointer event over the device input fast lane. Resolves `true` when the
     * lane accepted it and `false` when no input socket is connected (caller falls back to RPC).
     */
    pointer?(sessionId: string, req: PluginVstreamPointerRequest): Promise<boolean>;
    stop(sessionId: string, deviceId?: string): Promise<void>;
}
/** Read-only Git inspection over a registered Riffet project, exposed to trusted in-process plugins. */
export interface PluginGitReader {
    head(projectId: string): Promise<GitHead>;
    branch(projectId: string): Promise<BranchInfo>;
    status(projectId: string): Promise<GitStatus>;
    remotes(projectId: string): Promise<Array<{
        name: string;
        url: string;
    }>>;
    diff(projectId: string, path: string, options?: {
        scope?: 'working' | 'staged' | 'base';
    }): Promise<GitDiff>;
}
/** What an in-process plugin may ask of the paired phones bound to a conversation. */
export interface PluginDevicesHost {
    /** Only the latest main-screen reference in this bound conversation. Never reads the phone or grants control. */
    currentFrame?(sessionId: string, deviceId?: string): {
        deviceId: string;
        frameId: string;
        packageName?: string;
        width?: number;
        height?: number;
        frameWait: boolean;
        returnWait: boolean;
    } | undefined;
    /** The snapshot's devices that are still paired; a revoked device is dropped. */
    listForSession(sessionId: string): DeviceInfo[];
    /**
     * Forwards a generic `plugin.call` to a phone the conversation selected and that allows control.
     * `deviceId` omitted selects the only bound device; with several it is required. The host rejects a
     * device the session did not bind or one with control off, and materializes attached files through
     * the same attachment path as every other device tool.
     */
    invokePlugin(request: {
        sessionId: string;
        deviceId?: string;
        pluginId: string;
        op: string;
        args?: Record<string, unknown>;
        timeoutSeconds?: number;
        signal?: AbortSignal;
    }): Promise<PluginDeviceCallResult>;
    /** R4/T2 hidden background virtual display controls for paired Android phones bound to the session. */
    virtualDisplay?: PluginVirtualDisplayHost;
}
export interface PluginHost {
    /** Paired phones bound to the calling conversation; in-process packages only. */
    devices?: PluginDevicesHost;
    /** Available only to the built-in account plugin explicitly bound to this backend. */
    accountUsage?: {
        targets(): Array<{
            id: string;
            name: string;
        }>;
        read(id: string, options?: {
            refresh?: boolean;
        }): Promise<AccountUsageSnapshot>;
    };
    readonly id: PluginManifest['id'];
    /** Bounded, attributed host logs; implementations redact configured secrets before persisting. */
    logger?: {
        debug(message: string): void;
        info(message: string): void;
        warn(message: string): void;
        error(message: string): void;
    };
    /** `<stateDir>/plugin-data/<id>`, created private on first call. */
    stateDir(): Promise<string>;
    /** Saved values of the manifest's `text` settings. */
    settings(): Readonly<Record<string, string>>;
    /** Saved `secret` settings plus whatever the plugin stores itself. Never sent to clients. */
    secrets: {
        get(name: string): string | undefined;
        set(name: string, value: string | null): Promise<void>;
    };
    /** An isolated package may run only its declared `executables` (`process.exec`); the host runs them outside the sandbox in the package's state directory and ignores `options.cwd`. */
    runProcess(file: string, args: string[], options: ProcessOptions): Promise<ProcessResult>;
    /** Absolute path of a CLI, searched beyond the daemon's PATH; `undefined` when it is not installed. */
    resolveCli(command: string, env?: NodeJS.ProcessEnv): string | undefined;
    gateway: {
        /** Throws on an unreachable or rejecting gateway; an empty directory is an empty list. */
        fetchModels(request: GatewayModelsRequest): Promise<ModelInfo[]>;
        /** Read-only HTTP GET to an authorized gateway endpoint (no redirects, bounded size). */
        fetchText?(request: GatewayTextRequest): Promise<GatewayTextResponse>;
        /** `baseUrl` with a version segment, unless it already ends in one. */
        baseUrl(url: string, segment?: string): string;
        /** `url` without a trailing version segment. */
        rootUrl(url: string): string;
        effortOption(levels: readonly string[], declaredDefault?: string): ModelConfigOption | undefined;
    };
    /** After a credential changes, so pickers fetch again. */
    invalidateModelCatalogs(): void;
    /** Whether a saved profile names this model source, so `detect()` can keep on what a profile already relies on. */
    modelSourceInUse?(id: string): boolean;
    /** The profiles of an Agent this plugin provides as the user has them configured (`config` included), for a check that runs without a session. Empty when the host keeps none. */
    agentProfiles?(backendId: NativeBackendId): AgentProfile[];
    /**
     * Starts a task of one of this plugin's own task providers through the task service, so it is the host's task (log, lock,
     * cancel, a plan of an installed package confirmed first) and not a process of the plugin's. `providerId` may be left out when the
     * plugin declares one provider. A failure is the task service's own error, which a command passes on to its caller.
     * Absent for isolated installed packages, whose host does not offer it.
     */
    tasks?: {
        start(projectId: string, actionId: string, params?: TaskParams, options?: {
            providerId?: string;
            confirm?: string;
        }): Promise<Task>;
    };
    /**
     * A service of a plugin this one lists in `requires` (`Contributions.services`), when that plugin is on and its `version`
     * satisfies the semver `range`. `undefined` when it is off, the version does not match, the service does not exist or the
     * dependency is optional and absent; asking for a plugin not in `requires` throws. Isolated packages have only the
     * scoped speech provider bridge described in SpeechProviderService. Other service objects stay in process.
     */
    services?: {
        get<T extends PluginService = PluginService>(pluginId: string, name: string, range: string): T | undefined;
    };
    /**
     * Conversations, for a plugin that declares `agentTools` or `channels`; absent otherwise. `wake` sends `note` into the
     * conversation as its next turn (as a one-time wake-up does); `notify` shows a notice on the user's clients.
     */
    sessions?: {
        get(sessionId: string): PluginSessionView | undefined;
        /** The personal assistant's active main conversation id, if one exists. Absent on a host that predates it. */
        assistantMainSessionId?(): string | undefined;
        /** Active main conversation id of a continuous standing team member, if one exists. Absent on a host that predates it. */
        memberMainSessionId?(memberId: string): string | undefined;
        wake(sessionId: string, note: string): void;
        notify(sessionId: string, notice: {
            title?: string;
            body: string;
        }): void;
        /**
         * Saves an image as one of Riffet's own attachments and returns its absolute `path`: a tool result that names that path
         * is shown by the conversation's timeline on every client, which an inline image over 40 KB is not. Old files are pruned
         * with the other attachments. Absent on a host that predates it.
         */
        saveImage?(sessionId: string, image: {
            name: string;
            mimeType: string;
            data: Buffer;
        }): Promise<{
            id: string;
            path: string;
        }>;
    };
    /**
     * Read-only code navigation over a project's Kotlin / Java / Android sources (docs/CODE-STUDIO.md), for a plugin that
     * declares `agentTools`; absent otherwise and on a host that predates it. Every path is project-relative and checked
     * against the project: nothing outside it is read. Lines and columns are 1-based. A `building` or `failed` index answers
     * with its state and no items, and a reference search that could not cover every file says `complete: false`: neither
     * means the symbol does not exist.
     */
    code?: PluginCodeNavigation;
    /** Read-only Git inspection over registered Riffet projects. In-process packages only; absent on older hosts. */
    git?: PluginGitReader;
    /** Notifies mounted views of this plugin that cached query data changed (`plugin.data` bridge push). Absent on a host that predates it. */
    views?: {
        invalidate(topic?: string): void;
    };
    /**
     * Tells the personal assistant something happened (docs/ASSISTANT.md §7.3). `topic` is one of this plugin's
     * `contributes.assistantEvents` ids (`<pluginId>/<name>`); anything else throws. Every open delegation subscribed to
     * the topic starts a background run with `payload` (JSON, at most `ASSISTANT_BUDGET.pluginEventBytes` serialized; a
     * larger one throws) in its brief. `options.key` (at most 128 characters) names the event: a delegation skips an event whose
     * key is the one it last ran for, so emitting the same event twice in a row starts one run; keys further back are not
     * remembered, so give each occurrence its own key (a date, an id). Without it the key is a hash of topic and payload.
     * Events are not kept: one emitted while the server is starting or down, with the plugin off, or with no delegation
     * subscribed, is gone (an off plugin's emit throws). In-process packages
     * (built-in, development, explicitly trusted installs) only; absent on a host that predates it.
     */
    assistant?: {
        emit(topic: string, payload?: unknown, options?: {
            key?: string;
        }): void;
    };
    /**
     * Asks the owner to approve a pending write in the 收件箱 (docs/TASK-BOARD.md §7; the web lists it, a phone gets a push);
     * the choice reaches `contributes.approvals.decide`. `id` is scoped to this plugin and idempotent: requesting an open id
     * changes nothing, so a plugin may request again after a restart. Open approvals are kept across restarts, and drop out
     * when `expiresAt` passes, when `withdraw`n, and when the plugin is turned off or uninstalled. At most
     * `PLUGIN_APPROVAL_BUDGET.openPerPlugin` are open per plugin; a further request, or one over the field limits, throws.
     * Scope `global`: only the entry server's owner sees them. In-process packages only; absent on a host that predates it.
     */
    approvals?: {
        request(request: PluginApprovalRequest): void;
        withdraw(id: string): void;
    };
    /**
     * One completion on a model the user chose in Riffet, so the plugin keeps no key of its own: a system prompt and one
     * user message in, the text back. With `use`, one of the plugin's own `modelUses`, it runs on the model chosen for that
     * use on the 辅助模型 settings page, or on its declared `fallback` (`default` auxiliary model or `chat`); without, on
     * the model chosen for 快速对话. When there is none it rejects with 409 `PLUGIN_MODEL_NOT_CHOSEN` (`details.use` names
     * the use), and a client offers to choose one. The text the plugin sends goes to that model's provider. In-process
     * packages only; absent for isolated installed packages and on a host that predates it.
     */
    models?: {
        complete(request: ModelCompletionRequest): Promise<string>;
        stream?(request: ModelStreamRequest): Promise<string>;
        /** HTTP auxiliary models available to this trusted host; never contains credentials. */
        listTargets?(): Promise<PluginModelTarget[]>;
        /** One tool-free request to an explicit, currently available target. */
        generate?(request: PluginGenerationRequest): Promise<PluginGenerationResult>;
    };
    /**
     * Lists available Agents, Team Members (`AgentMember`) and open projects, and runs a full agent turn returning its
     * final Markdown answer and `sessionId` (docs/PLUGIN_ARCHITECTURE.md). The conversation is real and inspectable in
     * Riffet. In-process packages only (built-in, development, explicitly trusted installs); absent for isolated installs
     * and on a host that predates it.
     */
    agents?: PluginAgentHost;
    /** Owner-authorized local workflows. Trusted in-process plugins only. */
    workflows?: PluginWorkflowHost;
    /**
     * Peer server links (docs/SERVER-LINKS.md): inspect, join, update, remove, call peer endpoints, and open loopback
     * TCP tunnels to `127.0.0.1:<port>` on an inbound-enabled peer over the encrypted mTLS + HTTP/2 link. In-process
     * packages only (built-in, development, explicitly trusted installs); absent for isolated installs and older hosts.
     */
    links?: PluginLinksHost;
    /** A failure with optional interpolation values. Isolated packages can report their own codes. */
    error(code: string, message: string, statusCode?: number, params?: TextParams): Error;
}
export interface PluginLinkStream {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    stream: import('node:stream').Readable;
    destroy(): void;
}
export interface PluginLinksHost {
    /** Connect to an opted-in peer handler over an authenticated server link. Closing either end cancels the channel. */
    openChannel?(serverId: string, channel: string, sessionId: string, receiver: PluginChannelSocket, signal: AbortSignal): Promise<PluginChannelSocket>;
    list(): LinkInfo[];
    servers(): ServerInfo[];
    onChange(listener: () => void): () => void;
    join(request: LinkJoinRequest): Promise<LinkInfo>;
    update(serverId: string, change: LinkUpdateRequest): LinkInfo;
    remove(serverId: string): Promise<void>;
    requestJson<T = unknown>(serverId: string, method: 'GET' | 'POST', path: string, body?: unknown, options?: {
        signal?: AbortSignal;
        timeoutMs?: number;
        origin?: string;
    }): Promise<T>;
    requestStream(serverId: string, method: 'GET' | 'POST' | 'PUT', path: string, options?: {
        headers?: Record<string, string>;
        body?: import('node:stream').Readable | Buffer;
        signal?: AbortSignal;
        timeoutMs?: number;
        origin?: string;
    }): Promise<PluginLinkStream>;
    openLoopback(serverId: string, port: number): import('node:stream').Duplex;
}
export interface PluginAgentBackendSummary {
    id: NativeBackendId;
    label: string;
    available: boolean;
    defaultModel?: string;
    /** The default profile's consultation permission. Missing when read-only consultation is unavailable. */
    consultPermission?: string;
    supportsStopOnAbort?: boolean;
}
export interface PluginAgentMemberSummary {
    id: string;
    name: string;
    description?: string;
    scope: 'global' | 'personal' | 'project';
    projectIds?: string[];
    /** Active main conversation id for continuous standing members, when one exists. */
    mainSessionId?: string;
    backendId?: NativeBackendId;
    model?: string;
}
export interface PluginAgentProjectSummary {
    id: string;
    name: string;
    cwd: string;
}
export interface PluginAgentTarget {
    /** Run as a Riffet Team Member (uses its AGENTS.md, memory, skills, MCP, and default agent/model). */
    memberId?: string;
    /** Or run with a specific Agent backend (e.g. `claude`, `codex`, `cursor`) and optional profile/model. */
    backendId?: NativeBackendId;
    profileId?: string;
    model?: string;
    /** Required when running without `memberId`; optional override for project-scoped members. */
    projectId?: string;
    /** Optional permission mode override (e.g. `read-only`, `dontAsk`). */
    approval?: string;
    /** Continue an existing non-archived session instead of creating a new one. */
    sessionId?: string;
    /** Optional title when opening a fresh session. */
    title?: string;
}
export interface PluginAgentRunProgress {
    sessionId: string;
    runId: string;
    status: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
    /** Current accumulated assistant Markdown answer for this turn. */
    answer: string;
    /** Currently active tool name or activity summary, if any. */
    activeTool?: string;
    /** Count of completed/running tool or thinking steps so far. */
    stepCount?: number;
}
export interface PluginAgentRunRequest {
    target: PluginAgentTarget;
    /** Full prompt text (may combine custom instructions, external context, and user input). */
    prompt: string;
    /** Optional idempotency key for this turn; defaults to a generated UUID. */
    commandId?: string;
    /** Max wait before aborting the wait (default 5 min, max 15 min). */
    timeoutMs?: number;
    signal?: AbortSignal;
    /** False keeps a new plugin conversation out of the main list. Continuing a session preserves its visibility. */
    listed?: boolean;
    /** For a new conversation only. On abort or timeout, also request a stop for this exact command. */
    stopOnAbort?: boolean;
    /** Observe changes to this turn while waiting for the result. */
    onProgress?: (progress: PluginAgentRunProgress) => void;
}
export interface PluginAgentRunResult {
    sessionId: string;
    runId: string;
    status: 'completed' | 'failed' | 'cancelled' | 'interrupted';
    /** Clean final assistant Markdown answer from the turn's timeline. */
    answer: string;
    error?: string;
    /** Resolved model and metering available in the run ledger when the turn ended. */
    model?: string;
    usage?: PluginModelUsage;
}
/** The plugin sees only outputs from its own runs, never the plan or the underlying sessions. */
export interface PluginWorkflowResult {
    id: string;
    status: 'running' | 'waiting' | 'paused' | 'completed' | 'failed' | 'cancelled';
    outputs: Array<{
        stepId: string;
        text: string;
        deliveryVersionId?: string;
    }>;
}
export interface PluginWorkflowHost {
    list(projectId: string): Array<{
        id: string;
        version: number;
        name: string;
    }>;
    /** Pin the version returned by list and keep requestId stable across retries. */
    start(request: {
        projectId: string;
        definitionId: string;
        version: number;
        input: string;
        requestId: string;
    }): PluginWorkflowResult;
    get(id: string): PluginWorkflowResult;
    /** Read only an automatic delivery explicitly granted for a completed run started by this plugin. */
    deliveryFiles?(runId: string, versionId: string, offset?: number): Promise<{
        files: Array<{
            path: string;
            status: 'created' | 'modified' | 'deleted';
            added?: number;
            removed?: number;
            binary?: boolean;
        }>;
        total: number;
    }>;
    deliveryDiff?(runId: string, versionId: string, path: string): Promise<{
        path: string;
        before: string | null;
        after: string | null;
        binary: boolean;
        complete?: boolean;
    }>;
}
export interface PluginAgentHost {
    listBackends(): Promise<PluginAgentBackendSummary[]>;
    /** Read the chosen Agent's default profile lazily. Listing models can start the CLI. */
    listModels?(backendId: NativeBackendId, projectId?: string): Promise<ModelInfo[]>;
    listMembers(): PluginAgentMemberSummary[];
    listProjects(): PluginAgentProjectSummary[];
    run(request: PluginAgentRunRequest): Promise<PluginAgentRunResult>;
}
/** `host.code`. `projectId` is a project of this server; an agent tool passes its context's. */
export interface PluginCodeNavigation {
    status(projectId: string): Promise<CodeIndexStatus>;
    /** Declarations matching `q`, best first; `types` limits them to classes, interfaces, objects, enums and annotations. */
    search(projectId: string, q: string, options?: {
        types?: boolean;
        limit?: number;
    }): Promise<CodeSymbolResults>;
    /** Where `word` at `line` of `path` is declared. Without `column` the word's first occurrence on that line is used. */
    definition(projectId: string, query: {
        path: string;
        line: number;
        column?: number;
        word: string;
    }, signal?: AbortSignal): Promise<CodeDefinitions>;
    references(projectId: string, query: {
        path: string;
        word: string;
        scope: 'module' | 'project';
    }, signal?: AbortSignal): Promise<CodeReferences>;
    outline(projectId: string, path: string): Promise<CodeOutline>;
    /** Fuzzy path search across the project, honoring `.gitignore` and security boundaries. */
    findFiles?(projectId: string, q: string, options?: {
        path?: string;
        limit?: number;
    }): Promise<FileEntry[]>;
    /** Indexed full-text or regular-expression search across the project with explicit completeness reporting. */
    grep?(projectId: string, query: {
        q: string;
        path?: string;
        caseSensitive?: boolean;
        word?: boolean;
        regex?: boolean;
        include?: string;
        exclude?: string;
        limit?: number;
    }, signal?: AbortSignal): Promise<SearchResults>;
}
export interface PluginModelTarget {
    /** Opaque. Resolve again after a profile or catalog change. */
    id: string;
    label: string;
    backendId: NativeBackendId;
    model: string;
    /** Grouping key for the model menu, never a credential or endpoint. */
    providerId?: string;
    providerName?: string;
    /** Values the gateway protocol accepts. A particular model may support fewer. */
    efforts?: string[];
}
/** Provider token counts, when known. Input excludes cache reads and writes. */
export interface PluginModelUsage {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
}
export interface PluginGenerationRequest extends Omit<ModelCompletionRequest, 'use'> {
    targetId: string;
    effort?: string;
}
export interface PluginGenerationResult {
    text: string;
    /** The model reported by the provider. */
    model?: string;
    usage?: PluginModelUsage;
    /** The output budget ended the answer. Metering still counts. */
    cutOff?: boolean;
}
/** What `host.models.complete` sends. Thinking is off where the protocol allows; a reply cut off at `maxOutputTokens` rejects. */
export interface ModelCompletionRequest {
    /** One of the plugin's own `modelUses` ids; another plugin's is refused (403 `PLUGIN_MODEL_USE_FOREIGN`). */
    use?: string;
    system: string;
    content: string;
    /** At most 16,000. */
    maxOutputTokens: number;
    /** Default 60 seconds, at most 120. */
    timeoutMs?: number;
    signal?: AbortSignal;
}
/** What `host.models.stream` sends: the same completion, with `onDelta` called as answer text arrives. */
export interface ModelStreamRequest extends ModelCompletionRequest {
    onDelta(text: string): void;
}
/** What a command runs with. `projectId` and `sessionId` have been checked by the server against the command's scope and the caller. */
export interface CommandContext {
    readonly projectId?: string;
    readonly sessionId?: string;
    /** Validated against the declaration's `params`, defaults filled in. */
    readonly args: Readonly<Record<string, string | number | boolean>>;
    /** The approval a caller sent for a plan of a task this command starts; pass it on as `host.tasks.start`'s `confirm`. */
    readonly confirm?: string;
    /** The message it was chosen for, for a command listed in the `message` menu; the server has checked its length. Answer it with a `text` result. */
    readonly message?: CommandMessage;
    /** The text selected in an answer, for a command listed in the `selection` menu; the server has checked its length. Answer it with a `text` result. At most one of `message` and `selection` is set. */
    readonly selection?: CommandSelection;
    /** The caller's language as a BCP-47 tag, such as `zh-Hans`, when the client sent one. */
    readonly locale?: string;
    /** Streams incremental Markdown (`text` result) to callers that accept SSE; the final returned `{ kind: 'text', text, title }` remains authoritative. */
    readonly onTextDelta?: (delta: string, title?: LocalizedText) => void;
    /** Aborts when the plugin is turned off, or the command takes too long. */
    readonly signal: AbortSignal;
}
export interface CommandHandler {
    run(context: CommandContext): Promise<PluginCommandResult>;
}
export type { GatewayProtocol };
/** The older, per-CLI way to say what a source serves; `kit/gateway.ts` maps it to the protocol it stands for. */
export type ModelSourceBackend = 'claude' | 'codex';
/** Where one protocol of a source is reached. */
export interface SourceEndpoint {
    /** What the consuming CLI appends its wire path to: Anthropic Messages is the root (`/v1/messages` follows), Responses and Chat carry their version segment. */
    baseUrl: string;
    /** Sent with every model request over this protocol. */
    headers?: Record<string, string>;
}
/** What a profile may override of a source's defaults. */
export interface SourceOverrides {
    apiEndpoint?: string;
    apiKey?: string;
}
export type SourceCredential = {
    kind: 'static';
    key: string;
} | {
    kind: 'command';
    command: string;
    args: string[];
};
export interface ResolvedSource {
    /** Where each protocol the source serves is reached. A driver reads it through `sourceEndpoint`, which also answers from the three older members below. */
    endpoints?: Partial<Record<GatewayProtocol, SourceEndpoint>>;
    /** Older form of `endpoints['anthropic-messages'].baseUrl`: the root Claude Code appends `/v1/messages` to. */
    claudeBaseUrl?: string;
    /** Older form of `endpoints['openai-responses'].baseUrl`: the base Codex appends its wire path to, version segment included. */
    codexBaseUrl?: string;
    /** Already accounts for the profile's own key: a source that honours an override returns it here. */
    credential?: SourceCredential;
    /** Older form of an endpoint's `headers`, per backend. */
    headers?: Partial<Record<ModelSourceBackend, Record<string, string>>>;
    disableWebsockets?: boolean;
    /** Why the source cannot be used right now. Never contains a credential. */
    reason?: string;
}
export interface ModelSourceProvider {
    /** Cheap local check of this source only. Never sign in, start a relay, prepare or contact a gateway. */
    status?(): ModelSourceStatus | Promise<ModelSourceStatus>;
    /**
     * Opaque, non-secret identity of a complete usage report shared by sources of this plugin.
     * Read local state only. Return undefined when signed out or uncertain to bypass caching.
     * Omit the method for the default per-source cache. Never used for overridden connections.
     */
    usageKey?(): string | undefined | Promise<string | undefined>;
    /** A source supplies a connection; an adapter adds gateway behavior to a profile's existing API connection. Omitted means source. */
    role?: 'source' | 'adapter';
    /** Stored in a profile's `modelSource`: `/^[a-z0-9][a-z0-9.-]{0,63}$/`, unique across integrations. */
    id: string;
    label: string;
    /** The gateway protocols the source serves; an Agent whose `consumesProtocols` share one is offered it. */
    protocols?: readonly GatewayProtocol[];
    /** Older form of `protocols`, read only when `protocols` is absent. */
    backends?: readonly ModelSourceBackend[];
    /** Used when the profile leaves its address empty. */
    defaultEndpoint?: string;
    /** What a profile may override. Absent means both; a client hides the rest. */
    overridable?: ReadonlyArray<keyof SourceOverrides>;
    /** An action of the same plugin that signs in to this source. */
    loginAction?: string;
    /** Shown with the source in a profile editor, such as how to sign in outside Riffet. */
    hint?: {
        text: string;
        command?: string;
    };
    /** Synchronous: the drivers build a launch environment synchronously. */
    resolve(overrides: SourceOverrides): ResolvedSource;
    /**
     * Gets `resolve(overrides)` ready: the host awaits it before a catalog or usage read for the same overrides. A source that
     * runs out of process cannot answer `resolve` from another process, so its proxy returns the value `prepare` last
     * fetched for these overrides (a `reason` until the first one), and refreshes it in the background when it is old.
     */
    prepare?(overrides: SourceOverrides): Promise<void>;
    /**
     * The models the source serves over `protocol`, one the source declares. `backend` is the older, per-CLI name of
     * that protocol, present only for `anthropic-messages` (`claude`) and `openai-responses` (`codex`).
     */
    catalog(backend: ModelSourceBackend | undefined, overrides: SourceOverrides, protocol: GatewayProtocol): Promise<ModelInfo[]>;
    /**
     * Quota and load for these credentials, independent of the Agent consuming this source.
     * A failed read must reject rather than report zero or unlimited quota.
     * Percentages, windowMinutes and quota.remaining/limit must be nonnegative Int32 integers
     * (windowMinutes must be positive); dailyQuota.remaining/limit and credit balances may be fractional.
     * Times must be UTC ISO 8601 (Z); the isolated host also accepts and normalizes timezone offsets.
     */
    usage?(overrides: SourceOverrides): Promise<NativeBackendUsage>;
}
export interface ShareIdentity {
    username: string;
    profile?: string;
}
export interface PublishedPreview {
    id: string;
    url: string;
    expiresAt?: string;
    deploymentId?: string;
}
/** Publisher failures localized by the host, including publishers distributed outside the host repository. */
export type SharePublisherErrorCode = 'INVALID_SHARE_ALIAS' | 'SHARE_ALIAS_EXISTS' | 'SHARE_CLI_MISSING' | 'SHARE_CLI_TIMEOUT' | 'SHARE_LIST_INCOMPLETE' | 'SHARE_LOGIN_REQUIRED' | 'SHARE_PERMISSION_DENIED' | 'SHARE_PLATFORM_UNAVAILABLE';
/** Where a share package goes. The core owns the package, the alias and the receipts; credentials stay with the publisher. */
export interface SharePublisher {
    /** Pure synchronous display-link projection for existing receipts; must not perform I/O. */
    publicUrl?(alias: string): string;
    label: string;
    /** Who can open a published page. */
    audience: string;
    capability(options?: {
        fresh?: boolean;
    }): Promise<ShareCapability>;
    deploy(directory: string, alias: string, expiryDays: number, identity: ShareIdentity, override: boolean): Promise<PublishedPreview>;
    find(alias: string, identity: ShareIdentity): Promise<PublishedPreview | undefined>;
    remove(previewId: string, identity: ShareIdentity): Promise<void>;
    /** Whether the page at `alias` serves the package with this hash. */
    verify(alias: string, hash: string): Promise<boolean>;
}
export interface RuntimeContext {
    sessionId: string;
    /** The native process's launch identity; an attachment is only recovered under the same one. */
    fingerprint: string;
    profileConfig: Readonly<Record<string, unknown>>;
    /** Private directory for this backend's attachments. */
    directory: string;
    /** What `control` returns has changed; the core reads it again and republishes the session. */
    onChange(): void;
}
/** The control a sidecar shows on its conversation; the core adds `owner`. */
export type RuntimeControl = Omit<NativeRuntimeControl, 'owner'>;
/** A sidecar bound to one native process, such as a routing proxy. */
export interface RuntimeAttachment {
    /** Persisted with the native process, so a later server can `recover` it. */
    readonly id: string;
    /** Merged into the native process's environment at spawn. */
    readonly launchEnv: Record<string, string>;
    /**
     * The control for the conversation's current model, read synchronously at every publish; must not
     * do I/O. Absent, or `undefined`, shows nothing.
     */
    control?(input: {
        model?: string;
    }): RuntimeControl | undefined;
    /**
     * Runs an action `control` offered. Reject with `host.error('RUNTIME_CONTROL_CHANGED', …, 409)` when
     * `revision` is no longer current; any `host.error` reaches the client as it is.
     */
    act?(input: {
        action: string;
        revision: string;
        model?: string;
    }): Promise<void>;
    bindNative(input: {
        address: string;
        pid?: number;
        nativeSessionId?: string;
    }): Promise<void>;
    /** Stops observing; the attachment keeps serving a native process that outlives this server. */
    detach(): void;
    stop(): Promise<void>;
}
export interface NativeRuntimeHook {
    backendId: NativeBackendId;
    /** Before the native process spawns. `undefined` leaves it alone; so does a rejection, reported as unavailable. */
    prepare(context: RuntimeContext): Promise<RuntimeAttachment | undefined>;
    /** For a native process that outlived the previous server. */
    recover(context: RuntimeContext & {
        id: string;
        address: string;
    }): Promise<RuntimeAttachment | undefined>;
}
/** Any step but `show-code`, which the host builds from a `DeviceFlow`. */
export type ActionOutcome = Exclude<ActionStep, {
    kind: 'show-code';
}>;
/**
 * A started device-code login. The host shows the code under a flow id of its own and calls `poll`
 * for it, so the device code never leaves the server.
 */
export interface DeviceFlow {
    kind: 'device-flow';
    /** Optional browser authorization URL. Omit for QR-only sign-in flows that supply `qrText`. */
    verificationUri?: string;
    /** Optional payload encoded into the QR code instead of `verificationUri` (e.g. app-scanned login tokens). */
    qrText?: string;
    userCode?: string;
    intervalMs: number;
    /** Epoch milliseconds. */
    expiresAt: number;
    poll(): Promise<ActionOutcome>;
}
export interface ActionHandler {
    label: string;
    kind: 'run' | 'device-flow';
    run(): Promise<ActionOutcome | DeviceFlow>;
}
export type DoctorStatus = 'ok' | 'warn' | 'fail';
export interface DoctorCheck {
    id: string;
    label: string;
    status: DoctorStatus;
    detail: string;
    fix?: string;
    /** An Agent's check sets it when its CLI is on this machine; `riffet doctor` reports "no agent CLI" only when no check did. */
    installed?: boolean;
    /** @deprecated Ignored now that `riffet-mux` is the sole terminal host; kept for 1.0.0 plugin compatibility. */
    requiresTmux?: false;
}
/**
 * One project as a task provider sees it: read-only, confined to the project root by the host's
 * realpath checks (a path that leaves it throws), and never an absolute path. The host resolves the
 * working directory of a task from the project; a plan only names one inside it.
 */
export interface ProjectContext {
    readonly id: string;
    readonly name: string;
    /** `relPath` is project-relative; `''` is the root. */
    exists(relPath: string): Promise<boolean>;
    /** Up to `maxBytes` of a regular file as text, or `undefined` when it is missing or not a file. */
    readText(relPath: string, maxBytes: number): Promise<string | undefined>;
    /** The entry names of a directory (not paths), at most a few thousand; empty when it is missing. */
    list(relDir: string): Promise<string[]>;
}
/** What a provider may ask of the host while reading a log. */
export interface DiagnosticsContext {
    /** An absolute or project-relative path from the log as a project-relative one, or `undefined` for a path outside the project. */
    relativize(path: string): string | undefined;
}
/** Presentation (`group`, `primary`, `icon`, `confirm`, `log`) is optional; a host that predates a field ignores it. */
export interface TaskActionSpec extends TaskActionPresentation {
    /** `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`, unique within the provider. */
    id: string;
    title: LocalizedText;
    /** The values the action takes. A request carrying any other key or kind is refused before `plan`. */
    params?: TaskParamField[];
}
/** The command of one task: fixed when the task starts and kept by the host, whatever happens to the plugin afterwards. */
export interface TaskPlan {
    /** A bare command found on PATH (`gradle`), or `./path` inside the project (`./gradlew`). Never absolute, never containing `..`. */
    file: string;
    args: string[];
    /** Project-relative; defaults to the project root. */
    cwd?: string;
    /** Added to the server's environment, which carries the user's PATH, JAVA_HOME and ANDROID_HOME. */
    env?: Record<string, string>;
    /** A task of the same project with the same lock may not start while one runs; none means the task never waits on another. */
    lock?: string;
    /** Defaults to the main command. `tree` requires an exclusive task scope and waits for all its processes to exit. */
    completion?: 'command' | 'tree';
    /** Project-relative globs (`*`, `?`, `**`) of files to register as artifacts after a successful run. */
    artifacts?: string[];
}
export interface TaskProvider {
    /** `<pluginId>/<name>`, declared in the manifest. */
    id: string;
    /** Whether this project is one the provider serves. Reads marker files only: it runs whenever actions are listed. */
    detect(project: ProjectContext): Promise<boolean>;
    actions(project: ProjectContext): Promise<TaskActionSpec[]>;
    plan(actionId: string, params: TaskParams, project: ProjectContext): Promise<TaskPlan>;
    /** Reads the end of the log (at most 512 KB, starting at a line) after the task ends. Skipped when the plugin is off by then. */
    diagnostics?(logTail: string, context: DiagnosticsContext): TaskDiagnostic[] | Promise<TaskDiagnostic[]>;
}
