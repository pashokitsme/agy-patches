#!/usr/bin/env bash
# Collects Antigravity diagnostics into a single archive for debugging.
#
# Usage:
#   bash <(curl -fsSL https://raw.githubusercontent.com/pashokitsme/agy-patches/master/collect-logs.sh)
#   (or: bunx github:pashokitsme/agy-patches --collect-logs)
#
# Works on macOS, Linux and Windows (Git Bash / WSL interop). Platform-
# specific sections degrade to a note instead of failing. Produces
# ~/Desktop/antigravity-diag-<timestamp>.tar.gz containing app logs, the
# environment, and — on macOS — the app version, codesign state, user TCC
# entries and recent system log lines.
set -u

OS="$(uname -s 2>/dev/null || echo unknown)"
OUT="$HOME/Desktop/antigravity-diag-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"

{
  echo "date: $(date)"
  echo "uname: $(uname -a 2>/dev/null)"
  echo "OS detected: $OS"
} >"$OUT/environment.txt"

# 1. App logs; the location differs per platform.
log_dirs=""
case "$OS" in
  Darwin) log_dirs="$HOME/Library/Logs/Antigravity" ;;
  Linux) log_dirs="$HOME/.config/Antigravity/logs $HOME/Library/Logs/Antigravity" ;;
  *) log_dirs="${APPDATA:-}/Antigravity/logs ${LOCALAPPDATA:-}/Antigravity/logs" ;;
esac
for dir in $log_dirs; do
  if [ -d "$dir" ]; then
    mkdir -p "$OUT/logs"
    cp "$dir"/*.log "$OUT/logs/" 2>/dev/null || true
  fi
done

# 2. Version and signature state (macOS only).
if [ "$OS" = "Darwin" ] && command -v codesign >/dev/null 2>&1; then
  {
    echo "== app version"
    defaults read /Applications/Antigravity.app/Contents/Info.plist CFBundleShortVersionString 2>/dev/null || echo "n/a"
    echo
    echo "== codesign (app bundle)"
    codesign -dvvv /Applications/Antigravity.app 2>&1 |
      grep -E 'Identifier|Authority|TeamIdentifier|CDHash|Signature' || true
    echo
    echo "== codesign (language_server)"
    codesign -dvvv /Applications/Antigravity.app/Contents/Resources/bin/language_server 2>&1 |
      grep -E 'Identifier|CDHash' || true
  } >"$OUT/signature.txt" 2>&1
else
  echo "codesign/defaults sections: not applicable on $OS" >"$OUT/signature.txt"
fi

# 3. User TCC entries (macOS; reading TCC.db requires Full Disk Access for
# the terminal).
if [ "$OS" = "Darwin" ]; then
  tcc="$HOME/Library/Application Support/com.apple.TCC/TCC.db"
  if sqlite3 "$tcc" \
    "SELECT service, client, auth, auth_reason FROM access WHERE client LIKE '%antigravity%'" \
    >"$OUT/tcc-user.txt" 2>"$OUT/.tcc-error"; then
    rm -f "$OUT/.tcc-error"
  else
    {
      echo "could not read TCC.db:"
      cat "$OUT/.tcc-error"
      echo "hint: grant Full Disk Access to the terminal (System Settings >"
      echo "Privacy & Security > Full Disk Access) and re-run"
    } >"$OUT/tcc-user.txt"
    rm -f "$OUT/.tcc-error"
  fi
fi

# 4. Recent system log lines mentioning antigravity (macOS only).
if [ "$OS" = "Darwin" ] && command -v log >/dev/null 2>&1; then
  log show --last 3h --predicate 'eventMessage CONTAINS[c] "antigravity"' --style compact 2>/dev/null |
    tail -3000 >"$OUT/system-log.txt"
fi

# 5. WSL state (Windows hosts with wsl.exe reachable).
if command -v wsl.exe >/dev/null 2>&1; then
  {
    echo "== wsl.exe -l -v"
    wsl.exe -l -v 2>&1 | iconv -f UTF-16LE -t UTF-8 2>/dev/null || wsl.exe -l -v 2>&1 || true
  } >"$OUT/wsl.txt" 2>&1
fi

if tar -czf "$OUT.tar.gz" -C "$(dirname "$OUT")" "$(basename "$OUT")"; then
  rm -rf "$OUT"
  echo "Saved: $OUT.tar.gz"
else
  echo "error: tar failed; partial data left in $OUT" >&2
  exit 1
fi
