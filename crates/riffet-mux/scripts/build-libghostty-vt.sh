#!/usr/bin/env bash
set -euo pipefail

# Offline verified build script for libghostty-vt 1.0.2 static archive.
# Idempotent and cached under crates/riffet-mux/.cache/.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MUX_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CACHE_DIR="${MUX_DIR}/.cache"
DOWNLOADS_DIR="${CACHE_DIR}/downloads"
SRC_BASE_DIR="${CACHE_DIR}/src"
ZIG_CACHE_DIR="${CACHE_DIR}/zig"

VT_VERSION="1.0.2"
VT_BASE_URL="https://release.files.ghostty.org/libghostty-vt/${VT_VERSION}"
VT_SRC_TAR="libghostty-vt-${VT_VERSION}.tar.gz"
VT_DEPS_TAR="libghostty-vt-${VT_VERSION}-deps.tar.gz"
VT_SRC_SHA256="1dcafa8a3357f3a6bbf4f2696e61de611400c5469518716793dfffd35f008b3e"
VT_DEPS_SHA256="c56156dbea82fdf71f13bf0d704cdf4393b6a04208d7f9691e0d7f60c7f9ca4d"

ZIG_VERSION="0.17.1"
PATCH_FILE="${MUX_DIR}/patches/vt-1.0.2-screen-formatter.patch"
OPTIMIZE_MODE="${RIFFET_VT_OPTIMIZE:-ReleaseSafe}"
SIMD_MODE="${RIFFET_VT_SIMD:-false}"
CPU_MODE="${RIFFET_VT_CPU:-baseline}"

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

verify_sha256() {
  local file="$1"
  local expected="$2"
  local actual
  actual="$(sha256_file "$file")"
  if [[ "$actual" != "$expected" ]]; then
    echo "ERROR: SHA256 mismatch for ${file}" >&2
    echo "  expected: ${expected}" >&2
    echo "  actual:   ${actual}" >&2
    return 1
  fi
}

detect_host_triple() {
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"
  case "${os}:${arch}" in
    Darwin:arm64|Darwin:aarch64) echo "aarch64-macos" ;;
    Darwin:x86_64)               echo "x86_64-macos" ;;
    Linux:x86_64)                echo "x86_64-linux" ;;
    Linux:aarch64|Linux:arm64)   echo "aarch64-linux" ;;
    *)
      echo "ERROR: unsupported host platform ${os}:${arch}" >&2
      return 1
      ;;
  esac
}

HOST_TRIPLE="$(detect_host_triple)"
TARGET_DIR_NAME="${RIFFET_VT_TARGET:-${HOST_TRIPLE}}"
OUT_DIR="${CACHE_DIR}/libghostty-vt/${TARGET_DIR_NAME}"
STAMP_FILE="${OUT_DIR}/.build-stamp"

PATCH_SHA256="$(sha256_file "${PATCH_FILE}")"
EXPECTED_STAMP="vt=${VT_VERSION}|src=${VT_SRC_SHA256}|deps=${VT_DEPS_SHA256}|patch=${PATCH_SHA256}|opt=${OPTIMIZE_MODE}|simd=${SIMD_MODE}|cpu=${CPU_MODE}|target=${TARGET_DIR_NAME}"

if [[ -f "${STAMP_FILE}" && -f "${OUT_DIR}/lib/libghostty-vt.a" && -f "${OUT_DIR}/include/ghostty/vt.h" ]]; then
  if [[ "$(cat "${STAMP_FILE}")" == "${EXPECTED_STAMP}" ]]; then
    echo "${OUT_DIR}"
    exit 0
  fi
fi

mkdir -p "${DOWNLOADS_DIR}" "${SRC_BASE_DIR}" "${ZIG_CACHE_DIR}" "${OUT_DIR}"

zig_sha256_for_triple() {
  case "$1" in
    aarch64-macos) echo "75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d" ;;
    x86_64-macos)  echo "9af07b20319fbd0c92ee46ad23e81d6a782b1aaea2cfb8dcbff35f1d2c7ddbb7" ;;
    x86_64-linux)  echo "3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a" ;;
    aarch64-linux) echo "a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795" ;;
    *)
      echo "ERROR: no pinned Zig ${ZIG_VERSION} SHA256 for host triple $1" >&2
      return 1
      ;;
  esac
}

