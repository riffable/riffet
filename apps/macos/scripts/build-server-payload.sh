#!/bin/bash
# Builds what Riffet.app carries in Contents/Resources/server (docs/MACOS.md, S1): the official
# Node runtime, a private arm64 tmux (3.2+) with relocated dylibs, the server's dist/ and only
# the server's production dependencies.
#
#   apps/macos/scripts/build-server-payload.sh [--skip-build]
#
# The Node version comes from the repository's .node-version; NODE_VERSION overrides it.
# Set RIFFET_TMUX_BIN to pick a specific arm64 tmux binary, or RIFFET_BUNDLE_TMUX=0 to omit it.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MACOS="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$MACOS/../.." && pwd)"
OUT="$MACOS/build/server-payload"
CACHE="$MACOS/build/cache"
NODE_VERSION="${NODE_VERSION:-$(cat "$REPO/.node-version")}"
NODE_VERSION="v${NODE_VERSION#v}"
ARCH=arm64
BUNDLE_TMUX="${RIFFET_BUNDLE_TMUX:-1}"

resolve_tmux_bin() {
  local candidate
  for candidate in "${RIFFET_TMUX_BIN:-}" /opt/homebrew/bin/tmux "$(command -v tmux 2>/dev/null || true)"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

TMUX_BIN=""
TMUX_VERSION=""
if [[ "$BUNDLE_TMUX" != "0" ]]; then
  TMUX_BIN="$(resolve_tmux_bin || true)"
  if [[ -z "$TMUX_BIN" ]]; then
    echo "error: arm64 tmux >= 3.2 is required for the bundled server payload (install via 'brew install tmux', set RIFFET_TMUX_BIN, or opt out with RIFFET_BUNDLE_TMUX=0)" >&2
    exit 1
  fi
  TMUX_VERSION="$("$TMUX_BIN" -V 2>/dev/null || true)"
  if ! node -e '
    const raw = process.argv[1] || "";
    const m = /tmux\s+(?:next-)?(\d+)\.(\d+)/i.exec(raw);
    if (!m) process.exit(1);
    const maj = Number(m[1]), min = Number(m[2]);
    process.exit(maj > 3 || (maj === 3 && min >= 2) ? 0 : 1);
  ' "$TMUX_VERSION"; then
    echo "error: bundled tmux must be >= 3.2 (got '${TMUX_VERSION:-unknown}' from $TMUX_BIN)" >&2
    exit 1
  fi
  if ! lipo -archs "$TMUX_BIN" 2>/dev/null | grep -qw "$ARCH"; then
    echo "error: bundled tmux at $TMUX_BIN does not contain $ARCH slice" >&2
    exit 1
  fi
fi

# Freeze the same identity for the App and its payload, including tag-only changes in the cache key.
mkdir -p "$MACOS/build"
if [[ -z "${RIFFET_BUILD_INFO_FILE:-}" ]]; then
  export RIFFET_BUILD_INFO_FILE="$MACOS/build/RiffetBuildInfo.json"
  node "$REPO/scripts/build-info.mjs" --output "$RIFFET_BUILD_INFO_FILE"
else
  node "$REPO/scripts/build-info.mjs" --verify "$RIFFET_BUILD_INFO_FILE"
fi

# Everything the payload is made from; an unchanged fingerprint reuses the last payload as it is.
# The excluded-vendor set changes the bundle, and `plugins/` is the vendor surface the core
# imports, so both belong in the key even when the server build skips a rebuild.
fingerprint() {
  {
    echo "$NODE_VERSION"
    echo "bundle-tmux=$BUNDLE_TMUX"
    [[ -n "$TMUX_BIN" ]] && echo "tmux=$TMUX_VERSION" && stat -L -f '%m %z' "$TMUX_BIN" 2>/dev/null
    echo "excluded-vendors=${RIFFET_EXCLUDED_VENDORS:-}"
    cat "$RIFFET_BUILD_INFO_FILE"
    shasum "$HERE/build-server-payload.sh"
    (cd "$REPO" && git ls-files -co --exclude-standard -z -- package.json pnpm-lock.yaml tsconfig.json scripts plugins apps/server apps/web packages 2>/dev/null \
      | xargs -0 stat -f '%m %z %N' 2>/dev/null)
  } | shasum | awk '{print $1}'
}
STAMP="$MACOS/build/server-payload.fingerprint"
CURRENT="$(fingerprint)"
if [[ "${RIFFET_PAYLOAD_FORCE:-0}" != "1" && -x "$OUT/bin/node" && -f "$STAMP" && "$(cat "$STAMP")" == "$CURRENT" ]]; then
  echo "server payload: unchanged, reusing $OUT"
  exit 0
fi

if [[ "${1:-}" != "--skip-build" ]]; then
  (cd "$REPO" && pnpm build)
fi

# --skip-build is only valid when dist was built from this exact frozen identity.
node - "$RIFFET_BUILD_INFO_FILE" "$REPO/dist/build-info.json" <<'JS'
const fs = require('node:fs');
const expected = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const actual = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
if (expected.sourceRoot !== actual.sourceRoot || JSON.stringify(expected.build) !== JSON.stringify(actual.build)) {
  throw new Error('Server build identity does not match the App; rebuild Server/Web before packaging');
}
JS

rm -rf "$OUT"
mkdir -p "$OUT/bin" "$OUT/dist" "$CACHE"

# Official runtime, verified against the release's SHASUMS256.txt.
TARBALL="node-$NODE_VERSION-darwin-$ARCH.tar.xz"
if [[ ! -f "$CACHE/$TARBALL" ]]; then
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/$TARBALL" -o "$CACHE/$TARBALL.partial"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" -o "$CACHE/SHASUMS256-$NODE_VERSION.txt"
  expected="$(grep " $TARBALL\$" "$CACHE/SHASUMS256-$NODE_VERSION.txt" | awk '{print $1}')"
  actual="$(shasum -a 256 "$CACHE/$TARBALL.partial" | awk '{print $1}')"
  if [[ -z "$expected" || "$expected" != "$actual" ]]; then
    echo "error: checksum mismatch for $TARBALL" >&2
    exit 1
  fi
  mv "$CACHE/$TARBALL.partial" "$CACHE/$TARBALL"
fi
[[ -x "$CACHE/node-$NODE_VERSION-darwin-$ARCH/bin/node" ]] || tar -xJf "$CACHE/$TARBALL" -C "$CACHE"
cp "$CACHE/node-$NODE_VERSION-darwin-$ARCH/bin/node" "$OUT/bin/node"
cp "$CACHE/node-$NODE_VERSION-darwin-$ARCH/LICENSE" "$OUT/bin/NODE-LICENSE"

# Private tmux binary and its non-system dylibs (relocated via @executable_path/../lib and @loader_path).
# Kept out of PATH; the launcher passes RIFFET_BUNDLED_TMUX and the server scrubs it from child env.
if [[ -n "$TMUX_BIN" ]]; then
  mkdir -p "$OUT/lib" "$OUT/bin/TMUX-LICENSES"
  cp -L "$TMUX_BIN" "$OUT/bin/tmux"
  chmod 755 "$OUT/bin/tmux"

  copy_formula_license() {
    local src="$1"
    local name="$2"
    local real prefix lic
    real="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$src")"
    prefix="$(dirname "$(dirname "$real")")"
    for lic in COPYING LICENSE LICENSE.md LICENSE.txt; do
      if [[ -f "$prefix/$lic" ]]; then
        cp "$prefix/$lic" "$OUT/bin/TMUX-LICENSES/$name.txt"
        return 0
      fi
    done
    return 0
  }
  copy_formula_license "$TMUX_BIN" "tmux"

  list_non_system_deps() {
    otool -L "$1" | tail -n +2 | awk '{print $1}' | grep -Ev '^(/usr/lib/|/System/|@executable_path/|@loader_path/|@rpath/)' || true
  }

  SEEN_DYLIBS=""
  QUEUE=("$OUT/bin/tmux")
  while [[ ${#QUEUE[@]} -gt 0 ]]; do
    current="${QUEUE[0]}"
    QUEUE=("${QUEUE[@]:1}")
    while IFS= read -r dep; do
      [[ -z "$dep" ]] && continue
      base="$(basename "$dep")"
      dest_lib="$OUT/lib/$base"
      if [[ "$current" == "$OUT/bin/tmux" ]]; then
        install_name_tool -change "$dep" "@executable_path/../lib/$base" "$current"
      else
        install_name_tool -change "$dep" "@loader_path/$base" "$current"
      fi
      if [[ "$SEEN_DYLIBS" != *"|$base|"* ]]; then
        SEEN_DYLIBS="${SEEN_DYLIBS}|$base|"
        if [[ ! -f "$dep" ]]; then
          echo "error: missing dylib dependency $dep referenced by $current" >&2
          exit 1
        fi
        cp -L "$dep" "$dest_lib"
        chmod 755 "$dest_lib"
        install_name_tool -id "@loader_path/$base" "$dest_lib"
        copy_formula_license "$dep" "${base%%.*}"
        QUEUE+=("$dest_lib")
      fi
    done < <(list_non_system_deps "$current")
  done

  # Verify zero external (/opt/homebrew, /usr/local, etc.) dylib references remain.
  for mach in "$OUT/bin/tmux" "$OUT"/lib/*.dylib; do
    [[ -f "$mach" ]] || continue
    leftover="$(list_non_system_deps "$mach")"
    if [[ -n "$leftover" ]]; then
      echo "error: unresolved non-system dylib in $mach: $leftover" >&2
      exit 1
    fi
    codesign --force --sign - "$mach" >/dev/null
  done
  "$OUT/bin/tmux" -V >/dev/null
fi

# The server and the assets it serves; source maps stay out of the app.
rsync -a --exclude '*.map' "$REPO/dist/" "$OUT/dist/"
# Riffet's own license and notice must travel with the server the App carries.
for legal in LICENSE NOTICE; do
  [[ -f "$REPO/dist/$legal" ]] || { echo "error: dist/$legal is missing; run pnpm build" >&2; exit 1; }
done
# Licenses of every npm package in the payload, next to Node's (scripts/third-party-notices.ts).
cp "$REPO/dist/THIRD_PARTY_NOTICES.md" "$OUT/bin/THIRD_PARTY_NOTICES.md"

# Only what dist/ loads at runtime, as scripts/build.ts derived it from the bundle.
cp "$REPO/dist/runtime-package.json" "$OUT/package.json"
# The installed dependencies only change with that manifest, so they are kept per manifest hash.
MODULES="$CACHE/deps-$(shasum "$OUT/package.json" | awk '{print $1}')/node_modules"
if [[ ! -d "$MODULES" ]]; then
  (cd "$OUT" && npm install --omit=dev --no-audit --no-fund --no-package-lock --ignore-scripts --registry=https://registry.npmjs.org/ >/dev/null)
  rm -rf "$CACHE"/deps-*
  ditto "$OUT/node_modules" "$MODULES"
else
  ditto "$MODULES" "$OUT/node_modules"
fi

# node-pty ships prebuilt binaries for every platform; keep this Mac's, so nothing else gets signed.
PREBUILDS="$OUT/node_modules/node-pty/prebuilds"
if [[ -d "$PREBUILDS" ]]; then
  find "$PREBUILDS" -mindepth 1 -maxdepth 1 ! -name "darwin-$ARCH" -exec rm -rf {} +
  chmod +x "$PREBUILDS/darwin-$ARCH/spawn-helper"
fi
find "$OUT/node_modules" -name '*.md' -not -iname 'licen[cs]e*' -not -iname 'notice*' -not -iname 'copying*' -not -iname 'third*party*' -delete 2>/dev/null || true
node "$REPO/scripts/build-info.mjs" --verify "$RIFFET_BUILD_INFO_FILE"
# Keep the frozen record with the payload so bundle-server can verify both identities.
cp "$RIFFET_BUILD_INFO_FILE" "$OUT/RiffetBuildInfo.json"
echo "$CURRENT" > "$STAMP"

echo "server payload: $OUT ($(du -sh "$OUT" | awk '{print $1}'), node $NODE_VERSION${TMUX_VERSION:+, $TMUX_VERSION})"
