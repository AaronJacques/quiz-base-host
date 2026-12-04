import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigSchema, type Config } from '../src/config.ts';
import { EventBus } from '../src/core/events.ts';
import { setLogLevel } from '../src/core/logger.ts';
import { AccountKeeper, LoginStatusStore } from '../src/account.ts';
import { QuizBot, lossText, type BotDeps, type SessionLike, type VoiceKit } from '../src/discord/bot.ts';
import { SHUTDOWN_BUDGET, shutdownBot } from '../src/discord/index.ts';
import type { ChatGateway, ChatMessage } from '../src/discord/gateway.ts';
import { rankingLines } from '../src/discord/format.ts';
import { GuildStore } from '../src/discord/store.ts';
import { createJudge } from '../src/judge/index.ts';
import { UsageMeter } from '../src/llm/client.ts';
import { TafelquizController } from '../src/modes/tafelquiz/controller.ts';
import type { Pcm } from '../src/voice/audio.ts';
import type { Speaker, Utterance, VoiceTransport } from '../src/voice/transport.ts';
import type { BoardStudio } from '../src/board-studio.ts';
import { BoardStore, buildBoard, defaultSpec, fingerprint, type BoardOut, type BoardSpec, type CostEstimate } from '../src/boardgen/index.ts';
import { OwnBoardsUnavailableError } from '../src/site/errors.ts';
import { FakeTafelquizPage } from './fake-page.ts';

setLogLevel('error');

class FakeGateway implements ChatGateway {
  botUserId = 'bot';
  sent: string[] = [];
  dms: string[] = [];
  /** Every DM with its recipient (`dms` keeps only the text for the older tests). */
  dmTo: { userId: string; text: string }[] = [];
  /** DMs to these users fail (DMs blocked). */
  blockedDms = new Set<string>();
  /** Owners of the Discord application; unset = the platform does not tell. */
  ownerIds?: () => Promise<string[]>;
  joinVoice?: ChatGateway['joinVoice'];
  reactions: string[] = [];
  private handler?: (m: ChatMessage) => void | Promise<void>;
  onMessage(h: (m: ChatMessage) => void | Promise<void>) {
    this.handler = h;
  }
  async send(_c: string, text: string) {
    this.sent.push(text);
  }
  async sendDirect(userId: string, text: string) {
    if (this.blockedDms.has(userId)) throw new Error('Cannot send messages to this user');
    this.dms.push(text);
    this.dmTo.push({ userId, text });
  }
  async react(_m: ChatMessage, emoji: string) {
    this.reactions.push(emoji);
  }
  private n = 0;
  async write(user: { id: string; name: string; admin?: boolean }, content: string, extra: Partial<ChatMessage> = {}) {
    await this.handler!({
      id: String(++this.n), channelId: 'chan', guildId: 'guild',
      author: { id: user.id, username: user.name.toLowerCase(), displayName: user.name, isBot: false },
      content, mentionsBot: false, mentions: [], canManage: !!user.admin, ...extra,
    });
  }
  all() {
    return this.sent.join('\n---\n');
  }
}

/** Real controller + fake quiz-base page behind the SessionLike interface. */
class FakeSession implements SessionLike {
  bus = new EventBus();
  meter = new UsageMeter();
  rules: Config['game'];
  page: FakeTafelquizPage;
  private ac = new AbortController();
  board = '';
  lobbyOpts: { own?: boolean } | undefined;
  constructor(
    private config: Config,
    names: string[] = ['Anna', 'Ben'],
  ) {
    this.page = new FakeTafelquizPage(
      names,
      [
        [{ category: 'Sport', points: 100, text: 'Wie viele Pins beim Bowling?', note: '10' }],
        [{ category: 'Film', points: 200, text: 'Geburtsplanet von Anakin?', note: 'Tatooine' }],
      ],
    );
    this.rules = { ...config.game };
    // Like GameSession: operator point corrections go straight to the page.
    this.bus.on('operator:command', ({ command, args }) => {
      if (command === 'punkte') void this.page.award(args.slice(0, -1).join(' '), Number(args.at(-1)));
    });
  }
  async createLobby(board: string, opts?: { own?: boolean }) {
    this.board = board;
    this.lobbyOpts = opts;
    return { code: 'ABC123', joinUrl: 'https://www.quiz-base.de/join?code=ABC123' };
  }
  async run() {
    const judge = createJudge(this.config, this.bus, null, this.meter);
    await new TafelquizController({ page: this.page, bus: this.bus, judge, game: this.rules, pollMs: 20 }).run(this.ac.signal);
  }
  async endGame() {
    this.ac.abort(); // like GameSession: stop the controller first, then end on the page
    await this.page.endGame();
  }
  async close() {
    this.ac.abort();
  }
}

async function until(fn: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timeout');
}

/** Bots of `setup()`: shut down after each test, so no game's polling loop outlives its test (it would run on a later test's fake clock). */
const liveBots = new Set<QuizBot>();
afterEach(async () => {
  vi.useRealTimers();
  for (const bot of liveBots) await bot.shutdown().catch(() => {});
  liveBots.clear();
});

function setup(discord: Record<string, unknown> = {}, game: Record<string, unknown> = {}, players?: string[], extra: Partial<BotDeps> = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'qbbot-'));
  const config = ConfigSchema.parse({
    game: { revealPauseSec: 0, revealPauseSolvedSec: 0, answerTimeoutSec: 2, buzzWindowSec: 1, buzzAnswerTimeoutSec: 1, minPlayers: 2, ...game },
    judge: { cacheFile: path.join(tmp, 'cache.json') },
    llm: { provider: 'none' },
    discord: { dataDir: tmp, ...discord },
  });
  const gw = new FakeGateway();
  let session: FakeSession | null = null;
  const searches: string[] = [];
  const bot = new QuizBot({
    gateway: gw,
    config,
    store: new GuildStore(tmp),
    createSession: (cfg) => (session = new FakeSession(cfg, players)),
    listBoards: async (q?: string) => {
      searches.push(q ?? '');
      const all = ['Test Board', 'Anderes Board', 'Allgemeinwissen Quiz v1', 'Allgemeinwissen Quiz v2', 'Dragon Ball Quiz'];
      return q ? all.filter((t) => t.toLowerCase().includes(q.toLowerCase())) : all.slice(0, 4);
    },
    ...extra,
  });
  liveBots.add(bot);
  return { gw, bot, session: () => session!, created: () => session, searches, config };
}

const anna = { id: 'u-anna', name: 'Anna' };
const ben = { id: 'u-ben', name: 'Benni' };

