# Riffet task board and assistant

> 中文版：[TASK-BOARD.zh-CN.md](./TASK-BOARD.zh-CN.md)

Date: 2026-11-16 (initial draft 2026-11-13). Status: P1 and P2 server and Web are implemented (Mac provides session actions and a board shortcut); P4 assistant main conversation server and Web are implemented, with assistant design itself moved to [ASSISTANT.md](ASSISTANT.md); P3 follow-up server and Web are implemented ([ASSISTANT.md](ASSISTANT.md) §7.2).

## 1. Problem and goals

**Problem.** Users push many things forward at once. Every time an agent finishes a turn and stops, the user has to hunt across sessions to figure out whether it finished and what to do next.

Local records over 14 days (2026-11-01 to 11-14, excluding Quick chat):

- 319 sessions spread across 15 projects, averaging over 20 active sessions per day.
- During time when at least one agent was running, 43% had two or more running concurrently.
- 72% of consecutive messages sent by the user landed in different sessions.
- Time for the user to return to a session after a turn finished: median 5 minutes, 25% over 19 minutes, 10% over 1.5 hours.

**Goals.** Interrupt the user less and keep agents waiting on the user less. Measure both with two numbers shown on the Stats page:

| Metric | Calculation |
| --- | --- |
| Daily interruptions | Items surfaced to the user that require action per day: approvals, questions, items in review, and stuck work |
| Agent wait time on user | Total duration sessions stay stopped waiting for the user, from stopping until the user acts |

Every design choice must explain which of the two numbers it reduces; if it reduces neither, leave it out.

Recording method: when a session enters "waiting for you" or stops at turn end, the server logs a start timestamp in `attention_log`, filling in the end timestamp when the session resumes or its task is marked Done (`apps/server/src/work-items/attention.ts`). Questions and items in review are counted from task events. Unfinished waits are excluded; if a session is archived without the user returning, its entry is deleted. Days before tracking began display as unknown rather than `0`.

## 2. Concepts

Only three new concepts. Sessions stay as they are—same name, same UI.

| Concept | What it is |
| --- | --- |
| Task | A unit of work to finish, holding the sessions executing it along with its own status and completion criteria. Code name `WorkItem` |
| Assistant | The user's standing agent ([ASSISTANT.md](ASSISTANT.md)). Two parts touch the task board: the **main conversation**, where the user states what to do and it dispatches tasks; and **follow-up**, which watches in-progress tasks in the background without occupying the main conversation |
| Inbox | The single place that interrupts the user. Holds only items requiring a user decision |

## 3. Flow

```
┌──────┐               ┌───────────┐               ┌─────────┐
│ You  │ ─say what's─▶ │ Assistant │ ──dispatch──▶ │ Session │
└──────┘    needed     └───────────┘               └─────────┘
    ▲                                                   │
    │                                                   │ stops
    │                                                   ▼
┌───────┐                                    ┌─────────────────────┐
│ Inbox │ ◀─────only when you must decide─── │ Follow-up (bg)      │
└───────┘                                    └─────────────────────┘
```

Users can also create tasks themselves—from the board, or by converting an existing session into a task—following the same flow afterward.

When a session stops, follow-up handles it as follows:

| Why the session stopped | What follow-up does |
| --- | --- |
| Assignee submitted | Checks evidence against completion criteria (§6). If it passes, sends to Inbox for user review; if not, sends specific issues back to the session as rework |
| Waiting for approval or asking the user | Goes straight to Inbox. Only the user answers approvals |
| Errored or stopped mid-way without explanation | Reads the session: nudges if it can move forward (tell it to continue, answer questions it can answer itself, or schedule a recheck); escalates to Inbox only when stuck |

Follow-up bases its judgment on:

1. The session's own state: running, waiting on approval/question, or errored.
2. The assignee's report: submission or question (§6).
3. Only when neither is present does follow-up read the session transcript.

Two rules keep follow-up out of the way:

- **Stay hands-off while the user is present.** If the user sent a message in a session within the last 10 minutes, follow-up leaves that session alone until the user steps away and it stops again.
- **Never edit code, never paraphrase.** Follow-up sends only three kinds of messages to a session: "Continue", answers to questions, and rework feedback. The user can step into the session and speak directly at any time.

Stuck threshold: if the same task is nudged twice consecutively with no progress, or fails review after two rounds of rework, it escalates to Inbox with follow-up's assessment.

## 4. Tasks

### 4.1 Statuses

