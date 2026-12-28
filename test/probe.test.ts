// The in-page probe against saved quiz-base DOM (test/fixtures). Needs Playwright's Chromium
// (`npx playwright install chromium`); without it the suite is skipped.
import { existsSync, readFileSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jsonWrap, parseJsonResult, type BrowserDriver } from '../src/browser/driver.ts';
import { setLogLevel } from '../src/core/logger.ts';
import { TafelquizPage } from '../src/site/tafelquiz/page.ts';

setLogLevel('error');

const PROBE = readFileSync(new URL('../src/site/tafelquiz/probe.browser.js', import.meta.url), 'utf8').trim().replace(/;\s*$/, '');
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

describe.skipIf(!hasChromium)('probe.browser.js on quiz-base DOM', () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
  }, 30000);
  afterAll(async () => {
    await browser?.close();
  });

  async function question(file: string) {
    await page.setContent(`<html><body><main>${fixture(file)}</main></body></html>`);
    return page.evaluate(`(${PROBE}).question()`) as Promise<{ text: string; note: string | null; options: { letter: string; label: string; correct: boolean }[] }>;
  }

  it('reads multiple-choice options without the hidden "richtig" (it leaked the solution into the chat)', async () => {
    const q = await question('mc-section.html');
    expect(q.text).toBe('Was ist das Gegenteil von "groß"?');
    expect(q.options).toEqual([
      { letter: 'A', label: 'leicht', correct: false },
      { letter: 'B', label: 'schwer', correct: false },
      { letter: 'C', label: 'riesig', correct: false },
      { letter: 'D', label: 'klein', correct: true },
    ]);
    expect(JSON.stringify(q.options.map((o) => o.label))).not.toMatch(/richtig/i);
  });

  it('keeps Unicode formulas of quiz-base as they are', async () => {
    const mc = await question('mc-formula-section.html');
    expect(mc.text).toBe('Für welche Zahl x gilt ln(eˣ) = 5?');
    expect(mc.options.map((o) => `${o.letter}) ${o.label}${o.correct ? ' ✓' : ''}`)).toEqual(['A) x = 1', 'B) x = 5 ✓', 'C) x = 0', 'D) x = x']);
    const note = await question('note-formula-section.html');
    expect(note.text).toBe('Wie lautet die Lösungsformel für eine quadratische Gleichung ax² + bx + c = 0?');
    expect(note.note).toBe('x = (−b ± √(b² − 4ac)) / 2a');
    expect(note.options).toEqual([]);
  });

  it('reads <sup>/<sub>, KaTeX and MathJax once and readably', async () => {
    const q = await question('math-markup-section.html');
    expect(q.text).toBe('Was ergibt x² + 1/2 + √(b − 4) für H₂O und 10⁻³ und e^(i·π) und a³?');
    expect(q.note).toBe('CO₂');
  });

  // Live 4.12.2026: quiz-base rebuilt the waiting room (no "<Name> kicken" buttons any more) – the host saw nobody,
  // so no game ever started ("Noch nicht in der Lobby – gerade drin: niemand").
  it('reads the players of the waiting room (12/2026 markup) with their ready state', async () => {
    await page.setContent(`<html><body><main><h1>Lobby Warteraum</h1>${fixture('lobby-waiting-room.html')}</main></body></html>`);
    const s = (await page.evaluate(`(${PROBE}).readState()`)) as { phase: string; players: { name: string; ready: boolean }[]; ready: unknown };
    expect(s.phase).toBe('lobby');
    expect(s.players.map((p) => [p.name, p.ready])).toEqual([
      ['Ben', false],
      ['Anna', true],
    ]);
    expect(s.ready).toEqual({ ready: 1, total: 2 });
  });

  // Live 12.11.2026: "!quiz ende" with an open question – the bot closed the browser right after "Ja, beenden",
  // before quiz-base had sent the end: the players kept seeing the question with a running timer.
  it('endGame() returns only once quiz-base shows the results (the browser is closed right after)', async () => {
    await page.setContent(`<html><body><main>
      <header><button aria-label="Spiel beenden" onclick="document.getElementById('d').hidden = false">x</button></header>
      <section aria-label="Aktive Frage"><span>100 Punkte</span><p>Wie viel ist 3+4?</p></section>
      <div id="d" role="dialog" hidden><p>Spiel wirklich beenden?</p><button>Abbrechen</button>
        <button onclick="setTimeout(() => { document.querySelector('main').innerHTML = '<div role=dialog><h1>SPIEL VORBEI!</h1><div title=Aaron>Aaron</div><div>-50</div></div>'; }, 400)">Ja, beenden</button></div>
    </main></body></html>`);
    const driver: BrowserDriver = {
      name: 'fixture',
      open: async () => {},
      goto: async () => {},
      currentUrl: async () => page.url(),
      evaluate: async <T>(expr: string) => parseJsonResult<T>(await page.evaluate(jsonWrap(expr))),
      screenshot: async (f: string) => f,
      close: async () => {},
    };
    const host = new TafelquizPage(driver);
    expect((await host.state()).phase).toBe('question');
    expect(await host.endGame()).toEqual({ ok: true });
    const s = await host.state();
    expect(s.phase).toBe('results');
    expect(s.players).toEqual([{ name: 'Aaron', score: -50, isTurn: false, hasBuzzed: false }]);
  }, 15000);

  // Relaunch of quiz-base on 26.12.2026: every game view has new markup (live 28.12.2026).
  describe('relaunch 26.12.2026', () => {
    const driver: BrowserDriver = {
      name: 'fixture',
      open: async () => {},
      goto: async () => {},
      currentUrl: async () => page.url(),
      evaluate: async <T>(expr: string) => parseJsonResult<T>(await page.evaluate(jsonWrap(expr))),
      screenshot: async (f: string) => f,
      close: async () => {},
    };
    const PLAYERS = '<ul aria-label="Spieler"><li><button><span>Antwortet</span><span data-decor="avatar">A</span><span><span title="Anna">Anna</span></span><span data-testid="animated-score">\u2212 50</span></button></li><li><button><span>Buzzer</span><span data-decor="avatar">B</span><span><span title="Ben">Ben</span></span><span data-testid="animated-score">0</span></button></li></ul>';
    async function load(file: string, extra = '') {
      const html = fixture(file);
      await page.setContent(`<html><head><style>.sr-only{position:absolute;width:1px;height:1px;overflow:hidden}</style></head><body>${html.includes('<main>') ? html : `<main>${html}${extra}</main>`}</body></html>`);
      return new TafelquizPage(driver);
    }
    /** Records clicks as "label" and lets a test change the page on them. */
    const clicks = () => page.evaluate(() => (window as any).clicks as string[]);
    const record = () =>
      page.evaluate(() => {
        (window as any).clicks = [];
        document.addEventListener('click', (e) => {
          const b = (e.target as HTMLElement).closest('button')!;
          (window as any).clicks.push(b.getAttribute('aria-label') ?? b.textContent!.trim());
        });
      });

    it('waiting room: players without the host, ready state, code', async () => {
      const s = await (await load('relaunch-waiting-room.html')).state();
      expect(s).toMatchObject({ phase: 'lobby', lobbyCode: 'ABC234', ready: { ready: 1, total: 2 }, canStart: false });
      expect(s.players.map((p) => [p.name, p.ready])).toEqual([['Anna', true], ['Ben', false]]);
    });

    it('board: played cards keep their place, turn, scores', async () => {
      const host = await load('relaunch-board.html');
      const s = await host.state();
      expect(s.phase).toBe('board');
      expect(s.grid.map((c) => [c.category, c.col, c.row, c.points, c.answered])).toEqual([
        ['1. Klasse', 0, 0, 100, false], ['1. Klasse', 0, 1, 100, false],
        ['2. Klasse', 1, 0, 200, true], ['2. Klasse', 1, 1, 200, false],
        ['3. Klasse', 2, 0, 300, false], ['3. Klasse', 2, 1, 300, false],
      ]);
      expect(s.players).toEqual([
        { name: 'Anna', score: -50, isTurn: false, hasBuzzed: false },
        { name: 'Ben', score: 100, isTurn: true, hasBuzzed: false },
      ]);
      // A column whose cards are all played must not disappear – the columns behind it would move up.
      await page.evaluate(() => document.querySelectorAll('[aria-label="1. Klasse"] button').forEach((b) => ((b as HTMLElement).title = 'Frage wieder öffnen', b.insertAdjacentHTML('beforeend', '<span>, richtig beantwortet von Ben</span>'))));
      expect((await host.state()).grid.find((c) => !c.answered)).toMatchObject({ category: '2. Klasse', col: 1, row: 1 });
      await page.evaluate(() => document.querySelector('header')!.insertAdjacentHTML('beforeend', '<div role="group" aria-label="Board"><button aria-pressed="false">Board 1</button><button aria-pressed="true">Board 2</button></div>'));
      expect((await host.state()).boards).toEqual({ count: 2, active: 2 });
    });

    it('multiple choice: the correct option comes from the letter in "Lösung", labels stay clean', async () => {
      const host = await load('relaunch-question-mc.html', PLAYERS);
      const s = await host.state();
      expect(s.phase).toBe('question');
      expect(s.question).toMatchObject({ points: 200, text: 'Wie lautet die Mehrzahl von "Haus"?', note: 'Häuser', buzzer: { status: 'locked', buzzedBy: null }, pointTarget: 'Anna' });
      expect(s.question!.options).toEqual([
        { letter: 'A', label: 'Hauses', correct: false },
        { letter: 'B', label: 'Häuser', correct: true },
        { letter: 'C', label: 'Hansen', correct: false },
        { letter: 'D', label: 'Hausanten', correct: false },
      ]);
      expect(s.players).toEqual([
        { name: 'Anna', score: -50, isTurn: true, hasBuzzed: false },
        { name: 'Ben', score: 0, isTurn: false, hasBuzzed: true },
      ]);
    });

    it('buzzer states from the status line', async () => {
      const host = await load('relaunch-question-mc.html');
      const at = async (text: string) => {
        await page.evaluate((t) => (document.querySelector('[role=status] p')!.textContent = t), text);
        const b = (await host.state()).question!.buzzer;
        return b.buzzedBy ? `${b.status} ${b.buzzedBy}` : b.status;
      };
      expect(await at('Buzzer ist offen')).toBe('open');
      expect(await at('Ben hat gebuzzert')).toBe('buzzed Ben');
      for (const t of ['Anna antwortet', 'Anna liegt falsch', 'Buzzer ist zu', 'Ben bekommt 50 Punkte']) expect(await at(t)).toBe('locked');
    });

    // "Richtig +100" / "Falsch −50" now give points by themselves – the bot has given them already.
    it('animate() never gives points: "Falsch" only with the penalty off, "Richtig" not at all', async () => {
      const host = await load('relaunch-question-mc.html');
      await record();
      await page.evaluate(() => document.querySelector('[aria-label="Strafe"] button')!.addEventListener('click', (e) => {
        (e.target as HTMLElement).setAttribute('aria-pressed', 'true');
        document.querySelector('[aria-keyshortcuts=F]')!.textContent = 'Falsch';
      }));
      expect(await host.animate('Richtig')).toEqual({ ok: true });
      expect(await clicks()).toEqual([]);
      expect(await host.animate('Falsch')).toEqual({ ok: true });
      expect(await clicks()).toEqual(['Keine', 'Falsch']);
    });

    it('a penalty that does not switch off is not clicked', async () => {
      const host = await load('relaunch-question-mc.html');
      await record();
      expect((await host.animate('Falsch')).ok).toBe(false);
      expect(await clicks()).toEqual(['Keine']);
    });

    it('countdown: offered lengths at once, others start late, stopTimer() cancels them', async () => {
      const host = await load('relaunch-question-mc.html');
      await record();
      await host.startTimer(10);
      expect(await clicks()).toEqual(['10 Sekunden']);
      await host.startTimer(6); // the last 5 s
      expect(await clicks()).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 1300));
      expect(await clicks()).toEqual(['10 Sekunden', '5 Sekunden']);
      await host.startTimer(6);
      await host.stopTimer();
      await new Promise((r) => setTimeout(r, 1300));
      expect(await clicks()).toHaveLength(2);
    }, 10000);

    // Live 28.12.2026: "Ton abspielen" before the YouTube player was embedded crashed the host view.
    it('sound: starts only once the player is embedded, the placeholder title is none', async () => {
      const host = await load('relaunch-question-audio.html');
      await record();
      expect((await host.state()).question).toMatchObject({ points: 100, audio: { present: true, title: null, playing: false }, options: [] });
      const embed = (title: string) => page.evaluate((t) => {
        document.querySelector('iframe')?.remove();
        document.querySelector('section h2')!.insertAdjacentHTML('beforebegin', `<iframe title="${t}"></iframe>`);
      }, title);
      const t0 = Date.now();
      const played = host.playAudio();
      await new Promise((r) => setTimeout(r, 400));
      expect(await clicks()).toEqual([]);
      await embed('YouTube video player');
      expect((await host.state()).question!.audio.title).toBeNull();
      await embed('Ein Lied');
      expect(await played).toEqual({ ok: true });
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(await clicks()).toEqual(['Ton abspielen']);
      expect((await host.state()).question!.audio.title).toBe('Ein Lied');
    }, 10000);

    it('the error page "Hier hakt es gerade" leads back with one click', async () => {
      await page.setContent('<html><body><main><h1>Hier hakt es gerade</h1><button>Nochmal versuchen</button></main></body></html>');
      const host = new TafelquizPage(driver);
      await record();
      expect((await host.state()).phase).toBe('sound-gate');
      await host.passSoundGate();
      expect(await clicks()).toEqual(['Nochmal versuchen']);
    });

    it('results: podium and further players', async () => {
      const host = await load('relaunch-results.html');
      await page.evaluate(() => document.querySelector('ol')!.insertAdjacentHTML('afterend', '<ol aria-label="Weitere Spieler"><li><span>4</span><div aria-hidden="true"><span>7</span></div><span title="4711">4711</span><span>\u2212 200</span></li></ol>'.replace('\u2212 ', '\u2212')));
      const s = await host.state();
      expect(s.phase).toBe('results');
      expect(s.players.map((p) => [p.name, p.score])).toEqual([['Ben', 100], ['Anna', -50], ['4711', -200]]);
    });

    it('endGame() confirms the new dialog', async () => {
      await page.setContent(`<html><body><main><header><button onclick="document.getElementById('d').hidden = false"><span>Spiel beenden</span></button></header>
        <section aria-label="Frage"><h2>?</h2></section></main>
        <div id="d" role="alertdialog" hidden><h2>Spiel beenden?</h2><button>Abbrechen</button><button onclick="document.body.innerHTML = '<main><div role=dialog aria-label=Siegerehrung><h1>Siegerehrung</h1></div></main>'">Spiel beenden</button></div></body></html>`);
      expect(await new TafelquizPage(driver).endGame()).toEqual({ ok: true });
    });
  });
});
