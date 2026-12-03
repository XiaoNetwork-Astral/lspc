#!/usr/bin/env bash
# lspc cleanup for Linux and macOS.
#
# Standalone: no Node.js and no checkout are required. It removes the lspc
# launchers and global link plus skill folders whose SKILL.md frontmatter name
# is lspc, then leaves everything else alone.
#
# Usage:
#   ./cleanup.sh -h | --help
set -eu

install_command='curl -fsSL https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.sh | bash'
usage_hint='Usage: cleanup.sh [-h | --help]'

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != dumb ]; then
  bold=$'\033[1m'; dim=$'\033[2m'; green=$'\033[32m'; yellow=$'\033[33m'; red=$'\033[31m'; reset=$'\033[0m'
else
  bold=''; dim=''; green=''; yellow=''; red=''; reset=''
fi

step_ok() {
  if [ $# -gt 1 ] && [ -n "$2" ]; then
    printf '  %s%s%s %s %s%s%s\n' "$green" '✓' "$reset" "$1" "$dim" "$2" "$reset"
  else
    printf '  %s%s%s %s\n' "$green" '✓' "$reset" "$1"
  fi
}

step_warn() {
  if [ $# -gt 1 ] && [ -n "$2" ]; then
    printf '  %s!%s %s %s%s%s\n' "$yellow" "$reset" "$1" "$dim" "$2" "$reset"
  else
    printf '  %s!%s %s\n' "$yellow" "$reset" "$1"
  fi
}

fail() {
  printf '  %s%s%s %s\n' "$red" '✗' "$reset" "$1" >&2
  printf '    %s-> %s%s\n' "$dim" "$2" "$reset" >&2
  exit 1
}

usage() {
  cat <<'EOF'
lspc cleanup (Linux and macOS)

Remove the lspc launchers, the global npm link, and this project's skill
folders. No Node.js and no checkout are required.

Usage:
  cleanup.sh -h | --help

What it removes:
  - lspc found on PATH or in the global npm prefix, after confirming it
    launches lspc bin/lspc.mjs. When npm owns the link, npm uninstall -g lspc
    is used; otherwise the confirmed launcher files and package link are
    deleted directly.
  - Directories in ~/.claude/skills and ~/.agents/skills whose SKILL.md
    frontmatter name is lspc. Every removed skill folder is backed up under
    ~/.lspc/backups first.

~/.lspc is left in place for you to delete, and other skills, other harness
directories, and unrelated commands are left alone. Finish by running the
installer.
EOF
}

case "${1:-}" in
  '') ;;
  -h|--help)
    if [ $# -gt 1 ]; then fail "Help takes no arguments" "$usage_hint"; fi
    usage
    exit 0
    ;;
  *)
    fail "Unknown argument: $1" "$usage_hint"
    ;;
esac

# Git Bash and other MSYS shells may inherit Windows-style paths. Convert them
# so path tests and the npm prefix work on both Windows and POSIX.
normalize_path() {
  case "${1:-}" in
    [A-Za-z]:[\\/]*)
      if command -v cygpath >/dev/null 2>&1; then
        cygpath -u "$1"
      else
        printf '%s' "$1"
      fi
      ;;
    *) printf '%s' "$1" ;;
  esac
}

printf '%s\n' "${bold}lspc cleanup${reset}"

home="$(normalize_path "${HOME:?HOME is not set}")"
state_dir="$home/.lspc"
backup_dir="$state_dir/backups"
removed=0
kept=0
backup_serial=0
handled=''

# ---------------------------------------------------------------------------
# Ownership evidence
# ---------------------------------------------------------------------------

# Front-matter "name:" value of <dir>/SKILL.md, using shell built-ins only.
# Returns 1 when SKILL.md exists but cannot be opened for reading.
front_matter_name() {
  local file="$1/SKILL.md"
  local first='1'
  local name=''
  local line
  [ -f "$file" ] || return 0
  if ! { : < "$file"; } 2>/dev/null; then return 1; fi
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [ "$first" = 1 ]; then
      [ "$line" = '---' ] || return 0
      first='0'
      continue
    fi
    [ "$line" = '---' ] && break
    case "$line" in
      name:*)
        name="${line#name:}"
        name="${name#"${name%%[![:space:]]*}"}"
        name="${name%"${name##*[![:space:]]}"}"
        name="${name#\"}"; name="${name%\"}"
        name="${name#\'}"; name="${name%\'}"
        ;;
    esac
  done < "$file"
  printf '%s' "$name"
}

is_lspc_package() {
  local dir="$1"
  local file
  file="$dir/package.json"
  [ -f "$file" ] || return 1
  grep -Eq '"name"[[:space:]]*:[[:space:]]*"lspc"' "$file"
}

# A launcher is ours when it is a symlink into a checkout's bin/lspc.mjs, or
# when its text mentions that path.
is_our_shim() {
  local file="$1"
  local target root text
  if [ -L "$file" ]; then
    target="$(readlink "$file" 2>/dev/null || true)"
    [ -n "$target" ] || return 1
    case "$target" in
      /*) ;;
      *) target="$(dirname "$file")/$target" ;;
    esac
    case "$target" in
      */bin/lspc.mjs)
        root="$(cd "$(dirname "$target")/.." 2>/dev/null && pwd || true)"
        if [ -n "$root" ] && is_lspc_package "$root"; then return 0; fi
        ;;
    esac
    case "$target" in
      *lspc/bin/lspc.mjs) return 0 ;;
    esac
    return 1
  fi
  [ -f "$file" ] || return 1
  text="$(cat -- "$file" 2>/dev/null || true)"
  case "$text" in
    *lspc/bin/lspc.mjs*|*lspc\\bin\\lspc.mjs*) return 0 ;;
  esac
  return 1
}

