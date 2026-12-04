// Smoke test against the real quiz-base (run: npx tsx tools/smoke/game.ts): one short text game, no Discord, no voice.
// Real QuizBot + real GameSession (own headless Chromium, anonymous profile) + two player browsers (Anna, Ben).
// Steps: `!quiz neu <public board>` (quiz-base search, lobby wizard) → players join → auto start → pick the card the
// bot suggests → question → answer → reveal → `!quiz ende` → game over. Exit 0 = all steps passed, 1 = a step failed.
// BOARD="<Titel>" picks another public board. Leaves no lobby or game open (also on failure or Ctrl+C).
// Output (no solutions on the console): .qbhost/smoke/chat.log (bot messages, solutions included), .qbhost/smoke/result.json.
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { chromium, type Browser } from 'playwright';
import { loadConfig } from '../../src/config.ts';
import { setLogLevel } from '../../src/core/logger.ts';
import { onStopSignal } from '../../src/core/signals.ts';
import { QuizBot } from '../../src/discord/bot.ts';
import type { ChatGateway, ChatMessage } from '../../src/discord/gateway.ts';
import { GuildStore } from '../../src/discord/store.ts';
import { GameSession, fetchPublicBoards } from '../../src/session.ts';

const DIR = '.qbhost/smoke';
const BOARD = process.env.BOARD ?? 'Allgemeinwissen Quiz v1';
rmSync(`${DIR}/discord`, { recursive: true, force: true }); // no player links or leaders from an earlier run
mkdirSync(DIR, { recursive: true });
setLogLevel((process.env.LOG_LEVEL as 'info') ?? 'warn');

const config = loadConfig('qbhost.config.json', {
  browser: { driver: 'playwright', headless: true, profileDir: `${DIR}/host-profile` },
  discord: { dataDir: `${DIR}/discord`, channelIds: [], autoStart: true },
  voice: { enabled: false },
} as any);

const chatLog = `${DIR}/chat.log`;
writeFileSync(chatLog, `[smoke] ${new Date().toISOString()} Board „${BOARD}“\n`);
const people = {
  Anna: { id: 'u-anna', username: 'anna', displayName: 'Anna' },
  Ben: { id: 'u-ben', username: 'ben', displayName: 'Ben' },
};
type Who = keyof typeof people;

const messages: string[] = [];
let handler: (m: ChatMessage) => void | Promise<void> = () => {};
let players: Browser | null = null;
const gw: ChatGateway = {
  botUserId: 'bot',
  onMessage: (h) => (handler = h),
  send: async (_c, text) => {
    messages.push(text);
    appendFileSync(chatLog, `[BOT] ${text}\n`);
  },
  sendDirect: async (u, text) => void appendFileSync(chatLog, `[DM ${u}] ${text}\n`),
  react: async (_m, e) => void appendFileSync(chatLog, `[react ${e}]\n`),
  voiceMembers: () => Object.values(people),
};

const bot = new QuizBot({
  gateway: gw,
  config,
  store: new GuildStore(config.discord.dataDir),
  createSession: (cfg) => new GameSession(cfg, []),
  listBoards: (q) => fetchPublicBoards(config, q),
});

let n = 0;
function chat(who: Who, content: string) {
  appendFileSync(chatLog, `[${who}] ${content}\n`);
  return handler({ id: `c${++n}`, channelId: 'chan', guildId: 'guild', author: { ...people[who], isBot: false }, content, mentionsBot: false, mentions: [], canManage: false });
}

