#!/usr/bin/env bash
# Run in an interactive Ubuntu terminal. No Windows elevation or machine-wide Node install.
set -eo pipefail

fail() { printf 'Riffet: %s\n' "$*" >&2; exit 1; }
confirm() { local answer; read -rp "$1 [y/N] " answer && [[ $answer == [yY] ]]; }
linux_command() {
  local file
  file=$(type -P "$1") && file=$(readlink -f "$file") && [[ $file != /mnt/[a-zA-Z]/* ]]
}
node_ready() {
  linux_command node && linux_command npm &&
    node -e 'const [major, minor] = process.versions.node.split(".").map(Number)
      process.exit(process.platform === "linux" && (major > 22 || major === 22 && minor >= 21) ? 0 : 1)'
}
user_prefix() {
  local prefix
  prefix=$(npm prefix -g) && [[ $prefix != /mnt/[a-zA-Z]/* && -w $prefix ]]
}

[[ -n $WSL_DISTRO_NAME && $(uname -r) == *[Mm]icrosoft* ]] ||
  fail 'Open Ubuntu in WSL 2. In PowerShell, check your distributions with wsl -l -v.'
[[ $(uname -r) != *-Microsoft ]] || fail 'WSL 1 detected. Check wsl -l -v in PowerShell and use a WSL 2 distribution.'
(( EUID != 0 )) || fail 'Use your regular WSL account. Do not run this installer with sudo.'
cd "$HOME"
printf 'Setting up Riffet in %s (%s)\n' "$WSL_DISTRO_NAME" "$HOME"

# Keep Windows interop available without running Windows npm shims ahead of Linux tools.
original_path=$PATH
IFS=: read -ra dirs <<< "$original_path"
linux_dirs=()
windows_dirs=()
for dir in "${dirs[@]}"; do
  case "$dir" in
    /mnt/[a-zA-Z]|/mnt/[a-zA-Z]/*) windows_dirs+=("$dir") ;;
    /*) linux_dirs+=("$dir") ;;
  esac
done
dirs=("${linux_dirs[@]}" "${windows_dirs[@]}")
PATH=$(IFS=:; printf '%s' "${dirs[*]}")

missing=()
for tool in git curl; do
  linux_command "$tool" || missing+=("$tool")
done
if (( ${#missing[@]} )); then
  if ! command -v apt-get >/dev/null || ! confirm "Install ${missing[*]} with apt in $WSL_DISTRO_NAME?"; then
    fail "Install ${missing[*]} in $WSL_DISTRO_NAME and run setup again."
  fi
  sudo apt-get update
  sudo apt-get install -y "${missing[@]}"
fi

if ! node_ready || { ! linux_command riffet && ! user_prefix; }; then
  default_nvm="$HOME/.nvm"
  if [[ -n $XDG_CONFIG_HOME ]]; then default_nvm="$XDG_CONFIG_HOME/nvm"; fi
  export NVM_DIR="${NVM_DIR:-$default_nvm}"
  if [[ ! -s "$NVM_DIR/nvm.sh" ]]; then
    confirm 'Riffet needs Linux Node.js and a writable npm prefix. Install nvm in ~/.bashrc and make Node.js 24 the default?' ||
      fail 'Install Linux Node.js 22.21+ with npm in WSL and run setup again.'
    setup=$(mktemp)
    trap 'rm -f "$setup"' EXIT
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh -o "$setup"
    printf '%s  %s\n' 045932fe05f0d4247c946f2ec0ec4026dbfd8ce88a5f67ea28d8ea833227f48b "$setup" | sha256sum -c -
    mkdir -p "$NVM_DIR"
    PROFILE="$HOME/.bashrc" bash "$setup"
  else
    confirm 'Install Node.js 24 and make it the nvm default in this distribution?' || fail 'Select Linux Node.js 22.21+ and rerun setup.'
  fi
  # shellcheck source=/dev/null
  . "$NVM_DIR/nvm.sh" --no-use
  nvm install 24
  nvm alias default 24
  node_ready || fail 'Check type -a node npm in WSL. Both commands must use the Linux installation.'
fi

install_global() {
  user_prefix || fail 'Check npm prefix -g. Use a writable directory in the Linux file system.'
  npm install -g "$1"
  hash -r
}

if ! linux_command riffet; then
  install_global riffet
  linux_command riffet || fail 'Add the bin directory under npm prefix -g to your Linux PATH and run setup again.'
fi
if ! linux_command codex && ! linux_command claude; then
  read -rp 'Set up an Agent in WSL? 1) Codex  2) Claude Code  Enter) Skip  ' agent
  case "$agent" in
    1) install_global @openai/codex
       if ! linux_command codex || ! codex login; then echo 'To finish signing in, run codex login in a new WSL terminal.'; fi ;;
    2) install_global @anthropic-ai/claude-code
       if ! linux_command claude || ! claude auth login; then echo 'To finish signing in, run claude auth login in a new WSL terminal.'; fi ;;
    *) echo "Install and sign in to an Agent CLI in $WSL_DISTRO_NAME when ready." ;;
  esac
fi

# Pin the distribution, not its current IP, port or Node installation path.
if command -v powershell.exe >/dev/null && confirm "Add Riffet ($WSL_DISTRO_NAME) to the Windows Start menu?"; then
  if ! PATH="$original_path" /bin/bash -lic '[[ $(type -P riffet) -ef $1 && $(type -P node) -ef $2 ]]' bash "$(type -P riffet)" "$(type -P node)" >/dev/null 2>&1; then
    echo 'Shortcut skipped. Check type -a node riffet in a new Ubuntu terminal and put Linux tools first in ~/.profile.'
  else
    # The variables in this command are expanded by PowerShell.
    # shellcheck disable=SC2016
    WSLENV="RIFFET_DISTRO/w${WSLENV:+:$WSLENV}" RIFFET_DISTRO="$WSL_DISTRO_NAME" powershell.exe -NoProfile -NonInteractive -Command '
      $ErrorActionPreference = "Stop"
      $distro = $env:RIFFET_DISTRO
      if ($distro -notmatch "^[a-zA-Z0-9._ -]+$") { throw "Invalid distribution name" }
      $path = Join-Path ([Environment]::GetFolderPath("Programs")) "Riffet ($distro).lnk"
      if (Test-Path -LiteralPath $path) { exit 0 }
      $link = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
      $link.TargetPath = "$env:SystemRoot\System32\wsl.exe"
      $link.Arguments = "--distribution `"$distro`" --cd ~ --exec bash -lic `"riffet || read -r`""
      $link.Save()
    ' || echo 'Could not create a shortcut. Run riffet in WSL to open the workbench.'
  fi
fi
printf 'Next time, run riffet in a new %s terminal. Diagnostics: riffet doctor\n' "$WSL_DISTRO_NAME"
riffet