```
  New on board                     New & Start on board, or Make a task
       │                                            │
       ▼                                            ▼
┌────────────┐                         ┌─────────────────────────────┐
│   To do    │ ──── Start (you) ─────▶ │         In progress         │
└────────────┘                         │                             │
                                       │  Running                    │
                                       │  Waiting: approval, ask     │
                                       │  Failed                     │
                                       │  Idle: turn ended, no submit│
                                       └─────────────────────────────┘
                                           │ ▲
                        Submit (assignee)  │ │ Rework (you or follow-up)
                                           ▼ │
                                       ┌─────────────────────────────┐
                                       │          In review          │
                                       └─────────────────────────────┘
                                           │
                        Accept (you only)  │
                                           ▼
                                       ┌─────────────────────────────┐
                                       │            Done             │
                                       └─────────────────────────────┘
```

- Boxes represent stored statuses. The four lines inside **In progress** are live indicators derived from session state rather than stored, defined in `packages/contracts/src/session-attention.ts`.
- With follow-up enabled, submissions go through follow-up verification first and enter **In review** only after passing.
- **On hold** (`watching`): paused waiting on time or an external condition; background follow-up skips tasks in this state. Supports an on-hold note, a due-date reminder (auto-surfacing to Inbox when reached), or a bound assistant delegation (web page changes, GitHub releases, periodic checks); approvals or questions from an underlying session still surface in Inbox.
- Users can drag cards to any column or to **On hold**. Open tasks can be **Canceled** (`cancelled`, grouped into terminal history alongside Done); opening another session on a Done or Canceled task returns it to **In progress**.
- **On hold** and **Canceled** sit outside the main flow, listed after Done behind a separator in the status menu (`WORK_ITEM_STATUSES` order). Ongoing monitoring with no end state does not belong on the board: use an automation or assistant delegation and create a task only when something actionable turns up.
- **Only the user can mark a task Done.**

### 4.2 Fields