backup_skill() {
  local source="$1"
  local label="$2"
  local suffix destination
  mkdir -p "$backup_dir"
  backup_serial=$((backup_serial + 1))
  suffix="$(date '+%Y%m%d-%H%M%S')-$$-$RANDOM-$backup_serial"
  destination="$backup_dir/$(printf '%s' "$label" | sed 's#[/\\:~]#_#g').$suffix.bak"
  cp -R "$source" "$destination"
  printf '%s' "$destination"
}

# ---------------------------------------------------------------------------
# Skill folders
# ---------------------------------------------------------------------------

clean_skill_dir() {
  local base="$1"
  local label="$2"
  local entry name confirmed destination front_name
  if [ ! -d "$base" ]; then
    step_warn "No $label skills directory; nothing to clean" "$base"
    return 0
  fi
  # The glob below expands to nothing for an unlistable folder, so check first.
  if ! ls -A -- "$base" >/dev/null 2>&1; then
    step_warn "Kept $label skills directory" "could not list it: $base"
    kept=$((kept + 1))
    return 0
  fi
  for entry in "$base"/*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name="${entry##*/}"
    if [ -L "$entry" ]; then
      step_warn "Kept $label skill $name" 'symbolic link, not a managed skill folder'
      kept=$((kept + 1))
      continue
    fi
    if [ ! -d "$entry" ]; then
      step_warn "Kept $label item $name" 'not a skill folder'
      kept=$((kept + 1))
      continue
    fi
    if ! front_name="$(front_matter_name "$entry")"; then
      step_warn "Kept $label skill $name" 'could not read SKILL.md'
      kept=$((kept + 1))
      continue
    fi
    confirmed='0'
    if [ "$front_name" = 'lspc' ]; then confirmed='1'; fi
    if [ "$confirmed" = 1 ]; then
      destination="$(backup_skill "$entry" "cleanup-$label-$name")"
      rm -rf -- "$entry"
      step_ok "Removed $label skill $name" "backup: $destination"
      removed=$((removed + 1))
    else
      step_warn "Kept $label skill $name" 'SKILL.md name is not lspc'
      kept=$((kept + 1))
    fi
  done
}

clean_skill_dir "$home/.claude/skills" 'Claude'
clean_skill_dir "$home/.agents/skills" 'Codex'

# ---------------------------------------------------------------------------
# Launchers and the global link
# ---------------------------------------------------------------------------

npm_prefix="$(normalize_path "${npm_config_prefix:-${NPM_CONFIG_PREFIX:-}}")"
if [ -z "$npm_prefix" ] && command -v npm >/dev/null 2>&1; then
  npm_prefix="$(normalize_path "$(npm prefix -g 2>/dev/null || true)")"
fi

# When npm owns the global package, let npm remove the link and its launchers
# together. Confirmed leftovers are still deleted directly below.
if [ -n "$npm_prefix" ]; then
  package_links=("$npm_prefix/node_modules/lspc" "$npm_prefix/lib/node_modules/lspc")
  for package_link in "${package_links[@]}"; do
    if ! is_lspc_package "$package_link"; then continue; fi
    if command -v npm >/dev/null 2>&1; then
      npm uninstall -g lspc --ignore-scripts --no-fund --no-audit >/dev/null 2>&1 || true
      if is_lspc_package "$package_link"; then
        npm unlink -g lspc --ignore-scripts --no-fund --no-audit >/dev/null 2>&1 || true
      fi
    fi
  done

  for package_link in "${package_links[@]}"; do
    if ! is_lspc_package "$package_link"; then continue; fi
    rm -rf -- "$package_link"
    step_ok 'Removed the global lspc link' "$package_link"
    removed=$((removed + 1))
  done
fi

mark_handled() { handled="$handled$1"$'\n'; }

was_handled() {
  printf '%s' "$handled" | grep -Fxq -- "$1"
}

scan_shim() {
  local file="$1"
  if [ -d "$file" ] && [ ! -L "$file" ]; then return 0; fi
  if was_handled "$file"; then return 0; fi
  mark_handled "$file"
  if is_our_shim "$file"; then
    rm -f -- "$file"
    step_ok "Removed launcher ${file##*/}" "$file"
    removed=$((removed + 1))
  else
    step_warn "Kept launcher ${file##*/}" "not an lspc launcher: $file"
    kept=$((kept + 1))
  fi
}

launcher_found='0'
path_shims="$(type -aP lspc 2>/dev/null || true)"
if [ -n "$path_shims" ]; then
  while IFS= read -r found; do
    [ -n "$found" ] || continue
    launcher_found='1'
    scan_shim "$found"
  done <<< "$path_shims"
fi
if [ -n "$npm_prefix" ]; then
  for candidate in "$npm_prefix/lspc" "$npm_prefix/lspc.cmd" "$npm_prefix/lspc.ps1" \
    "$npm_prefix/bin/lspc"; do
    if [ -e "$candidate" ] || [ -L "$candidate" ]; then
      launcher_found='1'
      scan_shim "$candidate"
    fi
  done
fi
if [ "$launcher_found" = 0 ]; then
  step_warn 'No lspc launcher found on PATH or in the npm prefix'
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------

printf '\n'
if [ "$removed" -eq 0 ]; then
  step_warn 'Nothing was removed'
else
  step_ok "Removed $removed item(s)"
fi
if [ "$kept" -gt 0 ]; then
  step_warn "Kept $kept item(s); the reasons are listed above"
fi
step_warn 'Left ~/.lspc in place; delete it yourself when you no longer need it'
printf '\n'
printf 'Next: install lspc:\n'
printf '  %s\n' "$install_command"
