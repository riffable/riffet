# Windows 与 WSL 2

[English](#english) · [返回 README](../../README.zh-CN.md)

已有 Mac 或 Linux 服务器时，在 Windows 浏览器打开[服务器地址](remote-access.md)即可。要在这台电脑上运行 Agent，推荐 Ubuntu on WSL 2。Riffet、项目工具、Agent 和登录信息都在所选的 Linux 发行版里。Windows 端只需浏览器。

## 首次安装

1. 在 PowerShell 运行 `wsl -l -v`。已有版本为 2 的 Ubuntu 时直接打开它。首次安装请用管理员 PowerShell 运行 `wsl --install -d Ubuntu`，按提示重启，打开 Ubuntu 创建 Linux 用户。[微软安装说明](https://learn.microsoft.com/zh-cn/windows/wsl/install)
2. 在 **Ubuntu 终端**用普通用户运行下面的命令。脚本在 [GitHub Releases](https://github.com/riffable/riffet/releases) 随版本发布，可先查看[脚本源码](../../scripts/install-wsl.sh)。

```bash
(
  file=$(mktemp) || exit 1
  trap 'rm -f "$file"' EXIT
  curl -fL https://github.com/riffable/riffet/releases/latest/download/install-wsl.sh -o "$file" && bash "$file"
)
```

脚本会复用现有的 Linux 工具，缺少 Git、curl 或合适的 Node.js 时会询问。新装 nvm 会写入 `~/.bashrc`，并将 Node.js 24 设为 nvm 默认版本。Riffet 通过 Linux npm 全局安装。可选装并登录 Codex 或 Claude Code，也可跳过后自行配置。能调用 Windows PowerShell 时，脚本会询问是否添加开始菜单快捷方式。

找不到下载文件时，在 Ubuntu 里安装 Node.js 22.21+、Git 和已登录的 Agent CLI；终端宿主 `riffet-mux` 随 npm 包内置，无需另行安装 tmux。运行 `npm install -g riffet && riffet start`，在 Windows 打开 `riffet url` 输出的地址。使用源码时可在仓库根目录运行 `bash scripts/install-wsl.sh`，它安装 npm 发布版。

## 日常使用

- 从开始菜单打开 **Riffet (Ubuntu)**，或在新的 Ubuntu 终端运行 `riffet`。也可在 PowerShell 运行 `wsl.exe -d Ubuntu --cd ~ --exec bash -lic riffet`，将 Ubuntu 换成实际发行版名称。已有服务会直接复用。快捷方式只负责启动，删除快捷方式会保留项目和会话。
- 在「添加项目」粘贴资源管理器复制的路径，如 `"D:\代码\My App"` 或 `\\wsl.localhost\Ubuntu\home\me\repo`。新项目建议放在 `~/workspace`，[Linux 工具访问本地文件更快](https://learn.microsoft.com/zh-cn/windows/wsl/filesystems)。在项目目录运行 `explorer.exe .` 可打开资源管理器。
- 在 Ubuntu 里用 `riffet update` 升级，`riffet stop` 停止服务。关闭网页后服务可继续运行。Windows 重启或关闭 WSL 会终止其中的进程，请先等任务完成。
- 数据默认在 `~/.local/share/riffet`。重装或注销发行版前请[备份](operations.md#备份与更新)。

## 排障

| 现象 | 处理 |
|---|---|
| 找得到 `wsl.exe`，运行后却提示未安装或只显示帮助 | 在管理员 PowerShell 运行 `wsl --install -d Ubuntu`。按提示重启后，确认 `wsl -l -v` 中 Ubuntu 的 VERSION 为 2。受管电脑缺少安装权限时，可用浏览器连接已有服务器。 |
| PowerShell 安装报 `EBADPLATFORM` | 换到 Ubuntu 终端，`node -p process.platform` 应输出 `linux`。 |
| 下载时找不到 curl | 在 Ubuntu 运行 `sudo apt-get update && sudo apt-get install curl`，再下载安装脚本。 |
| nvm 提示 `NPM_CONFIG_PREFIX` 冲突 | 在当前终端运行 `unset NPM_CONFIG_PREFIX` 后重试。如果要保留自定义 npm 目录，可自行安装 Linux 版 Node.js 22.21+。 |
| 开始菜单打不开或浏览器没弹出 | 在新开的 Ubuntu 终端用 `type -a node riffet` 确认 Linux 命令排在前面，再运行 `riffet start` 和 `riffet url`，将地址粘贴到 Windows 浏览器。 |
| 地址打不开 | 先在 Ubuntu 运行 `riffet status`。检查 Windows 端口占用和 [WSL 本机转发](https://learn.microsoft.com/zh-cn/windows/wsl/networking)，需要换端口时用 `riffet restart --port 4338`，再运行 `riffet`。本机使用保持回环监听即可。 |
| 找不到 Agent 或登录信息 | 运行 `riffet doctor` 和 `type -a node npm codex claude`，确保用的是本发行版的 Linux CLI。切换 Node 版本后请核对全局安装位置。 |
| Windows 路径找不到 | 在 Ubuntu 里用 `wslpath -u 'D:\代码\My App'` 查看挂载路径，确认该目录存在。跨发行版项目请连接对应的 Riffet 服务器。 |

## 多服务器

项目归所选服务器（A 类），路径在该服务器转换、校验和保存。诊断、安装和登录信息归本机（B 类）。沿用现有的项目与目录接口和链接策略，快捷方式只启动选定的发行版。Mac 属于 W 类，沿用项目入口。

## English

Connect to an existing Riffet server from any Windows browser. To run locally, keep Riffet, Node.js, Git, and your signed-in Agent CLI together in Ubuntu on WSL 2.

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

Open **Riffet (Ubuntu)** from Start or run `riffet` in a fresh Ubuntu terminal. From PowerShell, run `wsl.exe -d Ubuntu --cd ~ --exec bash -lic riffet` with your distribution name. Paste a File Explorer path such as `"D:\Code\My App"` into Add project. Keep new repositories under `~/workspace` for [faster Linux file access](https://learn.microsoft.com/en-us/windows/wsl/filesystems).

If setup skips the shortcut, check `type -a node riffet` in a new Ubuntu terminal and put Linux tools first in `~/.profile`. If the browser stays closed, run `riffet start` and open the address from `riffet url` in Windows. Check [localhost forwarding](https://learn.microsoft.com/en-us/windows/wsl/networking) and port conflicts before changing network settings. Run `riffet doctor` and `type -a node npm codex claude` in the same distribution to diagnose Windows tools shadowing Linux commands.

If nvm reports a conflict with `NPM_CONFIG_PREFIX`, run `unset NPM_CONFIG_PREFIX` in the current terminal and retry. To keep a custom npm prefix, install Linux Node.js 22.21+ yourself.

Run `riffet update` to upgrade or `riffet stop` to stop the server. Wait for active tasks to finish before shutting down WSL or restarting Windows. Back up `~/.local/share/riffet` before removing the distribution.
