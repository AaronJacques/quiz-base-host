import { readFileSync } from 'node:fs';
import type { BrowserDriver } from '../../browser/driver.ts';
import { createLogger, sleep } from '../../core/logger.ts';
import type { ActionResult } from '../tafelquiz/page.ts';

const log = createLogger('editor');

/** loginState(confirm): extra wait before looking again, wait for a running token request, settle after the reload. */
const CONFIRM_WAIT_MS = 8000;
const QUIESCE_MS = 5000;
const RELOAD_SETTLE_MS = 2000;
/** login(): how long the form may take to go away or show an error. */
const LOGIN_WAIT_MS = 15_000;

const PROBE_SRC = readFileSync(new URL('./probe.browser.js', import.meta.url), 'utf8')
  .trim()
  .replace(/;\s*$/, '');

/** A question tile on the board (left). */
export interface EditorCell {
  points: number | null;
  /** Question text, '' while the question is missing. */
  text: string;
}

export interface EditorColumn {
  name: string;
  cells: EditorCell[];
}

/** The open question (right panel). */
export interface EditorQuestion {
  text: string;
  points: number | null;
  /** "Vier Antworten" instead of "Freie Antwort". */
  mc: boolean;
  /** "Lösung" (free answer) or "Notiz" (four answers) – only the host sees it. */
  note: string;
  options: string[];
  correct: number | null;
}

export interface EditorState {
  /** The board is on the page. */
  ready: boolean;
  rounds: number;
  /** The shown round (1-based). `columns` and the counters of "Größe" belong to it. */
  round: number;
  columns: EditorColumn[];
  /** Which panel is open on the right. */
  panel: 'size' | 'category' | 'question' | null;
  /** The pressed tile; row null = the category itself. */
  selected: { category: number; row: number | null } | null;
  /** Only in "Größe" with two rounds. */
  roundName: string | null;
  categoryName: string | null;
  question: EditorQuestion | null;
  /** Name and description in the page header – null when logged out. */
  meta: SaveMeta | null;
}

/** quiz-base asks only for name and description – saved boards are private drafts. */
export interface SaveMeta {
  title: string;
  description: string;
}

export interface SaveResult extends ActionResult {
  /** Editor link of the saved board. Shows the solutions – DM/terminal only. */
  url?: string | null;
}

/** What the board writer needs from the editor page – lets tests swap in a fake. Indexes are 0-based, rounds 1-based. */
export interface BoardEditorPort {
  /** Opens an empty Tafelquiz editor (one round, 4 × 4). */
  start(): Promise<void>;
  state(): Promise<EditorState>;
  /** true/false from the user menu; null if it cannot be determined (null is never "logged out"). */
  loginState(): Promise<boolean | null>;
  /** Opens the panel "Größe" (rounds, categories, questions per category). */
  openSize(): Promise<ActionResult>;
  setRounds(n: 1 | 2): Promise<ActionResult>;
  selectRound(n: number): Promise<ActionResult>;
  setRoundName(value: string): Promise<ActionResult>;
  changeCategories(delta: 1 | -1): Promise<ActionResult>;
  changeRows(delta: 1 | -1): Promise<ActionResult>;
  openCategory(c: number): Promise<ActionResult>;
  /** Name of the open category. */
  setCategoryName(value: string): Promise<ActionResult>;
  openQuestion(c: number, r: number): Promise<ActionResult>;
  /** The following act on the open question. */
  setQuestionText(value: string): Promise<ActionResult>;
  setMc(on: boolean): Promise<ActionResult>;
  setNote(value: string): Promise<ActionResult>;
  setOption(k: number, value: string): Promise<ActionResult>;
  setCorrect(k: number): Promise<ActionResult>;
  /** ±50 points. */
  changePoints(delta: 1 | -1): Promise<ActionResult>;
  /** Saves the filled editor as own board (needs a quiz-base login). */
  save(meta: SaveMeta): Promise<SaveResult>;
}

/**
 * Pure decision over the reads of one login check: true on the first true; false only after two false reads at
 * least `minGapMs` apart (a page still loading can show "Anmelden" for a moment); otherwise null.
 */
