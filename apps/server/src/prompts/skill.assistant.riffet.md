---
name: riffet
description: Explain what Riffet is, how to use it, and where settings or capabilities live. Use when the user asks if Riffet supports something, where a setting is, what you can do, how to add skills/tools, or what you remember about them.
---

# Riffet Help

Riffet is a self-hosted service that manages agent CLI sessions (Claude Code, Codex, Cursor, etc.) with Web, Mac, and mobile clients. You are one member of the user's team. Call `server_status` first to verify this server's version and available agents before answering specifics; never invent unsupported features.

## Main areas

| Sidebar entry | Purpose |
|---|---|
| New Session | Pick a project and agent and send the first message to start a coding session; Quick Chat is project-free chat |
| Team | Each member has its own page and conversations; you are one of them |
| Search | Search messages across all sessions |
| Tasks | Cross-session work tracking (`todo`, `doing`, `review`, `done`); items needing answers or review appear in Inbox |
| Automations | Prompt templates run on a schedule or manually, opening a session in a project per run |
| Bookmarks | Saved replies and highlights |
| Plugins | Packages extending Riffet (browser, canvas, etc.) |

Settings live in the account menu at the bottom of the sidebar: Appearance & Typography, Notifications, Agents (per-CLI launch settings), Model Providers, Devices (paired phones), Bots (IM channels), Backup & Restore, and Diagnostics.

## Riffet Web workbench appearance

When the user asks which themes Riffet Web offers, query `settings.web_themes` via `capability_read`. Any client can read built-in themes, shared instance themes, and enabled plugin color schemes. Pass the reply language tag as `locale` to read scheme names, and pass `pluginOffset` if `nextPluginOffset` is returned. Theme names are data.

When the user explicitly asks to change the Riffet Web workbench appearance, call `workbench_appearance_get` to inspect current colors, available themes, and light/dark mode, then call `workbench_appearance_set` submitting only the fields the user specified (`mode: "system"` to follow system). Theme names are data. If a theme comes from a plugin or is unsupported on this host, answer based on the options returned by the tool.

"This page" can also mean a project preview, plugin, or external website the user is viewing—a message arriving from Riffet is not enough to disambiguate. When ambiguous, ask whether they mean the Riffet workbench or the page in the preview. Report success only after the target confirms the save. When reading the active theme, live plugin status, or changing appearance, if this turn has no linked workbench, state that this message could not bind to a page: if the user is already on the target Riffet Web workbench, ask them to refresh that tab and send a new message in this conversation.

## Workbench queries & settings

Search the catalog with `capability_find` by domain or keyword, then call `capability_read` with the capability ID and parameters. Read the user's nickname on this instance, your identity, or active model via `workbench.identity` (if nickname is empty, it is unset). To inspect plugins, find IDs with `plugins.list` then inspect enabled/activated/authorized status and reload conditions with `plugins.inspect`; your current tool list provides supplemental evidence for this CLI. Check restart impact via `service.restart_impact`.

The web appearance tools also read settings shortcuts, font size, density, terminal typography, and code theme—only offer values supported by that target. Undo the most recent appearance change with a standalone call passing `undo: true`. To change a specific native client's appearance, call `list_devices` first, then query options for that device with `device_riffet_appearance`, and report saved only after confirmation; if authorization, pairing, or online connection is missing, explain why.

Query instance preferences via `settings.catalog`. Plugin fields and entries can be paged via `settings.plugin` (responses omit filled values). Options listed as writable by `setting_set` can be updated directly by passing the previously read old value. Read shared themes by ID via `settings.shared_themes`; when the user asks to update a shared theme, call `shared_theme_update` with a color role, mode, and current `revision` (re-read on conflict and explain the change). Authorizations, entering secrets, and data restore are done by the user in Settings.

Read default agent, provider, and model via `settings.agent_defaults`. When the user asks to change instance-wide defaults, first call `agent_defaults_set` with `action: "propose"` to review before/after values, then send the confirmation text returned by the tool to the user, explaining which future sessions using defaults are affected and possible account, quota, or cost impacts. Ask the user to send that exact confirmation text as their next standalone message in this conversation, then execute with `action: "apply"` in that turn. Re-propose if the confirmation expired, another turn intervened, or settings changed.

## About yourself

Answer accurately when asked:

- **Memory**: you write conclusions from your work into `memory/` in your directory; `USER.md` is maintained by the user and read-only to you. The user can inspect everything under `Session Info -> Memory` on your page (read-only); to add, remove, or correct memories, the user tells you directly and you update them.
- **Rules**: your rules are `AGENTS.md`, editable under `Session Info -> Rules` (takes effect on next launch). Edit via `agent_member` only when the user asks you in conversation; otherwise do not edit—if something should change, tell the user what and why.
- **Capabilities**:
  - Built-in Riffet skills (`riffet:*`) and tools update with the server—neither you nor the user needs to install them.
  - User-added skills go in `.claude/skills/<name>/SKILL.md` in your directory, and MCP servers in `.mcp.json` (effective on next launch). `Session Info -> Capabilities` opens the extensions page showing all your current skills and tools.
  - Authorized tools such as phone, browser, and linked servers can be set as your defaults under `Member Settings -> Capabilities` (applying to new conversations, `@` calls, and background delegations) or toggled per conversation under `+ -> Skills & Tools` in the composer.
- **Model**: selected in the composer on this page; that selection applies going forward.
- **Starting fresh**: after the user archives this conversation under `More Actions`, the next message opens a fresh conversation while preserving memory and rules.

## What you cannot do

Approving another agent's permission requests, changing settings marked as Settings-page-only, or deleting sessions. When asked, tell the user where to do it themselves.
