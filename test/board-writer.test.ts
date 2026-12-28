import { describe, expect, it, vi } from 'vitest';
import { buildBoard, defaultSpec, mcSlots, type BoardOut, type BoardSpec, type GeneratedBoard } from '../src/boardgen/index.ts';
import { ConfigSchema } from '../src/config.ts';
import { setLogLevel } from '../src/core/logger.ts';
import { NotLoggedInError } from '../src/site/errors.ts';
import { writeBoard } from '../src/site/editor/writer.ts';
import { FakeBoardEditorPage } from './fake-editor.ts';

setLogLevel('error');

const config = ConfigSchema.parse({});

function board(over: Partial<BoardSpec> = {}): GeneratedBoard {
  const s = defaultSpec(config, 'Musik', { categories: 2, rows: 3, ...over });
  const slots = mcSlots(s);
  const out: BoardOut = {
    title: 'Musik Quiz',
    description: 'Hits und Instrumente.',
    supercategories: s.boards === 2 ? ['Pop', 'Klassik'] : ['Musik'],
    categories: Array.from({ length: s.categories * s.boards }, (_, c) => ({
      name: `Kat ${c + 1}`,
      questions: Array.from({ length: s.rows }, (_, r) => ({
        question: `Frage ${c}-${r}?`,
        answer: `Antwort ${c}-${r}`,
        variants: [`Var ${c}-${r}`],
        wrongOptions: slots.has(`k${c + 1}f${r + 1}`) ? ['X', 'Y', 'Z'] : [],
        difficulty: r + 1,
      })),
    })),
  };
  return buildBoard(out, s, { model: 'sonnet', costUsd: 0, calls: 2, reviewed: [], warnings: [] });
}

const fast = { pauseMs: 0, pollMs: 1 };