export function decideLogin(reads: { at: number; value: boolean | null }[], minGapMs = 2000): boolean | null {
  if (reads.some((r) => r.value === true)) return true;
  const falses = reads.filter((r) => r.value === false).map((r) => r.at);
  if (falses.length >= 2 && Math.max(...falses) - Math.min(...falses) >= minGapMs) return false;
  return null;
}

/** Up to `attempts` reads `gapMs` apart (stops early on a decision or an abort), decided by decideLogin. */
export async function loginStateWith(
  read: () => Promise<boolean | null>,
  opts: { attempts?: number; gapMs?: number; signal?: AbortSignal } = {},
): Promise<boolean | null> {
  const attempts = opts.attempts ?? 3;
  const gapMs = opts.gapMs ?? 2500;
  const reads: { at: number; value: boolean | null }[] = [];
  for (let i = 0; i < attempts && !opts.signal?.aborted; i++) {
    if (i) await sleep(gapMs, opts.signal);
    if (opts.signal?.aborted) break;
    reads.push({ at: Date.now(), value: await read().catch(() => null) });
    const d = decideLogin(reads);
    if (d !== null) return d;
  }
  return decideLogin(reads);
}

/** Typed façade over the editor probe. Only the board writer talks to it. */
export class BoardEditorPage implements BoardEditorPort {
  constructor(
    private driver: BrowserDriver,
    private baseUrl: string,
  ) {}

  private call<T>(method: string, ...args: unknown[]): Promise<T> {
    const argList = args.map((a) => JSON.stringify(a)).join(', ');
    return this.driver.evaluate<T>(`(${PROBE_SRC}).${method}(${argList})`);
  }

  private async act(method: string, ...args: unknown[]): Promise<ActionResult> {
    const res = await this.call<ActionResult>(method, ...args);
    // Values may be questions – keep them out of the info log.
    if (!res?.ok) log.debug(`${method}(${args.length} Argumente) → ${res?.error ?? 'fehlgeschlagen'}`);
    return res ?? { ok: false, error: 'kein Ergebnis' };
  }

  async start(): Promise<void> {
    await this.driver.goto(`${this.baseUrl}/configure-lobby?format=tafelquiz`);
  }

  state(): Promise<EditorState> {
    return this.call<EditorState>('state');
  }

  /**
   * Robust login check: up to `attempts` reads of the user menu `gapMs` apart, stops at the first "logged in".
   * "Logged out" needs two such reads at least 2 s apart (decideLogin); anything else is null.
   *
   * `confirm` (default on): a "logged out" is only final if it holds after CONFIRM_WAIT_MS more and on a freshly
   * loaded page. While the page renews an expired session the menu shows the login form – on the small server up
   * to ~10 s after loading (12/2026: false "logged out" in the keep-alive and in a board creation, 3 s before or
   * right after the page's refresh came back 200). The reload waits for a running token request first. It puts
   * the page back to the start of the current URL (an empty editor).
   */
  async loginState(opts: { attempts?: number; gapMs?: number; signal?: AbortSignal; confirm?: boolean } = {}): Promise<boolean | null> {
    const first = await loginStateWith(() => this.readLogin(opts.signal), opts);
    if (first !== false || opts.confirm === false || opts.signal?.aborted) return first;
    log.debug('Menü zeigt „abgemeldet“ – prüfe nach Wartezeit und Neuladen noch einmal');
    await sleep(CONFIRM_WAIT_MS, opts.signal);
    if (opts.signal?.aborted) return null;
    await this.driver.quiesce?.(QUIESCE_MS);
    await this.driver.goto(await this.driver.currentUrl());
    await sleep(RELOAD_SETTLE_MS, opts.signal);
    if (opts.signal?.aborted) return null;
    return loginStateWith(() => this.readLogin(opts.signal), opts);
  }

