# Riffet team and members

> 中文版：[TEAM.zh-CN.md](./TEAM.zh-CN.md)

Date: 2026-11-25. Status: design draft evolving and replacing the singleton Assistant in [ASSISTANT.md](ASSISTANT.md).

This design generalizes the singleton Assistant into a team of standing members (`AgentMember`) that can be created freely and configured with scoped capabilities: personal domain experts (such as investing) and project-dedicated roles (such as QA, release, and SCM packaging) share the same foundation while keeping independent responsibilities, memories, models, and tool isolation.

## 1. Problem and positioning

### 1.1 Why replace the singleton Assistant

Heavy, cross-domain use of a singleton Assistant runs into three structural bottlenecks:

1. **Diluted attention and stance**: Handling portfolio reviews, code reviews, and daily errands inside one main conversation and one `memory/` directory mixes context noise and mental habits; a QA role meant to challenge work independently should not share the same compliant execution mindset as a delivery-focused developer.
2. **Repeated workflows trapped in decaying long sessions**: Recurring jobs that combine accumulated environment facts with on-the-spot judgment—such as cross-environment packaging (SCM / release)—force users to keep one ordinary session alive indefinitely, accumulating noise, driving up cost, and losing critical parameters on compaction.
3. **Inability to scope permissions and memory by role**: An all-purpose assistant holds personal memory, views of every project, external MCPs, and workbench settings; adding any high-risk external tool gives it a global blast radius.

### 1.2 Three orthogonal layers

Team does not replace Automations or IM bots. The three are orthogonal layers that compose freely:

| Layer | Metaphor | Responsibility | UI label | Code entity |
| --- | --- | --- | --- | --- |
| Entry | Who reaches out | Web, Mac, mobile, Feishu / Telegram channels | Client / Bot | `Channel` |
| Trigger | Alarm clock | Schedules (`cron`), manual templates, follow-ups, external signals (webhooks, etc.) | Automation | `Automation` |
| Standing role | Steward | Fixed responsibilities, isolated long-term memory, default model and capability boundaries | **Team / Member** | `AgentMember` |

- A bot (Feishu / Telegram account or group) can bind to any project or any member without restriction.
- Automations (alarm clocks) retain their lightweight role; this design leaves Automations unchanged, with a future extension to wake a specified member (including via webhooks or other external signals); see §4.4.
- The original Assistant is no longer a hardcoded special case: fresh installs start with an empty team, running a one-time migration only when legacy singleton Assistant data exists (writing a persistent marker so it is never recreated). Migrated members behave identically to newly created ones and can be renamed, re-scoped, switched between session modes, archived, or deleted.

### 1.3 Terminology conventions

In `docs/GLOSSARY.md`, `Agent` already refers to underlying CLIs such as Claude Code, Codex, and Cursor, `Bot` refers to Feishu / Telegram channels, and `Profile` refers to backend configuration profiles. To avoid awkward phrasing like "choose an Agent for this Agent":

| Place | Chinese | English | Notes |
| --- | --- | --- | --- |
| Sidebar group, mobile nav | 团队 | Team | Replaces the former Assistant entry |
| Individual standing role | 成员 | Member | UI omits any `Agent` prefix |
| Code and protocol types | — | `AgentMember` | Prefixed with `agent` to distinguish from human users (`Owner`) |

### 1.4 External references and trade-offs

| Pattern / Product | Adopt | Leave out |
| --- | --- | --- |
| Claude Code Agent Teams | Isolated context and worktrees; collaboration around a shared task list | Ephemeral task-level teams that retain no long-term project memory afterward |
| OpenClaw / Hermes | Isolated directories, git-backed Markdown memory, per-identity MCP and channel isolation | Default periodic heartbeat burning tokens idly; lack of closed-loop engineering tasks |
| CrewAI / Paperclip | Per-role run budgets and approval escalation | Anthropomorphic group-chat banter; static, manually maintained SOP pipelines |
| Cursor Bugbot / Linear Agents | Narrow, independent objective function (finding bugs rather than writing features); runs silently and interrupts only with evidence | Stateless cloud black box unable to use local multi-client environments or live takeover terminals |

## 2. Core model

### 2.1 `AgentMember`

A member consists of a persisted config plus an isolated directory. Creation requires only a minimal set of fields; remaining capabilities are enabled on demand in settings:

