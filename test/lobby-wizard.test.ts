// The lobby wizard (src/site/lobby.ts) against a stand-in of quiz-base's /create-lobby (test/fixtures/lobby-wizard.html):
// board cards whose title is h3 > button (12/2026: clicking the h3 selected nothing, "Board verwenden" never
// appeared) and a search that shows an empty "Boards werden geladen..." list first (read as "not found").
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

/** BrowserDriver over a Playwright page; every goto loads the stand-in wizard. */
class FixtureDriver implements BrowserDriver {
  readonly name = 'fixture';
  constructor(
    private page: Page,
    private opts: { oldCards?: boolean } = {},
  ) {}
  async open(): Promise<void> {}
  async goto(): Promise<void> {
    const html = this.opts.oldCards ? WIZARD.replace('<script>', '<script>window.OLD_CARDS = true;</script><script>') : WIZARD;
    await this.page.goto('about:blank'); // fresh globals: setContent alone keeps the script's `const`s
    await this.page.setContent(html);
  }
  async currentUrl(): Promise<string> {
    return 'https://www.quiz-base.de/create-lobby';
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

  const waitingRoom = () => page.evaluate(() => [document.querySelector('main h1')?.textContent, document.querySelector('main p')?.textContent]);

  it('own board: the title button selects the card, "Board verwenden" → waiting room', async () => {
    await createLobbyWithOwnBoard(new FixtureDriver(page), 'https://x', 'Popkultur & Rauchzeichen');
    expect(await waitingRoom()).toEqual(['Lobby Warteraum', 'Popkultur & Rauchzeichen']);
  }, 30000);

  it('public board: waits through "Boards werden geladen..." instead of reporting "nicht gefunden"', async () => {
    const t0 = Date.now();
    await createLobbyWithPublicBoard(new FixtureDriver(page), 'https://x', 'Tafelquiz', 'Allgemeinwissen Quiz v1');
    expect(await waitingRoom()).toEqual(['Lobby Warteraum', 'Allgemeinwissen Quiz v1']);
    // Settles as soon as the results are there – not at a time limit (a throwing check once waited 15 s).
    expect(Date.now() - t0).toBeLessThan(9000);
  }, 30000);

  it('board search lists the results, not the loading state', async () => {
    const t0 = Date.now();
    expect(await listPublicBoards(new FixtureDriver(page), 'https://x', 'Tafelquiz', 'star wars')).toEqual(['Star Wars Quiz']);
    expect(Date.now() - t0).toBeLessThan(7000);
  }, 30000);

  it('a board that does not exist still fails with "nicht gefunden"', async () => {
    const err = await createLobbyWithPublicBoard(new FixtureDriver(page), 'https://x', 'Tafelquiz', 'Gibt es nicht').catch((e: Error) => e);
    expect((err as Error).message).toMatch(/nicht gefunden: Gibt es nicht/);
  }, 30000);

  it('older cards (click handler on a cursor:pointer ancestor) still work', async () => {
    await createLobbyWithOwnBoard(new FixtureDriver(page, { oldCards: true }), 'https://x', 'Star Wars für Kenner');
    expect(await waitingRoom()).toEqual(['Lobby Warteraum', 'Star Wars für Kenner']);
  }, 30000);
});
