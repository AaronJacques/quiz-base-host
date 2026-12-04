# Wochencheck

Einmal pro Woche läuft eine Orca-Automation („quiz-base-host Wochencheck“, Claude) im Haupt-Checkout und folgt diesem Ablauf. Sie prüft, ob der Bot auf dem VPS läuft und mit dem aktuellen quiz-base funktioniert. Brüche durch Änderungen an quiz-base behebt sie selbst, committet, merged auf `main` und rollt aus. Von Hand geht derselbe Ablauf genauso.

Grundsätze: [AGENTS.md](../AGENTS.md) gilt vollständig (DOM-Wissen nur in `src/site/**`, keine Lösungen in öffentliche Kanäle, Test-Lobbys schließen, nie Zugangsdaten eingeben). Im Zweifel nur melden, nicht ändern.

## 1. Ausgangslage

```bash
git status --porcelain; git branch --show-current
git fetch -q origin && git rev-list --left-right --count origin/main...main
```

- Ist der Checkout **nicht sauber oder nicht auf `main`**, arbeitet gerade jemand daran: nur prüfen (Schritte 2–4), nichts ändern, nichts committen, nicht ausrollen, im Bericht nennen.
- Hat `origin/main` Commits, die `main` fehlen: `git merge --ff-only origin/main`. Geht das nicht (beide Seiten haben eigene Commits), nur prüfen und melden.
- Gepusht wird nie automatisch, das macht die Spielleitung selbst.

## 2. Lokal

```bash
npm install --no-audit --no-fund   # nur wenn sich package-lock.json geändert hat oder node_modules fehlt
npm run typecheck && npm test
```

## 3. Live gegen quiz-base

```bash
npm run smoke
```

Eine echte Textrunde (anonyme Lobby, Anna und Ben, eine Karte, Spielende), ~1 min. Schlägt sie fehl, einmal wiederholen (Netz). Schritte in `.qbhost/smoke/result.json`, Chatverlauf in `.qbhost/smoke/chat.log`. Der Chat enthält Lösungen, also nur lokal lesen und nicht in den Bericht kopieren.

## 4. Server

```bash
bash tools/vps/check.sh        # Exit 0 = läuft und angemeldet, 1 = ansehen, 2 = nicht erreichbar
```

Zeigt Container, ausgerollten Commit, quiz-base-Anmeldung, gezählte Warnungen und Fehler der letzten 7 Tage und die letzten Lobbys. Typische Zeichen für eine geänderte Seite sind `Lobby: … not found`, `Board nicht gefunden`, `Warteraum erscheint nicht`, `Liste … lädt nicht` und Fehler aus `[session]`/`[controller]` beim Lesen von Brett, Frage oder Spielern.

## 5. Bewerten und handeln

| Befund | Handeln |
|---|---|
| Alles grün, Server = `main` | Fertig, kurzer Bericht. |
| Alles grün, Server ≠ `main` (Commits nicht ausgerollt) | Ausrollen (Schritt 6). |
| Smoke oder Server-Log zeigt eine geänderte quiz-base-Seite | Beheben (unten), dann Schritt 6. |
| Test rot ohne Bezug zu quiz-base | Nur beheben, wenn es klar ein kleiner Fehler ist, sonst melden. |
| quiz-base-Anmeldung verloren | **Nur melden.** Normalerweise meldet sich der Bot selbst neu an (`account.autoLogin` mit `QUIZBASE_EMAIL`/`QUIZBASE_PASSWORD` in der Server-`.env`). Steht der Verlust trotzdem da, den Grund aus dem Log nennen (`Selbst-Anmeldung …`). Neu anmelden kann dann nur die Spielleitung: `npx qbhost login --server quizmaster-vps` bzw. die `.env` prüfen. Nie selbst Zugangsdaten eingeben oder die `.env` lesen. |
| Server nicht erreichbar, Container hängt, Platte voll, Discord-Token, API-Schlüssel, Server-Config | Nur melden. |

**Beheben einer geänderten Seite** (Vorbild: Board-Karten und Warteraum 12/2026, siehe `docs/SITE-NOTES.md`):

1. Den fehlschlagenden Schritt live nachstellen (Playwright headless, anonym, eigener Browser-Kontext je Spieler) und das DOM vorher/nachher vergleichen. Eigene Lobbys danach schließen.
2. Ändern nur in `src/site/**` (Probe bzw. Lobby-Wizard). Den alten Aufbau als Rückfall behalten, wenn das billig ist.
3. Einen Test mit dem neuen DOM als Fixture schreiben (`test/fixtures/`, `test/probe.test.ts` bzw. `test/lobby-wizard.test.ts`). Er muss mit dem alten Code rot und mit dem neuen grün sein.
4. Den neuen Aufbau in `docs/SITE-NOTES.md` festhalten.
5. `npm run typecheck && npm test && npm run smoke` müssen grün sein.
6. Umfang begrenzen: Braucht die Lösung eine Designentscheidung oder mehr als ~150 geänderte Zeilen außerhalb von `src/site/**`, `test/` und `docs/`, dann nichts mergen. Branch liegen lassen und melden.

**Committen:** Branch `fix/wochencheck-<JJJJ-MM-TT>`, Commit-Nachricht auf Deutsch (was quiz-base geändert hat, was der Fix tut) mit `Co-Authored-By`-Zeile, dann `git checkout main && git merge --no-ff <branch>`. Identität prüfen: `git log -1 --format=%ae` muss die noreply-Adresse sein. Keine Server-IP, keine privaten Adressen und keine Discord-IDs in Code oder Commits.

## 6. Ausrollen

```bash
bash tools/vps/deploy.sh          # rollt main aus
```

- Exit 3 heißt, der Bot war in den letzten 30 min aktiv (Spiel, Lobby, Board-Anlage). Dann 20 min warten und es noch einmal versuchen, höchstens dreimal. Danach nicht ausrollen und melden. **Nie `FORCE=1`** im automatischen Lauf.
- Das Skript sichert die Logs des alten Containers, baut auf dem Server, schaltet um, wartet auf „Bereit“ und rollt bei einem Fehlstart selbst zurück.
- Danach `bash tools/vps/check.sh`: Der Container muss laufen und der ausgerollte Commit `= main` sein.

## 7. Bericht

Kurz und auf Deutsch, als letzte Nachricht des Laufs:

- Ampel: 🟢 alles gut · 🟡 behoben und ausgerollt bzw. etwas für die Spielleitung · 🔴 kaputt und nicht behoben
- Was geprüft wurde (Tests, Smoke, Server) mit Ergebnis
- Was behoben wurde (Commit-Hash, eine Zeile Ursache) und ob ausgerollt
- Was die Spielleitung tun muss (z.B. neu anmelden, pushen), mit fertigem Befehl

Bei 🟡 oder 🔴 zusätzlich eine Mitteilung auf dem Mac:

```bash
osascript -e 'display notification "<eine Zeile>" with title "Quiz-Host Wochencheck"'
```
