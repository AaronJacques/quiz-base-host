#!/usr/bin/env bash
# State of the bot on the VPS, for the weekly check (docs/WOCHENCHECK.md) and by hand:
# container, deployed commit, quiz-base login, warnings/errors of the last days, last activity.
#
#   bash tools/vps/check.sh [days]          # default: 7
#
# Exit 0 = bot runs and is logged in to quiz-base, 1 = something needs attention, 2 = server not reachable.
# Prints log lines (board names can be in them, never solutions) – keep the output local.
# Env: QBHOST_SSH_HOST (default quizmaster-vps), QBHOST_REMOTE_HOME (default /opt/quizmaster),
#      QBHOST_CONTAINER (default quizmaster-bot-1).
set -uo pipefail

HOST=${QBHOST_SSH_HOST:-quizmaster-vps}
HOME_DIR=${QBHOST_REMOTE_HOME:-/opt/quizmaster}
CONTAINER=${QBHOST_CONTAINER:-quizmaster-bot-1}
DAYS=${1:-7}
CP="${TMPDIR:-/tmp}/qbhost-ssh-%r@%h"
ssh_() { ssh -o ControlMaster=auto -o ControlPath="$CP" -o ControlPersist=5m -o BatchMode=yes -o ConnectTimeout=20 "$HOST" "$@"; }
trap 'ssh -o ControlPath="$CP" -O exit "$HOST" >/dev/null 2>&1 || true' EXIT

attention=0
if ! ssh_ true; then
  echo "❌ Server $HOST nicht erreichbar (ssh)."
  exit 2
fi

echo "== Container"
state=$(ssh_ "sudo -n docker inspect -f '{{.State.Status}} seit {{.State.StartedAt}} · Neustarts {{.RestartCount}}' $CONTAINER 2>&1")
echo "$state"
grep -q '^running ' <<<"$state" || attention=1

echo "== Ausgerollter Commit"
deployed=$(ssh_ "sudo -n cat $HOME_DIR/app/REVISION 2>/dev/null" || true)
if [ -n "$deployed" ]; then
  echo "$deployed $(git log -1 --format='%h %s' "$deployed" 2>/dev/null || echo '(lokal unbekannt)')"
  if git rev-parse -q --verify main >/dev/null; then
    [ "$deployed" = "$(git rev-parse main)" ] && echo "= main" || echo "≠ main ($(git rev-parse --short main)) – $(git rev-list --count "$deployed..main" 2>/dev/null || echo '?') Commit(s) nicht ausgerollt"
  fi
else
  echo "unbekannt (vor tools/vps/deploy.sh ausgerollt)"
fi

echo "== quiz-base-Anmeldung"
login=$(ssh_ "sudo -n cat $HOME_DIR/data/login-status.json 2>/dev/null" || true)
if [ -n "$login" ]; then
  python3 - "$login" <<'PY' || attention=1
import json, sys
d = json.loads(sys.argv[1])
print(f"Zustand: {d.get('state')} · zuletzt ok: {d.get('lastOkAt')} · verloren seit: {d.get('lostAt')} · letzte Prüfung: {d.get('lastCheckAt')}")
for h in (d.get('history') or [])[-3:]:
    print(f"  {h.get('at')} {h.get('source')}: {h.get('result')} (Erneuerung {h.get('refresh')})")
sys.exit(0 if d.get('state') == 'ok' else 1)
PY
else
  echo "keine Status-Datei"
  attention=1
fi

# Log lines of the last DAYS days with docker's time stamp, from the running container and from the logs that
# tools/vps/deploy.sh kept of earlier containers. Fetched once (raw, with the logger's colours), read locally.
# (`docker logs --tail` hung on this server; --since with a timeout does not.)
raw="${TMPDIR:-/tmp}/qbhost-check-logs.$$"
ssh_ "{ sudo -n find $HOME_DIR/data/logs -name 'bot-*.log.gz' -mtime -$((DAYS + 14)) -exec zcat {} + 2>/dev/null; sudo -n timeout 120 docker logs -t --since $((DAYS * 24))h $CONTAINER 2>&1; } | awk -v c=\"\$(date -u -d '-$DAYS days' +%Y-%m-%dT%H:%M:%S)\" '\$1 >= c'" >"$raw" 2>/dev/null || echo "(Logs nicht vollständig lesbar)"
ESC=$'\x1b'
plain() { sed -E "s/${ESC}\[[0-9;]*m//g"; }

echo "== Warnungen und Fehler der letzten $DAYS Tage (gezählt, ohne Zeit)"
# Yellow (warn) and red (error) lines of the logger.
grep -aE "${ESC}\[3[13]m" "$raw" | plain | cut -d' ' -f2- | sed -E 's/^[0-9:]{8} //' | cut -c1-160 | sort | uniq -c | sort -rn | head -25

echo "== Letzte Spiele / Lobbys (UTC)"
grep -aE 'Erstelle Lobby|Lobby:|Spiel vorbei|Spiel beendet|Verbrauch: ' "$raw" | plain | sed -E 's/^([0-9-]{10})T([0-9:]{8})[^ ]* [0-9:]{8} /\1 \2 /' | cut -c1-160 | tail -12
echo "($(grep -ac . "$raw") Logzeilen in $DAYS Tagen)"
rm -f "$raw"

echo "== Letzte Logzeile"
ssh_ "sudo -n timeout 60 docker logs --since 24h $CONTAINER 2>&1 | tail -n 1 | sed -E $'s/\x1b\\[[0-9;]*m//g'; date -u '+jetzt %H:%M:%S UTC'" || true

[ "$attention" = 0 ] && echo "✅ Bot läuft, quiz-base-Anmeldung ok" || echo "⚠️ Bitte ansehen (siehe oben)"
exit "$attention"
