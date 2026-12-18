# Errors
- `DEVICE_LOCKED`: the screen is locked or off. Ask the user to unlock it; do not retry in a loop.
- `DEVICE_STOPPED`: the user pressed stop or touched the screen (took over); control is refused for 60 seconds. Stop the task and ask the user.
- `DEVICE_HANDOFF_REQUIRED`: this step can only be done by the user directly (payment); the phone handed the screen to the user. Tell the user; do not retry or work around it.
- `DEVICE_DENIED`: the user declined this step or authorization. Do not retry the same action; ask the user.
- `DEVICE_NOT_ALLOWED`: control is turned off on the phone, or the user blocked this app.
- `DEVICE_CAPABILITY_MISSING`: Riffet's accessibility service is not enabled; ask the user to turn it on.
- `DEVICE_FAILED`: this step could not run (`ref` is no longer on screen, field is not editable…); re-observe and adjust.
- `DEVICE_UNREACHABLE` / `DEVICE_TIMEOUT`: the phone is not connected, or did not respond in time.
