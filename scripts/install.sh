#!/bin/sh
set -eu

DEFAULT_REPO="deneuv34/agent-snap"

_WORK_DIR=""
_BIN_STAGE=""
_AGY_STAGE=""

cleanup() {
  if [ -n "${_BIN_STAGE:-}" ] && [ -e "$_BIN_STAGE" ]; then
    rm -f "$_BIN_STAGE" 2>/dev/null || true
  fi
  if [ -n "${_AGY_STAGE:-}" ] && [ -e "$_AGY_STAGE" ]; then
    chmod -R u+w "$_AGY_STAGE" 2>/dev/null || true
    rm -rf "$_AGY_STAGE" 2>/dev/null || true
  fi
  if [ -n "${_WORK_DIR:-}" ] && [ -d "$_WORK_DIR" ]; then
    chmod -R u+w "$_WORK_DIR" 2>/dev/null || true
    rm -rf "$_WORK_DIR" 2>/dev/null || true
  fi
}

trap 'cleanup' EXIT
trap 'cleanup; exit 129' HUP
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

info() {
  printf '%s\n' "$*"
}

warn() {
  printf 'Warning: %s\n' "$*" >&2
}

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Install or update the agent-snap (Blink) binary and host integrations.

Usage:
  install.sh [options]

Options:
  --version <x.y.z|latest>         Release version to install (env: AGENT_SNAP_VERSION, default: latest)
  --bin-dir <path>                 Binary install directory (env: AGENT_SNAP_INSTALL_DIR, default: $HOME/.local/bin)
  --harness <spec>                 auto | all | none | comma-list of antigravity (agy), claude-code (claude), opencode, pi
                                   (env: AGENT_SNAP_HARNESSES, default: auto)
  --scope <global|project>         Installation scope for harnesses (default: global)
  --project-dir <path>             Project directory for --scope project (default: current directory)
  --from-dir <path>                Install from a local release directory containing SHA256SUMS and assets
                                   (env: AGENT_SNAP_RELEASE_DIR)
  --repo <owner/repo>              GitHub repository (default: deneuv34/agent-snap)
  --dry-run                        Print planned actions without modifying files or calling mutating host commands
  -h, --help                       Show this help message
EOF
}

strip_trailing_slash() {
  _sts_val=$1
  while [ "$_sts_val" != "/" ] && [ "${_sts_val%/}" != "$_sts_val" ]; do
    _sts_val=${_sts_val%/}
  done
  printf '%s' "$_sts_val"
}

validate_semver() {
  _vs_val=$1
  [ -n "$_vs_val" ] || return 1
  case "$_vs_val" in
    *[!0-9A-Za-z.+-]* | *..*)
      return 1
      ;;
  esac
  printf '%s\n' "$_vs_val" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
}

