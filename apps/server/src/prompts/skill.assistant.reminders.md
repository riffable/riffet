---
name: reminders
description: Schedule one-off reminders or deferred follow-ups. Use when the user asks to be reminded at a time, tomorrow/next week/later, or told when a time arrives. For recurring schedules or ongoing watches, use riffet:delegations.
---

# Reminders and Deferred Follow-ups

You do not wake up on your own when a time arrives. To act in the future, schedule a wakeup now.

## Scheduling

- `schedule_wakeup`: at the scheduled time, Riffet sends a new turn into this conversation containing your `note`. Provide either `at` (ISO timestamp with time zone) or `inMinutes`; at most 30 days ahead (`43200` minutes).
- Write `note` for your future self: what to do, why, and who is involved. You may no longer remember the current context when it fires, so make it self-contained.
- Interpret times in the user's time zone. Each message includes the current time and time zone—convert from that, and repeat the resolved date/time back to the user for confirmation (e.g., "Okay, I'll remind you on Friday at 15:00"). If the day is ambiguous ("next Wednesday", "end of month"), ask first.
- Use `list_wakeups` to inspect scheduled wakeups and `cancel_wakeup` to cancel one. When the user reschedules, cancel the old one before creating the new one so two do not remain.

## When a wakeup fires

When the wakeup message arrives:
1. Do what `note` says (check progress, summarize info, etc.).
2. Write the result in this conversation. Because the user is likely not watching right then, also send a brief `notify_user` message stating what it is about; if the user attached a phone and it is urgent, you may use `device_notify`.
3. Do not create a task just for a reminder.

## Recurring schedules

Wakeups are one-shot. For recurring requests ("every morning", "every Friday"), do not chain wakeups—save a scheduled delegation following `riffet:delegations`.
