import type { BrowserDriver } from '../browser/driver.ts';
import { createLogger, sleep } from '../core/logger.ts';
import { BoardEditorPage } from './editor/page.ts';
import { NotLoggedInError, OwnBoardsUnavailableError } from './errors.ts';

const log = createLogger('lobby');

export type QuizFormat = 'Tafelquiz' | 'Eagle Eye' | 'Punktejagd' | 'Auktion' | 'Blind Ranking';

/**
 * Small in-page helpers for the create-lobby wizard (format → board → preview → lobby).
 *
 * Board cards (since 12/2026): the title is `h3 > button[aria-pressed]` whose `::after` stretches over the whole
 * card; only that button selects the card. A click on the `h3` (or the card) does not bubble *down* to it.
 * Older cards had the click handler on an ancestor with `cursor: pointer` – kept as fallback.
 * The search shows "Boards werden geladen..." with an empty list for a moment before the results.
 * `call` evaluates `<helpers>.<expr>`: only the first call in `expr` has `this` – combine checks in a method here.
 */
export const LOBBY_HELPERS = `({
  vis(e){return !!e && e.getClientRects().length>0},
  t(e){return e?(e.innerText||e.textContent||'').replace(/\\s+/g,' ').trim():''},
  clickButton(label, prefix){
    const bs=[...document.querySelectorAll('main button')].filter(b=>this.vis(b)&&!b.closest('h3'));
    const b=bs.find(b=>this.t(b)===label)||(prefix?bs.find(b=>this.t(b).startsWith(label)):null)||bs.find(b=>this.t(b).includes(label));
    if(!b) return {ok:false,error:'not found: '+label};
    if(b.disabled) return {ok:false,error:'disabled: '+label};
    b.click(); return {ok:true};
  },
  boardTitles(){ return [...document.querySelectorAll('main h3')].filter(h=>this.vis(h)).map(h=>this.t(h)) },
  norm(x){ return x.toLowerCase().replace(/\\s+/g,' ').trim() },
  findBoard(title){
    const hs=[...document.querySelectorAll('main h3')].filter(h=>this.vis(h));
    const want=this.norm(title);
    const h=hs.find(h=>this.norm(this.t(h))===want);
    if(h) return {h:h};
    const partial=hs.filter(h=>this.norm(this.t(h)).includes(want));
    if(partial.length===1) return {h:partial[0]};
    return {error:(partial.length?'mehrdeutig: ':'nicht gefunden: ')+title, candidates:partial.map(h=>this.t(h))};
  },
  pickBoard(title){
    const f=this.findBoard(title);
    if(!f.h) return {ok:false,error:f.error,candidates:f.candidates};
    const h=f.h;
    let e=h.querySelector('button');
    if(!e){ e=h; while(e && getComputedStyle(e).cursor!=='pointer') e=e.parentElement; }
    (e||h).click(); return {ok:true, title:this.t(h)};
  },
  /** true/false from the title button's aria-pressed; null for cards without one. */
  boardSelected(title){
    const f=this.findBoard(title);
    const b=f.h&&f.h.querySelector('button[aria-pressed]');
    return b?b.getAttribute('aria-pressed')==='true':null;
  },
  search(q){
    const i=document.querySelector('main input[placeholder^="Nach Boards suchen"]');
    if(!i) return {ok:false,error:'Suchfeld fehlt'};
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,q);
    i.dispatchEvent(new Event('input',{bubbles:true}));
    return {ok:true};
  },
  loading(){ return /werden geladen/.test(this.mainText()) },
  /** The result list as one string; null while "Boards werden geladen...". */
  listSig(){ return this.loading()?null:this.boardTitles().join('|') },
  /** The own-board list shows the board, or says there is none. */
  ownListed(title){
    const want=this.norm(title);
    return this.boardTitles().some(t=>this.norm(t).includes(want))||this.mainText().includes('Keine eigenen Boards gefunden');
  },
  heading(){ return this.t(document.querySelector('main h1')) },
  mainText(){ return this.t(document.querySelector('main')) },
})`;

/** How long the wizard waits for "Eigenes Board verwenden" (it shows once the page has renewed its session). */
const OWN_BUTTON_WAIT_MS = 12_000;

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
 * is shown.
 */
export async function createLobbyWithPublicBoard(
  driver: BrowserDriver,
  baseUrl: string,
  format: QuizFormat,
  boardTitle: string,
): Promise<void> {
  log.info(`Erstelle Lobby: ${format} / "${boardTitle}"`);
  await openPublicBoards(driver, baseUrl, format);
  await searchBoards(driver, boardTitle);
  await pickAndOpen(driver, boardTitle);
}

/**
 * Creates a Tafelquiz lobby with one of the account's own boards (needs the quiz-base login in
 * the browser profile): format → "Eigenes Board verwenden" → board → preview → waiting room.
 *
 * `relogin`: the session is gone for sure – log in on this page (account.autoLogin) and run the wizard once more.
 * Returns true/false like AccountKeeper.relogin, null = not tried.
 */