| Field | Description |
| --- | --- |
| `number` | Server-wide monotonic counter, displayed as `#128`. Tasks can span projects, so numbering is not per-project |
| `title`, `description` | Description supports Markdown |
| `criteria` | Completion criteria, one line per item (P2) |
| `status` | To do, In progress, In review, Done, On hold, Canceled |
| `watch?` | On-hold settings: `until` (resurface timestamp), `note` (on-hold note), `delegationId` (linked delegation) |
| `assignee` | An agent (optionally with provider and model, used when starting a session; otherwise uses that agent's defaults), a member (runs as that member; [TEAM.md](TEAM.md) §4.3), or yourself |
| `supervisorMemberId?` | The member that dispatched and supervises this task (§5.2); if unset, supervised by the member chosen in Settings |
| `projectId?` | Optional; tasks without a project run in the projectless task directory ([PROJECTLESS-TASKS.md](PROJECTLESS-TASKS.md)) |
| `parentId?` | Subtask parent; one level only |
| `blockedBy?` | Prerequisites: tasks that must finish first (§4.4), up to 10 |
| `labels` | Array of strings |

Sessions attach to a task via `Session.workItemId`; each session belongs to at most one task. Forked or handed-off sessions each create their own task (like **Make a task**, following the session title, **In progress**) without affecting the source task's status; if the source session has no task, forking or handoff creates none. Task activity (creation, status changes, session attachment, comments, submissions, questions, verification results) is logged in `work_item_events`.

### 4.3 Where tasks come from

| Source | Behavior |
| --- | --- |
| **New task** on the board | Describe what to do, pick assignee (agent and model) and project, optionally add completion criteria; **Add to To do** or **Start** |
| **Make a task** in session menu | Turn an existing session into a task |
| Assistant main conversation | User says what is needed and the assistant dispatches tasks (§5.1) |

Under **Settings → Task board → New conversations as tasks**, enable standard sessions and team member sessions independently. Both default to off. Only the first message you send when starting a new session applies these preferences. Model chats, flow editors, background jobs, schedules, external chats and agent calls are excluded.

New tasks start **In progress** and follow the session title. Standard sessions keep the selected agent and model. For a member session, both automatic creation and manual conversion assign the task to the member. Project sessions keep their project. Sessions in a personal or global member’s own directory have no project. On Web and Mac, change the linked task’s status from the session menu. On Mac the same action appears in the tab context menu and the conversation’s More menu.

Auto-created tasks from before 2026-11-15 with no comments, questions, submissions, rework, or subtasks are cleaned up once on initial server startup while keeping their sessions.

### 4.4 Prerequisites

When work has multiple steps where a later step depends on an earlier step's output (define API before implementing, migrate before updating callers), set the earlier task as a prerequisite of the later one. Independent tasks omit prerequisites so they run concurrently. This is Riffet's answer to "multiple agents working together": each step stays one task and one complete session (§8), sequenced deterministically by the server rather than split and passed around by an agent.

- **Starting.** Clicking **Start** while prerequisites are still open moves the task to **In progress** and sets `startQueued` without launching a session; when the final prerequisite becomes **Done**, the server launches the first session with the assignee's settings (matching §5.3 server-side start). Only tasks explicitly started launch automatically—dragging a card to **In progress** does not count—and attaching a session or leaving **In progress** clears `startQueued`. Only **Done** satisfies a prerequisite; **In review** still awaits user acceptance so the next step does not build on unaccepted work.
- **Brief.** The launch brief gains a **Prerequisites** section with each prerequisite's title, latest submission summary, and changed files.
- **When blocked from advancing.** If a queued task's prerequisite is canceled (including if it was already canceled when **Start** was clicked) or session creation fails, the task moves to Inbox's **Stuck** section with the reason for user action: removing that prerequisite starts it, or the user can edit the task directly.
- **Constraints.** Tasks cannot depend on themselves or form cycles (rejected by the server). Deleting a task removes it from other tasks' prerequisites and starts any waiting tasks that now have none left. On server restart, waiting tasks whose prerequisites are all Done launch once.
- Setting prerequisites is meaningful only in **To do** or **In progress**; editing prerequisites on a task that already has a session does not affect it.

## 5. Assistant

The assistant's own design (main chat, directories, runtime, memory, tools) lives in [ASSISTANT.md](ASSISTANT.md). Only task-board-related behavior is covered here.

### 5.1 Intake

- Users state what they want in the assistant's main conversation. When one message contains multiple requests, the assistant splits them into separate tasks, each with inferred project, assignee, and completion criteria, asking if the project cannot be inferred.
- **Code-modifying tasks present a plan card first**, launching only when the user clicks **Start**; read-only tasks (research, reading code to answer a question) start immediately. The card appears above the assistant composer listing assistant-created tasks still in **To do** and not dismissed; clicking **Start**, opening task details from the title, or clicking the trailing remove button dismisses an item from the card (removed or inspected items remain in **To do** on the board). Users can also say "start" in chat for the assistant to start them.
- Plan cards do not block conversation: the turn ends after emitting the card so the user can keep talking.
- Project work does not happen inside the main conversation. Answer research findings directly when asked; for code-changing tasks, point to the task number instead of repeating submission text.

### 5.2 Follow-up

- Follow-up runs under the task's supervising member: tasks created via `task_create` by an orchestrating member record that member (`supervisorMemberId`); tasks created by the user on the board or from sessions are supervised by the member selected under **Follow-up** in **Settings › Task board** (`AppSettings.workItems.supervisor`), or left unsupervised if none is selected. Follow-up stops if the supervising member is deleted, archived, or has orchestration disabled.
- Follow-up runs as a background run of the supervising member ([ASSISTANT.md](ASSISTANT.md) §7), using its agent, model, memory, and daily cap without appearing in its main conversation.
- When an assignee calls `task_ask`, the supervising member wakes first: if it can answer from the task, comments, and its own charter, it replies with `task_continue` (recorded as an answer and removed from Inbox); approvals, spending, external sends, deletions, requirement changes, acting in the user's name, and questions it cannot answer are left for the user.
- Wakeups fire when a task session stops (skipping active-user presence per §3) or when a scheduled follow-up check arrives. Multiple events within 30 seconds coalesce into one wakeup.
- Every follow-up action is recorded on the task's activity log so both the main conversation and every client see what it did.

### 5.3 Board tools

- Exposed over Riffet MCP only to sessions in the assistant project: `list_projects`, `task_list`, `task_get`, `task_create` (`start` controls immediate start), `task_start`, and `task_comment`. No tools allow answering user approvals, editing settings, deleting, or pushing; sending session messages and verifying submissions belong to follow-up (P3).
- Server-side task start (`POST /api/work-items/:id/start`): opens a session with the assignee's defaults named after the task title, sends the brief as the first message, attaches the session to the task in the same transaction, and starts the CLI with `task_submit` and `task_ask` enabled. Refuses if a session already exists (adding another session is a manual board action). When prerequisites remain open, queues without returning `sessionId` (§4.4).
- `after` on `task_create` takes prerequisite task numbers; `riffet:tasks` instructs using it only when a later step needs an earlier step's result.

## 6. Assignee tools and evidence

Sessions belonging to a task automatically receive two Riffet MCP tools scoped strictly to their own task:

| Tool | Purpose |
| --- | --- |
| `task_submit` | Submit work: overall summary plus a note for each completion criterion |
| `task_ask` | Ask a question requiring user or follow-up input, optionally with choices. Ends the turn; the answer arrives as the next message |

When starting a task, the first message is a server-assembled brief: title, description, completion criteria, and conclusions from prior sessions (modified files, commands run, final reply), so switching sessions or agents needs no manual re-briefing. Brief generation reuses fork briefs (`apps/server/src/orchestration/brief.ts`).

**Evidence is collected by the server, never paraphrased by the agent.** On submission, the server attaches:

- Modified files: paths edited by tool calls in the session (including subagents) since the previous submission;
- Commands run and outcomes: extracted from session journal tool events, keeping only the last run per command and omitting purely read-only inspection commands (`ls`, `cat`, `git diff`, etc.);
- Branch, PR, and CI status: via existing Git services (not yet implemented).

**In review** displays the assignee's claims side by side with server evidence; judging whether evidence backs the claims is left to follow-up (P3) or the user rather than string matching. Assignees without MCP support lack both tools, so follow-up reads their transcript to detect submissions and questions.

#### Workflow submission linkage

When starting a workflow, it can be linked to a task in the same project. If a source session is specified, that session must already belong to the task. On completion, `WorkItemService` records at most one activity entry per workflow run ID. On the assignee's next submission, `WorkItemSubmission.workflowRunIds` includes workflows completed since the previous submission. Workflows and tasks track their own statuses independently, and final acceptance remains with the user.

The workflow service emits completion events and preserves runs across restarts. The task board deduplicates via activity logs and re-verifies project and session ownership on recovery so old results never leak into reassigned tasks. Workflow completion and task submission link strictly by run ID without duplicating transcripts or tool logs. Tests cover duplicate completions, restart backfill, unlinking, and submissions.

### 6.1 Verification

For file submissions with pinned versions, the verifier must read a file list or diff from each version. A pass becomes unclear if coverage is incomplete or a version is unread or no longer accessible. The original answer remains in the verification session. Text-only submissions need no file reads.

When an agent (optionally with provider and model) is selected under **Verification** in **Settings › Task board**, every submission triggers a read-only check by that agent whose verdict attaches to the task. Disabled by default. Using a second agent to verify work is one of the established high-value multi-agent patterns and directly targets the main bottleneck after parallelism: review.

- **How it runs.** Upon submission, the server opens a read-only consultation (`consult` in [Agent calls](AGENT-CALLS.md)) on behalf of the submitting session inside its working directory: the opening prompt provides the task, completion criteria, assignee's report, and server evidence, asking it to inspect actual changes in the repo and start line 1 with `Verdict: PASS / FAIL / INCONCLUSIVE`. It appears under the submitting session's calls so users can open, watch, or interject.
- **Where the verdict goes.** Written only to the task (`WorkItem.verification` and a `verify` event), **never sent straight back to the assignee**: rework feedback is sent only by the user or follow-up. **In review** cards and task details display the verdict, where users can read the full report and open the verification session.
- **Interaction with follow-up.** When follow-up is enabled, it waits for verification to finish before reviewing the submission and treats the verdict as its primary signal—sending listed issues back as rework on failure. If verification stalls on an approval prompt, follow-up stops waiting for it. When follow-up is off, the verdict is shown to the user during review.
- The assignee's own `agent_list`, `agent_wait`, and `agent_stop` cannot see or touch verification sessions.
- A new submission starts a new verification run and discards results from any earlier superseded run; if a new submission arrives while verification is still starting, a fresh verification runs for the latest submission afterward. If verification fails to start (agent lacks read-only consult support or is unavailable), it records a failed verification with the reason.
- Each submission runs one extra session billed to the chosen verifier agent.

Command exit-status sources across backends (checked against local records 2026-11-15): Codex and TraeX provide structured exit codes; Claude Code prefixes failed output with `Exit code N`; Antigravity output contains `exited with code N`; Cursor provides exit codes in some cases; DSH and Droid report success or failure only.

## 7. Inbox

Holds only three categories:

| Category | Examples |
| --- | --- |
| Needs your reply | Approvals, agent questions, plan cards, plugin write confirmations |
| Needs your review | Tasks in review, with verification verdict and evidence |
| Stuck | Stalls follow-up could not resolve, with its assessment |

- Every item can be resolved inline—reply, approve, mark Done, or send back for rework—without opening the session.
- Ordering: items needing a reply come first because the agent is blocked waiting; items needing review follow. Within each category, oldest waiting items come first.
- Mobile push notifications fire only for newly arriving Inbox items.
- **Plugin approvals.** In-process plugins place pending write confirmations into Inbox via `host.approvals.request`, letting the user pick an action from any client and routing the choice to the plugin's `approvals.decide` handler (SDK in [Plugin architecture](PLUGIN_ARCHITECTURE.md) "Inbox approvals"). Plugin approvals belong to "Needs your reply", ordered before task items and FIFO within the category; each row shows title, plugin name, collapsible Markdown body, and action buttons, with `danger`-toned actions styled as destructive buttons. Persisted server-side across restarts until `expiresAt`, plugin withdrawal, or plugin disable/uninstall; if `decide` errors, the error is shown and the item remains open, otherwise it clears. Per-plugin open item caps apply (`PLUGIN_APPROVAL_BUDGET`). New items push to mobile like other Inbox items, unattached to any session.
- **Session questions.** Sessions outside tasks (regular sessions, member main conversations, background delegation and follow-up runs) ask via Riffet MCP's `ask_user` with up to 6 choices; calling `ask_user` inside a task session acts identically to `task_ask` and attaches to the task. Questions persist server-side (`work-items/questions.ts`, table `session_questions`), sort before plugin approvals under "Needs your reply", return unarchived sessions via `GET /api/inbox/questions`, and accept `{ text, commandId }` on `POST /api/inbox/questions/:id/answer`: answers post as user messages quoting the question (matching task question prompts), deduplicated by `commandId` and kept open if sending fails. New questions push to mobile attached to the asking session.
  - A session holds at most one open question at a time—asking again replaces it, sending any other user message withdraws it, and deleting the session deletes it. A server-wide open-question cap applies (`WORK_ITEM_LIMITS.openQuestions`), returning an error telling the agent to fall back to `notify_user`.
  - When a background run asks a question, it does not archive upon ending and its `ask` report suppresses duplicate alerts/pushes since the question itself is the alert. Answers go back to that run's own session (not the member's main conversation): the run timer restarts, the session unarchives, the agent finishes and calls `run_report`, and it archives afterward as usual.
  - Mobile and Mac do not yet have dedicated Inbox pages, so questions are answered on Web; mobile still receives the push and opens the asking session.

