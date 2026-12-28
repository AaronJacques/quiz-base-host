import type { BrowserDriver } from '../browser/driver.ts';
import { createLogger, sleep } from '../core/logger.ts';
import { BoardEditorPage } from './editor/page.ts';
import { NotLoggedInError, OwnBoardsUnavailableError } from './errors.ts';

const log = createLogger('lobby');

export type QuizFormat = 'Tafelquiz' | 'Eagle Eye' | 'Punktejagd' | 'Auktion' | 'Blind Ranking';

/** `format` parameter of /discover-boards. */
const FORMAT_SLUG: Record<QuizFormat, string> = {
  Tafelquiz: 'tafelquiz',
  'Eagle Eye': 'eagle_eye',
  Punktejagd: 'punktejagd',
  Auktion: 'auktion',
  'Blind Ranking': 'blind_ranking',
};

/**
 * Small in-page helpers for opening a lobby (since the relaunch of 26.12.2026): "Lobby erstellen" on the home page
 * opens the waiting room at once, the board is chosen there in the dialog "Spiel wählen" (format, "Alle"/"Meine",
 * search, list). The public list on /discover-boards has the same `ul[aria-label=Boards]`, with links instead of buttons.
 * `call` evaluates `<helpers>.<expr>`: only the first call in `expr` has `this` – combine checks in a method here.
 */
export const LOBBY_HELPERS = `({
  vis(e){return !!e && e.getClientRects().length>0},
  t(e){return e?(e.innerText||e.textContent||'').replace(/\\s+/g,' ').trim():''},
  norm(x){ return x.toLowerCase().replace(/\\s+/g,' ').trim() },
  dlg(){ return [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(d=>this.vis(d)).pop()||null },
  root(){ return this.dlg()||document.querySelector('main')||document.body },
  click(label, root, prefix){
    const bs=[...root.querySelectorAll('button')].filter(b=>this.vis(b));
    const b=bs.find(b=>this.t(b)===label||b.getAttribute('aria-label')===label)||(prefix?bs.find(b=>this.t(b).startsWith(label)):null);
    if(!b) return {ok:false,error:'not found: '+label};
    if(b.disabled) return {ok:false,error:'disabled: '+label};
    b.click(); return {ok:true};
  },
  clickMain(label){ const m=document.querySelector('main'); return m?this.click(label,m):{ok:false,error:'not found: '+label} },
  clickDialog(label){ const d=this.dlg(); return d?this.click(label,d):{ok:false,error:'kein Dialog'} },
  /** "Lobby erstellen" on the home page – once the page has finished loading (its click handler comes with the scripts). */
  createRoom(){ return document.readyState==='complete'?this.clickMain('Lobby erstellen'):{ok:false,error:'lädt noch'} },
  heading(){ return this.t(document.querySelector('main h1')) },
  inRoom(){ return this.heading()==='Warteraum' },
  group(label){ return [...this.root().querySelectorAll('[role=group]')].find(g=>g.getAttribute('aria-label')===label)||null },
  dialogReady(){ return !!this.dlg()&&!!this.group('Quizformat') },
  /** Presses a toggle of a group (aria-pressed); one that is pressed already stays. */
  press(group, label){
    const g=this.group(group);
    const b=g&&[...g.querySelectorAll('button')].find(b=>this.t(b)===label||this.t(b).startsWith(label+' '));
    if(!b) return {ok:false,error:'not found: '+label};
    if(b.getAttribute('aria-pressed')!=='true') b.click();
    return {ok:true};
  },
  /** One entry per board; the title is the first text-only span (rating and play count follow). */
  boards(){
    return [...this.root().querySelectorAll('ul[aria-label=Boards] > li')].map(li=>li.querySelector('button,a')).filter(e=>this.vis(e)).map(e=>{
      const s=[...e.querySelectorAll('span')].find(s=>!s.children.length&&this.t(s));
      return {el:e,title:this.t(s||e)};
    });
  },
  boardTitles(){ return this.boards().map(b=>b.title) },
  noBoards(){ return /Kein Board gefunden|noch kein Board|keine (eigenen )?Boards/i.test(this.t(this.root())) },
  /** The result list as one string; null while it loads (aria-busy, or neither a list nor "Kein Board gefunden"). */
  listSig(){
    const ul=this.root().querySelector('ul[aria-label=Boards]');
    if(ul?ul.getAttribute('aria-busy')==='true':!this.noBoards()) return null;
    return this.boardTitles().join('|');
  },
  search(q){
    const i=this.root().querySelector('input[aria-label="Boards suchen"]');
    if(!i) return {ok:false,error:'Suchfeld fehlt'};
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,q);
    i.dispatchEvent(new Event('input',{bubbles:true}));
    return {ok:true};
  },
  findBoard(title){
    const all=this.boards();
    const want=this.norm(title);
    const b=all.find(b=>this.norm(b.title)===want);
    if(b) return {b:b};
    const partial=all.filter(b=>this.norm(b.title).includes(want));
    if(partial.length===1) return {b:partial[0]};
    return {error:(partial.length?'mehrdeutig: ':'nicht gefunden: ')+title, candidates:partial.map(b=>b.title)};
  },
  pickBoard(title){
    const f=this.findBoard(title);
    if(!f.b) return {ok:false,error:f.error,candidates:f.candidates};
    if(f.b.el.getAttribute('aria-pressed')!=='true') f.b.el.click();
    return {ok:true, title:f.b.title};
  },
  boardSelected(title){ const f=this.findBoard(title); return f.b?f.b.el.getAttribute('aria-pressed')==='true':null },
  hasBoard(title){ return !!this.findBoard(title).b },
  /** "Meine" is chosen and shows boards – logged out it says "Eigene Boards gibt es mit Account". */
  ownReady(){
    if(!this.press('Welche Boards','Meine').ok) return false;
    const g=this.group('Welche Boards');
    const on=[...g.querySelectorAll('button[aria-pressed=true]')].some(b=>this.t(b)==='Meine');
    return on&&!/gibt es mit Account/i.test(this.t(this.root()))&&this.listSig()!==null;
  },
  /** The dialog is closed and the waiting room shows a chosen board ("Spiel ändern"). */
  chosen(){ return !this.dlg()&&this.inRoom()&&[...document.querySelectorAll('main button')].some(b=>this.t(b)==='Spiel ändern') },
})`;