validate_repo() {
  _vr_val=$1
  case "$_vr_val" in
    "" | */*/* | /* | */ | *..* | *[!A-Za-z0-9._/-]*)
      return 1
      ;;
    */*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

pick_highest_semver() {
  awk '
    function cmp_num_or_str(a, b) {
      a_num = (a ~ /^[0-9]+$/)
      b_num = (b ~ /^[0-9]+$/)
      if (a_num && b_num) {
        if ((a + 0) != (b + 0)) return ((a + 0) > (b + 0)) ? 1 : -1
        return 0
      }
      if (a_num != b_num) return a_num ? -1 : 1
      if (a == b) return 0
      return (a > b) ? 1 : -1
    }
    function cmp_semver(v1, v2,    p1, p2, m1, m2, b1, b2, n1, n2, i, r, pre1, pre2, pn1, pn2) {
      b1 = v1; sub(/\+.*$/, "", b1)
      b2 = v2; sub(/\+.*$/, "", b2)
      pre1 = ""; if (index(b1, "-") > 0) { pre1 = substr(b1, index(b1, "-") + 1); b1 = substr(b1, 1, index(b1, "-") - 1) }
      pre2 = ""; if (index(b2, "-") > 0) { pre2 = substr(b2, index(b2, "-") + 1); b2 = substr(b2, 1, index(b2, "-") - 1) }
      n1 = split(b1, p1, ".")
      n2 = split(b2, p2, ".")
      for (i = 1; i <= 3; i++) {
        m1 = (i <= n1) ? p1[i] + 0 : 0
        m2 = (i <= n2) ? p2[i] + 0 : 0
        if (m1 != m2) return (m1 > m2) ? 1 : -1
      }
      if (pre1 == "" && pre2 == "") return 0
      if (pre1 == "") return 1
      if (pre2 == "") return -1
      pn1 = split(pre1, m1, ".")
      pn2 = split(pre2, m2, ".")
      for (i = 1; i <= pn1 && i <= pn2; i++) {
        r = cmp_num_or_str(m1[i], m2[i])
        if (r != 0) return r
      }
      if (pn1 != pn2) return (pn1 > pn2) ? 1 : -1
      return 0
    }
    NF > 0 {
      if (best == "" || cmp_semver($1, best) > 0) best = $1
    }
    END {
      if (best != "") print best
    }
  '
}

parse_harness_spec() {
  _phs_spec=$1
  SEL_MODE=""
  WANT_ANTIGRAVITY=0
  WANT_CLAUDE=0
  WANT_OPENCODE=0
  WANT_PI=0

  case "$_phs_spec" in
    "" | ,* | *, | *,,*)
      fail "invalid --harness value: $_phs_spec"
      ;;
  esac

  _phs_count=0
  _phs_special=""
  _phs_old_ifs=$IFS
  IFS=,
  set -f
  for _phs_raw in $_phs_spec; do
    _phs_token=$(printf '%s' "$_phs_raw" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    [ -n "$_phs_token" ] || fail "invalid empty entry in --harness: $_phs_spec"
    _phs_count=$((_phs_count + 1))
    case "$_phs_token" in
      auto | all | none)
        _phs_special=$_phs_token
        SEL_MODE=$_phs_token
        ;;
      antigravity | agy)
        WANT_ANTIGRAVITY=1
        [ -n "$SEL_MODE" ] || SEL_MODE="list"
        ;;
      claude-code | claude)
        WANT_CLAUDE=1
        [ -n "$SEL_MODE" ] || SEL_MODE="list"
        ;;
      opencode)
        WANT_OPENCODE=1
        [ -n "$SEL_MODE" ] || SEL_MODE="list"
        ;;
      pi)
        WANT_PI=1
        [ -n "$SEL_MODE" ] || SEL_MODE="list"
        ;;
      *)
        IFS=$_phs_old_ifs
        set +f
        fail "unknown harness '$_phs_token' (expected auto, all, none, antigravity/agy, claude-code/claude, opencode, pi)"
        ;;
    esac
  done
  IFS=$_phs_old_ifs
  set +f

  if [ -n "$_phs_special" ] && [ "$_phs_count" -gt 1 ]; then
    fail "cannot combine '$_phs_special' with other harness entries: $_phs_spec"
  fi
}

find_agy() {
  if command -v agy >/dev/null 2>&1; then
    command -v agy
    return 0
  fi
  if [ -n "${HOME:-}" ] && [ -x "$HOME/.gemini/bin/agy" ]; then
    printf '%s\n' "$HOME/.gemini/bin/agy"
    return 0
  fi
  if [ -n "${HOME:-}" ] && [ -x "$HOME/.local/bin/agy" ]; then
    printf '%s\n' "$HOME/.local/bin/agy"
    return 0
  fi
  return 1
}

find_claude() {
  if command -v claude >/dev/null 2>&1; then
    command -v claude
    return 0
  fi
  if [ -n "${HOME:-}" ] && [ -x "$HOME/.local/bin/claude" ]; then
    printf '%s\n' "$HOME/.local/bin/claude"
    return 0
  fi
  return 1
}

has_antigravity_app() {
  _haa_dirs=${AGENT_SNAP_MAC_APP_DIRS-/Applications${HOME:+:$HOME/Applications}}
  [ -n "$_haa_dirs" ] || return 1
  _haa_old_ifs=$IFS
  IFS=:
  set -f
  for _haa_dir in $_haa_dirs; do
    if [ -n "$_haa_dir" ] && { [ -d "$_haa_dir/Antigravity.app" ] || [ -d "$_haa_dir/Antigravity IDE.app" ]; }; then
      IFS=$_haa_old_ifs
      set +f
      return 0
    fi
  done
  IFS=$_haa_old_ifs
  set +f
  return 1
}

detect_harnesses() {
  WANT_ANTIGRAVITY=0
  WANT_CLAUDE=0
  WANT_OPENCODE=0
  WANT_PI=0

  if find_agy >/dev/null 2>&1 ||
     { [ -n "${HOME:-}" ] && [ -d "$HOME/.gemini/config" ]; } ||
     has_antigravity_app ||
     { [ "$SCOPE" = "project" ] && [ -d "$PROJECT_DIR/.agents" ]; }; then
    WANT_ANTIGRAVITY=1
  fi

  if find_claude >/dev/null 2>&1; then
    WANT_CLAUDE=1
  fi

  if command -v opencode >/dev/null 2>&1 ||
     { [ -n "${HOME:-}" ] && [ -d "$HOME/.config/opencode" ]; } ||
     { [ "$SCOPE" = "project" ] && { [ -f "$PROJECT_DIR/opencode.json" ] || [ -f "$PROJECT_DIR/opencode.jsonc" ] || [ -d "$PROJECT_DIR/.opencode" ]; }; }; then
    WANT_OPENCODE=1
  fi

  if command -v pi >/dev/null 2>&1; then
    WANT_PI=1
  fi
}

resolve_version_from_dir() {
  _rvd_dir=$1
  _rvd_candidates=""

  for _rvd_file in "$_rvd_dir"/agent-snap_*_"${OS}"_"${ARCH}"; do
    [ -e "$_rvd_file" ] || continue
    _rvd_base=$(basename "$_rvd_file")
    _rvd_ver=${_rvd_base#agent-snap_}
    _rvd_ver=${_rvd_ver%_${OS}_${ARCH}}
    if validate_semver "$_rvd_ver"; then
      _rvd_candidates="${_rvd_candidates}${_rvd_ver}
"
    fi
  done

  if [ -z "$_rvd_candidates" ]; then
    for _rvd_file in "$_rvd_dir"/agent-snap-agy_*.zip; do
      [ -e "$_rvd_file" ] || continue
      _rvd_base=$(basename "$_rvd_file")
      _rvd_ver=${_rvd_base#agent-snap-agy_}
      _rvd_ver=${_rvd_ver%.zip}
      if validate_semver "$_rvd_ver"; then
        _rvd_candidates="${_rvd_candidates}${_rvd_ver}
"
      fi
    done
  fi

  if [ -z "$_rvd_candidates" ] && [ -f "$_rvd_dir/SHA256SUMS" ]; then
    _rvd_candidates=$(awk -v os="$OS" -v arch="$ARCH" '
      {
        sub(/\r$/, "")
        rest = $0
        sub(/^[0-9A-Fa-f]+[ \t]+[*]?(\.\/)?/, "", rest)
        suffix = "_" os "_" arch
        if (index(rest, "agent-snap_") == 1 && length(rest) > length("agent-snap_") + length(suffix) && substr(rest, length(rest) - length(suffix) + 1) == suffix) {
          print substr(rest, length("agent-snap_") + 1, length(rest) - length("agent-snap_") - length(suffix))
        }
      }
    ' "$_rvd_dir/SHA256SUMS")
  fi

  _rvd_best=$(printf '%s' "$_rvd_candidates" | pick_highest_semver)
  [ -n "$_rvd_best" ] || fail "could not determine release version from $_rvd_dir"
  validate_semver "$_rvd_best" || fail "invalid release version in $_rvd_dir: $_rvd_best"
  TARGET_VERSION=$_rvd_best
}

resolve_latest_version_remote() {
  command -v curl >/dev/null 2>&1 || fail "curl is required to download releases"
  _rlvr_url=$(curl -fsSILo /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest") ||
    fail "failed to resolve latest release from https://github.com/${REPO}/releases/latest"

  case "$_rlvr_url" in
    */releases/tag/*)
      _rlvr_tag=${_rlvr_url##*/releases/tag/}
      _rlvr_tag=${_rlvr_tag%%\?*}
      _rlvr_tag=${_rlvr_tag%%#*}
      case "$_rlvr_tag" in
        v*) _rlvr_tag=${_rlvr_tag#v} ;;
      esac
      validate_semver "$_rlvr_tag" || fail "invalid release tag resolved from GitHub: $_rlvr_url"
      TARGET_VERSION=$_rlvr_tag
      ;;
    *)
      fail "no release tag found at https://github.com/${REPO}/releases/latest (resolved to $_rlvr_url)"
      ;;
  esac
}

