import type { ActionResult } from '../src/site/tafelquiz/page.ts';
import type { BoardEditorPort, EditorState, SaveMeta, SaveResult } from '../src/site/editor/page.ts';

interface FakeQuestion {
  text: string;
  points: number;
  mc: boolean;
  note: string;
  options: string[];
  correct: number;
}

interface FakeCategory {
  name: string;
  questions: FakeQuestion[];
}

interface FakeRound {
  name: string;
  categories: FakeCategory[];
}

const question = (row: number): FakeQuestion => ({ text: '', points: (row + 1) * 100, mc: false, note: '', options: ['', '', '', ''], correct: 0 });

/**
 * In-memory simulation of quiz-base's Tafelquiz editor since the relaunch of 26.12.2026, with the behaviour seen live:
 * one page, one round with 4 × 4 empty questions, free answers, 100·row points in steps of 50 (50–10000). A second
 * round starts with the size of the first and has its own size and name. 1–12 categories, 1–10 questions each.
 */
export class FakeBoardEditorPage implements BoardEditorPort {
  rounds: FakeRound[] = [];
  round = 1;
  panel: EditorState['panel'] = null;
  selected: EditorState['selected'] = null;
  loggedIn = true;
  /** Every n-th text input is silently lost (React flakiness). 0 = never. */
  dropEvery = 0;
  /** The stepper for points stops here. */
  maxPoints = 10000;
  private inputs = 0;
  saved: { meta: SaveMeta; rounds: FakeRound[] } | null = null;
  log: string[] = [];

  private ok(what: string): Promise<ActionResult> {
    this.log.push(what);
    return Promise.resolve({ ok: true });
  }
  private fail(error: string): Promise<ActionResult> {
    return Promise.resolve({ ok: false, error });
  }
  private lost(): boolean {
    this.inputs++;
    return this.dropEvery > 0 && this.inputs % this.dropEvery === 0;
  }
  private get cats(): FakeCategory[] {
    return this.rounds[this.round - 1]?.categories ?? [];
  }
  private get q(): FakeQuestion | undefined {
    if (this.panel !== 'question' || !this.selected) return undefined;
    return this.cats[this.selected.category]?.questions[this.selected.row!];
  }

  async start(): Promise<void> {
    const categories = Array.from({ length: 4 }, (_, i) => ({ name: `Kategorie ${i + 1}`, questions: [0, 1, 2, 3].map(question) }));
    this.rounds = [{ name: '', categories }];
    this.round = 1;
    this.panel = 'question';
    this.selected = { category: 0, row: 0 };
  }

  async state(): Promise<EditorState> {
    const q = this.q;
    return {
      ready: this.cats.length > 0,
      rounds: this.rounds.length,
      round: this.round,
      columns: this.cats.map((c) => ({ name: c.name, cells: c.questions.map((x) => ({ points: x.points, text: x.text.replace(/\s+/g, ' ').trim() })) })),
      panel: this.panel,
      selected: this.selected && { ...this.selected },
      roundName: this.panel === 'size' && this.rounds.length === 2 ? this.rounds[this.round - 1]!.name : null,
      categoryName: this.panel === 'category' ? this.cats[this.selected!.category]!.name : null,
      question: q ? { text: q.text, points: q.points, mc: q.mc, note: q.note, options: q.mc ? [...q.options] : [], correct: q.mc ? q.correct : null } : null,
      meta: this.loggedIn ? { title: '', description: '' } : null,
    };
  }

  async loginState(): Promise<boolean | null> {
    return this.loggedIn;
  }

  async openSize(): Promise<ActionResult> {
    this.panel = 'size';
    this.selected = null;
    return this.ok('size');
  }

  async setRounds(n: 1 | 2): Promise<ActionResult> {
    if (this.panel !== 'size') return this.fail('Rundenzahl fehlt');
    if (n === 2 && this.rounds.length === 1) this.rounds.push({ name: '', categories: this.cats.map((_, i) => ({ name: `Kategorie ${i + 1}`, questions: this.cats[0]!.questions.map((_q, r) => question(r)) })) });
    if (n === 1) this.rounds.length = 1;
    return this.ok(`rounds ${n}`);
  }