ensure_zig() {
  if [[ -n "${RIFFET_ZIG_BIN:-}" && -x "${RIFFET_ZIG_BIN}" ]]; then
    echo "${RIFFET_ZIG_BIN}"
    return 0
  fi
  if command -v zig >/dev/null 2>&1; then
    local sys_ver
    sys_ver="$(zig version 2>/dev/null || true)"
    if [[ "${sys_ver}" == 0.17.* ]]; then
      command -v zig
      return 0
    fi
  fi

  local zig_name="zig-${HOST_TRIPLE}-${ZIG_VERSION}"
  local zig_dir="${ZIG_CACHE_DIR}/${zig_name}"
  local zig_bin="${zig_dir}/zig"
  if [[ -x "${zig_bin}" ]]; then
    echo "${zig_bin}"
    return 0
  fi

  local expected_zig_sha
  expected_zig_sha="$(zig_sha256_for_triple "${HOST_TRIPLE}")"
  local zig_tar="${DOWNLOADS_DIR}/${zig_name}.tar.xz"
  if [[ -f "${zig_tar}" ]]; then
    if ! verify_sha256 "${zig_tar}" "${expected_zig_sha}" 2>/dev/null; then
      rm -f "${zig_tar}"
    fi
  fi
  if [[ ! -f "${zig_tar}" ]]; then
    local zig_base="${RIFFET_ZIG_MIRROR:-https://ziglang.org/download/${ZIG_VERSION}}"
    zig_base="${zig_base%/}"
    local zig_url="${zig_base}/${zig_name}.tar.xz"
    echo "Downloading Zig ${ZIG_VERSION} (${HOST_TRIPLE}) from ${zig_base}..." >&2
    curl -fsSL --retry 3 -o "${zig_tar}.tmp" "${zig_url}"
    if ! verify_sha256 "${zig_tar}.tmp" "${expected_zig_sha}"; then
      rm -f "${zig_tar}.tmp"
      return 1
    fi
    mv "${zig_tar}.tmp" "${zig_tar}"
  fi

  rm -rf "${zig_dir}.tmp"
  mkdir -p "${zig_dir}.tmp"
  tar -xf "${zig_tar}" -C "${zig_dir}.tmp" --strip-components=1
  rm -rf "${zig_dir}"
  mv "${zig_dir}.tmp" "${zig_dir}"
  echo "${zig_bin}"
}

download_verified() {
  local filename="$1"
  local expected_sha="$2"
  local dest="${DOWNLOADS_DIR}/${filename}"

  if [[ -f "${dest}" ]]; then
    if verify_sha256 "${dest}" "${expected_sha}" 2>/dev/null; then
      return 0
    fi
    rm -f "${dest}"
  fi

  echo "Downloading ${filename}..." >&2
  curl -fsSL --retry 3 -o "${dest}.tmp" "${VT_BASE_URL}/${filename}"
  if ! verify_sha256 "${dest}.tmp" "${expected_sha}"; then
    rm -f "${dest}.tmp"
    return 1
  fi
  mv "${dest}.tmp" "${dest}"
}

download_verified "${VT_SRC_TAR}" "${VT_SRC_SHA256}"
download_verified "${VT_DEPS_TAR}" "${VT_DEPS_SHA256}"
ZIG_BIN="$(ensure_zig)"

# Extract deps tarball (offline Zig package cache)
DEPS_DIR="${SRC_BASE_DIR}/libghostty-vt-${VT_VERSION}-deps"
if [[ ! -f "${DEPS_DIR}/.extracted" ]]; then
  rm -rf "${DEPS_DIR}" "${DEPS_DIR}.tmp"
  mkdir -p "${DEPS_DIR}.tmp"
  tar -xzf "${DOWNLOADS_DIR}/${VT_DEPS_TAR}" -C "${DEPS_DIR}.tmp" --strip-components=1
  touch "${DEPS_DIR}.tmp/.extracted"
  mv "${DEPS_DIR}.tmp" "${DEPS_DIR}"
fi

# Extract clean source tree and apply our minimal patch
BUILD_SRC_DIR="${SRC_BASE_DIR}/libghostty-vt-${VT_VERSION}-patched"
rm -rf "${BUILD_SRC_DIR}"
mkdir -p "${BUILD_SRC_DIR}"
tar -xzf "${DOWNLOADS_DIR}/${VT_SRC_TAR}" -C "${BUILD_SRC_DIR}" --strip-components=1

echo "Applying minimal patch $(basename "${PATCH_FILE}")..." >&2
patch -d "${BUILD_SRC_DIR}" -p1 < "${PATCH_FILE}" >&2

# Build static library offline with --system pointing to verified deps cache
ZIG_GLOBAL_CACHE="${ZIG_GLOBAL_CACHE_DIR:-${CACHE_DIR}/zig-global-cache}"
ZIG_LOCAL_CACHE="${CACHE_DIR}/zig-local-cache-${TARGET_DIR_NAME}"
STAGE_DIR="${OUT_DIR}.tmp"
rm -rf "${STAGE_DIR}"
mkdir -p "${STAGE_DIR}" "${ZIG_GLOBAL_CACHE}" "${ZIG_LOCAL_CACHE}"