/** How long "Meine" may take to show the own boards (the page first renews an expired session). */
const OWN_WAIT_MS = 12_000;
/** From "Lobby erstellen" to the waiting room. */
const ROOM_WAIT_MS = 25_000;

async function call<T>(driver: BrowserDriver, expr: string): Promise<T> {
  return driver.evaluate<T>(`${LOBBY_HELPERS}.${expr}`);
}

async function until(driver: BrowserDriver, expr: string, timeoutMs = 10000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await call<boolean>(driver, expr).catch(() => false)) return true;
    await sleep(300);
  }
  return false;
}

/**
 * Creates a lobby for a public community board. Returns once the waiting room
 * is shown with the board chosen. If that fails, the room opened for it is closed again.
 */
export async function createLobbyWithPublicBoard(
  driver: BrowserDriver,
  baseUrl: string,
  format: QuizFormat,
  boardTitle: string,
): Promise<void> {
  log.info(`Erstelle Lobby: ${format} / "${boardTitle}"`);
  await inNewRoom(driver, baseUrl, format, async () => {
    if (!(await until(driver, `boardTitles().length>3`, 15000))) throw new Error('Board-Liste lädt nicht');
    await searchBoards(driver, boardTitle);
    await pickAndConfirm(driver, boardTitle);
  });
}