ensure_work_dir() {
  if [ -z "$_WORK_DIR" ]; then
    _ewd_base=${TMPDIR:-/tmp}
    _ewd_base=$(strip_trailing_slash "$_ewd_base")
    [ -n "$_ewd_base" ] || _ewd_base="/tmp"
    _WORK_DIR=$(mktemp -d "${_ewd_base}/agent-snap-install.XXXXXX")
  fi
}

fetch_asset() {
  _fa_name=$1
  _fa_dest=$2
  if [ -n "$FROM_DIR" ]; then
    [ -f "$FROM_DIR/$_fa_name" ] || fail "missing local release asset: $FROM_DIR/$_fa_name"
    cp "$FROM_DIR/$_fa_name" "$_fa_dest"
  else
    command -v curl >/dev/null 2>&1 || fail "curl is required to download releases"
    curl -fsSL -o "$_fa_dest" "https://github.com/${REPO}/releases/download/v${TARGET_VERSION}/${_fa_name}" ||
      fail "failed to download https://github.com/${REPO}/releases/download/v${TARGET_VERSION}/${_fa_name}"
  fi
}

compute_sha256() {
  _cs_file=$1
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$_cs_file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$_cs_file" | awk '{print tolower($1)}'
  else
    fail "neither sha256sum nor shasum is available to verify downloads"
  fi
}

verify_sha256() {
  _vs2_asset=$1
  _vs2_file=$2
  _vs2_sums=$3

  [ -f "$_vs2_sums" ] || fail "SHA256SUMS file is missing"

  _vs2_matches=$(awk -v target="$_vs2_asset" '
    {
      sub(/\r$/, "")
      h = substr($0, 1, 64)
      sep = substr($0, 65, 1)
      if (length(h) == 64 && h ~ /^[0-9A-Fa-f]+$/ && (sep == " " || sep == "\t")) {
        rest = substr($0, 65)
        sub(/^[ \t]+/, "", rest)
        sub(/^[*]/, "", rest)
        sub(/^\.\//, "", rest)
        if (rest == target) {
          print tolower(h)
        }
      }
    }
  ' "$_vs2_sums")

  _vs2_count=$(printf '%s\n' "$_vs2_matches" | awk 'NF > 0 { n++ } END { print n + 0 }')
  if [ "$_vs2_count" -eq 0 ]; then
    fail "no SHA256SUMS entry found for $_vs2_asset"
  fi
  if [ "$_vs2_count" -ne 1 ]; then
    fail "multiple SHA256SUMS entries found for $_vs2_asset"
  fi

  _vs2_expected=$(printf '%s\n' "$_vs2_matches" | head -n 1)
  _vs2_actual=$(compute_sha256 "$_vs2_file")
  [ -n "$_vs2_actual" ] || fail "failed to compute SHA-256 for $_vs2_asset"

  if [ "$_vs2_expected" != "$_vs2_actual" ]; then
    fail "SHA-256 checksum mismatch for $_vs2_asset (expected $_vs2_expected, got $_vs2_actual)"
  fi
}

path_contains_dir() {
  _pcd_target=$(strip_trailing_slash "$1")
  _pcd_old_ifs=$IFS
  IFS=:
  set -f
  for _pcd_entry in ${PATH:-}; do
    _pcd_entry=$(strip_trailing_slash "$_pcd_entry")
    if [ "$_pcd_entry" = "$_pcd_target" ]; then
      IFS=$_pcd_old_ifs
      set +f
      return 0
    fi
  done
  IFS=$_pcd_old_ifs
  set +f
  return 1
}

extract_zip_with_node() {
  _ez_zip=$1
  _ez_dest=$2
  AGY_ZIP_PATH="$_ez_zip" AGY_ZIP_DEST="$_ez_dest" node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const zlib = require("node:zlib");

    const zipPath = process.env.AGY_ZIP_PATH;
    const destRoot = path.resolve(process.env.AGY_ZIP_DEST);
    const buf = fs.readFileSync(zipPath);

    let eocdOffset = -1;
    const minOffset = Math.max(0, buf.length - 65557);
    for (let i = buf.length - 22; i >= minOffset; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) throw new Error("Invalid ZIP archive: EOCD not found");

    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);
    fs.mkdirSync(destRoot, { recursive: true });

    let ptr = cdOffset;
    for (let i = 0; i < totalEntries; i++) {
      if (buf.readUInt32LE(ptr) !== 0x02014b50) {
        throw new Error("Invalid ZIP central directory header");
      }
      const method = buf.readUInt16LE(ptr + 10);
      const compSize = buf.readUInt32LE(ptr + 20);
      const nameLen = buf.readUInt16LE(ptr + 28);
      const extraLen = buf.readUInt16LE(ptr + 30);
      const commentLen = buf.readUInt16LE(ptr + 32);
      const localOffset = buf.readUInt32LE(ptr + 42);
      const rawName = buf.toString("utf8", ptr + 46, ptr + 46 + nameLen).replace(/\\/g, "/");
      ptr += 46 + nameLen + extraLen + commentLen;

      if (!rawName || rawName.startsWith("/") || /^[A-Za-z]:/.test(rawName)) {
        throw new Error(`Unsafe ZIP entry path: ${rawName}`);
      }
      const parts = rawName.split("/").filter(Boolean);
      if (parts.some((p) => p === "." || p === "..")) {
        throw new Error(`Unsafe ZIP entry traversal: ${rawName}`);
      }
      const outPath = path.resolve(destRoot, ...parts);
      if (outPath !== destRoot && !outPath.startsWith(destRoot + path.sep)) {
        throw new Error(`ZIP entry escapes destination: ${rawName}`);
      }

      if (rawName.endsWith("/")) {
        fs.mkdirSync(outPath, { recursive: true });
        continue;
      }

      if (buf.readUInt32LE(localOffset) !== 0x04034b50) {
        throw new Error(`Invalid ZIP local header for ${rawName}`);
      }
      const lhNameLen = buf.readUInt16LE(localOffset + 26);
      const lhExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
      const compressed = buf.subarray(dataStart, dataStart + compSize);
      let data;
      if (method === 0) {
        data = compressed;
      } else if (method === 8) {
        data = zlib.inflateRawSync(compressed);
      } else {
        throw new Error(`Unsupported ZIP compression method ${method} for ${rawName}`);
      }
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, data);
    }
  '
}