  async selectRound(n: number): Promise<ActionResult> {
    if (this.rounds.length < 2 || !this.rounds[n - 1]) return this.fail(`Runde ${n} fehlt`);
    this.round = n;
    if (this.panel !== 'size') {
      this.panel = 'question';
      this.selected = { category: 0, row: 0 };
    }
    return this.ok(`round ${n}`);
  }

  async setRoundName(value: string): Promise<ActionResult> {
    if (this.panel !== 'size' || this.rounds.length < 2) return this.fail('Name der Runde fehlt');
    if (!this.lost()) this.rounds[this.round - 1]!.name = value;
    return this.ok('round name');
  }

  async changeCategories(delta: 1 | -1): Promise<ActionResult> {
    const n = this.cats.length + delta;
    if (this.panel !== 'size' || n < 1 || n > 12) return this.fail('Kategorien-Zähler ist gesperrt');
    if (delta > 0) this.cats.push({ name: `Kategorie ${n}`, questions: this.cats[0]!.questions.map((_, r) => question(r)) });
    else this.cats.pop();
    return this.ok('categories');
  }

  async changeRows(delta: 1 | -1): Promise<ActionResult> {
    const n = this.cats[0]!.questions.length + delta;
    if (this.panel !== 'size' || n < 1 || n > 10) return this.fail('Fragen-Zähler ist gesperrt');
    for (const c of this.cats) {
      if (delta > 0) c.questions.push(question(n - 1));
      else c.questions.pop();
    }
    return this.ok('rows');
  }

  async openCategory(c: number): Promise<ActionResult> {
    if (!this.cats[c]) return this.fail(`Kategorie ${c + 1} fehlt`);
    this.panel = 'category';
    this.selected = { category: c, row: null };
    return this.ok('open category');
  }

  async setCategoryName(value: string): Promise<ActionResult> {
    if (this.panel !== 'category') return this.fail('Kategoriename fehlt');
    if (!this.lost()) this.cats[this.selected!.category]!.name = value;
    return this.ok('name');
  }

  async openQuestion(c: number, r: number): Promise<ActionResult> {
    if (!this.cats[c]?.questions[r]) return this.fail('Frage fehlt');
    this.panel = 'question';
    this.selected = { category: c, row: r };
    return this.ok('open question');
  }

  async setQuestionText(value: string): Promise<ActionResult> {
    if (!this.q) return this.fail('Fragefeld fehlt');
    if (!this.lost()) this.q.text = value;
    return this.ok('text');
  }

  async setMc(on: boolean): Promise<ActionResult> {
    if (!this.q) return this.fail('Art der Antwort fehlt');
    this.q.mc = on;
    return this.ok('mc');
  }

  async setNote(value: string): Promise<ActionResult> {
    if (!this.q) return this.fail('Lösungsfeld fehlt');
    if (!this.lost()) this.q.note = value;
    return this.ok('note');
  }

  async setOption(k: number, value: string): Promise<ActionResult> {
    if (!this.q?.mc || k > 3) return this.fail('Antwort fehlt');
    if (!this.lost()) this.q.options[k] = value;
    return this.ok('option');
  }

  async setCorrect(k: number): Promise<ActionResult> {
    if (!this.q?.mc || k > 3) return this.fail('Richtige Antwort fehlt');
    this.q.correct = k;
    return this.ok('correct');
  }

  async changePoints(delta: 1 | -1): Promise<ActionResult> {
    const points = (this.q?.points ?? 0) + delta * 50;
    if (!this.q || points < 50 || points > this.maxPoints) return this.fail('Punkte-Zähler ist gesperrt');
    this.q.points = points;
    return this.ok('points');
  }

  async save(meta: SaveMeta): Promise<SaveResult> {
    if (!this.loggedIn) return { ok: false, error: 'nicht angemeldet' };
    this.saved = { meta, rounds: structuredClone(this.rounds) };
    return { ok: true, url: 'https://www.quiz-base.de/profil/boards/edit/fake-1' };
  }
}