| Field | Type | Description |
| --- | --- | --- |
| `id` | `string` | UUID; migrated legacy Assistant keeps a stable ID (such as `default`) |
| `name` | `string` | Display name, e.g., "Assistant", "Investing", "Riffet QA", "SCM Packaging" |
| `scope` | `{ kind: 'global' \| 'personal' \| 'project'; projectIds?: string[] }` | Scope: `global` spans projects; `personal` has no code projects; `project` binds to one or more projects |
| `target` | `{ backendId; profileId?; model?; permissionMode? }` | Default underlying agent (selected provider must support member isolation), provider, model, and permission tier |
| `capabilities` | `AgentMemberCapabilities` | Member-specific permissions (§4.1): `workspace`, `orchestrate`, `delegations`, `workbenchAdmin`, layered over the regular session baseline and bounded by `scope` |
| `dispatch?` | `'edits' \| 'all'` | Before starting tasks (§4.1): defaults to `edits` when unset |
| `toolGroups?` | `ToolGroupId[]` | Default session tool groups inherited by the member (linked servers `server:<id>`, paired devices `device:<id>`, plugin tool groups, `riffet.agents`, `riffet.sessions`), applied across member interactive sessions, calls, and background delegations |
| `memory` | `{ consolidation: boolean }` | Whether to enable background consolidation; enabled by default |
| `budget` | `{ dailyRuns: number }` | Maximum background runs in any rolling 24-hour window (shared across follow-up, consolidation, and delegations), bounded by `TEAM_BUDGET` |
| `pinned?` | `boolean` | Sidebar pin state |
| `archivedAt?` | `number` | Archive timestamp; stops background triggers and hides from the default list while preserving memory and past sessions |
| `createdAt`, `updatedAt` | `number` | Creation and update timestamps |

Underlying sessions belonging to a member record `agentMemberId` on `Session`; background runs use `origin: { kind: 'agent-member', memberId, job, runId }` (backward-compatible with `{ kind: 'assistant', ... }`).

### 2.2 Boundary between members and regular sessions

- **Regular project sessions**: One-off tasks, ad-hoc exploration, routine coding. Archived when done, with no separate identity or ledger.
- **Members**: Long-lived roles that need **accumulated domain memory**, an **independent stance** (such as QA verification or portfolio risk control), or **repeatable fixed config and runbooks** (such as releases and SCM packaging).
- **Zero-friction promotion**: Inside any local interactive session, tell the agent to invoke the `agent_member` MCP tool to summarize lessons from the current session and create or update a member (§5.3), without a separate distillation API or manual form entry.

## 3. Directories, files, and memory rules

Rather than inventing new formats, Team reuses the proven `AGENTS.md`, `USER.md`, `memory/`, `.claude/skills/`, `packs/`, `.mcp.json`, and `files/` layout, clarifying ownership and update rules across multiple members and project bindings.

### 3.1 Directory layout

```text
<stateDir>/team/
  USER.md                        # Global minimal owner profile (shared read-only across members)
  <memberId>/                    # Independent git repository, mode 0700
    AGENTS.md                    # Member role responsibilities, acceptance criteria, and red lines
    CLAUDE.md                    # Server-generated, including AGENTS.md and global USER.md
    memory/
      MEMORY.md                  # Member private memory index (<= 150 lines)
      <topic>.md                 # Topic-scoped experience ledgers, pitfalls, and verified baselines
    .claude/
      skills/<name>/SKILL.md     # Member-exclusive skills
      settings.json              # Member-local settings
    packs/<packId>/              # Capability packs installed for this member
    files/                       # Long-lived deliverables produced by the member (reports, audits, etc.)
    .mcp.json                    # Member-exclusive MCP declarations
```

Member session histories are managed by the chosen CLI: Claude Code uses `~/.claude/projects/<member-dir>/`, Codex uses `~/.codex/sessions/`, Cursor members use `<stateDir>/cursor-standing/` to isolate global rules, and TRAE CLI members use an isolated config directory. Logins and native history remain in each provider's native state directory.

System prompts and built-in Riffet skills live in `<stateDir>/team-runtime/` (outside member directories), rewritten on every server start, excluded from member git history, and unwritable by member file tools.

### 3.2 File roles, permissions, and update rules

| File | Purpose | Who can write | When updated |
| --- | --- | --- | --- |
| Global `USER.md` | Shared baseline about the user: name/form of address, communication style, global constraints (hard cap `<= 1000` chars) | **User only** (or proposed by a member and written after user confirmation) | Infrequently; members must not overwrite silently to prevent cross-domain bleed and concurrent conflicts |
| Member `AGENTS.md` | Role charter: scope, objective function, output conventions, red lines | **User only** (reuses existing write protection; members may only propose edits in replies) | Generated at creation or session distillation; edited manually when role duties change |
| Member `memory/` | Domain ledger: environment fingerprints, pitfalls, regression hotspots, review logs, verified baselines | **Member writable**, editable/deletable by user in UI | See §3.4 dual-mode loop; auto git commit 5s after each turn (per [ASSISTANT.md](ASSISTANT.md) §2) |
| `.claude/skills/`, `.mcp.json` | Member-exclusive skills and external data sources | User via member settings | Added or removed as needed without cross-member interference |
| `files/` | Persistent user-facing deliverables | Member writable, user read/download | Produced during runs; excluded from member git history |

