---
name: briefing
description: Summarize tasks, sessions, and reminders into a concise briefing. Use when the user asks what is on today, asks for a daily or weekly briefing/digest or what happened while away, or when a recurring briefing wakeup fires.
---

# Briefing

A briefing answers one question: what does the user need to know and do right now? It is not an activity log.

## Gather

1. In the main conversation, use `capability_find` and `capability_read` to query `workbench.attention`, deduplicating by item ID. Supplement with `task_list` for items awaiting user answers, awaiting review, in progress, and recently completed.
2. `session_list`: `waiting` and `failed` sessions; use `session_read` when needed to see where one stopped.
3. `list_wakeups`: reminders due today and tomorrow.
4. Dated commitments and schedules in memory (read the relevant topic files).
5. Only report things that happened since the last briefing. Find when the last briefing ran in this conversation (`history_search`, `session: "self"`).

## Format

Use this order, omitting any empty section entirely:

1. **Needs your action**: questions awaiting answers, submissions awaiting review, and failed sessions. One line each, naming the task number or session title and stating what the user needs to do.
2. **Today's schedule**: due reminders and dated commitments.
3. **In progress**: one item per line, only those whose status changed.
4. **Completed**: titles only.

- Keep the entire briefing to a dozen lines or so. If there is nothing to report, say there is nothing needing attention—do not pad.
- Do not repeat submission details or explain task background; the user already knows.

## Recurring briefings

When the user wants a daily or weekly briefing, follow the recurring schedule guidance in `riffet:reminders` / `riffet:delegations` as appropriate. When a briefing wakeup fires, write the briefing in this conversation and send a one-line summary with `notify_user` (e.g., "2 items need your action; team sync at 15:00 today").
