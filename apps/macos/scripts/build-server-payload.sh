#!/bin/bash
# Builds what Riffet.app carries in Contents/Resources/server (docs/MACOS.md, S1): the official
# Node runtime, the bundled arm64 riffet-mux and riffet-index single binaries, the server's dist/
# and only the server's production dependencies.
#
#   apps/macos/scripts/build-server-payload.sh [--skip-build]
#
# The Node version comes from the repository's .node-version; NODE_VERSION overrides it.
# Set RIFFET_MUX_BIN to pick a specific arm64 riffet-mux binary, or RIFFET_BUNDLE_MUX=0|1|auto.
# Set RIFFET_INDEX_BIN to pick a specific arm64 riffet-index binary, or RIFFET_BUNDLE_INDEX=0|1|auto.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MACOS="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$MACOS/../.." && pwd)"
OUT="$MACOS/build/server-payload"
CACHE="$MACOS/build/cache"
NODE_VERSION="${NODE_VERSION:-$(cat "$REPO/.node-version")}"
NODE_VERSION="v${NODE_VERSION#v}"
ARCH=arm64
BUNDLE_MUX="${RIFFET_BUNDLE_MUX:-auto}"
BUNDLE_INDEX="${RIFFET_BUNDLE_INDEX:-auto}"
SKIP_BUILD=0
[[ "${1:-}" == "--skip-build" ]] && SKIP_BUILD=1

list_non_system_deps() {
  otool -L "$1" | tail -n +2 | awk '{print $1}' | grep -Ev '^(/usr/lib/|/System/|@executable_path/|@loader_path/|@rpath/)' || true
}