describe('QuizBot', () => {
  it('runs a whole game from Discord: lobby → link → pick (incl. "schon weg") → answers → result', async () => {
    const { gw, bot, session } = setup();

    await gw.write(anna, '!quiz neu 1');
    await until(() => gw.all().includes('join?code=ABC123'));
    expect(gw.all()).toContain('Test Board');

    // Anna is auto-linked by display name; Benni links himself to "ben" (case-insensitive).
    await gw.write(ben, '!quiz ich ben');
    await until(() => gw.all().includes("Los geht's"));
    expect(gw.all()).toContain('Automatisch verknüpft');
    expect(gw.all()).toContain('<@u-ben> = **Ben**');

    // Anna's turn → she picks via chat.
    await until(() => !!bot.activeGame?.turn && !bot.activeGame.questionOpen);
    await gw.write(ben, 'Sport 100'); // not his turn
    await until(() => gw.all().includes('Gerade ist **Anna** am Zug'));
    await gw.write(anna, 'sport 100');
    await until(() => !!bot.activeGame?.awaiting);
    await gw.write(anna, 'zehn');
    await until(() => gw.all().includes('„zehn“ ist richtig'));

    // Ben's turn: the taken card is rejected, the free one accepted.
    await until(() => bot.activeGame?.turn?.player === 'Ben' && !bot.activeGame.questionOpen);
    await gw.write(ben, 'Sport 100');
    await until(() => gw.all().includes('**Sport 100** ist schon weg'));
    await gw.write(ben, 'film 200');
    await until(() => !!bot.activeGame?.awaiting);
    await gw.write(ben, 'tatooine');

    await until(() => gw.all().includes('Spiel vorbei'), 8000);
    expect(session().page.players.find((p) => p.name === 'Anna')!.score).toBe(100);
    expect(session().page.players.find((p) => p.name === 'Ben')!.score).toBe(200);
    expect(gw.all()).toMatch(/🥇 <@u-ben> \(\*\*Ben\*\*\) — \*\*200\*\*/);
    await until(() => bot.activeGame === null);
  }, 20000);

  // Live 12.11.2026: the user played "Schulwissen 1. - 12. Klasse" alone. With minPlayers 2 nothing started
  // automatically – fine – but the documented "!quiz los" (force start) was ignored by the controller as well.
  it('plays alone: "!quiz los" starts below minPlayers, quiz-base ends the game itself, negative final score', async () => {
    const aaron = { id: 'u-aaron', name: 'Aaron' };
    const { gw, bot, session } = setup({}, {}, ['Aaron']);
    await gw.write(aaron, '!quiz neu 1');
    await until(() => gw.all().includes('join?code=ABC123'));
    session().page.autoResults = true;
    await until(() => gw.all().includes('1/1 bereit'));
    await new Promise((r) => setTimeout(r, 200));
    expect(gw.all()).not.toContain("Los geht's"); // one player < minPlayers → no automatic start …
    await until(() => gw.all().includes('`!quiz los` geht es trotzdem los')); // … but the bot says how to start

    await gw.write(aaron, '!quiz los');
    await until(() => gw.all().includes("Los geht's"));
    await until(() => !!bot.activeGame?.turn && !bot.activeGame.questionOpen);
    await gw.write(aaron, 'Sport 100');
    await until(() => !!bot.activeGame?.awaiting);
    await gw.write(aaron, 'keine Ahnung');
    await until(() => gw.all().includes('„keine Ahnung“ ist falsch'));
    // Always the same player's turn; no buzzer round without anybody else.
    await until(() => bot.activeGame?.turn?.player === 'Aaron' && bot.activeGame.turn.open.length === 1 && !bot.activeGame.questionOpen);
    expect(gw.all()).not.toContain('Buzzer frei');
    await gw.write(aaron, 'Film 200');
    await until(() => !!bot.activeGame?.awaiting);
    await gw.write(aaron, 'weiß nicht');

    await until(() => gw.all().includes('Spiel vorbei'), 8000);
    expect(session().page.log).not.toContain('endGame'); // quiz-base ended it, nobody clicked "Spiel beenden"
    expect(gw.all()).toMatch(/🏁 \*\*Spiel vorbei!\*\*\n🥇 <@u-aaron> \(\*\*Aaron\*\*\) — \*\*-150\*\*/);
    await until(() => bot.activeGame === null);
    expect(gw.all().match(/Spiel vorbei|Spiel beendet/g)).toHaveLength(1);
  }, 20000);

  it('sets the pause after a correct answer via chat (decimal seconds, German format)', async () => {
    const { gw, bot } = setup({}, { revealPauseSolvedSec: 1.5 });
    await gw.write(anna, '!quiz regeln');
    expect(gw.all()).toContain('Pause nach richtiger Antwort: **1,5 s**  `pause`');
    await gw.write(anna, '!quiz regel pause 2');
    expect(gw.all()).toContain('📏 Pause nach richtiger Antwort: **2 s**');
    await gw.write(anna, '!quiz regel richtigpause 0,5');
    expect(gw.all()).toContain('📏 Pause nach richtiger Antwort: **0,5 s**');
    await gw.write(anna, '!quiz regel pause 45');
    expect(gw.all()).toContain('⚠️ "45": bitte Sekunden zwischen 0 und 30 (z.B. 1,5).');
    await gw.write(anna, '!quiz regeln');
    expect(gw.all()).toContain('Pause nach richtiger Antwort: **0,5 s**');
    expect(bot.activeGame).toBeNull();
  });

  it('lets players change the scoring rules via chat and applies them', async () => {
    const { gw, bot, session } = setup();
    await gw.write(anna, '!quiz regel minus 0');
    expect(gw.all()).toContain('Abzug für falsche Antwort: **kein Abzug**');
    await gw.write(anna, '!quiz regel plus 50%');
    await gw.write(anna, '!quiz regel buzzer aus');
    await gw.write(anna, '!quiz regeln');
    expect(gw.all()).toContain('+50 %');

    await gw.write(anna, '!quiz neu Test Board');
    await gw.write(ben, '!quiz ich Ben');
    await until(() => !!bot.activeGame?.turn);
    expect(session().rules.correctFactor).toBe(0.5);
    expect(session().rules.wrongFactor).toBe(0);

    await gw.write(anna, 'Sport 100');
    await until(() => !!bot.activeGame?.awaiting);
    await gw.write(anna, '7'); // wrong number → no penalty
    await until(() => bot.activeGame?.turn?.player === 'Ben' && !bot.activeGame.questionOpen);
    expect(session().page.players.find((p) => p.name === 'Anna')!.score).toBe(0);

    await gw.write(ben, 'Film 200');
    await until(() => !!bot.activeGame?.awaiting);
    await gw.write(ben, 'Tatooine');
    await until(() => gw.all().includes('Spiel vorbei'), 8000);
    expect(session().page.players.find((p) => p.name === 'Ben')!.score).toBe(100); // 50 % of 200
  }, 20000);

  it('restricts leader commands and works via @mention', async () => {
    const { gw, bot } = setup();
    await gw.write(anna, 'neu 1', { mentionsBot: true });
    await until(() => gw.all().includes('join?code=ABC123'));
    await gw.write(ben, '!quiz ende');
    expect(gw.all()).toContain('nur die Spielleitung');
    await gw.write({ ...ben, admin: true }, '!quiz ende');
    await until(() => bot.activeGame === null);
  }, 10000);

  it('ignores chatter and unknown users, answers help', async () => {
    const { gw } = setup();
    await gw.write(anna, 'hallo zusammen');
    expect(gw.sent).toHaveLength(0);
    await gw.write(anna, '', { mentionsBot: true });
    expect(gw.all()).toContain('Befehle');
  });
});

describe('QuizBot channel restriction', () => {
  it('ignores prefix and @mentions outside the configured channels', async () => {
    const { gw } = setup({ channelIds: ['chan'] });
    await gw.write(anna, '!quiz hilfe', { channelId: 'other' });
    await gw.write(anna, 'hilfe', { channelId: 'other', mentionsBot: true });
    expect(gw.sent).toHaveLength(0);
    await gw.write(anna, '!quiz hilfe');
    expect(gw.all()).toContain('Befehle');
  });
});

describe('QuizBot board choice', () => {
  it('asks which quiz when none is named and takes the answer of the asker only', async () => {
    const { gw, bot, session, created } = setup();
    await gw.write(anna, '!quiz neu');
    expect(gw.all()).toContain('welches Quiz');
    expect(created()).toBeNull();
    await gw.write(ben, 'Test Board'); // not asked
    expect(created()).toBeNull();
    await gw.write(anna, 'dragon');
    await until(() => !!bot.activeGame?.lobby);
    expect(session().board).toBe('Dragon Ball Quiz');
    expect(gw.all()).toContain('join?code=ABC123');
  });

  it('asks back when several boards match and accepts a number', async () => {
    const { gw, bot, session, created } = setup();
    await gw.write(anna, '!quiz neu allgemeinwissen');
    expect(gw.all()).toContain('passen 2 Boards');
    expect(created()).toBeNull();
    await gw.write(anna, '2');
    await until(() => !!bot.activeGame?.lobby);
    expect(session().board).toBe('Allgemeinwissen Quiz v2');
  });

  it('takes an exact title directly even if it is part of other titles', async () => {
    const { gw, bot, session } = setup();
    await gw.write(anna, '!quiz neu Allgemeinwissen Quiz v1');
    await until(() => !!bot.activeGame?.lobby);
    expect(session().board).toBe('Allgemeinwissen Quiz v1');
  });

  it('suggests close titles when the search finds nothing, and can be cancelled', async () => {
    const { gw, created, searches } = setup();
    await gw.write(anna, '!quiz neu Allgemeinwisen Quiz v1');
    expect(searches).toContain('Allgemeinwisen Quiz v1');
    expect(gw.all()).toContain('Meintest du');
    expect(gw.all()).toContain('Allgemeinwissen Quiz v1');
    await gw.write(anna, 'abbrechen');
    expect(gw.all()).toContain('keine neue Lobby');
    await gw.write(anna, '1');
    expect(created()).toBeNull();
  });

  it('uses the numbers of the last shown list', async () => {
    const { gw, bot, session } = setup();
    await gw.write(anna, '!quiz boards board');
    expect(gw.all()).toContain('`2` Anderes Board');
    await gw.write(anna, '!quiz neu 2');
    await until(() => !!bot.activeGame?.lobby);
    expect(session().board).toBe('Anderes Board');
  });
});

