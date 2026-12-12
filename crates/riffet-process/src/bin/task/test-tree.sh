#!/bin/sh
# Run on an explicitly delegated cgroup v2 subtree with the release binary.
# The test only creates fresh leaf cgroups and never writes to the parent.
set -eu
host=${1:?path to riffet-task}
root=${2:?path to the empty delegated directory below /sys/fs/cgroup}
base=$(mktemp -d)
token=0123456789abcdef0123456789abcdef
export base
await_file() {
  tries=0
  until [ -s "$1" ]; do
    tries=$((tries+1))
    if [ "$tries" -gt 10 ]; then
      echo "Missing $1" >&2
      cat "$dir/log" >&2
      exit 1
    fi
    sleep 1
  done
}
launch() {
  dir=$base/probe-$$-$1
  mkdir "$dir"
  leaf=$root/riffet-task-probe-$$-$1
  [ ! -e "$leaf" ]
  if [ "$1" = io ]; then mkdir "$dir/exit.tmp"; fi
  mkfifo "$dir/grant"
  "$host" "$dir" --tree-v1 100 "$root" sh -c "$2" <"$dir/grant" >"$dir/ready" 2>"$dir/log" &
  owner=$!
  exec 3>"$dir/grant"
  printf '%s' "$token" >&3
  await_file "$dir/ready"
  grep -q '^populated 1' "$leaf/cgroup.events"
  [ ! -e "$base/began-$1" ]
  printf '\001' >&3
  exec 3>&-
}
launch delay 'echo 1 > "$base/began-delay"; (sleep 3; echo done > "$base/late") & exit 7'
await_file "$base/began-delay"
[ ! -e "$dir/exit" ]
wait "$owner"
[ "$(cat "$dir/exit")" = 7 ]
[ "$(cat "$base/late")" = done ]
[ ! -e "$leaf" ]
echo 'PASS pre-exec isolation, delayed descendant, original exit status, empty leaf removed'

launch stop 'setsid sh -c '\''trap "" TERM; echo 1 > "$base/began-stop"; sleep 20; echo late > "$base/survived"'\'' & exit 0'
await_file "$base/began-stop"
[ ! -e "$dir/exit" ]
printf '%s' "$token" > "$dir/cancel"
await_file "$dir/exit"
wait "$owner"
[ ! -e "$base/survived" ]
[ "$(cat "$dir/tree-stopped")" = 1 ]
[ ! -e "$leaf" ]
echo 'PASS cancellation after the leader exits, including a new session'

launch io 'exit 6'
if wait "$owner"; then exit 1; fi
[ ! -e "$dir/exit" ]
grep -q '^populated 0' "$leaf/cgroup.events"
rmdir "$leaf"
echo 'PASS failed receipt keeps the original empty scope for recovery'

dir=$base/collision-$$
leaf=$root/riffet-task-collision-$$
mkdir "$dir"
mkdir "$leaf"
if printf '%s' "$token" | "$host" "$dir" --tree-v1 100 "$root" sh -c 'touch "$base/forbidden"' >"$dir/ready" 2>"$dir/log"; then
  exit 1
fi
[ ! -s "$dir/ready" ]
[ ! -e "$base/forbidden" ]
rmdir "$leaf"
echo 'PASS refusal to adopt or remove a pre-existing leaf'

dir=$base/refuse-$$
mkdir "$dir"
if printf '%s' "$token" | "$host" "$dir" --tree-v1 100 /sys/fs/cgroup sh -c 'touch "$base/forbidden"' >"$dir/ready" 2>"$dir/log"; then
  exit 1
fi
[ ! -s "$dir/ready" ]
[ ! -e "$base/forbidden" ]
echo 'PASS refusal of the hierarchy root'
echo "Test receipts: $base"
