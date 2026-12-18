# Windows and WSL 2

> 中文版：[wsl.zh-CN.md](./wsl.zh-CN.md)

Back to [README](../../README.md).

Connect to an [existing Riffet server](remote-access.md) from any Windows browser. To run locally, keep Riffet, Node.js, Git, and your signed-in Agent CLI together in Ubuntu on WSL 2.

## First-time setup

1. Run `wsl -l -v` in PowerShell. If you see only help, an installation prompt, or no Ubuntu entry, run `wsl --install -d Ubuntu` as administrator. Restart if prompted, create your Linux user, and check that Ubuntu shows VERSION 2 in `wsl -l -v`. On a managed PC without install permissions, connect to an existing server in your browser. [Microsoft installation guide](https://learn.microsoft.com/en-us/windows/wsl/install)
2. In **Ubuntu**, as your regular user, download the [release installer](../../scripts/install-wsl.sh) and run it.

```bash
(
  file=$(mktemp) || exit 1
  trap 'rm -f "$file"' EXIT
  curl -fL https://github.com/riffable/riffet/releases/latest/download/install-wsl.sh -o "$file" && bash "$file"
)
```

Setup reuses Linux tools, asks before installing missing prerequisites, and installs Riffet globally with npm. A new nvm installation updates `~/.bashrc` and sets Node.js 24 as the nvm default. Agent sign-in and the Windows Start menu shortcut are optional. If the release has no installer, use Linux Node.js 22.21+, Git, and a signed-in CLI in Ubuntu (the `riffet-mux` terminal host is bundled with the npm package, so tmux is not required), then run `npm install -g riffet && riffet start`.

## Daily use

Open **Riffet (Ubuntu)** from Start or run `riffet` in a fresh Ubuntu terminal. From PowerShell, run `wsl.exe -d Ubuntu --cd ~ --exec bash -lic riffet` with your distribution name. Paste a File Explorer path such as `"D:\Code\My App"` into Add project. Keep new repositories under `~/workspace` for [faster Linux file access](https://learn.microsoft.com/en-us/windows/wsl/filesystems).

Run `riffet update` to upgrade or `riffet stop` to stop the server. Wait for active tasks to finish before shutting down WSL or restarting Windows. [Back up](operations.md#backup-and-updates) `~/.local/share/riffet` before removing the distribution.

## Troubleshooting

If setup skips the shortcut, check `type -a node riffet` in a new Ubuntu terminal and put Linux tools first in `~/.profile`. If the browser stays closed, run `riffet start` and open the address from `riffet url` in Windows. Check [localhost forwarding](https://learn.microsoft.com/en-us/windows/wsl/networking) and port conflicts before changing network settings. Run `riffet doctor` and `type -a node npm codex claude` in the same distribution to diagnose Windows tools shadowing Linux commands.

If nvm reports a conflict with `NPM_CONFIG_PREFIX`, run `unset NPM_CONFIG_PREFIX` in the current terminal and retry. To keep a custom npm prefix, install Linux Node.js 22.21+ yourself.

## Multi-server

Projects belong to the selected server (Type A), where paths are converted, validated, and saved. Diagnostics, setup, and sign-in state belong to the local machine (Type B). Existing project, directory, and link policies apply unchanged, and the Start menu shortcut launches only the selected distribution. On Mac (Type W), the standard project entry points apply.
