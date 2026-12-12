#!/bin/bash
# Watchdog: kalau log akun stale >25 mnt tapi screen masih hidup -> kill biar keepalive nyalain ulang
cd "$(dirname "$0")"
for NAME in $(node -e "console.log(require('./lib/accounts').loadRaw().map(a=>a.name).join(' '))" 2>/dev/null); do
  [ -f "recon/STOP-$NAME" ] && continue
  LOG="recon/multi/$NAME.out"
  screen -ls 2>/dev/null | grep -q "kintara-$NAME" || continue
  if [ -f "$LOG" ]; then
    AGE=$(( $(date +%s) - $(stat -c %Y "$LOG") ))
    if [ $AGE -gt 1500 ]; then
      echo "[$(date '+%H:%M:%S')] [watchdog] $NAME log stale ${AGE}s — restart screen" >> recon/watchdog.log
      screen -S "kintara-$NAME" -X quit 2>/dev/null || pkill -f "KINTARA_ACCOUNT='$NAME'"
    fi
  fi
done