extract_zip() {
  _ex_zip=$1
  _ex_dest=$2
  mkdir -p "$_ex_dest"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$_ex_zip" -d "$_ex_dest"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -m zipfile -e "$_ex_zip" "$_ex_dest"
  elif command -v node >/dev/null 2>&1; then
    extract_zip_with_node "$_ex_zip" "$_ex_dest"
  else
    fail "cannot extract $_ex_zip: install unzip, python3, or node"
  fi
}

install_dir_atomic() {
  _ida_src=$1
  _ida_dest=$2
  _ida_parent=$(dirname "$_ida_dest")
  _ida_base=$(basename "$_ida_dest")

  mkdir -p "$_ida_parent"
  _AGY_STAGE=$(mktemp -d "$_ida_parent/.${_ida_base}.stage.XXXXXX")
  cp -R "$_ida_src"/. "$_AGY_STAGE"/

  _ida_backup="$_ida_parent/.${_ida_base}.old.$$"
  if [ -e "$_ida_backup" ]; then
    chmod -R u+w "$_ida_backup" 2>/dev/null || true
    rm -rf "$_ida_backup"
  fi
  if [ -e "$_ida_dest" ]; then
    mv "$_ida_dest" "$_ida_backup"
  fi
  if ! mv "$_AGY_STAGE" "$_ida_dest"; then
    if [ -e "$_ida_backup" ] && [ ! -e "$_ida_dest" ]; then
      mv "$_ida_backup" "$_ida_dest" 2>/dev/null || true
    fi
    fail "failed to place plugin directory at $_ida_dest"
  fi
  _AGY_STAGE=""
  if [ -e "$_ida_backup" ]; then
    chmod -R u+w "$_ida_backup" 2>/dev/null || true
    rm -rf "$_ida_backup"
  fi
}