/**
 * Creates a Tafelquiz lobby with one of the account's own boards (needs the quiz-base login in
 * the browser profile): waiting room → "Spiel wählen" → "Meine" → board.
 *
 * `relogin`: the session is gone for sure – log in on this page (account.autoLogin) and start once more.
 * Returns true/false like AccountKeeper.relogin, null = not tried.
 */
export async function createLobbyWithOwnBoard(
  driver: BrowserDriver,
  baseUrl: string,
  boardTitle: string,
  opts: { relogin?: (page: BoardEditorPage) => Promise<boolean | null> } = {},
): Promise<void> {
  log.info(`Erstelle Lobby: Tafelquiz / eigenes Board "${boardTitle}"`);
  /** false = "Meine" shows no own boards (the room is closed again). */
  const attempt = async (): Promise<boolean> => {
    const missing = new Error('„Meine“ ohne eigene Boards');
    try {
      await inNewRoom(driver, baseUrl, 'Tafelquiz', async () => {
        // The own boards appear only once the page knows the account – after renewing an expired session, which on
        // the small server took up to ~10 s. Missing ones alone are no proof (slow page, changed dialog, a failing
        // evaluate) – the user menu decides, with the same robust check as everywhere else.
        if (!(await until(driver, 'ownReady()', OWN_WAIT_MS))) throw missing;
        await sleep(400);
        if (!(await call<boolean>(driver, `hasBoard(${JSON.stringify(boardTitle)})`))) await searchBoards(driver, boardTitle);
        await pickAndConfirm(driver, boardTitle);
      });
      return true;
    } catch (e) {
      if (e === missing) return false;
      throw e;
    }
  };
  if (await attempt()) return;

  // The waiting room has no user menu – look on the home page.
  await driver.goto(`${baseUrl}/`);
  const page = new BoardEditorPage(driver, baseUrl);
  let loggedIn = await page.loginState().catch(() => null);
  if (loggedIn === false && opts.relogin) {
    const again = await opts.relogin(page).catch(() => false);
    if (again === true) loggedIn = true;
  }
  // Renewed meanwhile or logged in again: once more from the start.
  if (loggedIn === true && (await attempt())) return;
  if (loggedIn === false) throw new NotLoggedInError('Eigene Boards fehlen – nicht bei quiz-base angemeldet.');
  throw new OwnBoardsUnavailableError(
    loggedIn
      ? 'Eigene Boards („Meine“) fehlen, obwohl der Bot bei quiz-base angemeldet ist – hat sich die Seite geändert? Gleich noch einmal versuchen.'
      : 'Eigene Boards („Meine“) fehlen, und die Anmeldung ist gerade nicht sicher erkennbar. Gleich noch einmal versuchen.',
    loggedIn,
  );
}

/** Opens a waiting room with the board dialog and runs `choose` in it; closes the room again if anything fails. */
async function inNewRoom(driver: BrowserDriver, baseUrl: string, format: QuizFormat, choose: () => Promise<void>): Promise<void> {
  await driver.goto(`${baseUrl}/`);
  if (!(await until(driver, 'createRoom().ok', 15000))) throw new Error('„Lobby erstellen“ fehlt auf der Startseite');
  // One click only: a second one could open a second room.
  if (!(await until(driver, 'inRoom()', ROOM_WAIT_MS))) throw new Error('Warteraum erscheint nicht');
  try {
    // The dialog opens by itself; otherwise "Spiel wählen" in the room opens it.
    if (!(await until(driver, 'dialogReady()', 4000))) {
      await expectOk(call(driver, `clickMain('Spiel wählen')`), 'Spiel wählen');
      if (!(await until(driver, 'dialogReady()', 5000))) throw new Error('Dialog „Spiel wählen“ erscheint nicht');
    }
    await expectOk(call(driver, `press('Quizformat', ${JSON.stringify(format)})`), 'Format wählen');
    await choose();
  } catch (e) {
    await leaveRoom(driver).catch((err: Error) => log.warn(`Lobby nicht geschlossen: ${err.message}`));
    throw e;
  }
}