### 3.3 Dual `AGENTS.md` rules when bound to a project

When a member is bound to code projects (`scope.kind === 'project'`, such as `Riffet QA` or `SCM Packaging`), the CLI's working directory `cwd` must be the **project directory or a worktree branched from it**, not `<stateDir>/team/<memberId>/`. Two `AGENTS.md` files exist at once:

1. **Repository `AGENTS.md` / `CLAUDE.md`**: Read naturally by the CLI from `cwd`; governs repository architecture, coding conventions, and verification commands.
2. Riffet provides the member instructions, shared profile and eligible memory indexes. See [backend support](guide/member-memory-backends.md).

When launching Claude Code, `--settings` adds the member's `memory/` and `files/` to `permissions.additionalDirectories`, while writes still obey the session's permission mode. Group chats add only that chat's memory directory. Custom skills for project-bound members and shared chats load separately from `.claude/skills/` under the `member-skills:` command prefix. Setting `RIFFET_CLI_TRUST=0` makes Claude Code prompt for directory trust.

A member can link a single skill folder from an external checkout into `.claude/skills/`. All five member backends load that folder alongside local skills and packs. A shared conversation skips links into private Riffet state and redirected `SKILL.md` files. Membership determines which skills are available. The model decides when to use them. Cursor and Antigravity copy skill files at launch, skipping hidden files, nested links, credential filenames and individual files larger than 1 MiB. In shared TRAE conversations on Linux, the model can receive skill instructions while the shell may lack access to scripts inside the state directory. Codex also loads the account’s global `AGENTS.md`.

Conflict precedence is stated explicitly in the member system prompt:
- For **code style, directory boundaries, and repository commands** → follow the repository `AGENTS.md`.
- For **role duties, permission red lines, and output format** (e.g., QA must not edit product code directly; releases must run the preflight checklist) → the member's `AGENTS.md` wins.
- **Committing and pushing branches** is part of project work and needs no extra confirmation unless either `AGENTS.md` forbids it or requires asking first.

System prompts assemble in three layers (`memberSystemPrompt` in `assistant/home.ts`): shared working style and default permissions across all members (`prompts/assistant-system.md`); an environment-only block describing paths, `cwd`, `USER.md` writability, and `continuous` vs `fresh` mode without defining identity (`prompts/member-environment.md`); and capability-gated sections (`prompts/workbench-admin.md` when `workbenchAdmin` is enabled). Identity and duties come strictly from the member's `AGENTS.md`, including for the default member; its `AGENTS.md` may relax or tighten the "do directly" and "ask first" default tiers, while the "user-decides" tier stays fixed—editing the member's own `AGENTS.md`, config, or capabilities happens only via `agent_member` when the user explicitly requests it in conversation. Each member writes its own system prompt file (`assistant-runtime/system-prompt-<memberId>.md`).

For `personal` or `global` members (not bound to a specific project), `cwd` defaults to `<stateDir>/team/<memberId>/`, matching the legacy Assistant.

### 3.4 Member memory

Members read and save topics with `member_memory`. Project topics belong to that project. General notes belong to the member. Stated decisions require a quote from the user. The owner can confirm inferences.