check_node_for_antigravity() {
  _cn_bin=$(command -v node 2>/dev/null || true)
  if [ -z "$_cn_bin" ]; then
    info "Note: Antigravity plugin hooks and MCP require Node.js >= 22.19 on PATH (node was not found)."
    return 0
  fi

  _cn_ver=$("$_cn_bin" -v 2>/dev/null || true)
  _cn_clean=${_cn_ver#v}
  _cn_major=${_cn_clean%%.*}
  _cn_rest=${_cn_clean#*.}
  _cn_minor=${_cn_rest%%.*}

  case "$_cn_major" in
    "" | *[!0-9]*)
      info "Note: could not parse Node.js version ('$_cn_ver'); Antigravity plugin requires Node.js >= 22.19."
      return 0
      ;;
  esac
  case "$_cn_minor" in
    "" | *[!0-9]*)
      _cn_minor=0
      ;;
  esac

  if [ "$_cn_major" -lt 22 ] || { [ "$_cn_major" -eq 22 ] && [ "$_cn_minor" -lt 19 ]; }; then
    info "Note: Antigravity plugin requires Node.js >= 22.19 (found $_cn_ver at $_cn_bin)."
  fi

  case "$_cn_bin" in
    /usr/bin/* | /bin/* | /usr/local/bin/* | /opt/homebrew/bin/*)
      ;;
    *)
      info "Note: node ($_cn_bin) is outside standard non-interactive PATH (/usr/local/bin, /opt/homebrew/bin, /usr/bin). Antigravity IDE / App may require Node.js >= 22.19 in default system PATH."
      ;;
  esac
}

install_binary() {
  _ib_asset="agent-snap_${TARGET_VERSION}_${OS}_${ARCH}"
  _ib_target="$BIN_DIR/agent-snap"

  if [ "$DRY_RUN" = "1" ]; then
    info "[dry-run] Would fetch and verify $_ib_asset against SHA256SUMS"
    info "[dry-run] Would atomically install agent-snap (${TARGET_VERSION}) -> $_ib_target"
  else
    ensure_work_dir
    fetch_asset "SHA256SUMS" "$_WORK_DIR/SHA256SUMS"
    fetch_asset "$_ib_asset" "$_WORK_DIR/$_ib_asset"
    verify_sha256 "$_ib_asset" "$_WORK_DIR/$_ib_asset" "$_WORK_DIR/SHA256SUMS"

    mkdir -p "$BIN_DIR"
    _BIN_STAGE=$(mktemp "$BIN_DIR/.agent-snap.tmp.XXXXXX")
    cp "$_WORK_DIR/$_ib_asset" "$_BIN_STAGE"
    chmod 0755 "$_BIN_STAGE"
    mv -f "$_BIN_STAGE" "$_ib_target"
    _BIN_STAGE=""
    info "Installed agent-snap ${TARGET_VERSION} -> $_ib_target"
  fi

  if ! path_contains_dir "$BIN_DIR"; then
    warn "$BIN_DIR is not in PATH. Add it to your shell profile: export PATH=\"$BIN_DIR:\$PATH\""
  fi
}

install_antigravity() {
  _ia_asset="agent-snap-agy_${TARGET_VERSION}.zip"
  _ia_agy_bin=$(find_agy 2>/dev/null || true)

  if [ "$DRY_RUN" = "1" ]; then
    info "[dry-run] Would fetch, verify, and extract $_ia_asset"
    if [ "$SCOPE" = "global" ]; then
      if [ -n "$_ia_agy_bin" ]; then
        info "[dry-run] Would run: $_ia_agy_bin plugin install <extracted-agy-plugin>"
      else
        info "[dry-run] Would atomically install Antigravity plugin -> $HOME/.gemini/config/plugins/agent-snap"
      fi
    else
      info "[dry-run] Would atomically install Antigravity plugin -> $PROJECT_DIR/.agents/plugins/agent-snap"
    fi
    check_node_for_antigravity
    return 0
  fi

  ensure_work_dir
  if [ ! -f "$_WORK_DIR/SHA256SUMS" ]; then
    fetch_asset "SHA256SUMS" "$_WORK_DIR/SHA256SUMS"
  fi
  fetch_asset "$_ia_asset" "$_WORK_DIR/$_ia_asset"
  verify_sha256 "$_ia_asset" "$_WORK_DIR/$_ia_asset" "$_WORK_DIR/SHA256SUMS"

  _ia_extract="$_WORK_DIR/agy-extract"
  extract_zip "$_WORK_DIR/$_ia_asset" "$_ia_extract"

  _ia_src=""
  if [ -f "$_ia_extract/plugin.json" ]; then
    _ia_src="$_ia_extract"
  else
    _ia_hits=0
    for _ia_sub in "$_ia_extract"/*; do
      if [ -d "$_ia_sub" ] && [ -f "$_ia_sub/plugin.json" ]; then
        _ia_src="$_ia_sub"
        _ia_hits=$((_ia_hits + 1))
      fi
    done
    [ "$_ia_hits" -eq 1 ] || fail "extracted $_ia_asset does not contain plugin.json"
  fi

  if [ "$SCOPE" = "global" ]; then
    if [ -n "$_ia_agy_bin" ]; then
      "$_ia_agy_bin" plugin install "$_ia_src"
      info "Installed/updated Antigravity plugin via $_ia_agy_bin"
    else
      [ -n "${HOME:-}" ] || fail "HOME is not set; cannot resolve ~/.gemini/config/plugins/agent-snap"
      install_dir_atomic "$_ia_src" "$HOME/.gemini/config/plugins/agent-snap"
      info "Installed/updated Antigravity plugin -> $HOME/.gemini/config/plugins/agent-snap"
    fi
  else
    install_dir_atomic "$_ia_src" "$PROJECT_DIR/.agents/plugins/agent-snap"
    info "Installed/updated Antigravity plugin -> $PROJECT_DIR/.agents/plugins/agent-snap"
  fi

  check_node_for_antigravity
}

claude_has_marketplace() {
  _chm_json=$1
  if command -v node >/dev/null 2>&1; then
    CLAUDE_JSON="$_chm_json" node -e '
      const raw = (process.env.CLAUDE_JSON || "").trim();
      if (!raw) process.exit(1);
      const data = JSON.parse(raw);
      const list = Array.isArray(data) ? data : (data.marketplaces || data.items || []);
      const found = Array.isArray(list) && list.some((m) =>
        m === "agent-snap" || (m && typeof m === "object" && (m.name === "agent-snap" || m.id === "agent-snap"))
      );
      process.exit(found ? 0 : 1);
    '
    return $?
  fi
  if command -v python3 >/dev/null 2>&1; then
    CLAUDE_JSON="$_chm_json" python3 -c '
import json, os, sys
raw = os.environ.get("CLAUDE_JSON", "").strip()
if not raw: sys.exit(1)
data = json.loads(raw)
items = data if isinstance(data, list) else (data.get("marketplaces") or data.get("items") or [])
found = any(m == "agent-snap" or (isinstance(m, dict) and (m.get("name") == "agent-snap" or m.get("id") == "agent-snap")) for m in items)
sys.exit(0 if found else 1)
'
    return $?
  fi
  fail "node or python3 is required to inspect Claude Code JSON"
}

claude_has_plugin() {
  _chp_json=$1
  _chp_scope=$2
  _chp_proj=$3
  if command -v node >/dev/null 2>&1; then
    CLAUDE_JSON="$_chp_json" CLAUDE_SCOPE="$_chp_scope" CLAUDE_PROJ="$_chp_proj" node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      function norm(p) {
        try { return fs.realpathSync(p); } catch { return path.resolve(p); }
      }
      const raw = (process.env.CLAUDE_JSON || "").trim();
      if (!raw) process.exit(1);
      const data = JSON.parse(raw);
      const scope = process.env.CLAUDE_SCOPE;
      const proj = norm(process.env.CLAUDE_PROJ);
      const list = Array.isArray(data) ? data : (data.installed || data.plugins || data.items || []);
      const found = Array.isArray(list) && list.some((p) => {
        if (typeof p === "string") return p === "agent-snap@agent-snap";
        if (!p || typeof p !== "object") return false;
        const idMatch =
          p.id === "agent-snap@agent-snap" ||
          p.name === "agent-snap@agent-snap" ||
          p.plugin === "agent-snap@agent-snap" ||
          (p.name === "agent-snap" && p.marketplace === "agent-snap");
        if (!idMatch) return false;
        if (p.scope && p.scope !== scope) return false;
        if (scope === "project" && (p.projectPath || p.path)) {
          return norm(p.projectPath || p.path) === proj;
        }
        return true;
      });
      process.exit(found ? 0 : 1);
    '
    return $?
  fi
  if command -v python3 >/dev/null 2>&1; then
    CLAUDE_JSON="$_chp_json" CLAUDE_SCOPE="$_chp_scope" CLAUDE_PROJ="$_chp_proj" python3 -c '
import json, os, sys
raw = os.environ.get("CLAUDE_JSON", "").strip()
if not raw: sys.exit(1)
data = json.loads(raw)
scope = os.environ["CLAUDE_SCOPE"]
proj = os.path.realpath(os.environ["CLAUDE_PROJ"])
items = data if isinstance(data, list) else (data.get("installed") or data.get("plugins") or data.get("items") or [])
for p in items:
    if p == "agent-snap@agent-snap":
        sys.exit(0)
    if not isinstance(p, dict):
        continue
    id_ok = (p.get("id") == "agent-snap@agent-snap" or p.get("name") == "agent-snap@agent-snap" or p.get("plugin") == "agent-snap@agent-snap" or (p.get("name") == "agent-snap" and p.get("marketplace") == "agent-snap"))
    if not id_ok:
        continue
    if p.get("scope") and p.get("scope") != scope:
        continue
    pp = p.get("projectPath") or p.get("path")
    if scope == "project" and pp and os.path.realpath(pp) != proj:
        continue
    sys.exit(0)
sys.exit(1)
'
    return $?
  fi
  fail "node or python3 is required to inspect Claude Code JSON"
}

install_claude_code() {
  _icc_bin=$(find_claude 2>/dev/null || true)
  _icc_scope="user"
  if [ "$SCOPE" = "project" ]; then
    _icc_scope="project"
  fi

  if [ "$DRY_RUN" = "1" ]; then
    if [ -z "$_icc_bin" ]; then
      warn "claude CLI not found in PATH or \$HOME/.local/bin/claude (real run would fail)"
    fi
    info "[dry-run] Would ensure Claude Code marketplace ($REPO) and install/update agent-snap@agent-snap (scope: $_icc_scope)"
    return 0
  fi

  [ -n "$_icc_bin" ] || fail "claude CLI not found in PATH or \$HOME/.local/bin/claude"
  command -v node >/dev/null 2>&1 || command -v python3 >/dev/null 2>&1 ||
    fail "node or python3 is required to inspect Claude Code JSON"

  _icc_mkt=$("$_icc_bin" plugin marketplace list --json) || fail "claude plugin marketplace list --json failed"
  if claude_has_marketplace "$_icc_mkt"; then
    "$_icc_bin" plugin marketplace update agent-snap
  else
    "$_icc_bin" plugin marketplace add "$REPO"
  fi

  if [ "$SCOPE" = "project" ]; then
    _icc_plg=$(cd "$PROJECT_DIR" && "$_icc_bin" plugin list --json) || fail "claude plugin list --json failed"
    if claude_has_plugin "$_icc_plg" "$_icc_scope" "$PROJECT_DIR"; then
      (cd "$PROJECT_DIR" && "$_icc_bin" plugin update agent-snap@agent-snap -s "$_icc_scope")
    else
      (cd "$PROJECT_DIR" && "$_icc_bin" plugin install agent-snap@agent-snap -s "$_icc_scope")
    fi
  else
    _icc_plg=$("$_icc_bin" plugin list --json) || fail "claude plugin list --json failed"
    if claude_has_plugin "$_icc_plg" "$_icc_scope" "$PROJECT_DIR"; then
      "$_icc_bin" plugin update agent-snap@agent-snap -s "$_icc_scope"
    else
      "$_icc_bin" plugin install agent-snap@agent-snap -s "$_icc_scope"
    fi
  fi
  info "Installed/updated Claude Code plugin (scope: $_icc_scope)"
}

install_opencode() {
  if [ "$SCOPE" = "global" ]; then
    [ -n "${HOME:-}" ] || fail "HOME is not set; cannot resolve ~/.config/opencode"
    _io_dir="$HOME/.config/opencode"
  else
    _io_dir="$PROJECT_DIR"
  fi

  if [ -f "$_io_dir/opencode.json" ]; then
    _io_file="$_io_dir/opencode.json"
  elif [ -f "$_io_dir/opencode.jsonc" ]; then
    _io_file="$_io_dir/opencode.jsonc"
  else
    _io_file="$_io_dir/opencode.json"
  fi

  if [ "$VERSION_PINNED" = "1" ]; then
    _io_entry="@agent-snap/opencode@${TARGET_VERSION}"
  else
    _io_entry="@agent-snap/opencode"
  fi

  if ! command -v node >/dev/null 2>&1; then
    if [ "$DRY_RUN" = "1" ]; then
      warn "node not found on PATH (real run requires node to update OpenCode config)"
      info "[dry-run] Would update OpenCode config -> $_io_file (entry: $_io_entry)"
      return 0
    fi
    fail "node is required to update OpenCode configuration"
  fi

  OC_FILE="$_io_file" OC_ENTRY="$_io_entry" OC_DRY_RUN="$DRY_RUN" node -e '
    const fs = require("node:fs");
    const path = require("node:path");

    const filePath = process.env.OC_FILE;
    const entry = process.env.OC_ENTRY;
    const dryRun = process.env.OC_DRY_RUN === "1";

    let config = {};
    let existingMode = null;

    if (fs.existsSync(filePath)) {
      const st = fs.statSync(filePath);
      existingMode = st.mode & 0o777;
      const raw = fs.readFileSync(filePath, "utf8");
      if (raw.trim() !== "") {
        try {
          config = JSON.parse(raw);
        } catch (err) {
          console.error(`Error: cannot safely update ${filePath} because it is not strict JSON (comments or trailing commas cannot be preserved by JSON.parse).`);
          console.error(`Add "${entry}" manually under "plugins" (OpenCode 2.x) or "plugin" (OpenCode 1.x):`);
          console.error(`  { "plugins": ["${entry}"] }`);
          process.exit(1);
        }
      }
    }

    if (config === null || typeof config !== "object" || Array.isArray(config)) {
      console.error(`Error: ${filePath} must contain a JSON object at top level.`);
      process.exit(1);
    }

    const key = Object.prototype.hasOwnProperty.call(config, "plugins")
      ? "plugins"
      : Object.prototype.hasOwnProperty.call(config, "plugin")
        ? "plugin"
        : "plugins";

    const current = config[key] === undefined ? [] : config[key];
    if (!Array.isArray(current)) {
      console.error(`Error: "${key}" in ${filePath} must be an array.`);
      process.exit(1);
    }

    const updated = [];
    let replaced = false;
    for (const item of current) {
      if (item === "@agent-snap/opencode" || (typeof item === "string" && item.startsWith("@agent-snap/opencode@"))) {
        if (!replaced) {
          updated.push(entry);
          replaced = true;
        }
      } else {
        updated.push(item);
      }
    }
    if (!replaced) {
      updated.push(entry);
    }
    config[key] = updated;

    if (dryRun) {
      console.log(`[dry-run] Would update OpenCode config ${filePath} (key: ${key}, entry: ${entry})`);
      process.exit(0);
    }

    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(dir, `.opencode.tmp.${process.pid}.${Date.now()}`);
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2) + "\n", {
        encoding: "utf8",
        mode: existingMode ?? 0o644,
      });
      if (existingMode !== null) {
        fs.chmodSync(tmpPath, existingMode);
      }
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      throw err;
    }
    console.log(`Updated OpenCode config -> ${filePath} (${key}: ${entry})`);
  '
}

pi_text_has_package() {
  printf '%s\n' "$1" | grep -Eq '(^|[[:space:]"'"'"'])(npm:)?@agent-snap/pi(@[^[:space:]"'"'"',]+)?($|[[:space:]"'"'"',])'
}

pi_project_installed() {
  _ppi_settings="$PROJECT_DIR/.pi/settings.json"
  if [ -f "$_ppi_settings" ]; then
    if command -v node >/dev/null 2>&1; then
      PI_SETTINGS="$_ppi_settings" node -e '
        const fs = require("node:fs");
        try {
          const data = JSON.parse(fs.readFileSync(process.env.PI_SETTINGS, "utf8"));
          const pkgs = Array.isArray(data && data.packages) ? data.packages : [];
          const hit = pkgs.some((p) => {
            const s = typeof p === "string" ? p : (p && typeof p === "object" ? p.source : "");
            return typeof s === "string" && /^(npm:)?@agent-snap\/pi(@.+)?$/.test(s.trim());
          });
          process.exit(hit ? 0 : 1);
        } catch {
          process.exit(1);
        }
      '
      return $?
    fi
    pi_text_has_package "$(cat "$_ppi_settings")"
    return $?
  fi

  _ppi_list=$(cd "$PROJECT_DIR" && "$1" list) || fail "pi list failed"
  if printf '%s\n' "$_ppi_list" | grep -Eq 'Project packages:'; then
    _ppi_section=$(printf '%s\n' "$_ppi_list" | awk '
      /Project packages:/ { in_proj = 1; next }
      /User packages:/ { in_proj = 0 }
      in_proj { print }
    ')
    pi_text_has_package "$_ppi_section"
    return $?
  fi
  return 1
}

install_pi() {
  _ip_bin=$(command -v pi 2>/dev/null || true)
  if [ "$VERSION_PINNED" = "1" ]; then
    _ip_spec="npm:@agent-snap/pi@${TARGET_VERSION}"
  else
    _ip_spec="npm:@agent-snap/pi"
  fi

  if [ "$DRY_RUN" = "1" ]; then
    if [ -z "$_ip_bin" ]; then
      warn "pi CLI not found on PATH (real run would fail)"
    fi
    if [ "$SCOPE" = "project" ]; then
      info "[dry-run] Would ensure $_ip_spec in $PROJECT_DIR (project scope)"
    else
      info "[dry-run] Would ensure $_ip_spec (global scope)"
    fi
    return 0
  fi

  [ -n "$_ip_bin" ] || fail "pi CLI not found on PATH"

  if [ "$SCOPE" = "project" ]; then
    if pi_project_installed "$_ip_bin"; then
      if [ "$VERSION_PINNED" = "1" ]; then
        (cd "$PROJECT_DIR" && "$_ip_bin" install "$_ip_spec" -l)
      else
        (cd "$PROJECT_DIR" && "$_ip_bin" update npm:@agent-snap/pi)
      fi
    else
      (cd "$PROJECT_DIR" && "$_ip_bin" install "$_ip_spec" -l)
    fi
    info "Installed/updated Pi extension (${_ip_spec}, scope: project)"
  else
    _ip_list=$("$_ip_bin" list) || fail "pi list failed"
    if pi_text_has_package "$_ip_list"; then
      if [ "$VERSION_PINNED" = "1" ]; then
        "$_ip_bin" install "$_ip_spec"
      else
        "$_ip_bin" update npm:@agent-snap/pi
      fi
    else
      "$_ip_bin" install "$_ip_spec"
    fi
    info "Installed/updated Pi extension (${_ip_spec}, scope: global)"
  fi
}

VERSION_RAW=${AGENT_SNAP_VERSION:-latest}
BIN_DIR=${AGENT_SNAP_INSTALL_DIR:-}
HARNESS_RAW=${AGENT_SNAP_HARNESSES:-auto}
SCOPE="global"
PROJECT_DIR=$(pwd -P)
PROJECT_DIR_EXPLICIT=0
FROM_DIR=${AGENT_SNAP_RELEASE_DIR:-}
REPO="$DEFAULT_REPO"
DRY_RUN=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --version=*)
      VERSION_RAW=${1#--version=}
      [ -n "$VERSION_RAW" ] || fail "--version requires a non-empty value"
      shift
      ;;
    --version)
      [ "$#" -ge 2 ] || fail "--version requires a value"
      VERSION_RAW=$2
      [ -n "$VERSION_RAW" ] || fail "--version requires a non-empty value"
      shift 2
      ;;
    --bin-dir=*)
      BIN_DIR=${1#--bin-dir=}
      [ -n "$BIN_DIR" ] || fail "--bin-dir requires a non-empty value"
      shift
      ;;
    --bin-dir)
      [ "$#" -ge 2 ] || fail "--bin-dir requires a value"
      BIN_DIR=$2
      [ -n "$BIN_DIR" ] || fail "--bin-dir requires a non-empty value"
      shift 2
      ;;
    --harness=*)
      HARNESS_RAW=${1#--harness=}
      [ -n "$HARNESS_RAW" ] || fail "--harness requires a non-empty value"
      shift
      ;;
    --harness)
      [ "$#" -ge 2 ] || fail "--harness requires a value"
      HARNESS_RAW=$2
      [ -n "$HARNESS_RAW" ] || fail "--harness requires a non-empty value"
      shift 2
      ;;
    --scope=*)
      SCOPE=${1#--scope=}
      [ -n "$SCOPE" ] || fail "--scope requires a non-empty value"
      shift
      ;;
    --scope)
      [ "$#" -ge 2 ] || fail "--scope requires a value"
      SCOPE=$2
      [ -n "$SCOPE" ] || fail "--scope requires a non-empty value"
      shift 2
      ;;
    --project-dir=*)
      PROJECT_DIR=${1#--project-dir=}
      [ -n "$PROJECT_DIR" ] || fail "--project-dir requires a non-empty value"
      PROJECT_DIR_EXPLICIT=1
      shift
      ;;
    --project-dir)
      [ "$#" -ge 2 ] || fail "--project-dir requires a value"
      PROJECT_DIR=$2
      [ -n "$PROJECT_DIR" ] || fail "--project-dir requires a non-empty value"
      PROJECT_DIR_EXPLICIT=1
      shift 2
      ;;
    --from-dir=*)
      FROM_DIR=${1#--from-dir=}
      [ -n "$FROM_DIR" ] || fail "--from-dir requires a non-empty value"
      shift
      ;;
    --from-dir)
      [ "$#" -ge 2 ] || fail "--from-dir requires a value"
      FROM_DIR=$2
      [ -n "$FROM_DIR" ] || fail "--from-dir requires a non-empty value"
      shift 2
      ;;
    --repo=*)
      REPO=${1#--repo=}
      [ -n "$REPO" ] || fail "--repo requires a non-empty value"
      shift
      ;;
    --repo)
      [ "$#" -ge 2 ] || fail "--repo requires a value"
      REPO=$2
      [ -n "$REPO" ] || fail "--repo requires a non-empty value"
      shift 2
      ;;
    *)
      fail "unknown option: $1 (see --help)"
      ;;
  esac
done

if [ -z "$BIN_DIR" ]; then
  [ -n "${HOME:-}" ] || fail "HOME is not set; pass --bin-dir <path>"
  BIN_DIR="$HOME/.local/bin"
fi
BIN_DIR=$(strip_trailing_slash "$BIN_DIR")

case "$SCOPE" in
  global | project) ;;
  *) fail "invalid --scope '$SCOPE' (expected global or project)" ;;
esac

if [ "$SCOPE" = "project" ] || [ "$PROJECT_DIR_EXPLICIT" = "1" ]; then
  [ -d "$PROJECT_DIR" ] || fail "project directory not found: $PROJECT_DIR"
  PROJECT_DIR=$(cd "$PROJECT_DIR" && pwd -P)
fi

if [ -n "$FROM_DIR" ]; then
  [ -d "$FROM_DIR" ] || fail "release directory not found: $FROM_DIR"
  FROM_DIR=$(cd "$FROM_DIR" && pwd -P)
fi

validate_repo "$REPO" || fail "invalid --repo '$REPO' (expected owner/repo)"

if [ "$VERSION_RAW" = "latest" ]; then
  VERSION_PINNED=0
  TARGET_VERSION=""
else
  case "$VERSION_RAW" in
    v*) _ver_stripped=${VERSION_RAW#v} ;;
    *) _ver_stripped=$VERSION_RAW ;;
  esac
  validate_semver "$_ver_stripped" || fail "invalid --version '$VERSION_RAW' (expected X.Y.Z... or latest)"
  VERSION_PINNED=1
  TARGET_VERSION=$_ver_stripped
fi

parse_harness_spec "$HARNESS_RAW"

_uname_s=$(uname -s)
case "$_uname_s" in
  Linux) OS="linux" ;;
  Darwin) OS="darwin" ;;
  *) fail "unsupported OS '$_uname_s' (use install.ps1 on Windows)" ;;
esac

_uname_m=$(uname -m)
case "$_uname_m" in
  x86_64 | amd64) ARCH="amd64" ;;
  arm64 | aarch64) ARCH="arm64" ;;
  *) fail "unsupported architecture '$_uname_m'" ;;
esac

if [ -z "$TARGET_VERSION" ]; then
  if [ -n "$FROM_DIR" ]; then
    resolve_version_from_dir "$FROM_DIR"
  else
    resolve_latest_version_remote
  fi
fi

case "$SEL_MODE" in
  auto)
    detect_harnesses
    ;;
  all)
    WANT_ANTIGRAVITY=1
    WANT_CLAUDE=1
    WANT_OPENCODE=1
    WANT_PI=1
    ;;
  none)
    WANT_ANTIGRAVITY=0
    WANT_CLAUDE=0
    WANT_OPENCODE=0
    WANT_PI=0
    ;;
  list)
    ;;
esac

install_binary

_selected_any=0
if [ "$WANT_ANTIGRAVITY" = "1" ]; then
  _selected_any=1
  install_antigravity
fi
if [ "$WANT_CLAUDE" = "1" ]; then
  _selected_any=1
  install_claude_code
fi
if [ "$WANT_OPENCODE" = "1" ]; then
  _selected_any=1
  install_opencode
fi
if [ "$WANT_PI" = "1" ]; then
  _selected_any=1
  install_pi
fi

if [ "$SEL_MODE" = "auto" ] && [ "$_selected_any" = "0" ]; then
  info "No supported harnesses detected; installed/updated agent-snap binary only."
fi
