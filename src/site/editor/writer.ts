import type { BoardCategory, BoardQuestion, GeneratedBoard } from '../../boardgen/schema.ts';
import { createLogger, sleep } from '../../core/logger.ts';
import { NotLoggedInError } from '../errors.ts';
import type { ActionResult } from '../tafelquiz/page.ts';
import type { BoardEditorPort, EditorQuestion, EditorState } from './page.ts';

const log = createLogger('editor');

export interface WriteOptions {
  /** Pause after each click/input so React can re-render (0 in tests). */
  pauseMs?: number;
  /** Poll interval while waiting for a step. */
  pollMs?: number;
  onProgress?: (text: string) => void;
  /** The session is gone for sure: log in on this page (account.autoLogin); true = logged in again. */
  relogin?: () => Promise<boolean | null>;
}

export interface WriteResult {
  url: string | null;
}

export class EditorError extends Error {}

/**
 * Types a generated board into quiz-base's Tafelquiz editor and saves it as own board.
 * Talks only to the BoardEditorPort, reads every step back and repeats what did not stick.
 * Never clicks "Lobby erstellen" – a game is started separately with `!quiz neu`.
 */
export async function writeBoard(port: BoardEditorPort, board: GeneratedBoard, opts: WriteOptions = {}): Promise<WriteResult> {
  const pause = opts.pauseMs ?? 150;
  const poll = opts.pollMs ?? 250;
  const step = async (r: Promise<ActionResult>, what: string) => {
    const res = await r;
    if (!res.ok) throw new EditorError(`${what}: ${res.error ?? 'fehlgeschlagen'}`);
    if (pause) await sleep(pause);
  };
  const waitFor = async (pred: (s: EditorState) => boolean, what: string, timeoutMs = 15000): Promise<EditorState> => {
    const end = Date.now() + timeoutMs;
    let s = await port.state();
    while (!pred(s)) {
      if (Date.now() > end) throw new EditorError(what);
      await sleep(poll);
      s = await port.state();
    }
    return s;
  };
  /** Clicks a stepper until `read` shows `want`. Every click must count – otherwise the limit is reached. */
  const stepTo = async (read: (s: EditorState) => number | null, want: number, by: number, click: (d: 1 | -1) => Promise<ActionResult>, what: string) => {
    for (let have = read(await port.state()); have !== want; ) {
      if (have === null || (want - have) % by !== 0) throw new EditorError(`${what}: ${have ?? 'nicht lesbar'} statt ${want}`);
      const before = have;
      const res = await click(have < want ? 1 : -1);
      if (!res.ok) throw new EditorError(`${what}: ${res.error ?? 'fehlgeschlagen'}`);
      have = read(await waitFor((s) => read(s) !== before, `${what} bleibt bei ${before} statt ${want}`, 5000));
    }
  };

  /** Opens a tile unless it is open already and returns the state with its panel. */
  const openTile = async (tile: { category: number; row: number | null }, click: () => Promise<ActionResult>, what: string): Promise<EditorState> => {
    const open = (s: EditorState) => s.selected?.category === tile.category && s.selected.row === tile.row && s.panel === (tile.row === null ? 'category' : 'question');
    const s = await port.state();
    if (open(s)) return s;
    await step(click(), `${what} öffnen`);
    return waitFor(open, `${what} öffnet sich nicht`);
  };

  /** Fills one question and reads it back until everything is in. */
  const writeQuestion = async (ci: number, qi: number, q: BoardQuestion, category: string): Promise<void> => {
    const where = `Frage ${qi + 1} in „${category}“`;
    for (let attempt = 0; ; attempt++) {
      let have = (await openTile({ category: ci, row: qi }, () => port.openQuestion(ci, qi), where)).question!;
      if (questionOk(have, q)) return;
      if (attempt >= 3) throw new EditorError(`${where} lässt sich nicht eintragen`);
      if (attempt) log.debug(`${where}: nachbessern`);
      if (have.text !== q.question) await step(port.setQuestionText(q.question), `${where}: Fragetext`);
      if (have.mc !== !!q.options) {
        await step(port.setMc(!!q.options), `${where}: Art der Antwort`);
        have = (await waitFor((s) => s.question?.mc === !!q.options, `${where}: Art der Antwort lässt sich nicht umstellen`)).question!;
      }
      for (const [k, o] of (q.options ?? []).entries()) if (have.options[k] !== o) await step(port.setOption(k, o), `${where}: Antwort ${k + 1}`);
      if (q.options && have.correct !== q.correct) await step(port.setCorrect(q.correct!), `${where}: richtige Antwort`);
      if (have.note !== (q.note ?? '')) await step(port.setNote(q.note ?? ''), `${where}: Lösung`);
      await stepTo((s) => s.question?.points ?? null, q.points, 50, (d) => port.changePoints(d), `${where}: Punkte`);
    }
  };

  const spec = board.spec;
  const rounds = Array.from({ length: spec.boards }, (_, i) => board.categories.filter((c) => spec.boards === 1 || c.board === i + 1));
  const total = board.categories.length;

  // Empty editor, logged in.
  opts.onProgress?.('🌐 Öffne den Board-Editor auf quiz-base …');
  await port.start();
  await waitFor((s) => s.ready, 'Board-Editor lädt nicht');
  let loggedIn = await port.loginState();
  if (loggedIn === false && opts.relogin) {
    if ((await opts.relogin().catch(() => false)) === true) {
      loggedIn = true;
      await port.start();
    }
  }
  // Only a sure "logged out" stops here; null (unclear) goes on – saving fails later if it really is logged out.
  if (loggedIn === false) throw new NotLoggedInError('Nicht bei quiz-base angemeldet.');
  // The login check may have reloaded the editor (a "logged out" is confirmed on a fresh page).
  await waitFor((s) => s.ready, 'Board-Editor lädt nicht');

  const openSize = async () => {
    await step(port.openSize(), '„Größe“ öffnen');
    await waitFor((s) => s.panel === 'size', '„Größe“ öffnet sich nicht');
  };
  const showRound = async (r: number) => {
    if (spec.boards === 1 || (await port.state()).round === r) return;
    await step(port.selectRound(r), `Runde ${r} öffnen`);
    await waitFor((s) => s.round === r, `Runde ${r} öffnet sich nicht`);
  };

  opts.onProgress?.(`🗂️ Lege ${total} Kategorien an …`);
  await openSize();
  if ((await port.state()).rounds !== spec.boards) {
    await step(port.setRounds(spec.boards), 'Rundenzahl');
    await waitFor((s) => s.rounds === spec.boards, `${spec.boards} Runde(n) lassen sich nicht einstellen`);
  }
  // Size and names, round by round: each round has its own size.
  for (const [ri, cats] of rounds.entries()) {
    await showRound(ri + 1);
    await openSize();
    await stepTo((s) => s.columns.length, cats.length, 1, (d) => port.changeCategories(d), 'Zahl der Kategorien');
    await stepTo((s) => s.columns[0]?.cells.length ?? null, spec.rows, 1, (d) => port.changeRows(d), 'Fragen je Kategorie');
    // Only two rounds have a name; with one round quiz-base has no place for the super category.
    const name = spec.boards === 2 ? board.supercategories[ri] : undefined;
    for (let attempt = 0; name && (await port.state()).roundName !== name; attempt++) {
      if (attempt >= 3) throw new EditorError(`Name von Runde ${ri + 1} lässt sich nicht eintragen`);
      await step(port.setRoundName(name), `Name von Runde ${ri + 1}`);
    }
    for (const [ci, c] of cats.entries()) {
      for (let attempt = 0; ; attempt++) {
        const s = await openTile({ category: ci, row: null }, () => port.openCategory(ci), `Kategorie ${ci + 1}`);
        if (s.categoryName === c.name) break;
        if (attempt >= 3) throw new EditorError(`Name von Kategorie ${ci + 1} lässt sich nicht eintragen`);
        await step(port.setCategoryName(c.name), `Name von Kategorie ${ci + 1}`);
      }
    }
  }

  // Questions, category by category.
  let done = 0;
  for (const [ri, cats] of rounds.entries()) {
    await showRound(ri + 1);
    for (const [ci, c] of cats.entries()) {
      opts.onProgress?.(`✏️ Kategorie ${++done}/${total}: ${c.name}`);
      for (const [qi, q] of c.questions.entries()) await writeQuestion(ci, qi, q, c.name);
    }
  }

  // Everything is visible on the board – a last look at each round before saving.
  for (const [ri, cats] of rounds.entries()) {
    await showRound(ri + 1);
    const lost = boardMismatches(await port.state(), cats);
    if (lost.length) throw new EditorError(`Auf dem Board fehlt etwas: ${lost.join('; ')}`);
  }

  // Save as own board.
  opts.onProgress?.('💾 Speichere das Board …');
  const saved = await port.save({ title: board.title, description: board.description });
  if (!saved.ok) throw new EditorError(`Speichern: ${saved.error ?? 'fehlgeschlagen'}`);
  return { url: saved.url ?? null };
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Names, points and question texts of the shown round against the board (no question texts in the message). */
function boardMismatches(s: EditorState, cats: BoardCategory[]): string[] {
  const out: string[] = [];
  if (s.columns.length !== cats.length) out.push(`${s.columns.length} statt ${cats.length} Kategorien`);
  cats.forEach((c, ci) => {
    const col = s.columns[ci];
    if (!col) return;
    if (col.name !== norm(c.name)) out.push(`Name von Kategorie ${ci + 1}`);
    if (col.cells.length !== c.questions.length) out.push(`${col.cells.length} statt ${c.questions.length} Fragen in „${c.name}“`);
    c.questions.forEach((q, qi) => {
      const cell = col.cells[qi];
      if (cell && (cell.points !== q.points || cell.text !== norm(q.question))) out.push(`Frage ${qi + 1} in „${c.name}“`);
    });
  });
  return out;
}

function questionOk(have: EditorQuestion, q: BoardQuestion): boolean {
  if (have.text !== q.question || have.points !== q.points || have.note !== (q.note ?? '')) return false;
  if (!q.options) return !have.mc;
  return have.mc && have.correct === q.correct && q.options.every((o, k) => have.options[k] === o);
}