describe('QuizBot secrecy', () => {
  it('never posts LLM reasons before the reveal', async () => {
    const { gw, bot } = setup();
    await gw.write(anna, '!quiz neu 1');
    await gw.write(ben, '!quiz ich Ben');
    await until(() => !!bot.activeGame?.turn);
    const bus = (bot.activeGame as any).session.bus;
    bus.emit('host:verdict', { player: 'Anna', answer: 'Mario', correct: false, delta: -50, reason: 'Lösung wäre Luigi' });
    await new Promise((r) => setTimeout(r, 800));
    expect(gw.all()).not.toContain('Luigi');
    bus.emit('host:reveal', { answer: 'Luigi Mario' });
    await until(() => gw.all().includes('Lösung wäre Luigi'));
    await gw.write(anna, '!quiz ende');
    await until(() => bot.activeGame === null);
  }, 10000);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const score = (s: FakeSession, name: string) => s.page.players.find((p) => p.name === name)!.score;

async function startGame(gw: FakeGateway, bot: QuizBot) {
  await gw.write(anna, '!quiz neu 1');
  await gw.write(ben, '!quiz ich Ben');
  await until(() => !!bot.activeGame?.turn && !bot.activeGame.questionOpen);
}

describe('QuizBot – ending mid-question (F6)', () => {
  it('posts no verdict and clicks nothing on the page after "!quiz ende"', async () => {
    const { gw, bot, session } = setup({}, { answerTimeoutSec: 10 });
    await startGame(gw, bot);
    await gw.write(anna, 'sport 100');
    await until(() => !!bot.activeGame?.awaiting);
    const clicks = session().page.log.length;
    await gw.write(anna, '!quiz ende');
    await until(() => bot.activeGame === null);
    await sleep(300);
    expect(gw.all()).not.toContain('(keine Antwort)');
    expect(gw.all()).not.toContain('Lösung');
    expect(session().page.log.slice(clicks)).toEqual(['endGame']);
    expect(score(session(), 'Anna')).toBe(0);
    expect(gw.all().match(/🥇/g)).toHaveLength(2); // F24: a 0:0 tie has two winners
  }, 15000);
});

describe('QuizBot – servers (F7)', () => {
  it('grants leader rights only on the server of the running game', async () => {
    const { gw, bot, session } = setup();
    await startGame(gw, bot);
    const mallory = { id: 'u-mallory', name: 'Mallory', admin: true };
    const elsewhere = { guildId: 'other-guild', channelId: 'other-chan' };
    await gw.write(mallory, '!quiz regel zeit 5', elsewhere);
    await gw.write(mallory, '!quiz ende', elsewhere);
    await gw.write(mallory, '!quiz korrektur Anna +500', elsewhere);
    await gw.write(mallory, '!quiz neu 1', elsewhere);
    await sleep(300);
    expect(session().rules.answerTimeoutSec).toBe(2);
    expect(bot.activeGame).not.toBeNull();
    expect(score(session(), 'Anna')).toBe(0);
    expect(gw.all()).toContain('auf einem anderen Server');
    await gw.write({ ...ben, admin: true }, '!quiz ende'); // an admin of the game's own server may
    await until(() => bot.activeGame === null);
  }, 15000);
});

describe('QuizBot – overruling after the verdict (F12)', () => {
  it('corrects the points of the last verdict until the next card, and says so honestly otherwise', async () => {
    const { gw, bot, session } = setup({}, { buzzWindowSec: 10, answerTimeoutSec: 5 });
    await startGame(gw, bot);
    await gw.write(anna, '!quiz richtig'); // nothing judged yet
    expect(gw.all()).toContain('keine Bewertung zum Überstimmen');
    expect(gw.reactions).not.toContain('👍');

    await gw.write(anna, 'sport 100');
    await until(() => !!bot.activeGame?.awaiting);
    await gw.write(anna, 'zwölf');
    await until(() => !!bot.activeGame?.buzzerOpen);
    expect(score(session(), 'Anna')).toBe(-50);
    const t0 = Date.now();
    await gw.write(anna, '!quiz richtig'); // the leader overrules during the buzzer window
    await until(() => gw.all().includes('Korrigiert'));
    await until(() => score(session(), 'Anna') === 100);
    // A solved question needs no buzzer round – it ends long before its 10 s.
    await until(() => bot.activeGame?.turn?.player === 'Ben' && !bot.activeGame.questionOpen, 5000);
    expect(Date.now() - t0).toBeLessThan(5000);

    // Still the same verdict until the next card is picked.
    await gw.write(anna, '!quiz falsch');
    await until(() => score(session(), 'Anna') === -50);
    await gw.write(ben, 'film 200');
    await until(() => !!bot.activeGame?.awaiting);
    expect(bot.activeGame?.lastVerdict).toBeNull(); // a new card: the old verdict can no longer be changed
    await gw.write(ben, 'Naboo'); // no LLM → the judge asks the leader
    await until(() => !!bot.activeGame?.operatorNeeded);
    await gw.write(anna, '!quiz falsch');
    await until(() => gw.all().includes('„Naboo“ ist falsch'));
    await until(() => !!bot.activeGame?.buzzerOpen);
    await gw.write(anna, '!quiz skip'); // ends the 10 s buzzer window at once
    await until(() => gw.all().includes('Buzzer-Runde beendet'));
    await until(() => gw.all().includes('Spiel vorbei'), 5000);
    expect(score(session(), 'Anna')).toBe(-50);
    expect(score(session(), 'Ben')).toBe(-100);
  }, 30000);
});

describe('QuizBot – rules reset (F18)', () => {
  it('"regeln reset" restores the adjustable rules but never autoStart from the config', async () => {
    const { gw, bot, session } = setup({}, { autoStart: true, answerTimeoutSec: 7 });
    await gw.write(anna, '!quiz neu 1'); // Ben stays unlinked → the bot must not start
    await until(() => !!bot.activeGame?.lobby);
    await gw.write(anna, '!quiz regel zeit 30');
    expect(session().rules.answerTimeoutSec).toBe(30);
    await gw.write(anna, '!quiz regeln reset');
    expect(session().rules.answerTimeoutSec).toBe(7);
    expect(session().rules.autoStart).toBe(false);
    expect(session().rules.publicBoard).toBeUndefined();
    await sleep(400);
    expect(session().page.phase).toBe('lobby');
    await gw.write(anna, '!quiz ende');
    await until(() => bot.activeGame === null);
  }, 10000);
});

describe('QuizBot – reveal and ranking', () => {
  it('shows the full note in the chat (F23) and gives tied players the same medal (F24)', async () => {
    const { gw, bot } = setup();
    await startGame(gw, bot);
    const bus = (bot.activeGame as unknown as { session: FakeSession }).session.bus;
    const note = '1. September 1939 - In Europa begann der Zweite Weltkrieg mit dem Überfall auf Polen.';
    bus.emit('host:reveal', { answer: note });
    await until(() => gw.all().includes(note));
    expect(rankingLines([{ name: 'A', score: 100 }, { name: 'B', score: 100 }, { name: 'C', score: 50 }])).toEqual(['🥇 **A** — **100**', '🥇 **B** — **100**', '🥉 **C** — **50**']);
    await gw.write(anna, '!quiz ende');
    await until(() => bot.activeGame === null);
  }, 10000);
});

// ───────────────────────────── !quiz erstellen (board generator) ─────────────────────────────

/** Board studio without LLM and browser: generates a fixed board, "creates" it in memory. */
class FakeStudio implements BoardStudio {
  generated = 0;
  created = 0;
  failCreate = false;
  store = new BoardStore(mkdtempSync(path.join(os.tmpdir(), 'qbboards-')));
  private cfg = ConfigSchema.parse({});
  unavailable() {
    return null;
  }
  defaults(topic: string) {
    return defaultSpec(this.cfg, topic);
  }
  estimate(): CostEstimate {
    return { usd: 0.1, calls: 2, model: 'claude-sonnet-5-5', viaSubscription: true };
  }
  existing(spec: BoardSpec) {
    return this.store.byFingerprint(fingerprint(spec));
  }
  async generate(spec: BoardSpec, onProgress?: (t: string) => void) {
    this.generated++;
    onProgress?.('🔎 Prüfrunde …');
    const out: BoardOut = {
      title: `${spec.topic} Quiz`,
      description: 'Ein Test.',
      supercategories: [spec.topic],
      categories: Array.from({ length: spec.categories * spec.boards }, (_, c) => ({
        name: `Rubrik${c + 1}`,
        questions: Array.from({ length: spec.rows }, (_, r) => ({
          question: `Geheimfrage ${c}/${r} über ${'abcdefgh'[c]} mit Stufe ${'wxyz'[r]}?`,
          answer: `Geheimlösung${c}${r}`,
          variants: [],
          wrongOptions: [],
          difficulty: r + 1,
        })),
      })),
    };
    const board = buildBoard(out, spec, { model: 'sonnet', costUsd: 0.08, calls: 2, reviewed: [], warnings: [] });
    return { board, record: this.store.saveDraft(board) };
  }
  load(id: string) {
    return this.store.load(id);
  }
  async create(id: string) {
    if (this.failCreate) throw new Error('Editor lädt nicht');
    this.created++;
    return this.store.markCreated(id, `https://www.quiz-base.de/profil/boards/edit/${id}?format=tafelquiz`);
  }
  findOwn(name: string) {
    return this.store.findCreated(name);
  }
}

const admin = { id: 'u-admin', name: 'Chefin', admin: true };

describe('QuizBot: !quiz erstellen', () => {
  function boardSetup(discord: Record<string, unknown> = {}) {
    const studio = new FakeStudio();
    return { ...setup(discord, {}, undefined, { boards: studio }), studio };
  }

  it('Rückfrage mit Kosten → ja → öffentliche Vorschau ohne Lösungen, DM mit Lösungen → anlegen → Link per DM', async () => {
    const { gw, studio } = boardSetup();
    await gw.write(admin, '!quiz erstellen Weltraum 2x2 profi');
    expect(gw.all()).toContain('Neues Board erzeugen?');
    expect(gw.all()).toContain('2 Kategorien × 2 Stufen');
    expect(gw.all()).toContain('Profis');
    expect(gw.all()).toContain('Claude-Abo');
    expect(studio.generated).toBe(0);

    await gw.write(admin, 'ja');
    await until(() => gw.all().includes('Schreib `anlegen`'));
    expect(studio.generated).toBe(1);
    expect(gw.all()).toContain('Weltraum Quiz');
    expect(gw.all()).toContain('Rubrik1');
    // Never questions or solutions in the channel …
    expect(gw.all()).not.toMatch(/Geheimfrage|Geheimlösung/);
    // … but in the DM to the creator.
    expect(gw.dms.join('\n')).toContain('Geheimlösung00');
    expect(gw.dms.join('\n')).toContain('Geheimfrage 0/0');

    await gw.write(admin, 'anlegen');
    await until(() => gw.all().includes('ist auf quiz-base angelegt'));
    expect(studio.created).toBe(1);
    expect(gw.all()).toContain('`!quiz neu Weltraum Quiz`');
    expect(gw.all()).toContain('privater Entwurf');
    expect(gw.all()).toContain('Veröffentlichen kannst du selbst');
    expect(gw.all()).not.toMatch(/Geheimfrage|Geheimlösung/);
    // The editor link shows the solutions: DM only, never in the channel.
    expect(gw.all()).not.toContain('quiz-base.de/profil/boards/edit/');
    expect(gw.dms.join('\n')).toMatch(/https:\/\/www\.quiz-base\.de\/profil\/boards\/edit\/weltraum-quiz-/);
  });

  it('„öffentlich“: Hinweis, dass Boards als Entwurf gespeichert werden; nicht Teil des Themas', async () => {
    const { gw } = boardSetup();
    await gw.write(admin, '!quiz erstellen Weltraum öffentlich');
    expect(gw.all()).toContain('Thema: **Weltraum**');
    expect(gw.all()).toContain('Veröffentlichen kannst du selbst');
  });

  it('nur Server-Admins oder boardgen.creatorIds', async () => {
    const { gw, studio } = boardSetup();
    await gw.write(anna, '!quiz erstellen Weltraum');
    expect(gw.all()).toContain('🔒');
    expect(studio.generated).toBe(0);
  });

  it('boardgen.creatorIds schaltet einzelne Nutzer frei', async () => {
    const studio = new FakeStudio();
    const { gw, bot } = setup({}, {}, undefined, { boards: studio });
    (bot as unknown as { d: BotDeps }).d.config.boardgen.creatorIds = [anna.id];
    await gw.write(anna, '!quiz erstellen Weltraum');
    expect(gw.all()).toContain('Neues Board erzeugen?');
  });

  it('nur die anfragende Person kann bestätigen', async () => {
    const { gw, studio } = boardSetup();
    await gw.write(admin, '!quiz erstellen Weltraum');
    await gw.write(anna, 'ja');
    expect(studio.generated).toBe(0);
  });

  it('gilt nur in den erlaubten Channels', async () => {
    const { gw, studio } = boardSetup({ channelIds: ['anderer-channel'] });
    await gw.write(admin, '!quiz erstellen Weltraum');
    expect(gw.sent).toEqual([]);
    expect(studio.generated).toBe(0);
  });

  it('dieselbe Anfrage legt kein zweites Board an; „nochmal“ erzwingt einen neuen Entwurf', async () => {
    const { gw, studio } = boardSetup();
    await gw.write(admin, '!quiz erstellen Weltraum 2x2');
    await gw.write(admin, 'ja');
    await until(() => gw.all().includes('Schreib `anlegen`'));
    await gw.write(admin, 'anlegen');
    await until(() => gw.all().includes('ist auf quiz-base angelegt'));

    gw.sent = [];
    await gw.write(admin, '!quiz erstellen  weltraum   2x2');
    expect(gw.all()).toContain('Das gleiche Board gibt es schon');
    expect(gw.all()).not.toContain('quiz-base.de/profil/boards/edit/');
    expect(gw.dms.at(-1)).toContain('quiz-base.de/profil/boards/edit/');
    expect(studio.generated).toBe(1);

    gw.sent = [];
    await gw.write(admin, '!quiz erstellen Weltraum 2x2 nochmal');
    expect(gw.all()).toContain('Neues Board erzeugen?');
  });

  it('doppeltes „anlegen“ legt nur einmal an', async () => {
    const { gw, studio } = boardSetup();
    await gw.write(admin, '!quiz erstellen Weltraum 2x2');
    await gw.write(admin, 'ja');
    await until(() => gw.all().includes('Schreib `anlegen`'));
    await Promise.all([gw.write(admin, 'anlegen'), gw.write(admin, 'anlegen')]);
    await until(() => gw.all().includes('ist auf quiz-base angelegt'));
    expect(studio.created).toBe(1);
  });

  it('ein vorhandener Entwurf wird ohne neue Kosten wieder angeboten', async () => {
    const { gw, studio } = boardSetup();
    await gw.write(admin, '!quiz erstellen Weltraum 2x2');
    await gw.write(admin, 'ja');
    await until(() => gw.all().includes('Schreib `anlegen`'));
    await gw.write(admin, 'abbrechen');
    await gw.write(admin, '!quiz erstellen Weltraum 2x2');
    expect(gw.all()).toContain('schon einen Entwurf');
    expect(studio.generated).toBe(1);
    await gw.write(admin, 'anlegen');
    await until(() => gw.all().includes('ist auf quiz-base angelegt'));
  });

  it('Fehler beim Anlegen: Entwurf bleibt, „anlegen“ versucht es erneut', async () => {
    const { gw, studio } = boardSetup();
    studio.failCreate = true;
    await gw.write(admin, '!quiz erstellen Weltraum 2x2');
    await gw.write(admin, 'ja');
    await until(() => gw.all().includes('Schreib `anlegen`'));
    await gw.write(admin, 'anlegen');
    await until(() => gw.all().includes('Anlegen hat nicht geklappt'));
    studio.failCreate = false;
    await gw.write(admin, 'anlegen');
    await until(() => gw.all().includes('ist auf quiz-base angelegt'));
  });

  it('nicht während eines Spiels', async () => {
    const { gw, studio } = boardSetup();
    await gw.write(anna, '!quiz neu 1');
    await until(() => gw.all().includes('join?code=ABC123'));
    await gw.write(admin, '!quiz erstellen Weltraum');
    expect(gw.all()).toContain('Während ein Spiel läuft');
    expect(studio.generated).toBe(0);
  });

  it('ohne Thema: Hilfe zu den Optionen; „erstellen“ öffnet keine Lobby mehr', async () => {
    const { gw, created } = boardSetup();
    await gw.write(admin, '!quiz erstellen');
    expect(gw.all()).toContain('Board erzeugen:');
    expect(gw.all()).toContain('5x4');
    expect(created()).toBeNull();
  });

  it('!quiz neu <eigenes Board> startet die Lobby mit dem eigenen Board', async () => {
    const { gw, studio, session } = boardSetup();
    await gw.write(admin, '!quiz erstellen Weltraum 2x2');
    await gw.write(admin, 'ja');
    await until(() => gw.all().includes('Schreib `anlegen`'));
    await gw.write(admin, 'anlegen');
    await until(() => gw.all().includes('ist auf quiz-base angelegt'));
    await gw.write(anna, '!quiz neu weltraum quiz');
    await until(() => gw.all().includes('join?code=ABC123'));
    expect(session().board).toBe('Weltraum Quiz');
    expect(session().lobbyOpts).toEqual({ own: true });
    expect(studio.created).toBe(1);
  });
});

describe('QuizBot voice: ⏱ latency lines follow what the bot acts on (T1 review F1, F5, F6)', () => {
  /** Plays instantly and remembers what was said; no `onStart` → the play call counts as start. */
  class VoiceRoom implements VoiceTransport {
    label = 'room';
    played: string[] = [];
    private handlers: ((u: Utterance) => void)[] = [];
    constructor(private texts: Map<number, string>) {}
    async play(pcm: Pcm) {
      this.played.push(this.texts.get(pcm.samples[0]!) ?? '?');
    }
    stop() {}
    onUtterance(h: (u: Utterance) => void) {
      this.handlers.push(h);
    }
    onClose() {}
    async close() {}
    speak(speaker: Speaker, text: string) {
      const id = 1000 + this.texts.size;
      this.texts.set(id, text);
      const samples = new Int16Array(8000).fill(4000);
      samples[0] = id;
      const now = Date.now();
      for (const h of this.handlers) h({ speaker, pcm: { rate: 16000, channels: 1, samples }, startedAt: now - 500, endedAt: now });
    }
  }

  it('answers and picks get a line and a reaction (the pick → the question read out); thinking aloud only counts; one summary per game', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'qbvoicelat-'));
    const config = ConfigSchema.parse({
      game: { revealPauseSec: 0, revealPauseSolvedSec: 0, answerTimeoutSec: 5, buzzWindowSec: 1, buzzAnswerTimeoutSec: 1, minPlayers: 2 },
      judge: { cacheFile: path.join(tmp, 'cache.json'), strategy: 'fuzzy' },
      llm: { provider: 'none' },
      discord: { dataDir: tmp },
      voice: { ignoreWhileSpeaking: false },
    });
    const texts = new Map<number, string>();
    const room = new VoiceRoom(texts);
    const anna: Speaker = { id: 'u-anna', username: 'anna', displayName: 'Anna' };
    const ben: Speaker = { id: 'u-ben', username: 'ben', displayName: 'Ben' };
    const voice: VoiceKit = {
      stt: { engine: 'whisper:test', transcribe: async (p) => texts.get(p.samples[0]!) ?? '', close: async () => {} },
      tts: {
        engine: 'piper:test',
        synth: async (text) => {
          const id = 1000 + texts.size;
          texts.set(id, text);
          return { rate: 16000, channels: 1, samples: Int16Array.from([id, 0, 0]) };
        },
        close: async () => {},
      },
      warmup: async () => {},
    };
    let handler: (m: ChatMessage) => Promise<void> | void = () => {};
    const gw: ChatGateway = {
      botUserId: 'bot',
      onMessage: (h) => (handler = h),
      send: async () => {},
      sendDirect: async () => {},
      react: async () => {},
      joinVoice: async () => room,
      voiceMembers: () => [anna, ben],
    };
    const type = (content: string) =>
      handler({ id: content, channelId: 'chan', guildId: 'guild', author: { ...anna, isBot: false }, content, mentionsBot: false, mentions: [], canManage: false, voiceChannelId: 'vc' });
    const bot = new QuizBot({
      gateway: gw,
      config,
      store: new GuildStore(tmp),
      createSession: (cfg) => new FakeSession(cfg),
      listBoards: async (q) => ['Test Board', 'Anderes Board'].filter((t) => !q || t.toLowerCase().includes(q.toLowerCase())),
      voice,
    });

    // The ⏱ lines go to the voice logger on info (stderr): collect them, drop other info noise, keep warnings.
    const lines: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      const s = String(chunk).replace(/\x1b\[[0-9;]*m/g, '');
      const m = s.match(/\[voice\] (⏱ [^\n]*)/);
      if (m) lines.push(m[1]!);
      else if (/^\x1b\[3[13]m/.test(String(chunk))) write.call(process.stderr, chunk);
      return true;
    }) as typeof process.stderr.write;
    setLogLevel('info');
    const erkennung = () => lines.filter((l) => l.startsWith('⏱ erkennung'));
    try {
      await type('!quiz voice');
      await until(() => room.played.some((t) => t.includes('Quizmaster')));

      room.speak(anna, 'Quizmaster, neues Quiz Board');
      await until(() => room.played.some((t) => t.includes('Dazu passen 2 Boards')));
      room.speak(anna, 'Nummer eins');
      await until(() => !!bot.activeGame?.turn, 8000);
      expect(erkennung()).toHaveLength(2); // the command and the menu choice

      // Pick → its reaction is the question read out.
      const before = lines.length;
      room.speak(anna, 'Sport für hundert');
      await until(() => lines.slice(before).some((l) => l.startsWith('⏱ reaktion')));
      const question = room.played.find((t) => t.includes('Wie viele Pins'))!;
      const after = lines.slice(before);
      const r = after.findIndex((l) => l.startsWith('⏱ reaktion'));
      expect(after[r - 1]).toMatch(new RegExp(`^⏱ ansage engine=piper:test zeichen=${question.length} `));
      await until(() => !!bot.activeGame?.awaiting);

      // Thinking aloud: no line, no reaction.
      const n = lines.length;
      room.speak(anna, 'Ähm, zehn, oder?');
      await new Promise((res) => setTimeout(res, 300));
      expect(lines.length).toBe(n);

      room.speak(anna, 'Okay, meine Antwort ist zehn.');
      await until(() => room.played.includes('zehn?'));
      await until(() => lines.slice(n).some((l) => l.startsWith('⏱ reaktion')));
      expect(lines.slice(n)).toContainEqual(expect.stringMatching(/^⏱ ansage engine=piper:test zeichen=5 /)); // "zehn?"
      const said = room.played.length;
      room.speak(anna, 'Ja, genau.');
      await until(() => room.played.slice(said).some((t) => t.startsWith('Richtig')));
      expect(erkennung()).toHaveLength(5);

      await type('!quiz ende');
      await until(() => !bot.activeGame);
      await until(() => lines.some((l) => l.startsWith('⏱ bilanz')));
      await bot.shutdown(); // leaving the channel right after: no second summary
      const bilanz = lines.filter((l) => l.startsWith('⏱ bilanz'));
      expect(bilanz).toHaveLength(1);
      expect(bilanz[0]).toMatch(/^⏱ bilanz n=5 .* verworfen=1 rueckfaelle=0$/);
      for (const l of lines) expect(l).not.toMatch(/Anna|Ben|zehn|Pins|Sport|Board/);
    } finally {
      process.stderr.write = write;
      setLogLevel('error');
    }
  }, 30000);
});

