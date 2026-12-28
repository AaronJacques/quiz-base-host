// src/site/editor/probe.browser.js against real markup of quiz-base's board editor and "Meine Boards" (captured live,
// without classes and icons). Needs Playwright's Chromium; skipped without.
import { existsSync, readFileSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EditorState } from '../src/site/editor/page.ts';

const PROBE = readFileSync(new URL('../src/site/editor/probe.browser.js', import.meta.url), 'utf8').trim().replace(/;\s*$/, '');
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), 'utf8');
const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

describe.skipIf(!hasChromium)('editor probe on quiz-base DOM (relaunch of 26.12.2026)', () => {
  let browser: Browser;
  let page: Page;
  const probe = <T>(expr: string) => page.evaluate(`(${PROBE}).${expr}`) as Promise<T>;
  const load = async (name: string) => {
    await page.setContent(fixture(name));
    return probe<EditorState>('state()');
  };
  /** Label or text of the button a probe action clicks. */
  const clicked = async (expr: string) => {
    await page.evaluate(`window.hit = null; document.onclick = (e) => { const b = e.target.closest('button'); window.hit = b && (b.getAttribute('aria-label') || b.textContent); }`);
    const res = await probe<{ ok: boolean; error?: string }>(expr);
    return res.ok ? page.evaluate(`window.hit`) : res.error;
  };

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
  }, 30000);
  afterAll(async () => {
    await browser?.close();
  });

  it('„Größe“ mit zwei Runden', async () => {
    const s = await load('relaunch-editor-size');
    expect(s).toMatchObject({ ready: true, rounds: 2, round: 1, panel: 'size', roundName: 'Pop', categoryName: null, question: null, selected: null, meta: null });
    expect(s.columns.map((c) => [c.name, c.cells])).toEqual([
      ['Kategorie 1', [{ points: 100, text: '' }, { points: 200, text: '' }]],
      ['Kategorie 2', [{ points: 100, text: '' }, { points: 200, text: '' }]],
    ]);
    expect(await clicked('changeCategories(1)')).toBe('Mehr Kategorien');
    expect(await clicked('changeRows(-1)')).toBe('Weniger Fragen');
    expect(await clicked('setRounds(1)')).toBe('Eine');
    expect(await clicked('selectRound(2)')).toBe('Runde 2');
    expect(await clicked('openQuestion(1, 0)')).toBe('Kategorie 2, 100: Frage fehlt');
    expect(await clicked('openCategory(2)')).toBe('Kategorie 3 fehlt');
    await probe('setRoundName("Klassik")');
    expect((await probe<EditorState>('state()')).roundName).toBe('Klassik');
  });

  it('Kategorie: Namen mit Komma, Doppelpunkt und „Größe“ stören nicht', async () => {
    const s = await load('relaunch-editor-category');
    expect(s).toMatchObject({ rounds: 1, round: 1, panel: 'category', categoryName: 'Film, Serie: Board', roundName: null, selected: { category: 1, row: null } });
    expect(s.columns.map((c) => c.name)).toEqual(['Größe', 'Film, Serie: Board']);
    // The button "Größe", not the category of that name.
    await page.evaluate(`document.querySelectorAll('section[aria-label=Board] button[data-tile]').forEach((b) => b.setAttribute('aria-label', 'Kachel'))`);
    expect(await clicked('openSize()')).toBe('Größe');
  });

  it('freie Antwort: Frage, Lösung, Punkte', async () => {
    const s = await load('relaunch-editor-free');
    expect(s.panel).toBe('question');
    expect(s.selected).toEqual({ category: 0, row: 0 });
    expect(s.question).toEqual({ text: 'Wer schrieb: Faust, 100?', points: 150, mc: false, note: 'Goethe', options: [], correct: null });
    expect(s.columns[0]!.cells[0]).toEqual({ points: 150, text: 'Wer schrieb: Faust, 100?' });
    expect(await clicked('setMc(true)')).toBe('Vier Antworten');
    expect(await clicked('changePoints(1)')).toBe('Mehr Punkte');
    await probe('setQuestionText("Neu?")');
    await probe('setNote("Antwort / Variante")');
    expect((await probe<EditorState>('state()')).question).toMatchObject({ text: 'Neu?', note: 'Antwort / Variante' });
  });

  it('vier Antworten: Optionen und die richtige', async () => {
    const s = await load('relaunch-editor-mc');
    expect(s.selected).toEqual({ category: 1, row: 1 });
    expect(s.question).toEqual({ text: 'Welche Farbe?', points: 200, mc: true, note: '', options: ['Rot', 'Blau', 'Grün', 'Gelb'], correct: 2 });
    expect(await clicked('setCorrect(3)')).toBe('Antwort D ist richtig');
    await probe('setOption(1, "Türkis")');
    expect((await probe<EditorState>('state()')).question!.options).toEqual(['Rot', 'Türkis', 'Grün', 'Gelb']);
  });

  it('schmales Fenster blendet das Brett aus: es wird trotzdem gelesen', async () => {
    await load('relaunch-editor-mc');
    await page.evaluate(`document.querySelector('section[aria-label=Board]').style.display = 'none'`);
    const s = await probe<EditorState>('state()');
    expect([s.columns.length, s.selected]).toEqual([2, { category: 1, row: 1 }]);
  });

  it('gespeichert ist erst, was eine Board-ID in der Adresse hat', async () => {
    await page.route('https://qb.test/**', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: fixture('relaunch-editor-free') }));
    await page.goto('https://qb.test/configure-lobby?format=tafelquiz');
    expect(await probe('saveResult()')).toEqual({ boardId: null, error: null });
    expect(await clicked('clickSave()')).toBe('Speichern');
    await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div role="status">Fehler beim Speichern des Boards</div>')`);
    expect(await probe('saveResult()')).toEqual({ boardId: null, error: 'Fehler beim Speichern des Boards' });
    await page.goto('https://qb.test/configure-lobby?format=tafelquiz&board=e465f42f-ef7a-4dd3-b355-9c9b1dc34d06');
    expect(await probe('saveResult()')).toEqual({ boardId: 'e465f42f-ef7a-4dd3-b355-9c9b1dc34d06', error: null });
  });

  it('„Meine Boards“: Name und Status, Menü des richtigen Boards, leere und ladende Liste', async () => {
    await page.setContent(fixture('relaunch-my-boards'));
    expect(await probe('myBoards()')).toEqual({
      loaded: true,
      boards: ['[TEST] Eine Runde', '[TEST] Rundennamen', '[TEST] Zwei Runden'].map((name) => ({ name, status: 'Entwurf' })),
    });
    await page.evaluate(`document.querySelectorAll('button[aria-label="Mehr Optionen"]').forEach((b, i) => { b.setAttribute('aria-expanded', 'false'); b.addEventListener('click', () => (window.menu = i)); b.textContent = '…'; })`);
    expect(await probe('openBoardMenu("[test] zwei runden")')).toEqual({ ok: true });
    expect(await page.evaluate(`window.menu`)).toBe(2);
    expect(await probe('openBoardMenu("[TEST] Zwei")')).toMatchObject({ ok: false });
    await page.evaluate(`document.querySelector('ul').setAttribute('aria-busy', 'true')`);
    expect(await probe('myBoards()')).toMatchObject({ loaded: false });
    await page.setContent('<main><h1>Meine Boards</h1><p>Noch keine Boards</p></main>');
    expect(await probe('myBoards()')).toEqual({ loaded: true, boards: [] });
  });
});