export async function createLobbyWithOwnBoard(
  driver: BrowserDriver,
  baseUrl: string,
  boardTitle: string,
  opts: { relogin?: (page: BoardEditorPage) => Promise<boolean | null> } = {},
): Promise<void> {
  log.info(`Erstelle Lobby: Tafelquiz / eigenes Board "${boardTitle}"`);
  await openFormat(driver, baseUrl, 'Tafelquiz');
  // The button appears only once the page knows the account – after renewing an expired session, which on the
  // small server took up to ~10 s. A missing button alone is no proof (slow page, changed wizard, a failing
  // evaluate) – the user menu decides, with the same robust check as everywhere else.
  let own = await until(driver, `clickButton('Eigenes Board verwenden').ok`, OWN_BUTTON_WAIT_MS);
  if (!own) {
    const page = new BoardEditorPage(driver, baseUrl);
    let loggedIn = await page.loginState().catch(() => null);
    if (loggedIn === false && opts.relogin) {
      const again = await opts.relogin(page).catch(() => false);
      if (again === true) loggedIn = true;
    }
    if (loggedIn === true) {
      // Renewed meanwhile or logged in again: the wizard once more from the start.
      await openFormat(driver, baseUrl, 'Tafelquiz');
      own = await until(driver, `clickButton('Eigenes Board verwenden').ok`, OWN_BUTTON_WAIT_MS);
    }
    if (!own) {
      if (loggedIn === false) throw new NotLoggedInError('„Eigenes Board verwenden“ fehlt – nicht bei quiz-base angemeldet.');
      throw new OwnBoardsUnavailableError(
        loggedIn
          ? '„Eigenes Board verwenden“ fehlt, obwohl der Bot bei quiz-base angemeldet ist – hat sich die Seite geändert? Gleich noch einmal versuchen.'
          : '„Eigenes Board verwenden“ fehlt, und die Anmeldung ist gerade nicht sicher erkennbar. Gleich noch einmal versuchen.',
        loggedIn,
      );
    }
  }
  await sleep(400);
  const listed = await until(driver, `ownListed(${JSON.stringify(boardTitle)})`, 15000);
  if (!listed) throw new Error('Liste der eigenen Boards lädt nicht');
  await pickAndOpen(driver, boardTitle);
}

/** Selects a board in the list, then "Board verwenden →" → preview → "Lobby erstellen" → waiting room. */
async function pickAndOpen(driver: BrowserDriver, boardTitle: string): Promise<void> {
  const picked = await call<{ ok: boolean; title?: string; error?: string }>(driver, `pickBoard(${JSON.stringify(boardTitle)})`);
  if (!picked.ok) throw new Error(`Board ${picked.error}`);
  log.info(`Board gewählt: ${picked.title}`);
  // "Board verwenden →" appears only once a card is selected.
  if (!(await until(driver, `clickButton('Board verwenden', true).ok`, 5000))) {
    const selected = await call<boolean | null>(driver, `boardSelected(${JSON.stringify(boardTitle)})`).catch(() => null);
    throw new Error(
      selected === false
        ? `Board „${picked.title}“ lässt sich nicht auswählen – hat sich die Board-Liste von quiz-base geändert?`
        : 'Board verwenden: Knopf erscheint nicht',
    );
  }
  await sleep(400);
  await until(driver, `heading()==='Board Vorschau'`);
  await expectOk(call(driver, `clickButton('Lobby erstellen')`), 'Lobby erstellen');
  if (!(await until(driver, `heading()==='Lobby Warteraum'`, 15000))) throw new Error('Warteraum erscheint nicht');
}

/**
 * Public boards of a format. Without a query: quiz-base's default selection
 * (~40 boards). With a query: quiz-base's own search, which also finds boards
 * that are not in the default selection.
 */
export async function listPublicBoards(driver: BrowserDriver, baseUrl: string, format: QuizFormat, query?: string): Promise<string[]> {
  await openPublicBoards(driver, baseUrl, format);
  if (query?.trim()) await searchBoards(driver, query.trim());
  return call<string[]>(driver, 'boardTitles()');
}

async function openFormat(driver: BrowserDriver, baseUrl: string, format: QuizFormat): Promise<void> {
  await driver.goto(`${baseUrl}/create-lobby`);
  await until(driver, `boardTitles().includes(${JSON.stringify(format)})`);
  await expectOk(call(driver, `clickButton(${JSON.stringify(format)}, true)`), 'Format wählen');
  await until(driver, `heading()===${JSON.stringify(format)}`);
}

async function openPublicBoards(driver: BrowserDriver, baseUrl: string, format: QuizFormat): Promise<void> {
  await openFormat(driver, baseUrl, format);
  await expectOk(call(driver, `clickButton('Öffentliches Board verwenden')`), 'Öffentliches Board');
  if (!(await until(driver, `boardTitles().length>3`, 15000))) throw new Error('Board-Liste lädt nicht');
}

/**
 * Types into quiz-base's board search and waits until the (debounced, server-side) result list settles.
 * While loading, quiz-base shows an empty list ("Boards werden geladen...") – that is never a result.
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