## 8. Constraint: do not turn tasks into subagents

Following Anthropic's *Building agents: When to fold subagents into your main agent loop* (2026-10-22): splitting one task across multiple agents loses context at every handoff and multiplies token spend; multiple agents pay off for verification, independent parallel work, and privilege separation.

- **One task runs end to end in one complete session.** Do not split one task across role-based agents (one for code, one for tests, one for review).
- **The assistant never paraphrases.** User and assignee talk directly; follow-up sends only "Continue", answers, and rework notes.
- **Results do not pass through summaries.** Task details link directly to the session and server evidence instead of having the assistant retell what the assignee did.

## 9. Board page

Implemented (P1) under `apps/web/src/app/work-items/`. Built on the [Design system](design/system/README.md) with no separate visual language.

- **Placement.** Sidebar nav order: New session, Assistant, Search content, **Task board**, Automations, Marks, Plugins; trailing badge shows Inbox count. Route `/tasks` (Automations at `/automations`).
- **Layout.** `PageScaffold column="board"` (1200). Header contains only the **Task board** title and **New task**. Top toolbar: title-style `Select` on the left to switch projects; filters (assignee, label) and Board / List `Segmented` control on the right.
- **Task overview.** Below the toolbar, one card charts 14-day created vs. completed trends, a side column shows total tasks and counts/shares across all six statuses, and the header shows Inbox, running tasks, and linked session counts. Trends plot local creation dates and the latest completion date of currently Done tasks. Metrics follow project, assignee, label, and search filters and include historical Done items collapsed or hidden in the Done column.
- **Inbox sits above the columns** as a list, hidden when empty; **On hold** sits between Inbox and the four columns, collapsible and supporting drag-in/drag-out. Below sit four columns: **To do**, **In progress** (stratified into active and stopped), **In review**, and **Done** (covering tasks completed in the last 7 days plus **Canceled**). Inbox, On hold, each column, and each list-view group show the first 10 items followed by **Show N more** (turning into **Collapse** when expanded), preserving expansion state for the visit; searching shows all matches including older closed tasks. Mobile shows list view only.
- **Inbox and On hold trailing cells** share status note, assignee, and timestamp columns, wrapping below the title on narrow viewports. Hover or focus reveals quick actions in place of the timestamp; touch devices show actions directly.
- **Cards.** Columns and radius-12 solid cards follow the [Task board card pattern](design/system/patterns.md#看板任务卡). Titles wrap up to 2 lines, with `#number` and project at the top and assignee, session count, subtask progress, and time at the bottom. Labels use `neutral` `Badge`; **In review** cards include criteria hit counts and modified file hints. Quick actions appear over the timestamp, and dragging to another column updates status.
- **Status icons** are progressively filled rings, color-coded per status: dashed gray for To do, blue for In progress (matching the running dot), neutral gray ring with center dot for On hold, amber for In review (matching waiting-for-you), green for Done, and gray slashed circle for Canceled. In the sidebar, sessions belonging to a task place this ring in the leading fixed icon slot (aligned on the same vertical title axis, prioritized as `In terminal > Running > Waiting > Unread failure > Unread > Task status ring`); while the session is running, the outer ring breaks into a spinning arc replacing `Spinner`, matching task board list rows. In Android's session list, this icon sits as a badge at the bottom-right of the agent icon (`TaskStatusIcon`) with status text on line 2, colored only for In review; iPhone does not have this yet. Task-launched sessions use the task title rather than `"Task #N: …"`.
- **Task details** open as a floating side sheet over the board (`440` wide, `16` inset, `shadow-peek`; full page on mobile). Clicking outside on the board or pressing `Esc` closes it; clicking another card switches to it. Descriptions render as Markdown with click-to-edit. Sections in order: title, properties (status, assignee, project, labels), description and completion criteria, actions (Start, Done, Rework, Start another session), evidence, sessions, subtasks, and activity & comments.
- **New task** is a `form`-sized dialog from top to bottom:
  - A multiline input for what to do (even one sentence works). Line 1 becomes the title (truncated if long, full text kept in description) and the rest becomes the description; titles can be edited later in details.
  - **Completion criteria** starts collapsed; expanding reveals a multiline input (one item per line) with the hint "Agent explains each item on submission for your review."
  - One row with two pickers: assignee uses the composer's model button (agent, provider, model), defaulting to Task board settings; project uses `Select`. Tasks assigned to yourself can be reassigned in details.
  - Footer actions: **Add to To do** (`secondary`) and **Start** (`primary`), replacing the old "Start after creating" checkbox.
- **Task in session info.** For sessions belonging to a task, the first row in Session info's destination list (desktop popover / mobile sheet) shows `Task #N` with status on the right, linking back to that task on the board. The page header omits task badges.

Detailed visual tokens and prototypes are recorded under 2026-11-14 in [DECISIONS.md](design/DECISIONS.md).

Mac opens the overview and task board settings on Web at `/tasks` and `/settings/workitems` (class M). Plugin approvals also belong to Inbox: listed on Web, while Mac, Android, and iOS do not yet have Inbox pages and will adopt `GET /api/plugin-approvals` alongside menu bar/notifications ([Mac scope](guide/mac-scope.md) §5 item 5) and mobile task views.

### Multi-server

- Mac merges session task summaries from connected servers. Conversion and status changes go to the owning server. Unlinking removes its summaries. Session info opens task details on the owning server. The browser uses its own sign-in for a linked server. Session info shows the task number and status. The Web task page offers an undo preview for eligible submissions.

- Both automatic creation preferences are category B. The server creating the session applies its own settings, shared by its clients and edited on that server.

- Tasks are category A work objects. The Web board, overview and search share the merged list. Server names distinguish local task numbers. Each server has separate revisions, notifications and cached summaries. The last results remain visible offline and are released on unlink. Older servers without summaries use a full list read.
- Changes to one task are sent in order to its server. Projects, prerequisites and subtasks stay on that server. Existing limits on member assignments and follow-up delegations apply.
- Overview derives numbers strictly client-side over the board data layer with no new routes, objects, numbering, protocol fields, caches, alerts, plugin extension points, or MCP tools. Link permissions follow task APIs.
- Team members belong only to their own server: requests arriving over links cannot set a member as assignee or supervisor and cannot start tasks assigned to a member (`LINK_FORBIDDEN`).
- Session questions (§7) are Category C: questions follow the entry server's Inbox, `/api/inbox` is always denied over links, clients read questions only from the entry server, and peer-session questions are answered in the peer's own Web UI.

## 10. Settings

Stored on the server and consistent across all clients.

| Setting | Default | Phase |
| --- | --- | --- |
| New conversations as tasks | Both off | Standard sessions (`workItems.composerSessions`) and team member sessions (`workItems.memberComposerSessions`), §4.3 |
| New task assignee | Composer's default agent and defaults | **Default agent** and **Default model** in **Settings › Task board** (`AppSettings.workItems`), used by New task dialog and assistant-dispatched tasks |
| Follow-up | Off | **Follow-up** in **Settings › Task board**: pick an orchestrating member to supervise user-created tasks (`AppSettings.workItems.supervisor`); member-dispatched tasks are supervised by their dispatcher (§5.2) |
| Verification | Off | **Verification** in **Settings › Task board** (`AppSettings.workItems.verifier`), §6.1 |
| Member task dispatch | Ask before code changes | Per-member **Before starting tasks** (`AgentMember.dispatch`, [TEAM.md](TEAM.md) §4.1): Ask me before code changes (prompt-only) / Ask me before every task (server-enforced) |

## 11. Data and protocol

Implemented:

- **Storage.** Tables `work_items` and `work_item_events` added with `CREATE TABLE IF NOT EXISTS` without bumping schema version (`apps/server/src/work-items/store.ts`). `sessions` JSON adds optional `workItemId`.
- **Contracts.** `packages/contracts/src/work-items.ts`; `Session.workItemId` added to zod schemas and mobile fixtures.
- **Endpoints.**
  - `GET /api/work-items` (ETag uses task revision; `changed` in `/api/lists/stream` carries `workItems`).
  - `POST /api/work-items` (idempotent on client `id`), `PATCH`, `DELETE /api/work-items/:id`.
  - `GET /api/work-items/:id/events`, `POST /api/work-items/:id/comments`.
  - `POST /api/sessions/:id/work-item` (attach, make a task, detach).
  - `POST /api/sessions` accepts `workItemId`; when omitted and enabled by settings, creates the task in the same transaction as the session, returning the same task on retry.
- **Layering.** Feature module `apps/server/src/work-items/`, routes in `routes/work-items.ts`, session creation wiring in `routes/sessions.ts`, fork/handoff task creation in `routes/orchestration.ts`. Web lives in `apps/web/src/app/work-items/` and `state/workItemsStore.ts`.
- **Compatibility.** Older clients simply do not see tasks; when connected to an older server lacking `/api/work-items`, Web hides the Task board entry.

Added in P2:

- `WorkItem.criteria`, `questions` (unanswered questions), `submission` (latest submission with evidence); events `submit`, `question`, `answer`, `rework`.
- Riffet MCP `task_submit` and `task_ask`: exposed only to task-owned sessions (resolved at CLI launch); evidence collected in `timeline/evidence.ts` from tool calls in session logs (`journal_events`, including subagent branches).
- `GET /api/work-items/north-star?from&to&tz`: daily north-star metrics.
- `GET /api/work-items/:id/brief` (launch brief), `POST /api/work-items/:id/questions/:questionId/answer`, `POST /api/work-items/:id/rework`; answers and rework feedback send as regular messages into the session, deduplicated by `commandId`.

Added in P4:

- `Project.system` adds `assistant` and `WorkItem.source` adds `assistant`; sessions in the assistant project never auto-create tasks and cannot attach to tasks.
- `POST /api/work-items/:id/start`; assistant Riffet MCP tools in `riffet-mcp/service.ts` backed by `work-items/assistant.ts`.
- Web: sidebar **Assistant** entry and page ([ASSISTANT.md](ASSISTANT.md) §3; previously a tab on the New session page before 2026-11-16), plan card `work-items/PlanDock.tsx`.
- Team config: `AppSettings.assistant` keeps `timeZone` only; member instructions use `GET/PUT /api/team/members/:id/instructions`; setup card `work-items/AssistantSetup.tsx`.
- Task-launched sessions use the task title; legacy `"Task #N: …"` titles have their prefix stripped on startup (`WorkItemService.retitleBriefConversations`).

Added for plugin approvals:

- Table `plugin_approvals` in the same workbench database (`CREATE TABLE IF NOT EXISTS`), service `apps/server/src/plugins/approvals.ts`, routes `routes/plugin-approvals.ts`: `GET /api/plugin-approvals`, `POST /api/plugin-approvals/:pluginId/:id/decide` (body `{ actionId }`, returns `{ message? }` on success or `404` when missing/expired). Updates emit `plugin-approvals` on `/api/lists/stream`. Contracts in `packages/contracts/src/plugins.ts`.
- `global` scope: `/api/plugin-approvals` is denied over links; clients read entries only from the entry server.

Added in P3:

- Follow-up wakeups subscribe to session state changes inside `work-items` (`work-items/supervision.ts`) without entering core scheduling; runs execute as background runs of the supervising member (`assistant/runs.ts`, [ASSISTANT.md](ASSISTANT.md) §7), with `supervisorOf` in `app.ts` resolving the current supervisor.
- `WorkItem.stuck` (third Inbox category with follow-up's assessment), cleared when the session runs again or the user acts on the task. Submissions accepted by follow-up are not marked stuck; findings are recorded as task comments.
- Events `nudge` ("Continue" or answer sent by follow-up) and `stuck`, plus `by: 'assistant'` on `rework`. Consecutive no-progress detection lives in `WorkItemService.pushesWithoutProgress`: no submission, answer, user rework, status change, or user-authored message in the task's session in between.

Added in P5:

- `WorkItem.blockedBy` (accepted on create and patch; `null` clears) and `WorkItem.startQueued`, validated and advanced in `WorkItemService`: `requireBlockers` rejects self-references, missing IDs, and cycles; `releaseDependents` starts sessions or marks stuck after status changes; `resumeWaiting` runs 15s after startup. `POST /api/work-items/:id/start` returns `WorkItemStartResult`, omitting `sessionId` when queued. Clients inspect `openPrerequisites` from contracts to see remaining blockers.
- `WorkItem.verification`, `verify` event, and `AppSettings.workItems.verifier`. Triggering and completion live in `work-items/verification.ts` (subscribing to submissions, called-session stops, and turn ends) using `AgentCallService.consultFor`, which marks the call delivered on creation so it never hands back to the caller. Follow-up waits via `verifying` in `Supervision` and re-checks via `checked` once verification ends. The opening verification prompt lives in `prompts/task-verify.md`.

## 12. Phases

| Phase | Scope | Acceptance |
| --- | --- | --- |
| P1 | Tasks, board, task details, auto-creation, session attachment. Web complete | Creating a task shows a card whose status tracks the session; forked and handed-off sessions each get their own task |
| P2 task loop | Completion criteria, brief, `task_submit` and `task_ask`, server evidence, three Inbox categories with inline actions, two north-star metrics. Mac per [Mac scope](guide/mac-scope.md): board links to Web, Inbox enters menu bar and notifications (spec §5 item 5) | Start a task with two criteria, assignee submits, **In review** shows per-criterion notes and server-captured commands/exit codes; Stats displays daily interruptions and wait time |
| P3 follow-up | Background follow-up, wakeups and coalescing, yielding when user is present, review and rework, nudging stalled sessions, escalating stuck work to Inbox | After the user leaves, a stalled session gets nudged to completion; an incomplete submission fails once then passes; interruptions drop below P2 |
| P4 assistant main chat | Assistant page, task splitting and plan card, mobile home as Assistant | Dispatch two tasks from one sentence on mobile and get interrupted only at review |
| P5 prerequisites & verification | Prerequisites (§4.4) and second-agent verification (§6.1). Server and Web | Dispatch "define API" and "implement" with the second blocked by the first; accepting the first launches the second with the first's delivery in its brief; submitting the second surfaces the verifier's verdict on the In review card |

Core tests cover only: idempotent task/session creation and inheritance, user-only Done transitions, server-collected evidence, follow-up yielding during user presence, launching once when prerequisites complete, never returning verifier verdicts to the assignee, and database migrations. No presentational UI tests.

## 13. References

| Project | Adopt | Leave out |
| --- | --- | --- |
| [Persona](https://github.com/nwverse/persona) | Measuring by interruption count; one main chat taking intent with background follow-up; per-criterion evidence on submission without auto-completing; queuing system messages while user types; never auto-answering approvals | Rule learning, multi-tier follow-up, per-session triage complexity |
| [multica](https://github.com/multica-ai/multica) | Task as durable record and session as one execution; agent-reported progress and submissions; clear split criteria | Teams, squads, custom statuses and workflows |
| [OpenClaw](https://github.com/openclaw/openclaw), [Hermes Agent](https://github.com/NousResearch/hermes-agent) | Letting users jump directly into execution sessions; grounding submissions in external evidence (Hermes requires passing CI); Hermes Kanban keeping handoffs visible and editable by humans | Subagents returning only summaries for a parent agent to paraphrase (both projects' issues report lost context and dropped results); multiple identities (OpenClaw multi-agent, Hermes profiles: value is isolation, not better output; [ASSISTANT.md](ASSISTANT.md) §11) |
| [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams) | Shared task lists with dependencies; suited to disjoint modules and verification | Lead splitting/summarizing and peer-to-peer chat: experimental, with documented issues around premature lead wrap-up, lagging status, and same-file conflicts |
| Anthropic *multi-agent research system*, Cognition *Don't Build Multi-Agents* | Multi-agent pays off only for broad parallelism, verification, and privilege separation at multiples of the cost | Splitting tasks across multiple agents by default |

## 14. Open items

- How to handle follow-up threads as they grow long: rely on CLI compaction first and decide after field measurements.
- Existing sessions are not migrated; whether to offer batch **Make a task** depends on post-P2 need.