Idle, pre-compaction, nightly and manual checks use the same queue. Failed batches remain pending. Disabling background consolidation leaves foreground saves available. See [memory rules](ASSISTANT.md#54-记忆的规则) and [consolidation](ASSISTANT.md#74-记忆整理).

A direct quote can turn an inference into a stated preference even when the wording stays the same. An older source cannot replace a newer decision by arriving late. After an index rollback, the next topic write rebuilds managed titles from files that still match their recorded contents.

Run `pnpm exec vitest run apps/server/src/assistant/team.test.ts apps/server/src/assistant/consolidation.test.ts` to check repeated tasks, project isolation, corrections, forgetting, delayed writes and restarts. These tests use synthetic conversations and temporary databases. Measuring how often a model follows a preference or needs another correction requires a separate longitudinal evaluation.

## 4. Capability composition, isolation, and collaboration

### 4.1 Capability superset model (regular session baseline + member permissions)

**Core principle: a member session's capabilities are a superset of a regular session's capabilities.**

- **Regular session baseline (never stripped when member toggles are off)**:
  - All regular built-in tools (`schedule_wakeup` / `cancel_wakeup` / `list_wakeups`, `notify_user`, `read_context`, `list_devices`, `agent_member`, `agent_*`, and scope-filtered `session_list` / `session_send`) remain available to every member session (only `schedule_task` remains hidden in system projects).
  - Any `toolGroups` attachable via **Skills & tools** in regular sessions (linked servers `server:<id>`, paired devices `device:<id>`, plugin tool groups `<plugin>/<group>`, `riffet.agents`, `riffet.sessions`) can be pre-authorized in a member's `toolGroups` field; every member entry point (main chat, `fresh` runs, `@member` calls, background delegations, IM channels) inherits the member's `toolGroups` and can still adjust them per conversation via **Skills & tools**. Updating `toolGroups` on a `continuous` member updates its active main session immediately.
- **Member-specific capabilities (layered on top of the baseline and narrowed by `scope`)**:

| Capability key | UI label | Tools and behavior included | Scope constraint | Default |
| --- | --- | --- | --- | --- |
| `workspace` | Code workspace access | Allows `mode: "work"` file edits when called (`agent_call`) | Meaningful only for project-bound members; UI shows only under `project` scope | On for `project` |
| `orchestrate` | Orchestration | Board tools (`task_list`, `task_get`, `task_create`, `task_start`, `task_comment`), full `session_list` / `session_read`, calling any member or agent without `@` (`agent_call`), and following up on tasks it dispatches (§4.3) | `project` reads/writes only tasks and sessions in its bound projects | On for all |
| `delegations` | Delegations | `delegation_*` (schedules, web changes, GitHub releases, task states, plugin events, webhooks) | Task subscriptions bounded by `scope` | On except `project` |
| `workbenchAdmin` | Workbench admin | `server_status`, `capability_read`, `setting_set`, appearance and default model changes | Local server only and real user turns only | On for `global` |

**Before starting tasks** (`dispatch`) matters only when `orchestrate` is enabled: `edits` (**Ask me before code changes**) is prompt-enforced, whereas `all` (**Ask me before every task**) is server-enforced—`task_create`'s `start` flag is ignored and `task_start` is rejected.

Project-bound members with `orchestrate` see and dispatch only tasks and sessions belonging to their bound projects (`list_projects`, `session_list`, `session_read`, and `task_*` are all project-filtered).

Orchestration is disabled in two contexts: shared-chat member sessions (public context) and member sessions invoked via `agent_call` (they work for the caller rather than dispatching further; see §4.3 for depth limits).

As of 2026-12-10, `taskBoard`, `memberCalls`, and `externalTools` are removed: the first two merged into `orchestrate`, and `externalTools` was superseded by `toolGroups`. Members no longer have a separate toggle for calling other agents (`riffet.agents`); `orchestrate` includes it.

Permission tiers (act directly / ask user / unavailable) follow [ASSISTANT.md](ASSISTANT.md) §6; background runs always launch under `dontAsk`, routing approvals and high-risk release confirmations to the user's Inbox.

### 4.2 Runtime isolation and invariants

The server reports `supportsStandingMember` per provider. TRAE CLI supports members starting in 0.217.0. See [Assistant launch config](ASSISTANT.md) and [TRAE CLI members](TRAEX.md#团队成员) for isolation details.

- `NativeStandingHost` resolves by `agentMemberId` instead of a singleton: `launch(project, session)` returns that member's isolated `systemPromptFile`, `memoryDir`, `mcpConfigFiles`, `pluginDirs`, `protectedFiles`, `instructionFiles`, and `skillsDir`. Built-in `riffet:*` skills are filtered to match the member's enabled `orchestrate` / `delegations` flags so disabled skills are never exposed.
- **Warmup key and tool-list invariants** (see `apps/server/src/AGENTS.md`): `agentMemberId` is included in `SessionLaunchInput` (`backends/shared/launch-input.ts`) so backend warmup pools isolate processes by member and never reuse one member's CLI process for another; `draftOf` in `riffet-mcp/service.ts` trims exposed MCP tools strictly according to that member's `capabilities` and `scope`.

### 4.3 Cross-member collaboration: artifact-centric, no free-form group chat

Members do not engage in free-form multi-turn group chats, avoiding wasted tokens and context drift. Riffet does not introduce a separate super-agent: any member with `orchestrate` can dispatch work, and the default member is simply one of them. Collaboration uses two controlled paths:

1. **On-demand `@member` consult / delegation**: Extends [AGENT-CALLS.md](AGENT-CALLS.md) so users can `@member` in any session (listed ahead of `@Claude` / `@Codex`), with an explicit user `@` always authorizing the call; members with `orchestrate` see both team members and agents in `agent_list` and can invoke them autonomously. The called member runs in a real, inspectable session tagged with `agentMemberId` where the user can intervene anytime (max depth 1, never running concurrently inside its own main conversation) and appears under the called member's expanded sidebar rows; incoming message bubbles show the sender's avatar and name on the right in a muted tint distinct from the user's messages.
2. **Task board items**: Work with completion criteria and follow-up goes on the task board ([TASK-BOARD.md](TASK-BOARD.md)).
   - **Members as assignees** (`{ kind: 'member', memberId }` in `WorkItemAssignee`): Starting the task launches a session as that member with its duties, memory, model, and tools. Project-bound members run inside the task's project and can accept tasks only in their bound projects; `global` and `personal` members run in their own directory just like when called, using the task's project as the default project for subtasks split to agents. Users select assignees in task details; orchestrating members pass `member` to `task_create`.
   - **Dispatcher follows up**: Tasks record `supervisorMemberId`. Tasks created by an orchestrating member are supervised by that member; tasks created by the user on the board have no recorded supervisor and are followed up by the member currently selected in Task board settings (or none if unset; [TASK-BOARD.md](TASK-BOARD.md) §5.2). Follow-up runs as the supervising member using its model, memory, and daily budget.
   - **Two levels max**: Orchestrating member → lead member → agent. When the assignee is an orchestrating member, `task_create` inside its task session creates subtasks under that task: subtask assignees can only be agents, default to the same project, and are supervised by that lead member, capped at `TEAM_BUDGET.leaderOpenTasks` (8) concurrent open subtasks. Even if a subtask's assignee is changed to a member, it cannot split further; agent sessions have no board tools and cannot create a third level.
   - **Questions go to the supervisor first**: When an assignee calls `task_ask`, the supervising member sees it first; if it can answer from the task, comments, and its own charter, it replies via `task_continue`, removing the question from Inbox and counting toward consecutive nudges just like "continue" and rework. Anything only the user can decide (approvals, spending, external sends, deletions, scope changes, acting in the user's name) or anything stuck goes to the user. Approvals always require the user.
   - When QA finds issues on an existing task, it sends rework (up to the 2-round limit before escalating to Inbox), and files new board tasks for regressions found on `main`; when a packaging/release member hits repo debt such as stale test assertions during checks, it logs the build result and files a board task to track it instead of burying it in chat history.

### 4.4 Connecting with Automations (future phase, not in this release)

Existing `Automation` ([ORCHESTRATION.md](ORCHESTRATION.md) §5) remains unchanged. Later, `Automation` keeps its "trigger → target" model with two incremental extensions to integrate with Team:
- **Execution target**: Point to a specific `agentMemberId` (using that member's memory, model, capabilities, and session mode instead of stateless `projectId + target`).
- **Triggers**: Add external signals (such as webhooks or new Git branch commits) as a unified external alarm clock waking members.

## 5. UI and interactions

### 5.1 Sidebar entry

- The top **Assistant** row in the sidebar evolves into a collapsible **Team** group (matching the **Team** tab in the mobile bottom bar).
- Initially all unarchived members sit directly under **Team** to minimize nesting; project-bound members show their project name as a secondary trailing badge and support pinning. Running, waiting-for-confirmation, and unread indicators reuse existing session-row rules.
- When a member calls a regular agent, if any unarchived called session is waiting for confirmation, the caller member row prioritizes showing the waiting indicator; unread state after a call finishes belongs only to the called session. Clicking a member row opens the last viewed session, falling back to the first session in the list.
- The group header trailing edge provides a **New** quick action; archived members live on the management page rather than cluttering the daily sidebar.
- Web and Mac expand sessions under each member. Pins are local to that member, newest pin first, followed by active sessions and then recent activity. The list shows five by default and always includes pinned, active and open sessions. Expansion is saved locally. The member row keeps only indicators for sessions outside the list.
- On Web and Mac the session menu lets you edit tags, pin a session, turn it into a task, or change the task status. Pinning leaves the member order unchanged and keeps the session out of the main list and tab bar. See [Task board §4.3](TASK-BOARD.md) for automatic task creation.
- *To observe*: Once users create more than roughly 6–8 members, evaluate also showing `project`-scoped members under their respective project trees.

### 5.2 Member home (shared skeleton across both modes)

On Mac, drag members to reorder them on the entry server. Member settings group duties, memory and capabilities. Background runs and reports appear in the conversation sidebar and conversation info.

On the entry server, the new conversation menu on Web and Mac lists team members below the agents in sidebar order. Choosing a member opens their new conversation page with their own directory, draft and defaults. Sending the first message creates the conversation.

Selecting a member opens its home view. The header displays the member's name, scope badge (omitted when projectless), and three standard trailing icons (member info, side panel, more actions):

- **`continuous` mode**: Opens the active main conversation directly and supports `/new` for fresh topics, matching the existing Assistant page; project-bound members keep project path previews and the changes side panel, while projectless members hide code-specific controls per [ASSISTANT.md](ASSISTANT.md) §3.1.
- **`fresh` mode**: Opens directly onto a clean new-session composer (optionally with 2–3 quick prompts), creating a new standalone session for that member on each send; below or in a toggleable list sit past runs (time, title/summary, status), clickable to inspect full transcripts or follow up.

All member configuration lives in the member settings dialog (`apps/web/src/app/team/MemberConfigDialog.tsx`) across four tabs:

1. **General**: Avatar and name; agent and model, scope and bound projects, code workspace access (only when project-bound), session mode, daily run limit; bound bots; export and delete.
2. **Instructions**: Edit the member's `AGENTS.md`, taking effect on next launch. Global `USER.md` is edited under **Settings › Team › About me** and stays read-only across all members.
3. **Memory** holds the **Background consolidation** switch, the member scope, the latest run, and the **About you** and **Notes** sections.
4. **Capabilities**: Orchestration and pre-task dispatch, delegations, workbench admin; skills and tools (combined startup-loaded skills and MCPs, opening the extensions page; messaging other sessions, plugin tool groups, phones, linked servers).

Accessible from **Member settings** in the header and four cards below the composer on the member home (Memory, Instructions, Capabilities, Settings), each opening its corresponding tab. Session info shows only details for that specific session, leaving just **Files** and **Delegations** rows when non-empty.

In the **Memory** tab, the background switch leaves in-conversation memory writes available. The status shows pending messages and whether the member can consolidate now or retry. Open **Consolidation history** to see the run state, processed scope, model and reported token usage when available. An older run without a recorded memory result displays its run state.

Open a topic or a recent change to see available sources. Selecting a source opens its original message in the local member's conversation. Recent change details show the before and after. Use **Confirm memory** to confirm an inference as it is. Expand a recorded member memory read in the conversation to open the current topic, inspect its sources, or correct it. An edit or undo uses the version shown to the user, so a concurrent change can require reloading. **Forget** removes the managed topic. The original conversation, already loaded context, Git history, backups, and memory stored separately by the Agent may still contain the information.

Mac treats the expanded memory management as M-class and uses the Web member settings. iOS and Android keep their existing memory view and generic topic removal through the compatibility API.

### 5.3 Creation and iteration

Low-friction creation and upkeep paths:

1. **Minimal creation**: The form exposes only essentials—avatar, name, instructions (`AGENTS.md`), scope (`personal` / `project` / `global`), underlying agent, and session mode; remaining capabilities derive sensible defaults from scope (for example, `personal` enables delegations and browser while disabling workspace and task board; `project` enables read-only workspace and project-scoped board).
2. **Distilling inside chat via `agent_member` MCP tool**: In any local interactive session, users can ask the current agent to call `agent_member` (`list` / `get` / `create` / `update`) using the current session context to create a new member or refine an existing member's `AGENTS.md` and config, replacing the earlier "Extract to member" menu item.
3. **Splitting from an existing member**: Inside a member's memory dialog, selecting a topic file (such as `<memberDir>/memory/investing.md`) lets you spin it out into a new independent member along with its related delegations, moving the original memory out.

### 5.4 Unified Inbox and IM channels

- **Single Inbox**: Approvals, questions, stuck rework, and `ask` reports needing decisions from all members flow into one Inbox, each entry labeled with its source member.
- **IM channel routing**: Bots handle inbound transport only, routing messages to either an agent or any member via per-bot defaults and per-chat overrides ([channels.md](design/channels.md) "Routing and rules"). Only direct messages from the bound owner run in private context, where `continuous` members enter their main conversation; group chats and DMs from others run in public context where members open isolated per-chat sessions without reading or writing `USER.md` or `memory/`, carrying only instructions, capabilities, and `toolGroups`. Proactive notifications from a member go out through bots bound to that member.

## 6. Walkthrough of typical scenarios

| Scenario | Name | Scope | Session mode | Capabilities | Memory and operation |
| --- | --- | --- | --- | --- | --- |
| Personal deep-dive expert | Investing | `personal` | `continuous` | `delegations`, `toolGroups` (market MCP + browser); orchestration off | Isolated thesis ledger, position reviews, and risk discipline; web/scheduled delegations watch earnings and moves without touching code or workbench |
| High-velocity quality gate | Riffet QA | `project: [riffet]` | `fresh` | `workspace` (read-only or separate worktree), `orchestrate` (`riffet` only), `toolGroups` (browser) | Tracks `lastVerifiedCommit` and regression hotspots; runs `pnpm verify` and cross-client checks in clean context, files tasks or sends rework on confirmed failures, silent when green |
| Experienced release / packaging | SCM Packaging | `project: [arch_agent]` | `fresh` | `workspace`, `orchestrate` (`arch_agent` only) | Distilled from an old long packaging thread; starts a clean run from a one-liner to build, upload, and verify, files tasks for stale tests, and sends key publish approvals to Inbox |
| Cross-project steward | Assistant (default) | `global` | `continuous` | `orchestrate`, `delegations`, `workbenchAdmin` | Handles cross-project coordination, reminders, and fallback routing; dispatches work to specialist members or agents and follows up |

## 7. Migration from the existing Assistant

Upgrades must be lossless, preserving all memories, conversations, and channel bindings:

1. **Directories and data**: Runs as a one-time idempotent migration only when not yet migrated and legacy `<stateDir>/assistant/`, legacy `system: 'assistant'` project, or legacy `AppSettings.assistant` keys exist (fresh installs create no member and write the `team:legacy-default-migrated` marker directly):
   - Copy existing `USER.md` to `<stateDir>/team/USER.md` (if over the global limit, keep the copy and notify the user to trim it);
   - Keep the existing `<stateDir>/assistant/` directory (full git history, `AGENTS.md`, `memory/`, `.claude/skills/`, `packs/`, `files/`, `.mcp.json`) for the migrated member to continue using;
   - Create the migrated member (`id: 'default'`, `name: 'Assistant'`, `scope: { kind: 'global' }`, `sessionMode: 'continuous'`, with `global` defaults enabled), after which it has no special privileges over any other member (scope/mode editable, archivable, deletable without automatic recreation).
   - As of 2026-12-10, `AppSettings.assistant` retains only `timeZone`. On startup, the server performs a one-time move of legacy `backendId` / `profileId` / `model` (if the default member lacks `target`), `consolidation: false`, `dailyRuns`, and `dispatch` onto the default member, turns `supervision: true` into `workItems.supervisor = 'default'`, and deletes those keys from settings (`SettingsService.readLegacyAssistant` reads, then `clearLegacyAssistant` deletes once the member is saved). Subsequent client writes to those keys are rejected.
2. **Database associations**:
   - Bind legacy `Project.system === 'assistant'` and `mainSessionId` to the `default` member;
   - When reading `assistant_runs` and `assistant_delegations`, attribute legacy rows missing a member ID to `default`. Backfill `default` on existing alerts when adding `member_id` to `assistant_pending`;
   - Map member-bound IM chat histories via `project.agentMemberId`.
3. **Capability packs**: Shared team packs reside in `<stateDir>/team/packs/` (managed via `/api/team/packs`), while members can also install private packs in their own `packs/` directory. Plugin-installed copies in legacy directories stop loading; enabled plugins sync into the shared directory.
4. **Retiring legacy singleton routes**: The old `/api/assistant/*` endpoints and sidebar `assistant` destination are removed; all clients use `/api/team/*`.

## 8. APIs, budgets, multi-server, and client scope

### 8.1 HTTP API overview

| Method & path | Description |
| --- | --- |
| `GET /api/team/members` | List all members (with default and archived filters) and recent status summaries |
| `POST /api/team/members` | Create a member (generates isolated directory and initial `AGENTS.md`) |
| `PATCH /api/team/members/:id` / `DELETE /api/team/members/:id` | Update config, archive, or delete a member |
| `GET/PUT /api/team/user-profile` | Read or write the global shared `USER.md` |
| `GET/PUT /api/team/members/:id/instructions` | Read or write the member's `AGENTS.md` |
| `GET /api/team/members/:id/memory`, `DELETE .../memory/:name` | View and delete member private memory topic files |
| `GET /api/team/members/:id/files`, `GET .../file` | List and download artifacts in the member's `files/` |
| `POST /api/team/members/:id/files/reveal` | Reveal a file in the server's Finder; local connections only, denied over links |
| `GET /api/team/members/:id/runs` | List standalone and background runs for a member |
| `POST /api/team/members/:id/sessions` | Start a session for the member (creates new in `fresh` mode; returns or initializes main conversation in `continuous` mode) |
| `GET /api/team/delegations`, `POST /api/team/delegations/:id/end` | List team delegations, or end a delegation and unbind task tracking |
| `GET/PUT/DELETE /api/team/packs[/:id]` | Manage shared team capability packs under `<stateDir>/team/packs/` |
| `GET /api/team/runs/usage`, `GET /api/team/members/:id/runs/usage` | View 7-day background run usage for the whole team or one member |

Endpoints for exporting a member to a file and importing on another server or user (`POST /api/team/members/:id/export/preview`, `POST /api/team/members/:id/export`, `POST /api/team/import/preview`, `POST /api/team/import`) are documented in [MEMBER-PACKAGES.md](MEMBER-PACKAGES.md).

### 8.2 Resource budgets

Limits are declared centrally in `TEAM_BUDGET` inside `packages/contracts/src/budgets.ts` (superseding or extending `ASSISTANT_BUDGET`):
- Max active members per server (e.g., 24);
- Global `USER.md` character limit (1,000 characters);
- Per-member and server-wide concurrent background run caps (e.g., 3 global, 1 per member) plus a 24-hour total run cap to prevent stacked members from causing runaway spend;
- Each member's `memory/` read budget, topic file count, and run history retention reuse `ASSISTANT_BUDGET` caps; deleting a member cleans up both records and directory.

### 8.3 Multi-server

Checklist per [Multi-server guide](guide/multi-server.md) §2:

1. Member configuration stays on its host (B). Conversations and the identity needed to open them follow the work object (A).
2. Mac and Web consume ordered `linkedTeamMembers` in bootstrap and list-stream snapshots with `linked-team-v1`. An unavailable peer retains cached history. Unlinking discards it.
3. The only linked team route is the negotiated avatar read. Management, permissions and memory stay on the host.
4. Clients target the owner explicitly for `POST /api/sessions`. The host verifies project scope and applies its own member settings. Any authorized entry can continue an existing conversation with its original memory scope and tool grants. Its origin still determines guest status and list filtering.
5. Member IDs, including `default`, are server-local. Key history and disclosure by server and member ID.
6. **Plugin extension scope**: Existing `assistantEvents` and `assistantPack` remain `global` (local members only); no new `object`-scoped extension points are added.
7. **Riffet MCP tools**: Like regular local sessions, members can explicitly attach linked servers via `toolGroups` (`server:<id>` → `remote_list` / `remote_exec`), subject in real time to the peer's inbound toggle; `defineRead` tools continue following `servers` declarations (querying across servers only when `global`-scoped and marked `linked`).
8. Summaries follow each server’s lists and retain their last values while offline. Avatar URLs target the owning server.
9. **Alerts and push**: Emitted by the member's host server; when proxied by an entry server, deduplicated by `(serverId, memberId, runId)`.
10. Entry teams use `team-members`. Peer rosters require `linked-team-v1` and stay hidden with older versions.
11. Only the member summaries needed for work and avatar reads cross the link. Member memory, MCP credentials and workbench settings remain private to the owner.

### 8.4 Client scope

- **Web**: Full implementation (sidebar Team list, dual-mode member home, creation and session distillation, member settings and memory management, channel bindings).
- **Mac**: W-class (sidebar Team entry, member conversations and fresh launches, unified Inbox) and M-class (creating members, editing instructions/capabilities/memory/budgets, config distillation). W-class ships natively on the main line; M-class opens the corresponding Web member config page in one click via `WebHandoff.open(_:in:)` without adding native management forms.
- **Android / iOS**: The bottom **Team** tab shows the member list ([Mobile screens](design/system/mobile.md) §9.12): `continuous` members open their main conversation directly, while `fresh` members open their session list; session detail sheets show memory, instructions, capabilities, files, and delegations; users can create (avatar, name, instructions, scope, session mode, agent), pin, archive, and delete members; the session composer supports `@` for both members and agents. Capability toggles, daily run caps, and remaining settings are edited on Web.

## 9. Phasing and open items

### 9.1 Proposed phases

- **Phase 1 (Multi-member foundation and migration)**: `AgentMember` store and `<stateDir>/team/` management, lossless legacy Assistant migration, `continuous` / `fresh` session modes, collapsible sidebar Team list, and creating/iterating members in chat via `agent_member`.
- **Phase 2 (Project binding, capability composition, and collaboration)**: Dual `AGENTS.md` injection for project-bound members, scope-filtered 6-capability composition, task board loops (filing/rework), extended `@member` calls, and binding IM bots to members.
- **Phase 3 (External triggers and repo sharing)**: `Automation` targeting members with webhook / Git commit triggers; exploring repo-shared project member charters under `.riffet/team/` (keeping private ledgers and credentials in `<stateDir>`); per-member token usage and output views in Stats.

### 9.2 Open items

- **Multi-member sidebar placement**: Decide after Phase 1 real-world usage whether `project`-scoped members should also appear nested under their project trees once users create more than ~6–8 members.
- **Global `USER.md` editing UX**: Decide whether the `default` member can propose structured confirmation cards to update the global profile in chat, or keep edits strictly manual in Settings.
- **Default member avatars / visual distinction**: Following `DECISIONS.md` ("keep the sidebar restrained without flashy icons"), decide against `/design` whether member rows use one neutral icon or lightweight markers (such as initial or Lucide icon) before building the UI.