/** Closes the room again: dialog → "Lobby schließen" → confirm. */
async function leaveRoom(driver: BrowserDriver): Promise<void> {
  if (await call<boolean>(driver, 'dialogReady()')) {
    await call(driver, `clickDialog('Schließen')`);
    await sleep(500);
  }
  await expectOk(call(driver, `clickMain('Lobby schließen')`), 'Lobby schließen');
  await expectOk(call(driver, `clickDialog('Lobby schließen')`), 'Lobby schließen');
  await sleep(1000); // quiz-base sends the close now
}

/** Selects a board in the dialog, then "Spiel wählen" → the waiting room shows it. */
async function pickAndConfirm(driver: BrowserDriver, boardTitle: string): Promise<void> {
  const picked = await call<{ ok: boolean; title?: string; error?: string }>(driver, `pickBoard(${JSON.stringify(boardTitle)})`);
  if (!picked.ok) throw new Error(`Board ${picked.error}`);
  log.info(`Board gewählt: ${picked.title}`);
  if (!(await until(driver, `boardSelected(${JSON.stringify(boardTitle)})`, 5000))) {
    throw new Error(`Board „${picked.title}“ lässt sich nicht auswählen – hat sich die Board-Liste von quiz-base geändert?`);
  }
  // The button is disabled until the board's preview has loaded.
  if (!(await until(driver, `clickDialog('Spiel wählen').ok`, 8000))) throw new Error('Spiel wählen: Knopf nicht klickbar');
  if (!(await until(driver, 'chosen()', 10000))) throw new Error('Warteraum zeigt das gewählte Board nicht');
}

/**
 * Public boards of a format, from "Boards entdecken" (opens no lobby). Without a query: quiz-base's default selection
 * (the most played ones). With a query: quiz-base's own search, which also finds boards that are not in it.
 */
export async function listPublicBoards(driver: BrowserDriver, baseUrl: string, format: QuizFormat, query?: string): Promise<string[]> {
  const q = query?.trim();
  await driver.goto(`${baseUrl}/discover-boards?${q ? `q=${encodeURIComponent(q)}&` : ''}format=${FORMAT_SLUG[format]}`);
  const end = Date.now() + 15000;
  let last: string | null = null;
  // Settled = loaded and unchanged over two consecutive polls.
  for (let stable = 0; stable < 2; ) {
    if (Date.now() > end) throw new Error('Board-Liste lädt nicht');
    await sleep(400);
    const now = await call<string | null>(driver, 'listSig()').catch(() => null);
    stable = now !== null && now === last ? stable + 1 : 0;
    last = now;
  }
  return call<string[]>(driver, 'boardTitles()');
}

/**
 * Types into quiz-base's board search and waits until the (debounced, server-side) result list settles.
 * While loading, the list is `aria-busy` and still shows the old boards – that is never a result.
 */
async function searchBoards(driver: BrowserDriver, query: string): Promise<void> {
  const sig = () => call<string | null>(driver, 'listSig()').catch(() => null);
  const before = await sig();
  await expectOk(call(driver, `search(${JSON.stringify(query)})`), 'Board-Suche');
  const end = Date.now() + 4000;
  let last = await sig();
  while (last === before && Date.now() < end) {
    await sleep(300);
    last = await sig();
  }
  // Settled = loaded and unchanged over two consecutive polls.
  const settleEnd = Date.now() + 15000;
  for (let stable = 0; stable < 2 && Date.now() < settleEnd; ) {
    await sleep(400);
    const now = await sig();
    stable = now !== null && now === last ? stable + 1 : 0;
    last = now;
  }
}

async function expectOk(p: Promise<unknown>, what: string): Promise<void> {
  const r = (await p) as { ok: boolean; error?: string };
  if (!r?.ok) throw new Error(`${what}: ${r?.error ?? 'fehlgeschlagen'}`);
  await sleep(400);
}