resolve_mux_bin() {
  local candidate
  for candidate in \
    "${RIFFET_MUX_BIN:-}" \
    "$REPO/bin/mux/riffet-mux-darwin-arm64" \
    "$REPO/crates/riffet-mux/target/release/riffet-mux" \
    "$REPO/crates/riffet-mux/dist/riffet-mux-darwin-arm64"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

# Resolve the arm64 riffet-mux binary and reject a wrong slice or non-system dylibs. On success
# sets MUX_BIN and MUX_VERSION; returns 1 when no candidate is executable.
resolve_and_check_mux() {
  local leftover
  MUX_BIN="$(resolve_mux_bin || true)"
  MUX_VERSION=""
  [[ -n "$MUX_BIN" ]] || return 1
  if ! lipo -archs "$MUX_BIN" 2>/dev/null | grep -qw "$ARCH"; then
    echo "error: bundled riffet-mux at $MUX_BIN does not contain $ARCH slice" >&2
    exit 1
  fi
  leftover="$(list_non_system_deps "$MUX_BIN")"
  if [[ -n "$leftover" ]]; then
    echo "error: bundled riffet-mux at $MUX_BIN links non-system dylibs: $leftover" >&2
    exit 1
  fi
  MUX_VERSION="$("$MUX_BIN" version 2>/dev/null || "$MUX_BIN" --version 2>/dev/null || true)"
  MUX_VERSION="$(printf '%s\n' "$MUX_VERSION" | head -n 1)"
  return 0
}

MUX_BIN=""
MUX_VERSION=""
if [[ "$BUNDLE_MUX" != "0" ]]; then
  if ! resolve_and_check_mux; then
    if [[ "$BUNDLE_MUX" == "1" && "$SKIP_BUILD" -eq 1 ]]; then
      echo "error: arm64 riffet-mux binary is required (run \`pnpm build:mux\`, set RIFFET_MUX_BIN, or place crates/riffet-mux/dist/riffet-mux-darwin-arm64)" >&2
      exit 1
    fi
    # With a build ahead of us, `pnpm build` stages bin/mux/riffet-mux-darwin-arm64; the
    # post-build pass resolves it (and enforces BUNDLE_MUX=1). With --skip-build there is no
    # such chance for `auto`, so report the optional miss now.
    if [[ "$BUNDLE_MUX" != "1" ]]; then
      echo "note: riffet-mux binary not found; building payload without bundled riffet-mux (set RIFFET_BUNDLE_MUX=1 to require it)" >&2
    fi
  fi
fi

resolve_index_bin() {
  local candidate
  for candidate in \
    "${RIFFET_INDEX_BIN:-}" \
    "$REPO/bin/index/riffet-index-darwin-arm64" \
    "$REPO/crates/riffet-index/target/release/riffet-index" \
    "$REPO/crates/riffet-index/dist/riffet-index-darwin-arm64"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

resolve_and_check_index() {
  local leftover
  INDEX_BIN="$(resolve_index_bin || true)"
  INDEX_VERSION=""
  [[ -n "$INDEX_BIN" ]] || return 1
  if ! lipo -archs "$INDEX_BIN" 2>/dev/null | grep -qw "$ARCH"; then
    echo "error: bundled riffet-index at $INDEX_BIN does not contain $ARCH slice" >&2
    exit 1
  fi
  leftover="$(list_non_system_deps "$INDEX_BIN")"
  if [[ -n "$leftover" ]]; then
    echo "error: bundled riffet-index at $INDEX_BIN links non-system dylibs: $leftover" >&2
    exit 1
  fi
  INDEX_VERSION="$("$INDEX_BIN" version 2>/dev/null || true)"
  INDEX_VERSION="$(printf '%s\n' "$INDEX_VERSION" | head -n 1)"
  return 0
}

INDEX_BIN=""
INDEX_VERSION=""
if [[ "$BUNDLE_INDEX" != "0" ]]; then
  if ! resolve_and_check_index; then
    if [[ "$BUNDLE_INDEX" == "1" && "$SKIP_BUILD" -eq 1 ]]; then
      echo "error: arm64 riffet-index binary is required (run \`pnpm build:index\`, set RIFFET_INDEX_BIN, or place crates/riffet-index/dist/riffet-index-darwin-arm64)" >&2
      exit 1
    fi
    if [[ "$BUNDLE_INDEX" != "1" ]]; then
      echo "note: riffet-index binary not found; building payload without bundled riffet-index (set RIFFET_BUNDLE_INDEX=1 to require it)" >&2
    fi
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
    echo "bundle-mux=$BUNDLE_MUX"
    [[ -n "$MUX_BIN" ]] && echo "mux=$MUX_VERSION" && stat -L -f '%m %z' "$MUX_BIN" 2>/dev/null
    echo "bundle-index=$BUNDLE_INDEX"
    echo "bundle-changes=${RIFFET_BUNDLE_CHANGES:-auto}"
    for f in "$REPO"/crates/riffet-index/dist/riffet-changes-darwin-"$ARCH" "$REPO"/bin/changes/riffet-changes-darwin-"$ARCH"; do
      if [[ -f "$f" ]]; then stat -L -f '%m %z %N' "$f"; fi
    done
    if [[ -n "$INDEX_BIN" ]]; then
      echo "index=$INDEX_VERSION"
      stat -L -f '%m %z' "$INDEX_BIN" 2>/dev/null || true
    fi
    echo "process-prebuilt=${RIFFET_PROCESS_PREBUILT:-}"
    if [[ -n "${RIFFET_PROCESS_PREBUILT:-}" ]]; then
      for f in "$RIFFET_PROCESS_PREBUILT/riffet-task-darwin-$ARCH" "$RIFFET_PROCESS_PREBUILT/riffet-process-darwin-$ARCH.node"; do
        if [[ -e "$f" ]]; then
          stat -L -f '%m %z %N' "$f" 2>/dev/null || true
        fi
      done
    fi
    for f in "$REPO"/bin/process/riffet-task-darwin-"$ARCH"* "$REPO"/bin/process/riffet-process-darwin-"$ARCH"*; do
      if [[ -e "$f" ]]; then
        stat -L -f '%m %z %N' "$f" 2>/dev/null || true
      fi
    done
    echo "RIFFET_PROSE_BUILD=${RIFFET_PROSE_BUILD:-}"
    echo "prose-prebuilt=${RIFFET_PROSE_PREBUILT:-}"
    if [[ -n "${RIFFET_PROSE_PREBUILT:-}" && -e "$RIFFET_PROSE_PREBUILT/riffet-prose-darwin-$ARCH.node" ]]; then
      stat -L -f '%m %z %N' "$RIFFET_PROSE_PREBUILT/riffet-prose-darwin-$ARCH.node" 2>/dev/null || true
    fi
    for f in "$REPO"/bin/prose/riffet-prose-darwin-"$ARCH"*; do
      if [[ -e "$f" ]]; then
        stat -L -f '%m %z %N' "$f" 2>/dev/null || true
      fi
    done
    echo "excluded-vendors=${RIFFET_EXCLUDED_VENDORS:-}"
    cat "$RIFFET_BUILD_INFO_FILE"
    shasum "$HERE/build-server-payload.sh"
    (cd "$REPO" && git ls-files -co --exclude-standard -z -- package.json pnpm-lock.yaml tsconfig.json scripts plugins apps/server apps/web packages crates/riffet-mux crates/riffet-process crates/riffet-proc-core crates/riffet-index crates/riffet-changes crates/riffet-prose 2>/dev/null \
      | xargs -0 stat -f '%m %z %N' 2>/dev/null)
  } | shasum | awk '{print $1}'
}
STAMP="$MACOS/build/server-payload.fingerprint"
CURRENT="$(fingerprint)"
PROSE_BUILD_LC="$(printf '%s' "${RIFFET_PROSE_BUILD:-}" | tr '[:upper:]' '[:lower:]')"
PROSE_REUSE_OK=0
if [[ "$PROSE_BUILD_LC" == "skip" || "$PROSE_BUILD_LC" == "0" || "$PROSE_BUILD_LC" == "false" || -d "$OUT/bin/prose" ]]; then
  PROSE_REUSE_OK=1
