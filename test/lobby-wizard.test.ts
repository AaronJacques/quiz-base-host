// The way to a lobby (src/site/lobby.ts) against a stand-in of quiz-base since the relaunch of 26.12.2026
// (test/fixtures/lobby-wizard.html): the home page opens the waiting room at once, the board is chosen there in a
// dialog; /create-lobby is gone ("Format wählen: not found: Tafelquiz", live 28.12.2026).
// Needs Playwright's Chromium; without it the suite is skipped.
import { existsSync, readFileSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../src/browser/driver.ts';
import { setLogLevel } from '../src/core/logger.ts';
import { createLobbyWithOwnBoard, createLobbyWithPublicBoard, listPublicBoards } from '../src/site/lobby.ts';

setLogLevel('error');

const WIZARD = readFileSync(new URL('./fixtures/lobby-wizard.html', import.meta.url), 'utf8');
const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

/** BrowserDriver over a Playwright page; every goto loads the stand-in at that path. */
class FixtureDriver implements BrowserDriver {
  readonly name = 'fixture';
  constructor(
    private page: Page,
    private opts: { loggedIn?: boolean; noAutoDialog?: boolean } = {},
  ) {}
  async open(): Promise<void> {}
  async goto(url: string): Promise<void> {
    const u = new URL(url);
    const set = `window.PATH=${JSON.stringify(u.pathname + u.search)};window.LOGGED_IN=${this.opts.loggedIn ?? true};window.NO_AUTO_DIALOG=${!!this.opts.noAutoDialog};`;
    await this.page.goto('about:blank'); // fresh globals: setContent alone keeps the script's `const`s
    await this.page.setContent(WIZARD.replace('<script>', `<script>${set}</script><script>`));
  }
  async currentUrl(): Promise<string> {
    return 'https://www.quiz-base.de/lobby';
  }
  async evaluate<T>(expr: string): Promise<T> {
    return (await this.page.evaluate(expr)) as T;
  }
  async screenshot(f: string): Promise<string> {
    return f;
  }
  async close(): Promise<void> {}
}

describe.skipIf(!hasChromium)('lobby wizard on quiz-base DOM (stand-in)', () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
  }, 30000);
  afterAll(async () => {
    await browser?.close();
  });

  const waitingRoom = () => page.evaluate(() => [document.querySelector('main h1')?.textContent, document.querySelector('main h2')?.textContent]);
  const rooms = () => page.evaluate(() => [(window as any).rooms, (window as any).roomsClosed]);

  it('own board: "Meine" → board → waiting room, exactly one room opened', async () => {
    await createLobbyWithOwnBoard(new FixtureDriver(page), 'https://x', 'Popkultur & Rauchzeichen');
    expect(await waitingRoom()).toEqual(['Warteraum', 'Popkultur & Rauchzeichen']);
    expect(await rooms()).toEqual([1, 0]);
  }, 30000);

  it('public board: waits for the search result (aria-busy) instead of taking the old list', async () => {
    const t0 = Date.now();
    await createLobbyWithPublicBoard(new FixtureDriver(page), 'https://x', 'Tafelquiz', 'Star Wars Quiz');
    expect(await waitingRoom()).toEqual(['Warteraum', 'Star Wars Quiz']);
    // Settles as soon as the results are there – not at a time limit (a throwing check once waited 15 s).
    expect(Date.now() - t0).toBeLessThan(11000);
  }, 30000);

  it('opens the dialog itself if quiz-base does not', async () => {
    await createLobbyWithPublicBoard(new FixtureDriver(page, { noAutoDialog: true }), 'https://x', 'Tafelquiz', 'Kreuz und Quer');
    expect(await waitingRoom()).toEqual(['Warteraum', 'Kreuz und Quer']);
  }, 30000);

  it('board search lists the results, not the loading state – and opens no lobby', async () => {
    const t0 = Date.now();
    expect(await listPublicBoards(new FixtureDriver(page), 'https://x', 'Tafelquiz', 'star wars')).toEqual(['Star Wars Quiz']);
    expect(await listPublicBoards(new FixtureDriver(page), 'https://x', 'Tafelquiz', 'gibt es nicht')).toEqual([]);
    expect(await listPublicBoards(new FixtureDriver(page), 'https://x', 'Tafelquiz')).toHaveLength(6);
    expect(Date.now() - t0).toBeLessThan(12000);
    expect(await rooms()).toEqual([0, 0]);
  }, 30000);

  it('a board that does not exist fails with "nicht gefunden" and closes the room again', async () => {
    const err = await createLobbyWithPublicBoard(new FixtureDriver(page), 'https://x', 'Tafelquiz', 'Gibt es nicht').catch((e: Error) => e);
    expect((err as Error).message).toMatch(/nicht gefunden: Gibt es nicht/);
    expect(await rooms()).toEqual([1, 1]);
  }, 30000);
});
