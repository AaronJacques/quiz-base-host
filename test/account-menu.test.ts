// BoardEditorPage.loginState() and login() against a stand-in of quiz-base's user menu (test/fixtures/account-menu.html),
// served from a fake https origin so that localStorage and reloads work. Needs Playwright's Chromium; skipped without.
import { existsSync, readFileSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { jsonWrap, parseJsonResult, type BrowserDriver } from '../src/browser/driver.ts';
import { setLogLevel } from '../src/core/logger.ts';
import { BoardEditorPage } from '../src/site/editor/page.ts';

setLogLevel('error');

const MENU = readFileSync(new URL('./fixtures/account-menu.html', import.meta.url), 'utf8');
const URL_ = 'https://qb.test/configure-lobby?format=tafelquiz';
const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

// Old header (one button "Benutzermenu") and the one since the relaunch of 26.12.2026 ("Anmelden" opens a login dialog,
// logged in there is "Benutzermenü" instead).
describe.skipIf(!hasChromium).each([['old', ''], ['relaunch', '1']])('BoardEditorPage on a stand-in user menu (%s)', (_name, relaunch) => {
  let browser: Browser;
  let page: Page;
  let driver: BrowserDriver;
  let quiesced = 0;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  }, 30000);
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    page = await (await browser.newContext()).newPage();
    await page.route('https://qb.test/**', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: MENU }));
    quiesced = 0;
    driver = {
      name: 'fixture',
      open: async () => {},
      goto: async (url) => void (await page.goto(url)),
      currentUrl: async () => page.url(),
      evaluate: async <T>(expr: string) => parseJsonResult<T>(await page.evaluate(jsonWrap(expr))),
      quiesce: async () => void quiesced++,
      screenshot: async (f) => f,
      close: async () => {},
    };
  });

  async function load(storage: Record<string, string>) {
    await page.goto(URL_);
    await page.evaluate((s) => {
      localStorage.clear();
      localStorage.relaunch = s.relaunch;
      for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v);
    }, { relaunch, ...storage } as Record<string, string>);
    await page.goto(URL_);
  }
  const loads = () => page.evaluate(() => Number(localStorage.loads));

  // 1.12./3.12.2026: the menu showed the login form until the page had renewed its expired session (~10 s on the
  // small server) – the keep-alive and a board creation called that "logged out".
  it('a slow renewal is no loss: "logged out" is confirmed after a wait and a reload', async () => {
    await load({ auth: 'out', slow: '1' });
    const before = await loads();
    expect(await new BoardEditorPage(driver, 'https://qb.test').loginState()).toBe(true);
    expect(await loads()).toBe(before + 1); // reloaded once
    expect(quiesced).toBe(1); // after waiting for a running token request
  }, 60000);

  it('really logged out stays false (after the confirmation)', async () => {
    await load({ auth: 'out' });
    expect(await new BoardEditorPage(driver, 'https://qb.test').loginState()).toBe(false);
  }, 60000);

  it('confirm: false answers at once, without a reload', async () => {
    await load({ auth: 'out', slow: '1' });
    const before = await loads();
    const t0 = Date.now();
    expect(await new BoardEditorPage(driver, 'https://qb.test').loginState({ confirm: false })).toBe(false);
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(await loads()).toBe(before);
  }, 30000);

  it('login(): the form logs in, and it holds after a reload', async () => {
    await load({ auth: 'out' });
    const p = new BoardEditorPage(driver, 'https://qb.test');
    expect(await p.login({ email: 'bot@example.org', password: 'richtig' })).toEqual({ ok: true });
    await page.reload();
    expect(await p.loginState({ confirm: false })).toBe(true);
  }, 60000);

  it('login(): a refused password is reported as rejected', async () => {
    await load({ auth: 'out' });
    const r = await new BoardEditorPage(driver, 'https://qb.test').login({ email: 'bot@example.org', password: 'falsch' });
    expect(r).toMatchObject({ ok: false, rejected: true });
  }, 60000);

  it('login() while already logged in does nothing', async () => {
    await load({ auth: 'in' });
    expect(await new BoardEditorPage(driver, 'https://qb.test').login({ email: 'x@y.z', password: 'egal' })).toEqual({ ok: true });
  }, 30000);

  // `qbhost login` opens the form for the user and then watches it disappear.
  it('openUserMenu() shows the login form', async () => {
    await load({ auth: 'out' });
    const p = new BoardEditorPage(driver, 'https://qb.test');
    expect(await p.accountSnapshot()).toMatchObject({ menuOpen: false });
    await p.openUserMenu();
    expect(await p.accountSnapshot()).toMatchObject({ menuOpen: true, loggedIn: false });
    expect(await page.locator('input[type=password]').isVisible()).toBe(true);
  }, 30000);
});