// ───────────────────────────── quiz-base account (Paket A2) ─────────────────────────────

describe('QuizBot: quiz-base-Anmeldung (DM, Status, Leerlauf)', () => {
  afterEach(() => {
    vi.useRealTimers();
    setLogLevel('error');
  });

  /** A real AccountKeeper (never started: no browser) on a status file in a temp dir. */
  function keeperFor(file: string) {
    const config = ConfigSchema.parse({ account: { statusFile: file, loginCommand: 'npx qbhost login --server testhost' } });
    return new AccountKeeper({ config, store: new LoginStatusStore(file) });
  }

  function accountSetup(discord: Record<string, unknown> = { ownerIds: ['owner1'] }, game: Record<string, unknown> = {}, extra: Partial<BotDeps> = {}) {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'qblogin-')), 'login-status.json');
    const keeper = keeperFor(file);
    const s = setup(discord, game, undefined, { account: keeper, ...extra });
    return { ...s, keeper, file };
  }

  /** Collects warnings (stderr) while `fn` runs. */
  async function warnings(fn: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk).replace(/\x1b\[[0-9;]*m/g, ''));
      return true;
    });
    setLogLevel('warn');
    try {
      await fn();
    } finally {
      spy.mockRestore();
      setLogLevel('error');
    }
    return lines;
  }

  it('Verlust → genau eine DM an discord.ownerIds, mit Befehl und ohne Spielinhalte; Neustart → keine zweite; wieder da → eine DM', async () => {
    const { gw, bot, keeper, file } = accountSetup({ ownerIds: ['owner1'] }, { answerTimeoutSec: 10 });
    keeper.report(true, 'lobby');
    // A question with its solution is open while the loss is noticed.
    await startGame(gw, bot);
    await gw.write(anna, 'sport 100');
    await until(() => !!bot.activeGame?.awaiting);
    keeper.report(false, 'board-create');
    await until(() => gw.dmTo.length === 1);
    keeper.report(false, 'lobby'); // lost → lost: no change, no DM
    await sleep(50);
    expect(gw.dmTo).toHaveLength(1);
    const dm = gw.dmTo[0]!;
    expect(dm.userId).toBe('owner1');
    expect(dm.text).toContain('quiz-base-Anmeldung verloren');
    expect(dm.text).toContain('`npx qbhost login --server testhost`');
    expect(dm.text).toContain('Board-Anlage');
    for (const secret of ['Pins', 'Bowling', 'Tatooine', 'Sport', 'Test Board', 'ABC123', 'http', 'supabase']) expect(dm.text).not.toContain(secret);
    await until(() => keeper.status().notifiedLostAt !== null);
    expect(JSON.parse(readFileSync(file, 'utf8')).notifiedLostAt).toBeTruthy();

    // Restart: a new bot on the same status file reports nothing again.
    const gw2 = new FakeGateway();
    const keeper2 = keeperFor(file);
    const bot2 = new QuizBot({ gateway: gw2, config: setup({ ownerIds: ['owner1'] }).config, store: new GuildStore(mkdtempSync(path.join(os.tmpdir(), 'qbbot-'))), createSession: () => null as never, listBoards: async () => [], account: keeper2 });
    bot2.reportPendingLoss();
    keeper2.report(false, 'lobby');
    await sleep(50);
    expect(gw2.dmTo).toHaveLength(0);

    keeper2.report(true, 'board-create');
    await until(() => gw2.dmTo.length === 1);
    expect(gw2.dmTo[0]!.text).toMatch(/^✅ \*\*quiz-base-Anmeldung wieder da\*\* \(/);
    expect(keeper2.status().notifiedLostAt).toBeNull();
  }, 20000);

  it('kein Flattern: eine Erneuerung im Spiel-Browser (evtl. anonyme Sitzung) bringt keine „wieder da“-DM und keine zweite Verlust-DM', async () => {
    const { gw, keeper } = accountSetup();
    const changes = vi.fn();
    keeper.onChange(changes);
    const page = (endpoint: string, status: number) =>
      keeper.authWatch('game').onResponse({ url: `https://ref.supabase.co/auth/v1/${endpoint}`, status, ...(status >= 400 ? { errorCode: 'session_expired' } : {}) });
    keeper.report(true, 'keepalive');
    keeper.report(false, 'keepalive');
    await until(() => gw.dmTo.length === 1 && keeper.status().notifiedLostAt !== null);
    changes.mockClear();
    // The page works anonymously: a new anonymous session, its renewal, a refused renewal, an unclear own-board lobby.
    page('signup', 200);
    page('token?grant_type=refresh_token', 200);
    page('token?grant_type=refresh_token', 400);
    keeper.report(null, 'lobby');
    await sleep(50);
    expect(keeper.status().state).toBe('lost');
    expect(changes).not.toHaveBeenCalled();
    expect(gw.dmTo).toHaveLength(1); // no "wieder da", no second loss DM
    expect(keeper.status().notifiedLostAt).not.toBeNull(); // still marked: a restart does not report it again
    keeper.report(true, 'keepalive'); // confirmed by the user menu
    await until(() => gw.dmTo.length === 2);
    expect(gw.dmTo[1]!.text).toContain('quiz-base-Anmeldung wieder da');
    page('token?grant_type=refresh_token', 200); // ok → ok: nothing
    keeper.report(true, 'board-create');
    await sleep(50);
    expect(gw.dmTo).toHaveLength(2);
    keeper.report(false, 'keepalive'); // a real new loss after a confirmed "back" → a new DM
    await until(() => gw.dmTo.length === 3);
    expect(gw.dmTo[2]!.text).toContain('quiz-base-Anmeldung verloren');
  });

  it('Lobby mit eigenem Board, „Eigenes Board verwenden“ fehlt, Anmeldung nicht als verloren erkannt: Fehlermeldung ohne Login-Hinweis, keine DM', async () => {
    const studio = new FakeStudio();
    const { gw, keeper } = accountSetup(undefined, {}, {
      boards: studio,
      createSession: (cfg) =>
        Object.assign(new FakeSession(cfg), {
          createLobby: async () => {
            keeper.report(null, 'lobby'); // what GameSession does for OwnBoardsUnavailableError(loggedIn null)
            throw new OwnBoardsUnavailableError('„Eigenes Board verwenden“ fehlt, und die Anmeldung ist gerade nicht sicher erkennbar. Gleich noch einmal versuchen.', null);
          },
        }),
    });
    keeper.report(true, 'keepalive');
    await gw.write(admin, '!quiz erstellen Weltraum 2x2');
    await gw.write(admin, 'ja');
    await until(() => gw.all().includes('Schreib `anlegen`'));
    await gw.write(admin, 'anlegen');
    await until(() => gw.all().includes('ist auf quiz-base angelegt'));
    gw.sent = [];
    await gw.write(anna, '!quiz neu weltraum quiz');
    await until(() => gw.all().includes('Lobby konnte nicht erstellt werden'));
    expect(gw.all()).toContain('„Eigenes Board verwenden“ fehlt, und die Anmeldung ist gerade nicht sicher erkennbar. Gleich noch einmal versuchen.');
    expect(gw.all()).not.toContain('nicht angemeldet');
    expect(gw.all()).not.toContain('qbhost login');
    expect(keeper.status().state).toBe('ok');
    expect(gw.dmTo.filter((d) => d.userId === 'owner1')).toHaveLength(0);
  });

  it('ohne discord.ownerIds geht die DM an den Besitzer der Discord-App', async () => {
    const { gw, keeper } = accountSetup({});
    gw.ownerIds = async () => ['owner1'];
    keeper.report(false, 'lobby');
    await until(() => gw.dmTo.length === 1);
    expect(gw.dmTo[0]!.userId).toBe('owner1');
    expect(gw.dmTo[0]!.text).toContain('Lobby');
  });

  it('ohne Empfänger: kein Absturz, eine Warnung; der Verlust bleibt sichtbar und wird beim nächsten Start gemeldet', async () => {
    const { gw, keeper, file } = accountSetup({});
    const lines = await warnings(async () => {
      keeper.report(false, 'lobby');
      await sleep(50);
    });
    expect(gw.dmTo).toHaveLength(0);
    expect(lines.filter((l) => l.includes('Keine Besitzer-ID für Betriebsmeldungen – discord.ownerIds setzen'))).toHaveLength(1);
    expect(keeper.status().state).toBe('lost');
    expect(keeper.status().notifiedLostAt).toBeNull();
    await gw.write(anna, '!quiz status');
    expect(gw.all()).toContain('quiz-base-Anmeldung: abgemeldet seit');
    expect(gw.all()).toContain('npx qbhost login --server testhost');

    // Next start (owner known now): the loss nobody heard about is reported once.
    const gw2 = new FakeGateway();
    gw2.ownerIds = async () => ['owner1'];
    const bot2 = new QuizBot({ gateway: gw2, config: setup({}).config, store: new GuildStore(mkdtempSync(path.join(os.tmpdir(), 'qbbot-'))), createSession: () => null as never, listBoards: async () => [], account: keeperFor(file) });
    bot2.reportPendingLoss();
    await until(() => gw2.dmTo.length === 1);
    expect(gw2.dmTo[0]!.text).toContain('quiz-base-Anmeldung verloren');
    await until(() => keeperFor(file).status().notifiedLostAt !== null);
  });

  it('DMs gesperrt: kein Absturz, kein markNotified, neuer Versuch nach 60 min (höchstens 3-mal)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { gw, keeper } = accountSetup({ ownerIds: ['owner1'] });
    gw.blockedDms.add('owner1');
    const lines = await warnings(async () => {
      keeper.report(false, 'keepalive');
      await vi.advanceTimersByTimeAsync(10);
      expect(keeper.status().notifiedLostAt).toBeNull();
      await vi.advanceTimersByTimeAsync(60 * 60_000); // retry 1
      await vi.advanceTimersByTimeAsync(60 * 60_000); // retry 2
      gw.blockedDms.clear();
      await vi.advanceTimersByTimeAsync(60 * 60_000); // retry 3 gets through
    });
    expect(lines.filter((l) => l.includes('DM an owner1 nicht zugestellt'))).toHaveLength(3);
    expect(lines.some((l) => l.includes('neuer Versuch in 60 min (1/3)'))).toBe(true);
    expect(gw.dmTo).toHaveLength(1);
    expect(keeper.status().notifiedLostAt).not.toBeNull();
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(gw.dmTo).toHaveLength(1);
  });

  it('DMs dauerhaft gesperrt: nach 3 Wiederholungen Schluss bis zum nächsten Start; wieder da → keine „wieder da“-DM', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { gw, keeper } = accountSetup({ ownerIds: ['owner1'] });
    gw.blockedDms.add('owner1');
    const lines = await warnings(async () => {
      keeper.report(false, 'keepalive');
      await vi.advanceTimersByTimeAsync(10 * 60 * 60_000);
    });
    expect(lines.filter((l) => l.includes('DM an owner1 nicht zugestellt'))).toHaveLength(4);
    expect(lines.some((l) => l.includes('neuer Versuch beim nächsten Start'))).toBe(true);
    gw.blockedDms.clear();
    keeper.report(true, 'keepalive');
    await vi.advanceTimersByTimeAsync(10);
    expect(gw.dmTo).toHaveLength(0);
  });

  it('!quiz status ohne Spiel zeigt die Anmeldung; mit Spiel unverändert', async () => {
    const { gw, bot, keeper } = accountSetup();
    await gw.write(anna, '!quiz status');
    expect(gw.all()).toContain('Gerade läuft kein Spiel.');
    expect(gw.all()).toContain('🔐 quiz-base-Anmeldung: noch nicht geprüft');
    keeper.report(true, 'lobby');
    gw.sent = [];
    await gw.write(anna, '!quiz status');
    expect(gw.all()).toMatch(/🔐 quiz-base-Anmeldung: angemeldet/);
    await gw.write(anna, '!quiz neu 1');
    await until(() => bot.activeGame?.phase === 'lobby');
    gw.sent = [];
    await gw.write(anna, '!quiz status');
    expect(gw.all()).not.toContain('quiz-base-Anmeldung');
  });

  it('ohne Konto (account fehlt): Status wie bisher', async () => {
    const { gw } = setup();
    await gw.write(anna, '!quiz status');
    expect(gw.all()).toBe('Gerade läuft kein Spiel. `!quiz neu` startet eins.');
  });

  it('Spielstart unterbricht die Prüfung, Spielende meldet gameEnded; isIdleForMaintenance nur ohne Spiel', async () => {
    const { gw, bot, keeper } = accountSetup();
    const interrupt = vi.spyOn(keeper, 'interrupt');
    const ended = vi.spyOn(keeper, 'gameEnded');
    expect(bot.isIdleForMaintenance()).toBe(true);
    await gw.write(anna, '!quiz neu 1');
    expect(interrupt).toHaveBeenCalledWith('Spiel startet');
    expect(bot.isIdleForMaintenance()).toBe(false);
    await until(() => bot.activeGame?.phase === 'lobby');
    expect(ended).not.toHaveBeenCalled();
    await gw.write(anna, '!quiz ende');
    await until(() => !bot.activeGame);
    await until(() => ended.mock.calls.length === 1);
    expect(bot.isIdleForMaintenance()).toBe(true);
  });

  it('isIdleForMaintenance ist false im Voice-Channel und beim Beitreten; Beitritt unterbricht die Prüfung', async () => {
    const room: VoiceTransport = { label: 'room', play: async () => {}, stop() {}, onUtterance() {}, onClose() {}, close: async () => {} };
    let joined: () => void = () => {};
    const joining = new Promise<void>((r) => (joined = r));
    const voice: VoiceKit = {
      stt: { engine: 'whisper:test', transcribe: async () => '', close: async () => {} },
      tts: { engine: 'piper:test', synth: async () => ({ rate: 16000, channels: 1, samples: new Int16Array(3) }), close: async () => {} },
      warmup: () => joining,
    };
    const { gw, bot, keeper } = accountSetup(undefined, {}, { voice });
    gw.joinVoice = async () => room;
    const interrupt = vi.spyOn(keeper, 'interrupt');
    const cmd = gw.write(anna, '!quiz voice', { voiceChannelId: 'vc' });
    await until(() => interrupt.mock.calls.length === 1);
    expect(interrupt).toHaveBeenCalledWith('Voice-Channel');
    expect(bot.isIdleForMaintenance()).toBe(false); // still joining (models warming up)
    joined();
    await cmd;
    await until(() => gw.all().includes('Ich bin im Voice-Channel'));
    expect(bot.isIdleForMaintenance()).toBe(false);
    await gw.write(anna, '!quiz voice aus', { voiceChannelId: 'vc' });
    await until(() => gw.all().includes('Voice-Channel verlassen'));
    expect(bot.isIdleForMaintenance()).toBe(true);
    await bot.shutdown();
  });

  it('isIdleForMaintenance ist false, solange ein Board erzeugt wird; der Start unterbricht die Prüfung', async () => {
    const studio = new FakeStudio();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const generate = studio.generate.bind(studio);
    studio.generate = async (spec, onProgress) => {
      await gate;
      return generate(spec, onProgress);
    };
    const { gw, bot, keeper } = accountSetup(undefined, {}, { boards: studio });
    const interrupt = vi.spyOn(keeper, 'interrupt');
    await gw.write(admin, '!quiz erstellen Weltraum 2x2');
    expect(bot.isIdleForMaintenance()).toBe(true); // only asked, nothing running
    await gw.write(admin, 'ja');
    await until(() => interrupt.mock.calls.length === 1);
    expect(interrupt).toHaveBeenCalledWith('Board-Anlage');
    expect(bot.isIdleForMaintenance()).toBe(false);
    release();
    await until(() => gw.all().includes('Schreib `anlegen`'));
    expect(bot.isIdleForMaintenance()).toBe(true);
    await gw.write(admin, 'anlegen');
    await until(() => gw.all().includes('ist auf quiz-base angelegt'));
    expect(interrupt).toHaveBeenCalledTimes(2);
  });

  it('eigenes Board bei verlorener Anmeldung: erst ein Hinweis, dann der Versuch', async () => {
    const studio = new FakeStudio();
    const { gw, keeper, session } = accountSetup(undefined, {}, { boards: studio });
    await gw.write(admin, '!quiz erstellen Weltraum 2x2');
    await gw.write(admin, 'ja');
    await until(() => gw.all().includes('Schreib `anlegen`'));
    await gw.write(admin, 'anlegen');
    await until(() => gw.all().includes('ist auf quiz-base angelegt'));
    keeper.report(false, 'lobby');
    gw.sent = [];
    await gw.write(anna, '!quiz neu weltraum quiz');
    await until(() => gw.all().includes('join?code=ABC123'));
    expect(gw.sent[0]).toContain('Ich bin bei quiz-base gerade nicht angemeldet – ich versuche es trotzdem');
    expect(session().lobbyOpts).toEqual({ own: true });
  });

  it('lossText nennt Zeit, Quelle, Befehl und den Grund – nur Status und Fehlercode', () => {
    const now = Date.parse('2026-11-22T13:00:00Z');
    const text = lossText(
      {
        version: 1, state: 'lost', okSince: '2026-11-20T15:08:00Z', lastOkAt: '2026-11-20T15:08:00Z', lostAt: '2026-11-22T12:02:00Z', notifiedLostAt: null,
        lastCheckAt: null, nextDueAt: null, lastAuth: null, history: [],
        authHistory: [{ at: '2026-11-22T12:02:00Z', kind: 'refresh', status: 400, code: 'session_expired', source: 'keepalive' }],
      },
      'keepalive',
      'npx qbhost login --server testhost',
      '!quiz',
      now,
    );
    expect(text).toContain('bemerkt 13:02 · Keep-alive');
    expect(text).toContain('Zuletzt angemeldet: 20.11. 16:08, Grund: Erneuerung abgelehnt (400 session_expired).');
    expect(text).toContain('`!quiz neu <eigenes Board>`');
    expect(text).toContain('`npx qbhost login --server testhost`');
  });

  it('lossText sagt, wie die Selbst-Anmeldung ausging bzw. warum sie aus ist', () => {
    const now = Date.parse('2026-11-22T13:00:00Z');
    const base = {
      version: 1 as const, state: 'lost' as const, okSince: null, lastOkAt: null, lostAt: '2026-11-22T12:02:00Z', notifiedLostAt: null,
      lastCheckAt: null, nextDueAt: null, lastAuth: null, authHistory: [],
    };
    const rejected = lossText({ ...base, history: [{ at: '2026-11-22T12:02:00Z', source: 'keepalive', result: 'lost', ms: 1, relogin: 'rejected' }] }, 'keepalive', 'cmd', '!quiz', now);
    expect(rejected).toContain('Selbst-Anmeldung: quiz-base hat E-Mail/Passwort abgelehnt');
    const failed = lossText({ ...base, history: [{ at: '2026-11-22T12:02:00Z', source: 'keepalive', result: 'lost', ms: 1, relogin: 'failed' }] }, 'keepalive', 'cmd', '!quiz', now);
    expect(failed).toContain('Selbst-Anmeldung hat nicht geklappt.');
    const off = lossText({ ...base, history: [] }, 'keepalive', 'cmd', '!quiz', now, 'aus (QUIZBASE_EMAIL/QUIZBASE_PASSWORD nicht gesetzt)');
    expect(off).toContain('Selbst-Anmeldung aus (QUIZBASE_EMAIL/QUIZBASE_PASSWORD nicht gesetzt).');
    expect(lossText({ ...base, history: [] }, 'keepalive', 'cmd', '!quiz', now, 'an')).not.toContain('Selbst-Anmeldung');
  });

  it('shutdown endet, auch wenn das Spiel auf quiz-base nie endet, und schließt den Browser des Spiels', async () => {
    let closed = 0;
    const hanging: SessionLike = {
      bus: new EventBus(),
      rules: ConfigSchema.parse({}).game,
      meter: new UsageMeter(),
      createLobby: async () => ({ code: 'ABC123', joinUrl: 'https://www.quiz-base.de/join?code=ABC123' }),
      run: () => new Promise<void>(() => {}),
      endGame: () => new Promise<void>(() => {}),
      close: async () => void closed++,
    };
    const { gw, bot } = accountSetup(undefined, {}, { createSession: () => hanging });
    await gw.write(anna, '!quiz neu 1');
    await until(() => bot.activeGame?.phase === 'lobby');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let done = false;
    const lines = await warnings(async () => {
      const p = bot.shutdown().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(14_000);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      await p;
    });
    expect(done).toBe(true);
    expect(closed).toBe(1);
    expect(bot.activeGame).toBeNull();
    expect(lines.some((l) => l.includes('Spiel auf quiz-base nicht rechtzeitig beendet'))).toBe(true);
  });
});

