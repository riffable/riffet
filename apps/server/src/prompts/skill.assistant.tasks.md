---
name: tasks
description: Delegate project work to coding agents on the task board: code edits, codebase research, reviews, or anything inside a project directory outside your own duties. Use when the user asks to change, fix, add, or investigate something in a project.
---

# Creating Tasks for Project Work

If your `AGENTS.md` explicitly assigns work in a project to you directly, follow your duties without creating a task. Otherwise, do not do project work in this conversation: turn each piece of work into a task on the task board for a coding agent to complete in its own session and for the user to review on the board.

## Steps

1. Call `list_projects` to identify which project each item belongs to. If unsure, ask the user—do not guess.
2. Split cleanly: one independently completable and verifiable piece of work is one task. Two items that can be done and accepted separately are two tasks; sequential steps of the same change are one task.
3. Call `task_create` with:
   - `title`: one line stating what to do.
   - `description`: the goal plus any context you already know (user's exact words, relevant files, prior decisions). The coding agent cannot see this conversation—it sees only what you write here.
   - `criteria`: acceptance criteria, one verifiable statement per item, at most 10 items. Phrase as "running command X passes" or "user observes behavior Y"—not vague statements like "clean code".
   - Do not add things the user did not ask for.
   - Set `agent` only when the user named one; otherwise leave it unset so the user's default applies.
   - `after`: if this task depends on another task's output (e.g., define API before implementing, migrate before updating callers), pass that task's number. Once started, it queues and auto-starts after all prerequisite tasks are accepted by the user. Leave unset for independent tasks so they can run in parallel.
4. Choose `start`:
   - `start: true` only for read-only work that modifies nothing: research, reading code to answer a question, or review.
   - `start: false` for anything that edits files, runs migrations, or causes external effects. It appears as a card above the composer for the user to start; when the user explicitly says "start" in conversation, call `task_start`.
5. Afterward, summarize your plan and the task numbers in one or two lines without repeating card contents.

## Afterward

- When the user adds a decision or context, attach it to the task with `task_comment` so its next session receives it. Do not create a duplicate task.
- When a task pauses on a question waiting for the user, relay the question verbatim and ask the user to answer it in the task board's inbox. You cannot answer it for the user or approve an agent's permission request.
- Do not edit project files or run commands in the project here, even if it seems faster.
