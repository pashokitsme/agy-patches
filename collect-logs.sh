#!/usr/bin/env bash
# Collects Antigravity diagnostics into a single archive for debugging.
#
# Usage:
#   bash <(curl -fsSL https://raw.githubusercontent.com/pashokitsme/agy-patches/master/collect-logs.sh)
#
# Produces ~/Desktop/antigravity-diag-<timestamp>.tar.gz containing:
#   - app logs (main.log, language_server.log, ...)
#   - app version + codesign state (signature identity after patching)
#   - user TCC entries for the app (needs Full Disk Access for the terminal)
#   - recent system log lines mentioning antigravity
set -u

OUT="$HOME/Desktop/antigravity-diag-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"

# 1. App logs.
for f in "$HOME/Library/Logs/Antigravity"/*.log; do
  [ -e "$f" ] && cp "$f" "$OUT/"
done

# 2. App version and signature state.
{
  echo "== app version"
  defaults read /Applications/Antigravity.app/Contents/Info.plist CFBundleShortVersionString 2>/dev/null
  echo
  echo "== codesign (app bundle)"
  codesign -dvvv /Applications/Antigravity.app 2>&1 |
    grep -E 'Identifier|Authority|TeamIdentifier|CDHash|Signature'
  echo
  echo "== codesign (language_server)"
  codesign -dvvv /Applications/Antigravity.app/Contents/Resources/bin/language_server 2>&1 |
    grep -E 'Identifier|CDHash'
} >"$OUT/signature.txt" 2>&1

# 3. User TCC entries (reading TCC.db requires Full Disk Access for the terminal).
sqlite3 "$HOME/Library/Application Support/com.apple.TCC/TCC.db" \
  "SELECT service, client, auth, auth_reason FROM access WHERE client LIKE '%antigravity%'" \
  >"$OUT/tcc-user.txt" 2>&1 || true

# 4. Recent system log lines mentioning antigravity (capped).
log show --last 3h --predicate 'eventMessage CONTAINS[c] "antigravity"' --style compact 2>/dev/null |
  tail -3000 >"$OUT/system-log.txt"

tar -czf "$OUT.tar.gz" -C "$(dirname "$OUT")" "$(basename "$OUT")"
echo "Saved: $OUT.tar.gz"