  /**
   * Logs in with the login form of the user menu (the bot's own credentials from its environment, only for
   * `account.autoLogin`). Never logs or reads back a value. ok: true = the menu shows the account afterwards,
   * false = still logged out (`rejected`: the form shows an error, i.e. wrong e-mail/password), null = unclear.
   */
  async login(creds: { email: string; password: string }, signal?: AbortSignal): Promise<{ ok: boolean | null; rejected?: boolean; error?: string }> {
    await this.openUserMenu();
    let acc = await this.accountSnapshot();
    for (const end = Date.now() + 4000; !acc.menuOpen && Date.now() < end && !signal?.aborted; ) {
      await sleep(250, signal);
      acc = await this.accountSnapshot();
    }
    if (acc.loggedIn === true) {
      await this.act('toggleMenu');
      return { ok: true };
    }
    // Never through act(): its debug line names the method only, but keep the values off every logging path.
    const filled = await this.call<ActionResult>('fillLogin', creds.email, creds.password).catch(() => ({ ok: false, error: 'Login-Formular nicht ausfüllbar' }));
    if (!filled.ok) return { ok: null, error: filled.error ?? 'Login-Formular fehlt' };
    await sleep(300, signal);
    const sent = await this.act('submitLogin');
    if (!sent.ok) return { ok: null, error: sent.error ?? 'Anmelden nicht klickbar' };
    // quiz-base closes the menu after a successful login; a rejected one keeps the form with an error.
    for (const end = Date.now() + LOGIN_WAIT_MS; Date.now() < end && !signal?.aborted; ) {
      await sleep(500, signal);
      const out = await this.call<{ form: boolean; rejected: boolean }>('loginOutcome').catch(() => null);
      if (out?.rejected) return { ok: false, rejected: true, error: 'Anmeldedaten abgelehnt' };
      if (out && !out.form) break;
    }
    if (signal?.aborted) return { ok: null, error: 'abgebrochen' };
    await sleep(1000, signal);
    const ok = await this.loginState({ signal, confirm: false, attempts: 4 });
    return ok === true ? { ok: true } : ok === false ? { ok: false, error: 'nach dem Anmelden weiter abgemeldet' } : { ok: null, error: 'Menü unklar' };
  }

  /** One read: open the user menu if needed, wait until it shows (≤ 4 s), read, close what we opened. */
  private async readLogin(signal?: AbortSignal): Promise<boolean | null> {
    const before = await this.call<{ menuOpen: boolean }>('account');
    let openedHere = false;
    if (!before.menuOpen) {
      const opened = await this.act('toggleMenu');
      if (!opened.ok) return null;
      openedHere = true;
    }
    let acc = await this.call<{ menuOpen: boolean; loggedIn: boolean | null }>('account');
    for (const end = Date.now() + 4000; !acc.menuOpen && Date.now() < end && !signal?.aborted; ) {
      await sleep(250, signal);
      acc = await this.call<{ menuOpen: boolean; loggedIn: boolean | null }>('account');
    }
    if (openedHere && acc.menuOpen) await this.act('toggleMenu');
    return acc.loggedIn;
  }

  /** Opens the user menu (holds the login form when logged out). */
  async openUserMenu(): Promise<void> {
    const acc = await this.call<{ menuOpen: boolean }>('account');
    if (!acc.menuOpen) await this.act('toggleMenu');
  }

  /** Reads the login state without clicking anything (null while the menu is closed). */
  accountSnapshot(): Promise<{ menuOpen: boolean; loggedIn: boolean | null }> {
    return this.call('account');
  }

  openSize = () => this.act('openSize');
  setRounds = (n: 1 | 2) => this.act('setRounds', n);
  selectRound = (n: number) => this.act('selectRound', n);
  setRoundName = (v: string) => this.act('setRoundName', v);
  changeCategories = (d: 1 | -1) => this.act('changeCategories', d);
  changeRows = (d: 1 | -1) => this.act('changeRows', d);
  openCategory = (c: number) => this.act('openCategory', c);
  setCategoryName = (v: string) => this.act('setCategoryName', v);
  openQuestion = (c: number, r: number) => this.act('openQuestion', c, r);
  setQuestionText = (v: string) => this.act('setQuestionText', v);
  setMc = (on: boolean) => this.act('setMc', on);
  setNote = (v: string) => this.act('setNote', v);
  setOption = (k: number, v: string) => this.act('setOption', k, v);
  setCorrect = (k: number) => this.act('setCorrect', k);
  changePoints = (d: 1 | -1) => this.act('changePoints', d);

