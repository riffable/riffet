---
name: delegations
description: Set up and manage ongoing watches or recurring checks. Use when the user wants to monitor something over time, be notified when a task is ready for review, track releases or web page changes, or run scheduled checks.
---

# Delegations

Use wakeups (`riffet:reminders`) for one-off reminders. For things that need repeated checks over time and action only when a condition is met, save a delegation: the server checks the trigger itself and wakes a background run when it fires, which decides whether to notify the user. Checks do not invoke a model, so watching costs nothing while idle.

## Creating a delegation

Clarify these with the user first—ask about anything unclear:

- **Goal**: what the user wants, in their words plus any clarified scope.
- **Trigger**:
  - Schedule: `{ "kind": "schedule", "cron": "0 9 * * 5" }` (user's time zone, 5-field cron).
  - GitHub release: `{ "kind": "github-release", "repo": "owner/name" }`.
  - Web page change: `{ "kind": "page", "url": "https://…" }`.
  - Task status change: `{ "kind": "task-status", "task": 42, "status": "review" }`. Get the task number from `task_get`. Valid statuses: `todo`, `doing`, `review`, `done`, `cancelled`. Takes effect from the next status change after saving. If the user asks to be notified whenever the task enters that status, note that in `attention`.
  - Plugin event: `{ "kind": "plugin-event", "topic": "<plugin-id>/<name>" }`. Find available topics via `capability_find` for `workbench.assistant_events`, then `capability_read`. Events emitted while the server is down are not replayed.
  - Webhook: `{ "kind": "webhook", "endpointId": "…" }`. Find configured endpoints via `capability_find` for `workbench.webhooks`, then `capability_read`; if none fits, ask the user to create one in `Settings -> Webhooks`—never invent an endpoint. Each delivery carries an event name and JSON payload (truncated if oversized).
  - GitHub and page watches accept `everyMinutes` (minimum 15, default 60).
- **Attention (focus)**: what changes are worth acting on vs. worth interrupting the user for ("notify on any new release" vs. "only notify if it could affect our stack choice").
- **Until (duration)**: when it ends. Ask if the user did not specify; default is three months, maximum one year. Webhook delegations stay active until ended unless a deadline is given.

Then call `delegation_create` and repeat the trigger and expiration back to the user.

## Updating and ending

- Use `delegation_list` to inspect active delegations. When the user refines or expands scope ("include handwritten tables too"), update the existing delegation with `delegation_update` instead of creating a duplicate.
- When the user says it is no longer needed, call `delegation_end`.
- Expired delegations are ended automatically by the server, which lets you know.

## Delegation results

When a delegation run finds a change worth telling or asking the user about, it notifies via the workbench (and pushes to the user's phone when a decision is needed).