/** Waits for the first bot message (from index `from` on) matching `re`; a "⚠️" message ends the wait early. */
async function expectMessage(re: RegExp, timeoutMs: number, from = 0): Promise<{ text: string; index: number }> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    for (let i = from; i < messages.length; i++) {
      const text = messages[i] ?? '';
      if (re.test(text)) return { text, index: i };
      if (/^⚠️/.test(text)) throw new Error(`Bot meldet: ${text.split('\n')[0]}`);
    }
    if (Date.now() > end) throw new Error(`keine Nachricht ${re} nach ${Math.round(timeoutMs / 1000)} s`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function joinPlayers(url: string) {
  players = await chromium.launch({ headless: true, handleSIGINT: false, handleSIGTERM: false });
  for (const name of Object.keys(people)) {
    const ctx = await players.newContext({ viewport: { width: 1280, height: 900 } }); // own Supabase session each
    const page = await ctx.newPage();
    await page.goto(url);
    await page.getByRole('button', { name: 'Beitreten' }).first().click({ timeout: 15000 });
    await page.locator('input[placeholder="Dein Name"]').fill(name, { timeout: 15000 });
    await page.getByRole('button', { name: 'Beitreten' }).first().click();
    await page.getByRole('button', { name: 'Ich bin bereit!' }).click({ timeout: 15000 });
    // Music boards ask for sound once; harmless elsewhere.
    await page.getByRole('button', { name: 'Sound aktivieren' }).click({ timeout: 1500 }).catch(() => {});
  }
}

const steps: { step: string; ok: boolean; ms: number; error?: string }[] = [];
async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    const r = await fn();
    steps.push({ step: name, ok: true, ms: Date.now() - t0 });
    console.log(`✅ ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    return r;
  } catch (e) {
    const error = (e as Error).message;
    steps.push({ step: name, ok: false, ms: Date.now() - t0, error });
    console.log(`❌ ${name}: ${error}`);
    throw e;
  }
}

let cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  await bot.shutdown().catch(() => {}); // ends the game / closes the lobby on quiz-base, closes the host browser
  await players?.close().catch(() => {});
}
onStopSignal(async () => {
  await cleanup();
  process.exit(130);
});

let ok = false;
const t0 = Date.now();
try {
  const lobby = await step('Lobby erstellen (Suche + Board-Auswahl)', async () => {
    void chat('Anna', `!quiz neu ${BOARD}`);
    const m = await expectMessage(/https:\/\/www\.quiz-base\.de\/join\?code=\w+/, 90_000);
    return m.text.match(/https:\/\/www\.quiz-base\.de\/join\?code=\w+/)![0];
  });
  await step('Spieler beitreten und verknüpfen', async () => {
    await joinPlayers(lobby);
    // Without a voice channel the bot knows only who wrote in the chat – link like real players do.
    for (const who of Object.keys(people) as Who[]) await chat(who, `!quiz ich ${who}`);
  });
  const turn = await step('Spielstart (automatisch)', async () => {
    await expectMessage(/Los geht's/, 60_000);
    return (await expectMessage(/ist am Zug/, 30_000)).text;
  });
  const pick = turn.match(/schreib z\.B\. `([^`]+)`/)?.[1];
  const who: Who = /anna/i.test(turn.split('\n')[0] ?? '') ? 'Anna' : 'Ben';
  const q = await step('Karte wählen → Frage', async () => {
    if (!pick) throw new Error('Zug-Nachricht ohne Beispielkarte');
    const from = messages.length;
    void chat(who, pick);
    return expectMessage(/^❔/, 45_000, from);
  });
  await step('Antwort → Bewertung und Lösung', async () => {
    await expectMessage(/deine Antwort|Buzzer|antworte/i, 30_000, q.index).catch(() => {});
    const from = messages.length;
    void chat(who, 'keine Ahnung');
    await expectMessage(/📊/, 120_000, from);
  });
  await step('Spiel beenden', async () => {
    const from = messages.length;
    void chat('Anna', '!quiz ende');
    await expectMessage(/Spiel vorbei|Spiel beendet/, 60_000, from);
  });
  ok = true;
} catch {
  // reported by step()
} finally {
  await cleanup();
  const result = { ok, board: BOARD, at: new Date().toISOString(), totalMs: Date.now() - t0, steps };
  writeFileSync(`${DIR}/result.json`, JSON.stringify(result, null, 2));
  console.log(ok ? `SMOKE OK (${Math.round(result.totalMs / 1000)} s)` : `SMOKE FEHLGESCHLAGEN – Chat: ${chatLog}`);
}
process.exit(ok ? 0 : 1);