  /**
   * Fills name and description in the page header and clicks "Speichern". quiz-base saves a private draft and puts
   * its id into the URL – that is the proof, and the editor link is built from it.
   */
  async save(meta: SaveMeta): Promise<SaveResult> {
    for (let attempt = 0; ; attempt++) {
      const have = (await this.state()).meta;
      if (have?.title === meta.title && have.description === meta.description) break;
      if (attempt === 3) return { ok: false, error: have ? 'Name/Beschreibung lassen sich nicht eintragen' : 'Das Feld für den Namen fehlt (nicht angemeldet?)' };
      await this.act('setMeta', 'title', meta.title);
      await this.act('setMeta', 'description', meta.description);
      await sleep(300);
    }
    const clicked = await this.act('clickSave');
    if (!clicked.ok) return clicked;

    let res: { boardId: string | null; error: string | null } = { boardId: null, error: null };
    await this.until(async () => {
      res = await this.call('saveResult');
      return !!(res.boardId || res.error);
    }, 30000);
    if (!res.boardId) return { ok: false, error: res.error ?? 'quiz-base bestätigt das Speichern nicht' };
    log.info(`Board „${meta.title}“ gespeichert (Entwurf)`);
    return { ok: true, url: `${this.baseUrl}/profil/boards/edit/${res.boardId}` };
  }

  /** Own boards from "Meine Boards" (name + status). */
  async myBoards(): Promise<OwnBoard[]> {
    await this.driver.goto(`${this.baseUrl}/profil/boards`);
    if (!(await this.until(async () => (await this.call<MyBoards>('myBoards')).loaded, 15000))) {
      const url = await this.driver.currentUrl();
      throw new Error(url.includes('/profil/boards') ? '„Meine Boards“ lädt nicht' : '„Meine Boards“ nicht erreichbar (nicht angemeldet? → npx qbhost login)');
    }
    return (await this.call<MyBoards>('myBoards')).boards;
  }

  /** Deletes an own board ("Mehr Optionen" → "Löschen" → confirm). Returns false if there is none. */
  async deleteOwnBoard(title: string): Promise<boolean> {
    const count = (bs: OwnBoard[]) => bs.filter((b) => norm(b.name) === norm(title)).length;
    const before = count(await this.myBoards());
    if (!before) return false;
    await this.menuItem(title, 'Löschen');
    if (!(await this.until(async () => (await this.call<ActionResult>('confirmDialog', 'Löschen')).ok, 5000))) throw new Error('Löschen: Bestätigung erscheint nicht');
    // Wait until the list is there with one board less, then verify on a fresh page load (closing the
    // browser while the request runs would cancel it).
    await this.until(async () => {
      const m = await this.call<MyBoards>('myBoards');
      return m.loaded && count(m.boards) < before;
    }, 15000);
    for (let attempt = 0; attempt < 3; attempt++) {
      await sleep(1000 + attempt * 1500);
      if (count(await this.myBoards()) < before) {
        log.info(`Board „${title}“ auf quiz-base gelöscht`);
        return true;
      }
    }
    throw new Error('Löschen: Board ist nach dem Neuladen noch da');
  }

  private async menuItem(title: string, label: string): Promise<void> {
    const opened = await this.act('openBoardMenu', title);
    if (!opened.ok) throw new Error(opened.error);
    if (!(await this.until(async () => (await this.act('clickMenuItem', label)).ok, 5000))) throw new Error(`Menüpunkt „${label}“ fehlt`);
  }

  private async until(check: () => Promise<boolean>, timeoutMs: number, pollMs = 300): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await check().catch(() => false)) return true;
      await sleep(pollMs);
    }
    return false;
  }
}

export interface OwnBoard {
  name: string;
  /** Entwurf / In Prüfung / Veröffentlicht. */
  status: string | null;
}

interface MyBoards {
  loaded: boolean;
  boards: OwnBoard[];
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
