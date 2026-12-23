# qbhost

Übernimmt auf quiz-base.de die Host-Rolle in Tafelquiz-Runden. Eine deterministische Engine bedient
die normale Oberfläche im Browser, ein LLM bewertet nur unsichere Antworten. Gesteuert wird über
Discord (Text und Sprache) oder Terminal und Web-Pult.

Node ≥ 22, TypeScript (ESM) mit `tsx`, kein Build-Schritt. Vor jedem Commit: `npm run typecheck` und
`npm test`. Laufzeitdaten liegen in `.qbhost/`, Secrets nur in `.env`.

| Thema                            | Dokument                                                   |
| -------------------------------- | ---------------------------------------------------------- |
| Schichten und Datenfluss         | `docs/ARCHITECTURE.md`                                     |
| DOM-Wissen über quiz-base        | `docs/SITE-NOTES.md`                                       |
| Sprache, Loopback- und E2E-Tests | `docs/VOICE.md`                                            |
| Einstellungen                    | `docs/CONFIG.md`                                           |
| Discord, Betrieb, Wochencheck    | `docs/DISCORD.md`, `docs/DEPLOY.md`, `docs/WOCHENCHECK.md` |

## Architekturregeln

Importrichtung: `core` importiert nichts aus `src`, `browser` und `channels` nur `core`, `site` nur
`core`, `browser` und Typen aus `boardgen`, `judge` nur `core` und `llm`. Alles zusammen kennen nur
`session.ts`, `account.ts`, `board-studio.ts` und die CLI-Dateien.

1. DOM-Selektoren stehen nur in `src/site/**/probe.browser.js`. Die Datei ist ein einziger
   Objekt-Ausdruck in Browser-JS: synchrone Methoden, JSON-Rückgaben, keine Template-Literals mit
   `${}`. Neue Erkenntnisse kommen in `docs/SITE-NOTES.md`.
2. Der Controller kennt nur `TafelquizPort`. Eine neue Seitenaktion braucht Probe-Methode, Port,
   `TafelquizPage` und `test/fake-page.ts`.
3. Terminal, Web und Discord sprechen nur über den EventBus, nie direkt mit Browser oder Controller.
4. LLM-Aufrufe im Spiel laufen über den Judge, vorher gefiltert und gecacht, nie im Polling. Ziel:
   unter 2 Cent pro Spiel. Ausnahme ist der Board-Generator mit eigenem Kostenlimit.
5. Einstellungen stehen in `src/config.ts`, zur Laufzeit änderbare Spielregeln zusätzlich in `RULES`
   (`src/modes/tafelquiz/rules.ts`).
6. Opus nur über `src/voice/opus.ts`. Die JS-Hülle von `opusscript` und die Streams von prism-media
   bringen den Prozess zum Absturz.
7. In Discord-Event-Handlern darf keine Exception entkommen.
8. Spielabläufe gegen `FakeTafelquizPage` testen, Discord gegen das `FakeGateway`.

UI, Logs und Doku sind Deutsch, Code und Kommentare Englisch.

## Lösungen und Privates schützen

- Vor `host:reveal` geht nichts in einen öffentlichen Kanal, was die Lösung enthalten kann: Notiz,
  LLM-Begründung, Bild-URL, Editor-Link. Rückfragen mit Lösung und Inhalte des Board-Generators nur
  per DM oder im Terminal.
- Der STT-Prompt enthält nie die Lösung.
- Nebengespräche im Voice-Channel werden weder gepostet noch auf `info` geloggt.
- Agenten geben keine Zugangsdaten ein und lesen sie nicht aus, auch nicht aus `.env`. Anmelden muss
  sich der Nutzer mit `npx qbhost login`.

## Live-Tests auf quiz-base.de

Das ist eine echte, fremde Plattform. Nur die normale Oberfläche bedienen, nie die Supabase-API.

- `npm run smoke` spielt eine kurze echte Runde und räumt auf. Schlägt sie fehl, hat sich meist
  quiz-base geändert.
- Selbst erstellte Lobbys und Spiele wieder schließen.
- Jeder Testspieler braucht einen eigenen Browser-Kontext, sonst teilen sie sich die Session.
- Test-Boards „[TEST] …“ nennen, nie veröffentlichen, danach löschen:
  `npx qbhost board-delete "[TEST] …" --yes`.