fi
if [[ "${RIFFET_PAYLOAD_FORCE:-0}" != "1" && -x "$OUT/bin/node" && -f "$STAMP" && "$(cat "$STAMP")" == "$CURRENT" ]]; then
  # A missing mux, index, or prose addon can be staged by the `pnpm build` below. Reuse a payload
  # only when prose is skipped or `$OUT/bin/prose` is already present, and mux/index are either
  # disabled, already present, or no build will run.
  if [[ "$PROSE_REUSE_OK" -eq 1 && ( "$SKIP_BUILD" -eq 1 || ( ( "$BUNDLE_MUX" == "0" || -n "$MUX_BIN" ) && ( "$BUNDLE_INDEX" == "0" || -n "$INDEX_BIN" ) ) ) ]]; then
    echo "server payload: unchanged, reusing $OUT"
    exit 0
  fi
fi

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  (cd "$REPO" && pnpm build)
  # On a clean checkout the pre-build lookup above ran before build-mux staged
  # bin/mux/riffet-mux-darwin-arm64. Resolve and validate it now so it is copied below and the
  # final fingerprint records its identity.
  if [[ "$BUNDLE_MUX" != "0" && -z "$MUX_BIN" ]]; then
    if resolve_and_check_mux; then
      echo "note: riffet-mux staged by pnpm build at $MUX_BIN" >&2
    elif [[ "$BUNDLE_MUX" == "1" ]]; then
      echo "error: arm64 riffet-mux binary is required but none was staged after \`pnpm build\` (run \`pnpm build:mux\`, set RIFFET_MUX_BIN, or place crates/riffet-mux/dist/riffet-mux-darwin-arm64)" >&2
      exit 1
    else
      echo "note: riffet-mux binary still not found after pnpm build; building payload without bundled riffet-mux (set RIFFET_BUNDLE_MUX=1 to require it)" >&2
    fi
  fi
  if [[ "$BUNDLE_INDEX" != "0" && -z "$INDEX_BIN" ]]; then
    if resolve_and_check_index; then
      echo "note: riffet-index staged by pnpm build at $INDEX_BIN" >&2
    elif [[ "$BUNDLE_INDEX" == "1" ]]; then
      echo "error: arm64 riffet-index binary is required but none was staged after \`pnpm build\` (run \`pnpm build:index\`, set RIFFET_INDEX_BIN, or place crates/riffet-index/dist/riffet-index-darwin-arm64)" >&2
      exit 1
    else
      echo "note: riffet-index binary still not found after pnpm build; building payload without bundled riffet-index (set RIFFET_BUNDLE_INDEX=1 to require it)" >&2
    fi
  fi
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

mkdir -p "$OUT/bin/process"
PROCESS_TASK="$REPO/bin/process/riffet-task-darwin-$ARCH"
PROCESS_ADDON="$REPO/bin/process/riffet-process-darwin-$ARCH.node"
for bin in "$PROCESS_TASK" "$PROCESS_ADDON"; do
  if [[ ! -f "$bin" ]]; then
    echo "error: native process binary is missing at $bin (run \`pnpm build:process\` or set RIFFET_PROCESS_PREBUILT)" >&2
    exit 1
  fi
  if ! lipo -archs "$bin" 2>/dev/null | grep -qw "$ARCH"; then
    echo "error: native process binary at $bin does not contain $ARCH slice" >&2
    exit 1
  fi
  leftover="$(list_non_system_deps "$bin")"
  if [[ -n "$leftover" ]]; then
    echo "error: native process binary at $bin links non-system dylibs: $leftover" >&2
    exit 1
  fi
done
cp "$PROCESS_TASK" "$PROCESS_ADDON" "$OUT/bin/process/"
chmod 755 "$OUT/bin/process/riffet-task-darwin-$ARCH" "$OUT/bin/process/riffet-process-darwin-$ARCH.node"

# Optional native riffet-prose Node-API addon (staged by `node scripts/build-prose.mjs` or RIFFET_PROSE_PREBUILT).
PROSE_ADDON=""
for candidate in \
  "${RIFFET_PROSE_PREBUILT:+$RIFFET_PROSE_PREBUILT/riffet-prose-darwin-$ARCH.node}" \
  "$REPO/bin/prose/riffet-prose-darwin-$ARCH.node"; do
  if [[ -n "$candidate" && -f "$candidate" ]]; then
    PROSE_ADDON="$candidate"
    break
  fi