ZIG_ARGS=(
  build
  "--system" "${DEPS_DIR}"
  "--cache-dir" "${ZIG_LOCAL_CACHE}"
  "--prefix" "${STAGE_DIR}"
  "-Demit-lib-vt=true"
  "-Doptimize=${OPTIMIZE_MODE}"
  "-Dsimd=${SIMD_MODE}"
  "-Dcpu=${CPU_MODE}"
  "-Dstrip=true"
)

if [[ -n "${RIFFET_VT_ZIG_TARGET:-}" ]]; then
  ZIG_ARGS+=("-Dtarget=${RIFFET_VT_ZIG_TARGET}")
fi

# Prevent libghostty-vt's build.zig (GitVersion.detect) from climbing into the parent Riffet repo
# and panicking on Riffet's release tags (e.g. v0.14.0 != libghostty-vt build.zig version).
SRC_BASE_DIR_PHYS="$(cd "${SRC_BASE_DIR}" && pwd -P)"

echo "Building libghostty-vt ${VT_VERSION} (${OPTIMIZE_MODE}, simd=${SIMD_MODE}, cpu=${CPU_MODE}) via ${ZIG_BIN}..." >&2
(
  cd "${BUILD_SRC_DIR}"
  unset GIT_DIR GIT_WORK_TREE
  GIT_CEILING_DIRECTORIES="${SRC_BASE_DIR_PHYS}" ZIG_GLOBAL_CACHE_DIR="${ZIG_GLOBAL_CACHE}" "${ZIG_BIN}" "${ZIG_ARGS[@]}" >&2
)

if [[ ! -f "${STAGE_DIR}/lib/libghostty-vt.a" ]]; then
  echo "ERROR: libghostty-vt.a was not produced under ${STAGE_DIR}/lib/" >&2
  exit 1
fi

# Verify required patched symbols exist and no libc allocator/VM symbols are exported
# (applies uniformly to both native and cross-compiled static archives).
verify_archive_symbols() {
  local archive="$1"
  local nm_bin="$2"
  local nm_out
  nm_out="$("${nm_bin}" -g "${archive}" 2>/dev/null || true)"
  if [[ -z "${nm_out}" ]]; then
    echo "ERROR: ${nm_bin} produced empty symbol table for ${archive}" >&2
    exit 1
  fi
  for req_sym in ghostty_terminal_new riffet_ghostty_format_screen riffet_ghostty_get_screen_state riffet_ghostty_format_scrollback_range; do
    if ! grep -Eq " [TW] _?${req_sym}$" <<< "${nm_out}"; then
      echo "ERROR: required symbol ${req_sym} missing from libghostty-vt.a" >&2
      exit 1
    fi
  done
  local hijacked
  hijacked="$(grep -E ' [TWBDRVG] _?(malloc|calloc|realloc|free|reallocarray|posix_memalign|aligned_alloc|memalign|valloc|pvalloc|cfree|mmap|mmap64|munmap|mremap|brk|sbrk)$' <<< "${nm_out}" || true)"
  if [[ -n "${hijacked}" ]]; then
    echo "ERROR: libghostty-vt.a defines libc allocator/VM symbol(s) that can hijack host linkage:" >&2
    echo "${hijacked}" >&2
    exit 1
  fi
}

if [[ -z "${RIFFET_VT_ZIG_TARGET:-}" || "${RIFFET_VT_ZIG_TARGET}" == "${HOST_TRIPLE}" ]]; then
  verify_archive_symbols "${STAGE_DIR}/lib/libghostty-vt.a" "${NM:-nm}"
else
  CROSS_NM="${NM:-llvm-nm}"
  if command -v "${CROSS_NM}" >/dev/null 2>&1; then
    verify_archive_symbols "${STAGE_DIR}/lib/libghostty-vt.a" "${CROSS_NM}"
  elif command -v nm >/dev/null 2>&1; then
    verify_archive_symbols "${STAGE_DIR}/lib/libghostty-vt.a" "nm"
  else
    echo "ERROR: no nm/llvm-nm available to verify cross-compiled libghostty-vt.a symbols" >&2
    exit 1
  fi
fi

# Keep only static archive + headers in output cache
rm -rf "${OUT_DIR}/lib" "${OUT_DIR}/include"
mkdir -p "${OUT_DIR}/lib" "${OUT_DIR}/include"
cp "${STAGE_DIR}/lib/libghostty-vt.a" "${OUT_DIR}/lib/libghostty-vt.a"
cp -R "${STAGE_DIR}/include/ghostty" "${OUT_DIR}/include/ghostty"
rm -rf "${STAGE_DIR}"

printf '%s\n' "${EXPECTED_STAMP}" > "${STAMP_FILE}"
echo "${OUT_DIR}"