describe('Herunterfahren (shutdownBot)', () => {
  afterEach(() => {
    vi.useRealTimers();
    setLogLevel('error');
  });

  it('Budgets: Schritte + Wachhund-Browser ≤ 50 s < 60 s Docker-Grace', () => {
    const b = SHUTDOWN_BUDGET;
    expect(b.keeper + b.bot + b.browsers + b.voice + b.gateway).toBeLessThanOrEqual(b.watchdog);
    expect(b.watchdog + b.watchdogBrowsers).toBeLessThanOrEqual(50_000);
  });

  function parts(hang: Partial<Record<'keeper' | 'bot' | 'browsers' | 'voice' | 'gateway', boolean>> = {}) {
    const order: string[] = [];
    const never = new Promise<never>(() => {});
    const exit = vi.fn();
    const step = (name: string, hangs?: boolean, value?: unknown) => async () => {
      order.push(name);
      if (hangs) return never;
      return value as never;
    };
    return {
      order,
      exit,
      p: {
        keeper: { stop: step('keeper', hang.keeper) },
        bot: { shutdown: step('bot', hang.bot) },
        closeBrowsers: vi.fn(async (ms: number) => {
          order.push(`browsers:${ms}`);
          if (hang.browsers) return never;
          return 0;
        }),
        voice: { close: step('voice', hang.voice) },
        gateway: { destroy: step('gateway', hang.gateway) },
        exit,
      },
    };
  }

  async function logged(fn: () => Promise<void>): Promise<string> {
    let out = '';
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => ((out += String(c)), true));
    setLogLevel('info');
    try {
      await fn();
    } finally {
      spy.mockRestore();
      setLogLevel('error');
    }
    return out.replace(/\x1b\[[0-9;]*m/g, '');
  }

  it('Reihenfolge: Wächter → Spiel → Browser → Sprache → Discord, loggt die Dauer', async () => {
    const { p, order, exit } = parts();
    const out = await logged(async () => void (await shutdownBot(p)));
    expect(order).toEqual(['keeper', 'bot', `browsers:${SHUTDOWN_BUDGET.browsers}`, 'voice', 'gateway']);
    expect(out).toMatch(/Heruntergefahren in \d+,\d s/);
    expect(exit).not.toHaveBeenCalled();
  });

  it('ein hängendes Spiel: nach dem Budget weiter, die Browser werden trotzdem geschlossen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { p, order, exit } = parts({ bot: true });
    let ms = -1;
    let t = 0;
    const out = await logged(async () => {
      const run = shutdownBot({ ...p, now: () => t }).then((v) => (ms = v));
      for (let i = 0; i < 30 && ms < 0; i++) {
        t += 1000;
        await vi.advanceTimersByTimeAsync(1000);
      }
      await run;
    });
    expect(order).toEqual(['keeper', 'bot', `browsers:${SHUTDOWN_BUDGET.browsers}`, 'voice', 'gateway']);
    expect(ms).toBeGreaterThanOrEqual(SHUTDOWN_BUDGET.bot);
    expect(ms).toBeLessThan(SHUTDOWN_BUDGET.watchdog);
    expect(out).toContain('Herunterfahren: Spiel nicht in 24 s fertig – weiter');
    expect(exit).not.toHaveBeenCalled();
  });

  it('hängt alles: der Wachhund schließt nach 45 s die Browser und beendet mit 1 (spätestens nach 50 s)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { p, exit } = parts({ keeper: true, bot: true, browsers: true, voice: true, gateway: true });
    p.closeBrowsers.mockImplementation(async (ms: number) => (ms === SHUTDOWN_BUDGET.watchdogBrowsers ? 1 : new Promise<never>(() => {})));
    const out = await logged(async () => {
      void shutdownBot(p);
      await vi.advanceTimersByTimeAsync(SHUTDOWN_BUDGET.watchdog - 1);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(p.closeBrowsers).toHaveBeenCalledWith(SHUTDOWN_BUDGET.watchdogBrowsers);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(out).toContain('Herunterfahren dauerte über 45 s');
  });
});