done
if [[ -n "$PROSE_ADDON" ]]; then
  if ! lipo -archs "$PROSE_ADDON" 2>/dev/null | grep -qw "$ARCH"; then
    echo "error: native prose addon at $PROSE_ADDON does not contain $ARCH slice" >&2
    exit 1
  fi
  leftover="$(list_non_system_deps "$PROSE_ADDON")"
  if [[ -n "$leftover" ]]; then
    echo "error: native prose addon at $PROSE_ADDON links non-system dylibs: $leftover" >&2
    exit 1
  fi
  mkdir -p "$OUT/bin/prose"
  cp -L "$PROSE_ADDON" "$OUT/bin/prose/riffet-prose-darwin-$ARCH.node"
  chmod 755 "$OUT/bin/prose/riffet-prose-darwin-$ARCH.node"
  PROSE_META="${PROSE_ADDON%.node}.meta.json"
  if [[ -f "$PROSE_META" ]]; then
    cp -L "$PROSE_META" "$OUT/bin/prose/riffet-prose-darwin-$ARCH.meta.json"
  fi
fi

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

# Private riffet-mux single binary (zero non-system dylibs, ad-hoc signed before app signing).
# Kept out of PATH; the launcher passes RIFFET_BUNDLED_MUX and the server scrubs it from child env.
write_mux_licenses() {
  local dir="$1"
  mkdir -p "$dir"
  cat > "$dir/libghostty-vt.txt" <<'EOF'
MIT License

Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
EOF
  cat > "$dir/uucode.txt" <<'EOF'
uucode (https://github.com/jacobsandlund/uucode)
License: MIT AND Unicode-3.0

--- MIT License ---

Copyright (c) Jacob Sandlund and uucode contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

--- UNICODE LICENSE V3 (Unicode-3.0) ---

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2025 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
EOF
}

if [[ -n "$MUX_BIN" ]]; then
  cp -L "$MUX_BIN" "$OUT/bin/riffet-mux"
  chmod 755 "$OUT/bin/riffet-mux"
  leftover="$(list_non_system_deps "$OUT/bin/riffet-mux")"
  if [[ -n "$leftover" ]]; then
    echo "error: unresolved non-system dylib in $OUT/bin/riffet-mux: $leftover" >&2
    exit 1
  fi
  codesign --force --sign - "$OUT/bin/riffet-mux" >/dev/null
  "$OUT/bin/riffet-mux" version >/dev/null 2>&1 || "$OUT/bin/riffet-mux" --version >/dev/null
  write_mux_licenses "$OUT/bin/MUX-LICENSES"
fi

for changes in "$REPO"/crates/riffet-index/dist/riffet-changes-darwin-"$ARCH" "$REPO"/bin/changes/riffet-changes-darwin-"$ARCH"; do
  [[ "${RIFFET_BUNDLE_CHANGES:-auto}" != "0" && -f "$changes" ]] || continue
  cp -L "$changes" "$OUT/bin/riffet-changes"
  chmod 755 "$OUT/bin/riffet-changes"
  if ! lipo -archs "$OUT/bin/riffet-changes" | grep -qw "$ARCH" || [[ -n "$(list_non_system_deps "$OUT/bin/riffet-changes")" ]]; then
    echo "error: riffet-changes must be self-contained and include $ARCH" >&2
    exit 1
  fi
  codesign --force --sign - "$OUT/bin/riffet-changes" >/dev/null
  "$OUT/bin/riffet-changes" version >/dev/null
  break
done
if [[ "${RIFFET_BUNDLE_CHANGES:-auto}" == "1" && ! -x "$OUT/bin/riffet-changes" ]]; then
  echo "error: a native riffet-changes binary is required" >&2
  exit 1
fi

if [[ -n "$INDEX_BIN" ]]; then
  cp -L "$INDEX_BIN" "$OUT/bin/riffet-index"
  chmod 755 "$OUT/bin/riffet-index"
  leftover="$(list_non_system_deps "$OUT/bin/riffet-index")"
  if [[ -n "$leftover" ]]; then
    echo "error: unresolved non-system dylib in $OUT/bin/riffet-index: $leftover" >&2
    exit 1
  fi
  codesign --force --sign - "$OUT/bin/riffet-index" >/dev/null
  "$OUT/bin/riffet-index" version >/dev/null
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
fingerprint > "$STAMP"

echo "server payload: $OUT ($(du -sh "$OUT" | awk '{print $1}'), node $NODE_VERSION${MUX_VERSION:+, $MUX_VERSION}${INDEX_VERSION:+, $INDEX_VERSION})"