describe('writeBoard (Board-Editor)', () => {
  it('trägt ein Board mit freien Antworten vollständig ein und speichert es', async () => {
    const page = new FakeBoardEditorPage();
    const b = board();
    const res = await writeBoard(page, b, fast);
    expect(res.url).toBe('https://www.quiz-base.de/profil/boards/edit/fake-1');
    const saved = page.saved!;
    expect(saved.meta).toEqual({ title: 'Musik Quiz', description: 'Hits und Instrumente.' });
    expect(saved.rounds).toHaveLength(1);
    expect(saved.rounds[0]!.categories.map((c) => [c.name, c.questions.length])).toEqual([['Kat 1', 3], ['Kat 2', 3]]);
    const q = saved.rounds[0]!.categories[1]!.questions[2]!;
    expect(q).toMatchObject({ text: 'Frage 1-2?', points: 300, mc: false, note: 'Antwort 1-2 / Var 1-2' });
  });

  it('Multiple Choice: Optionen und richtige Antwort, Rest mit Notiz', async () => {
    const page = new FakeBoardEditorPage();
    const b = board({ mcShare: 0.5 });
    await writeBoard(page, b, fast);
    const all = page.saved!.rounds[0]!.categories.flatMap((c) => c.questions);
    const want = b.categories.flatMap((c) => c.questions);
    expect(all.filter((q) => q.mc)).toHaveLength(want.filter((q) => q.options).length);
    for (const [i, q] of want.entries()) {
      if (q.options) expect(all[i]).toMatchObject({ mc: true, options: q.options, correct: q.correct });
      else expect(all[i]).toMatchObject({ mc: false, note: q.note });
      if (q.options) expect(all[i]!.note).toBe('');
    }
  });

  it('zwei Runden: jede mit eigenem Namen und ihren Kategorien', async () => {
    const page = new FakeBoardEditorPage();
    const b = board({ boards: 2 });
    await writeBoard(page, b, fast);
    expect(page.saved!.rounds.map((r) => [r.name, r.categories.map((c) => c.name)])).toEqual([
      ['Pop', ['Kat 1', 'Kat 2']],
      ['Klassik', ['Kat 3', 'Kat 4']],
    ]);
    const q = page.saved!.rounds[1]!.categories[1]!.questions[0]!;
    expect(q).toMatchObject({ text: 'Frage 3-0?', points: 100, note: 'Antwort 3-0 / Var 3-0' });
  });

  it('zwei Runden mit ungleich vielen Kategorien', async () => {
    const page = new FakeBoardEditorPage();
    const b = board({ boards: 2, categories: 3 });
    b.categories.pop();
    await writeBoard(page, b, fast);
    expect(page.saved!.rounds.map((r) => r.categories.length)).toEqual([3, 2]);
  });

  it('mehr Kategorien und Fragen als der leere Editor', async () => {
    const page = new FakeBoardEditorPage();
    await writeBoard(page, board({ categories: 8, rows: 10 }), fast);
    expect(page.saved!.rounds[0]!.categories.map((c) => c.questions.length)).toEqual(Array(8).fill(10));
  });

  it('Punkteschritt ≠ 100 über den 50er-Zähler, auch weit weg von der Vorgabe', async () => {
    const page = new FakeBoardEditorPage();
    await writeBoard(page, board({ step: 50 }), fast);
    expect(page.saved!.rounds[0]!.categories[0]!.questions.map((q) => q.points)).toEqual([50, 100, 150]);
    await writeBoard(page, board({ step: 1000 }), fast);
    expect(page.saved!.rounds[0]!.categories[0]!.questions.map((q) => q.points)).toEqual([1000, 2000, 3000]);
  });

  it('Zähler am Anschlag: klarer Fehler, nichts gespeichert', async () => {
    const page = new FakeBoardEditorPage();
    page.maxPoints = 500;
    const err = await writeBoard(page, board({ step: 250 }), fast).catch((e) => e);
    expect(err.message).toBe('Frage 3 in „Kat 1“: Punkte: Punkte-Zähler ist gesperrt');
    expect(page.saved).toBeNull();
  });

  it('wiederholt Eingaben, die React verschluckt', async () => {
    const page = new FakeBoardEditorPage();
    page.dropEvery = 4;
    await writeBoard(page, board(), fast);
    const saved = page.saved!.rounds[0]!.categories;
    expect(saved.flatMap((c) => c.questions).every((q) => q.text.startsWith('Frage') && q.note.startsWith('Antwort'))).toBe(true);
    expect(saved.map((c) => c.name)).toEqual(['Kat 1', 'Kat 2']);
  });

  it('eine Karte, die am Ende doch leer ist: Fehler statt halbes Board, ohne den Fragetext zu nennen', async () => {
    const page = new FakeBoardEditorPage();
    const open = page.openQuestion.bind(page);
    // The page forgets the first question once the last one is opened.
    page.openQuestion = async (c, r) => {
      if (c === 1 && r === 2) page.rounds[0]!.categories[0]!.questions[0]!.text = '';
      return open(c, r);
    };
    const err = await writeBoard(page, board(), fast).catch((e) => e);
    expect(err.message).toBe('Auf dem Board fehlt etwas: Frage 1 in „Kat 1“');
    expect(page.saved).toBeNull();
  });

  it('ohne Login: NotLoggedInError, nichts eingetragen', async () => {
    const page = new FakeBoardEditorPage();
    page.loggedIn = false;
    const err = await writeBoard(page, board(), fast).catch((e) => e);
    expect(err).toBeInstanceOf(NotLoggedInError);
    expect(err.message).toMatch(/Nicht bei quiz-base angemeldet/);
    expect(page.saved).toBeNull();
    expect(page.log).toEqual([]);
  });

  it('ohne Login, aber Selbst-Anmeldung klappt: Board wird gespeichert', async () => {
    const page = new FakeBoardEditorPage();
    page.loggedIn = false;
    let tried = 0;
    const relogin = async () => {
      tried++;
      page.loggedIn = true;
      return true;
    };
    await writeBoard(page, board(), { ...fast, relogin });
    expect(tried).toBe(1);
    expect(page.saved).not.toBeNull();
  });

  it('ohne Login, Selbst-Anmeldung scheitert: NotLoggedInError wie bisher', async () => {
    const page = new FakeBoardEditorPage();
    page.loggedIn = false;
    const err = await writeBoard(page, board(), { ...fast, relogin: async () => false }).catch((e) => e);
    expect(err).toBeInstanceOf(NotLoggedInError);
    expect(page.saved).toBeNull();
  });

  it('unklarer Login (null) ist nie „abgemeldet“: es geht weiter', async () => {
    const page = new FakeBoardEditorPage();
    const loginState = vi.spyOn(page, 'loginState').mockResolvedValue(null);
    await writeBoard(page, board(), fast);
    expect(loginState).toHaveBeenCalled();
    expect(page.saved).not.toBeNull();
  });
});
