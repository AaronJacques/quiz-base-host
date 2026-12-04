#!/usr/bin/env bash
# Manual deploy from the Mac (the GitHub Actions deploy cannot reach the server, docs/DEPLOY.md):
# git archive <ref> → <home>/app.new on the server → deploy/remote-deploy.sh (builds, switches, rolls back on failure).
#
#   bash tools/vps/deploy.sh [ref]          # default ref: main
#
# Refuses while the bot was busy in the last IDLE_MIN minutes (game, lobby, board creation): exit 3. FORCE=1 skips that.
# Writes the deployed commit to <home>/app/REVISION and keeps the old container's log (a deploy recreates the
# container, `docker logs` starts empty) in <home>/data/logs/bot-<time>.log.gz – both read by tools/vps/check.sh.
# Env: QBHOST_SSH_HOST (ssh alias, default quizmaster-vps), QBHOST_REMOTE_HOME (default /opt/quizmaster),
#      QBHOST_CONTAINER (default quizmaster-bot-1), IDLE_MIN (default 30), DEPLOY_WAIT_MIN (default 25).
set -euo pipefail

HOST=${QBHOST_SSH_HOST:-quizmaster-vps}
HOME_DIR=${QBHOST_REMOTE_HOME:-/opt/quizmaster}
CONTAINER=${QBHOST_CONTAINER:-quizmaster-bot-1}
REF=${1:-main}
IDLE_MIN=${IDLE_MIN:-30}
WAIT_MIN=${DEPLOY_WAIT_MIN:-25}
LOG=/tmp/qbhost-deploy.log
# One ssh connection for all calls: ufw rate-limits new SSH connections on the server.
CP="${TMPDIR:-/tmp}/qbhost-ssh-%r@%h"
ssh_() { ssh -o ControlMaster=auto -o ControlPath="$CP" -o ControlPersist=10m -o BatchMode=yes "$HOST" "$@"; }
trap 'ssh -o ControlPath="$CP" -O exit "$HOST" >/dev/null 2>&1 || true' EXIT

rev=$(git rev-parse --verify "$REF^{commit}")
echo "▶ Deploy $REF ($(git log -1 --format='%h %s' "$rev")) nach $HOST"

if [ "${FORCE:-0}" != 1 ]; then
  # Idle = no log lines in the window except the login keeper, speech model preloading and the start banner.
  # (`docker logs --tail` hung for minutes on this server; --since with a timeout does not.)
  busy=$(ssh_ "sudo -n timeout 90 docker logs --since ${IDLE_MIN}m $CONTAINER 2>&1 | grep -vE '\[(konto|stt|tts)\]|Eingeloggt als|Bereit\. Befehle|Anmeldewächter' | grep -c . || true")
  if [ "${busy:-0}" -gt 0 ]; then
    echo "⏸ Der Bot war in den letzten ${IDLE_MIN} min aktiv (${busy} Logzeilen) – kein Deploy, später noch einmal. FORCE=1 erzwingt."
    exit 3
  fi
fi

echo "▶ Sichere die Logs des laufenden Containers (die letzten 8 Sicherungen bleiben) …"
ssh_ "sudo -n bash -c 'mkdir -p $HOME_DIR/data/logs && timeout 180 docker logs -t --since 336h $CONTAINER 2>&1 | gzip > $HOME_DIR/data/logs/bot-\$(date -u +%Y%m%dT%H%M%SZ).log.gz; chown -R deploy:deploy $HOME_DIR/data/logs; ls -1t $HOME_DIR/data/logs/bot-*.log.gz | tail -n +9 | xargs -r rm -f'" || echo "(Logs nicht gesichert)"

echo "▶ Lade Release hoch …"
git archive --format=tar "$rev" | ssh_ "sudo -n -u deploy bash -c 'cd $HOME_DIR && rm -rf app.new && mkdir -p app.new && tar -x -C app.new && echo $rev > app.new/REVISION'"

echo "▶ Starte deploy/remote-deploy.sh auf dem Server (Image bauen, umschalten, auf den Bot warten) …"
ssh_ "sudo -n -u deploy bash -c 'rm -f $LOG; cd $HOME_DIR && QBHOST_HOME=$HOME_DIR nohup bash app.new/deploy/remote-deploy.sh > $LOG 2>&1 < /dev/null &'"

end=$(($(date +%s) + WAIT_MIN * 60))
sleep 10
while [ "$(date +%s)" -lt "$end" ]; do
  # [r]emote-deploy: a plain pattern would also match this ssh command line itself.
  out=$(ssh_ "tail -n 2 $LOG 2>/dev/null; pgrep -f '[r]emote-deploy\.sh' >/dev/null && echo __LAEUFT__ || true")
  if grep -q '✅ Bot läuft' <<<"$out"; then
    grep '✅ Bot läuft' <<<"$out"
    echo "✅ Deploy fertig: $(git log -1 --format='%h' "$rev")"
    exit 0
  fi
  if ! grep -q __LAEUFT__ <<<"$out"; then
    echo "❌ Deploy fehlgeschlagen – letzte Zeilen von $LOG:"
    ssh_ "tail -n 40 $LOG" || true
    exit 1
  fi
  sleep 15
done
echo "❌ Deploy nach ${WAIT_MIN} min nicht fertig – läuft eventuell noch: ssh $HOST tail -f $LOG"
exit 1
