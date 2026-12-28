/*
 * In-page probe for the quiz-base.de Tafelquiz HOST view.
 *
 * This file is plain browser JavaScript. It is read as text and evaluated as a
 * single object-literal expression inside the page by every BrowserDriver, so:
 *   - no imports, no top-level statements, no template literals with ${} that
 *     the TS side might confuse – just one `({ ... })` expression;
 *   - every method must be synchronous and return JSON-serialisable data.
 *
 * ALL knowledge about quiz-base's DOM lives here (plus docs/SITE-NOTES.md).
 * When the site changes, this is the file to fix.
 *
 * State: the relaunch of 26.12.2026. Where it was cheap, the markup before it is still understood (marked "old").
 */
({
  // ───────────────────────── helpers ─────────────────────────
  vis(el) {
    return !!el && el.getClientRects().length > 0;
  },
  t(el) {
    return el ? (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim() : '';
  },
  all(sel, root) {
    return Array.from((root || document).querySelectorAll(sel)).filter((e) => this.vis(e));
  },
  one(sel, root) {
    return this.all(sel, root)[0] || null;
  },
  btn(label, root, mode) {
    const bs = this.all('button', root || document);
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    return (
      bs.find((b) => norm(b.getAttribute('aria-label')) === label) ||
      bs.find((b) => norm(b.textContent) === label) ||
      (mode === 'prefix' ? bs.find((b) => norm(b.textContent).startsWith(label)) : null) ||
      null
    );
  },
  click(label, root, mode) {
    const b = this.btn(label, root, mode);
    if (!b) return { ok: false, error: 'button not found: ' + label };
    if (b.disabled) return { ok: false, error: 'button disabled: ' + label };
    b.click();
    return { ok: true };
  },
  section(label) {
    return this.one('[aria-label="' + label + '"]');
  },
  /** The open question (old label: "Aktive Frage"). */
  questionEl() {
    return this.section('Frage') || this.section('Aktive Frage');
  },
  /** The text block below a small heading ("Lösung", "Notiz") of the host's side of the question. */
  below(root, heading) {
    const h = Array.from(root.querySelectorAll('h3')).find((e) => this.t(e) === heading);
    return h ? h.nextElementSibling : null;
  },
  /** Images of the question itself, not the players' avatars in the status line. */
  questionImages(s) {
    return Array.from(s.querySelectorAll('img')).filter((i) => !i.closest('[role=status]'));
  },
  dialogEl() {
    return this.one('[role=dialog],[role=alertdialog]');
  },
  setInput(input, value) {
    const proto = Object.getPrototypeOf(input);
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  },
  realImageUrl(src) {
    if (!src) return src;
    if (src.startsWith('data:')) return 'data:';
    try {
      const u = new URL(src, location.href);
      if (u.pathname.startsWith('/_next/image')) return u.searchParams.get('url') || src;
      return u.href;
    } catch (e) {
      return src;
    }
  },

  /**
   * Text of an element with formulas read once and readably. quiz-base itself writes formulas as Unicode text
   * ("a² + b² = c²", "ln(eˣ)") – that is the fast path. <sup>/<sub> become "²"/"₂" (else "^(…)"/"_(…)"),
   * KaTeX/MathJax (visible HTML + hidden MathML = everything twice) are read from their MathML only.
   */
  mathT(el) {
    if (!el) return '';
    if (!el.querySelector('sup,sub,math,.katex,mjx-container')) return this.t(el);
    return this.mathWalk(el).replace(/\s+/g, ' ').replace(/\s+([?!.,;:)])/g, '$1').replace(/\(\s+/g, '(').trim();
  },
  mathScript(text, table, mark) {
    const cs = Array.from(text.replace(/\s+/g, ''));
    if (!cs.length) return '';
    if (cs.every((c) => table[c])) return cs.map((c) => table[c]).join('');
    return mark + (cs.length > 1 ? '(' + cs.join('') + ')' : cs[0]);
  },
  mathWalk(n) {
    const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', '−': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', x: 'ˣ', y: 'ʸ', i: 'ⁱ', a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', k: 'ᵏ', t: 'ᵗ' };
    const SUB = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', '−': '₋', '=': '₌', '(': '₍', ')': '₎', a: 'ₐ', e: 'ₑ', o: 'ₒ', x: 'ₓ', n: 'ₙ', i: 'ᵢ', k: 'ₖ', m: 'ₘ', t: 'ₜ' };
    if (n.nodeType === 3) return n.nodeValue;
    if (n.nodeType !== 1) return '';
    const tag = n.tagName.toLowerCase();
    const kids = () => Array.from(n.childNodes).map((c) => this.mathWalk(c)).join('');
    const part = (i) => (n.children[i] ? this.mathWalk(n.children[i]).trim() : '');
    const group = (x) => (/^[\w.]+$|^[^\s]$/.test(x) ? x : '(' + x + ')');
    if (tag === 'annotation' || tag === 'annotation-xml' || tag === 'script' || tag === 'style') return '';
    if (/\bsr-only\b/.test(typeof n.className === 'string' ? n.className : '')) return '';
    if ((n.classList && n.classList.contains('katex')) || tag === 'mjx-container') {
      const m = n.querySelector('math');
      return m ? ' ' + this.mathWalk(m) + ' ' : this.t(n);
    }
    if (tag === 'sup') return this.mathScript(kids(), SUP, '^');
    if (tag === 'sub') return this.mathScript(kids(), SUB, '_');
    if (tag === 'semantics') return n.children[0] ? this.mathWalk(n.children[0]) : '';
    if (tag === 'msup') return part(0) + this.mathScript(part(1), SUP, '^');
    if (tag === 'msub') return part(0) + this.mathScript(part(1), SUB, '_');
    if (tag === 'msubsup') return part(0) + this.mathScript(part(1), SUB, '_') + this.mathScript(part(2), SUP, '^');
    if (tag === 'mfrac') return group(part(0)) + '/' + group(part(1));
    if (tag === 'msqrt') return '√' + group(kids().trim());
    if (tag === 'mroot') return (part(1) === '3' ? '∛' : part(1) + '√') + group(part(0));
    if (tag === 'mo') {
      const o = (n.textContent || '').trim();
      return /^[=+−\-±×·÷<>≤≥≈≠→]$/.test(o) ? ' ' + o + ' ' : o;
    }
    if (tag === 'mspace') return ' ';
    if (tag === 'br' || tag === 'p' || tag === 'div' || tag === 'li') return ' ' + kids() + ' ';
    return kids();
  },

  /** Multiple choice (`ul > li`): letter `span`, text `span`, at the correct one a check icon and `span.sr-only` „richtig“. */
  choices(s) {
    return Array.from(s.querySelectorAll('ul > li')).map((li, i) => {
      // Since the relaunch the spans sit in a div; the correct option is marked by its letter in "Lösung" (question()).
      const box = li.children.length === 1 && li.children[0].tagName === 'DIV' ? li.children[0] : li;
      const spans = Array.from(box.children).filter((e) => e.tagName === 'SPAN');
      const hidden = spans.filter((e) => /\bsr-only\b/.test(e.className || ''));
      const shown = spans.filter((e) => hidden.indexOf(e) < 0);
      const head = shown[0] && /^[A-H]$/.test(this.t(shown[0])) ? shown[0] : null;
      const rest = shown.filter((e) => e !== head);
      return {
        letter: head ? this.t(head) : 'ABCDEFGH'.charAt(i) || String(i + 1),
        label: (spans.length ? rest.map((e) => this.mathT(e)).join(' ') : this.mathT(li)).replace(/\s+/g, ' ').trim(),
        correct: hidden.some((e) => /richtig|korrekt|correct/i.test(e.textContent || '')) || /\bborder-success\b/.test(li.className || ''),
      };
    });
  },

  // ───────────────────────── reading ─────────────────────────
  phase() {
    const h1 = this.t(this.one('main h1'));
    if (this.section('Siegerehrung') || /SPIEL VORBEI/i.test(this.t(document.querySelector('main')).slice(0, 200))) return 'results';
    if (/^(Lobby )?Warteraum$/i.test(h1)) return 'lobby';
    if (this.questionEl()) return 'question';
    // One click leads on: old sound gate, or the error page "Hier hakt es gerade" (the game goes on behind it).
    if ((this.btn('Sound aktivieren') || this.btn('Nochmal versuchen')) && !this.one('ul[aria-label=Spieler]')) return 'sound-gate';
    if (this.one('ul[aria-label=Spieler]') && this.gridColumns().length) return 'board';
    return 'unknown';
  },

  lobbyCode() {
    const b = this.one('[aria-label="Lobby-Code kopieren"]');
    const code = this.t(b);
    if (/^[A-Z0-9]{4,8}$/.test(code)) return code;
    // Waiting room: the button's hidden text is "Lobby-Code ABC234 verbergen" once the code is shown.
    const shown = this.all('main button').map((x) => (x.textContent || '').match(/Lobby-Code ([A-Z0-9]{4,8}) verbergen/)).find((m) => m);
    return shown ? shown[1] : null;
  },

  gameListPlayers() {
    return this.all('ul[aria-label=Spieler] button').map((b) => {
      const nameEl = b.querySelector('span[title]');
      const scoreEl = b.querySelector('[data-testid=animated-score]');
      const txt = this.t(b);
      // Badge above the card: "Am Zug", "Antwortet" (the picker, question open), "Buzzer", "Gesperrt", "Richtig".
      const first = b.firstElementChild;
      const badge = first && first.tagName === 'SPAN' && !first.hasAttribute('data-decor') && !first.contains(nameEl) ? this.t(first) : '';
      return {
        name: nameEl ? nameEl.getAttribute('title') : txt,
        score: scoreEl ? parseInt(this.t(scoreEl).replace(/\u2212/g, '-').replace(/[^\d-]/g, ''), 10) || 0 : 0,
        isTurn: /^(Am Zug|Antwortet)$/i.test(badge) || /Am Zug/i.test(txt),
        hasBuzzed: /^Buzzer$/i.test(badge) || /Buzzer$/i.test(txt),
      };
    });
  },

  /**
   * Waiting room (host): ul[aria-label=Spieler] > li, name in span[title], status "bereit" / "noch nicht bereit",
   * button "Aktionen für <Name>". The host's own row "(Du)" has no such button; empty seats are aria-hidden.
   * Old: status "Bereit" / "Wartet..."; before that one button[aria-label="<Name> kicken"] per player.
   */
  lobbyPlayers() {
    const isHost = (li) => !li.querySelector('button[aria-label^="Aktionen für "]') && Array.from(li.querySelectorAll('span')).some((e) => this.t(e) === '(Du)');
    const list = this.all('main ul[aria-label=Spieler] > li').filter((li) => li.getAttribute('aria-hidden') !== 'true');
    const rows = list.filter((li) => !isHost(li));
    if (list.length && !rows.length) return [];
    if (rows.length) {
      return rows.map((li) => {
        const nameEl = li.querySelector('span[title]');
        const act = li.querySelector('button[aria-label^="Aktionen für "]');
        const name = nameEl ? nameEl.getAttribute('title') : act ? act.getAttribute('aria-label').replace(/^Aktionen für /, '') : this.t(li);
        return { name: name, score: 0, isTurn: false, hasBuzzed: false, ready: !/Wartet|nicht bereit/i.test(this.t(li)) };
      });
    }
    return this.all('button[aria-label$=" kicken"]').map((b) => {
      const name = b.getAttribute('aria-label').replace(/ kicken$/, '');
      const row = b.closest('li') || b.parentElement.parentElement;
      return { name: name, score: 0, isTurn: false, hasBuzzed: false, ready: !/Wartet/i.test(this.t(row)) };
    });
  },

  /**
   * Results screen ("Siegerehrung"): ol "Podest" (places 1–3) and ol "Weitere Spieler", name in span[title], score =
   * last number of the row. Old ("SPIEL VORBEI!"): name in div[title], score in the next sibling.
   */
  resultPlayers() {
    const out = [];
    this.all('[aria-label=Siegerehrung] ol > li').forEach((li) => {
      const name = li.querySelector('span[title]');
      const nums = Array.from(li.querySelectorAll('span')).filter((e) => !e.children.length && !e.title && /^[-\u2212]?\d+$/.test(this.t(e)));
      if (!name || !nums.length) return;
      out.push({ name: name.getAttribute('title'), score: parseInt(this.t(nums[nums.length - 1]).replace(/\u2212/g, '-'), 10), isTurn: false, hasBuzzed: false });
    });
    if (out.length) return out;
    this.all('main div[title]').forEach((el) => {
      const score = el.nextElementSibling;
      if (!score || !/^-?\d+$/.test(this.t(score))) return;
      out.push({ name: el.getAttribute('title'), score: parseInt(this.t(score), 10), isTurn: false, hasBuzzed: false });
    });
    return out;
  },

  gridColumns() {
    // A column is a flex container whose first child is the category header and
    // whose remaining children are point buttons ("100", "200", …). A played card has more text ("100, richtig
    // beantwortet von Ben") – since the relaunch every card is known by its data-question-id.
    const cols = [];
    const seen = new Set();
    this.all('main button').forEach((b) => {
      if (!b.hasAttribute('data-question-id') && !/^\d+$/.test(this.t(b))) return;
      const col = b.parentElement;
      if (!col || seen.has(col)) return;
      const header = col.firstElementChild;
      if (!header || header.tagName === 'BUTTON') return;
      seen.add(col);
      cols.push(col);
    });
    return cols;
  },

  grid() {
    const cells = [];
    this.gridColumns().forEach((col, c) => {
      const category = this.t(col.firstElementChild);
      Array.from(col.querySelectorAll(':scope > button')).forEach((b, r) => {
        cells.push({
          category: category,
          col: c,
          row: r,
          points: parseInt(this.t(b), 10) || 0,
          answered: b.getAttribute('title') === 'Frage wieder öffnen',
        });
      });
    });
    return cells;
  },

  boards() {
    const bs = this.all('main button').filter((b) => /^Board \d+/.test(this.t(b)));
    if (!bs.length) return { count: 1, active: 1 };
    const active = bs.findIndex((b) => b.getAttribute('aria-pressed') === 'true' || /from-btn-primary-from/.test(b.className));
    return { count: bs.length, active: active >= 0 ? active + 1 : 1 };
  },

  /** Title of the embedded video; null until it is loaded (YouTube's placeholder is the same for every video). */
  audioTitle(iframe) {
    const title = iframe && iframe.getAttribute('title');
    return title && title !== 'YouTube video player' ? title : null;
  },
  /** none = question without sound; loading = player not embedded yet; embedded = there, title unknown; ready. */
  audioStage() {
    const s = this.questionEl();
    if (!s || !(s.querySelector('iframe') || this.btn('Ton abspielen', s))) return 'none';
    const iframe = s.querySelector('iframe');
    if (!iframe) return s.querySelector('audio') ? 'ready' : 'loading';
    return this.audioTitle(iframe) ? 'ready' : 'embedded';
  },

  /**
   * Buzzer state from the status line of the question. "<Name> antwortet" = the picker answers first, "Buzzer ist
   * offen", "<Name> hat gebuzzert", "<Name> liegt falsch" / "Buzzer ist zu" (closed), "<Name> bekommt n Punkte" (solved).
   */
  buzzerState(s) {
    const old = this.section('Buzzer');
    const bt = this.t(old ? old.querySelector('p') : s.querySelector('[role=status] p'));
    const m = bt.match(/^(.+?) hat gebuzzert/i);
    if (m) return { status: 'buzzed', buzzedBy: m[1].trim() };
    if (/Warten auf Buzzer|Buzzer ist offen/i.test(bt)) return { status: 'open', buzzedBy: null };
    if (/gesperrt|antwortet$|liegt falsch$|Buzzer ist zu|bekommt -?\d+ Punkte?$/i.test(bt) || this.btn('Buzzer freigeben', old || s)) return { status: 'locked', buzzedBy: null };
    return { status: 'unknown', buzzedBy: null };
  },

  question() {
    const s = this.questionEl();
    if (!s) return null;
    const ps = Array.from(s.querySelectorAll('p'));
    const pointsEl = Array.from(s.querySelectorAll('span')).find((e) => /^\d+ Punkte?$/.test(this.t(e)));
    const options = this.choices(s);
    let text = '';
    let note = null;
    const solution = this.below(s, 'Lösung');
    if (solution) {
      const h2 = s.querySelector('h2');
      text = h2 ? this.mathT(h2) : '';
      // Multiple choice: "Lösung" = letter + text of the correct option, a separate "Notiz" may follow.
      const letterEl = solution.firstElementChild;
      const letter = options.length && letterEl && letterEl.tagName === 'SPAN' ? this.t(letterEl) : '';
      options.forEach((o) => (o.correct = o.correct || o.letter === letter));
      const v = this.mathT(options.length ? this.below(s, 'Notiz') : solution);
      note = v && !/^Keine hinterlegt$/i.test(v) ? v : null;
    } else {
      const noteLabel = ps.find((p) => /Richtige Antwort/i.test(this.t(p)));
      if (noteLabel) {
        const v = this.mathT(noteLabel.nextElementSibling);
        note = v && !/Keine Notiz hinterlegt/i.test(v) ? v : null;
      }
      const skip = /^(Richtige Antwort|Keine Notiz|Audio für diese Frage|YouTube Audio|Spieler hören)/i;
      const textEl = ps.find((p) => this.t(p) && !skip.test(this.t(p)) && p !== (noteLabel && noteLabel.nextElementSibling));
      text = textEl ? this.mathT(textEl) : '';
    }
    const iframe = s.querySelector('iframe');
    const imgs = this.questionImages(s);
    const target = this.one('[aria-label="Punkte vergeben"] strong');
    const holder = this.t(s.querySelector('[role=status] p')).match(/^(.+?) (antwortet|hat gebuzzert)$/);
    return {
      points: pointsEl ? parseInt(this.t(pointsEl), 10) : 0,
      text: text,
      note: note,
      options: options,
      imageUrls: imgs.map((i) => this.realImageUrl(i.getAttribute('src'))),
      imagesLoaded: imgs.map((i) => (i.complete ? i.naturalWidth > 0 : null)),
      audio: {
        present: !!(iframe || s.querySelector('audio') || this.btn('Ton abspielen', s) || this.btn('Ton anhalten', s) || ps.some((p) => /Audio für diese Frage/i.test(this.t(p)))),
        title: this.audioTitle(iframe),
        playing: !!(this.btn('Ton anhalten', s) || this.btn('Pause', s)),
      },
      buzzer: this.buzzerState(s),
      pointTarget: target ? this.t(target) : holder ? holder[1] : null,
    };
  },

  readState() {
    const phase = this.phase();
    const startBtn = this.all('main button').find((b) => /^(Spiel starten|Warte auf Spieler)/.test(this.t(b)));
    let ready = null;
    if (phase === 'lobby') {
      const lp = this.lobbyPlayers();
      ready = { ready: lp.filter((p) => p.ready).length, total: lp.length };
    }
    const d = this.dialogEl();
    return {
      phase: phase,
      url: location.href,
      lobbyCode: this.lobbyCode(),
      players: phase === 'lobby' ? this.lobbyPlayers() : phase === 'results' ? this.resultPlayers() : this.gameListPlayers(),
      ready: ready,
      canStart: !!startBtn && !startBtn.disabled && /^Spiel starten/.test(this.t(startBtn)),
      boards: this.boards(),
      grid: phase === 'board' || phase === 'question' ? this.grid() : [],
      question: this.question(),
      dialog: d ? this.t(d).slice(0, 300) : null,
    };
  },

  /** Full-resolution image data for vision (data: URIs are not sent with every poll). */
  imageData(index) {
    const s = this.questionEl();
    const img = s && this.questionImages(s)[index || 0];
    if (!img) return null;
    const src = img.getAttribute('src');
    if (src && src.startsWith('data:')) return src;
    return this.realImageUrl(src);
  },

  // ───────────────────────── actions ─────────────────────────
  revealCode() {
    if (this.lobbyCode()) return { ok: true };
    return this.click('Lobby-Code anzeigen', null, 'prefix');
  },
  closeLobby() {
    return this.click('Lobby schließen');
  },
  startGame() {
    return this.click('Spiel starten', null, 'prefix');
  },
  passSoundGate() {
    return this.click(this.btn('Nochmal versuchen') ? 'Nochmal versuchen' : 'Sound aktivieren');
  },
  selectBoard(n) {
    const b = this.all('main button').find((x) => new RegExp('^Board ' + n + '\\b').test(this.t(x)));
    if (!b) return { ok: false, error: 'board ' + n + ' not found' };
    b.click();
    return { ok: true };
  },
  openCell(col, row) {
    const c = this.gridColumns()[col];
    const b = c && c.querySelectorAll(':scope > button')[row];
    if (!b) return { ok: false, error: 'cell not found ' + col + '/' + row };
    b.click();
    return { ok: true };
  },
  selectPlayer(name) {
    const b = this.all('ul[aria-label=Spieler] button').find((x) => {
      const n = x.querySelector('span[title]');
      return n && n.getAttribute('title') === name;
    });
    if (!b) return { ok: false, error: 'player not found: ' + name };
    b.click();
    return { ok: true };
  },
  hasQuickAward() {
    return !!this.section('Punkte vergeben');
  },
  /** Old: quick award via "Punkte vergeben" (only full / half amounts of the open question). */
  quickAward(name, delta) {
    const sec = this.section('Punkte vergeben');
    if (!sec) return { ok: false, error: 'no points section' };
    const label = delta >= 0 ? delta + ' Punkte an ' + name : Math.abs(delta) + ' Punkte von ' + name + ' abziehen';
    return this.click(label, sec);
  },
  openManualPoints() {
    return this.click('Punkte');
  },
  /** Manual points dialog – arbitrary amounts. Call openManualPoints() first. */
  manualAward(name, delta) {
    const d = this.dialogEl();
    if (!d) return { ok: false, error: 'manual dialog not open' };
    const input = d.querySelector('input[aria-label="Punkte für ' + name + '"]');
    if (!input) return { ok: false, error: 'no input for ' + name };
    this.setInput(input, Math.abs(delta));
    let el = input.parentElement;
    while (el && el !== d && !Array.from(el.querySelectorAll('button')).some((b) => /Hinzufügen/.test(b.textContent))) el = el.parentElement;
    const b = Array.from((el || d).querySelectorAll('button')).find((x) => (delta >= 0 ? /Hinzufügen/ : /Abziehen/).test(x.textContent));
    if (!b) return { ok: false, error: 'no add/subtract button' };
    b.click();
    return { ok: true };
  },
  closeDialog() {
    return this.click('Schließen');
  },
  /**
   * Shows the verdict to everybody; the points were given before (manualAward). Since the relaunch "Richtig +100" /
   * "Falsch −50" give points themselves. "Falsch" can do it without: penalty "Keine" (setNoPenalty() first) – it also
   * locks the player's buzzer. "Richtig" always gives points, so there is nothing to click for it.
   */
  animate(kind) {
    const old = this.section('Animation für alle');
    if (old) return this.click(kind, old);
    const s = this.questionEl();
    const b = s && this.all('button', s).find((x) => /^Falsch\b/.test(this.t(x)));
    if (kind !== 'Falsch' || !b) return { ok: true };
    if (this.t(b) !== 'Falsch') return { ok: false, error: 'penalty is not off: ' + this.t(b) };
    b.click();
    return { ok: true };
  },
  /** needed: false = nothing to do (old markup, or nobody is answering). */
  setNoPenalty() {
    const s = this.questionEl();
    const b = s && this.btn('Keine', this.one('[role=group][aria-label^="Strafe"]', s) || document.createElement('div'));
    if (!b) return { ok: true, needed: false };
    if (b.getAttribute('aria-pressed') !== 'true') b.click();
    return { ok: true, needed: true };
  },
  releaseBuzzer() {
    return this.click('Buzzer freigeben', this.section('Buzzer') || this.questionEl());
  },
  resetBuzzer() {
    return this.click('Buzzer zurücksetzen', this.section('Buzzer') || this.questionEl());
  },
  /** Countdown lengths the question offers ("5 Sekunden", …); null = old timer, takes any number. */
  timerPresets() {
    if (this.section('Timer')) return null;
    const g = this.section('Countdown starten');
    return g ? this.all('button', g).map((b) => parseInt(b.getAttribute('aria-label') || this.t(b), 10)).filter((n) => n > 0) : [];
  },
  startTimer(sec) {
    const g = this.section('Countdown starten');
    if (g) return this.click(sec + ' Sekunden', g);
    const s = this.section('Timer');
    if (!s) return { ok: false, error: 'no timer' };
    if (this.btn('Stopp', s)) return { ok: false, error: 'timer running' };
    const preset = this.btn(sec + ' s', s);
    if (preset) preset.click();
    else this.setInput(s.querySelector('input'), sec);
    return this.click('Start', s);
  },
  stopTimer() {
    const q = this.questionEl();
    if (q && this.btn('Anhalten', q)) return this.click('Anhalten', q);
    const s = this.section('Timer');
    return s && this.btn('Stopp', s) ? this.click('Stopp', s) : { ok: true };
  },
  playAudio() {
    const s = this.questionEl();
    if (!s) return { ok: false, error: 'no question' };
    if (this.btn('Ton anhalten', s) || this.btn('Pause', s)) return { ok: true };
    return this.click(this.btn('Ton abspielen', s) ? 'Ton abspielen' : 'Abspielen', s);
  },
  stopAudio() {
    const s = this.questionEl();
    const label = ['Ton anhalten', 'Stop'].find((l) => s && this.btn(l, s));
    return label ? this.click(label, s) : { ok: true };
  },
  closeQuestion() {
    return this.click('Frage schließen', null, 'prefix');
  },
  endGame() {
    return this.click('Spiel beenden');
  },
  confirmEnd() {
    const d = this.dialogEl();
    if (!d) return { ok: false, error: 'no dialog' };
    return this.click(this.btn('Ja, beenden', d) ? 'Ja, beenden' : 'Spiel beenden', d);
  },
  confirmDialog(label) {
    const d = this.dialogEl();
    if (!d) return { ok: false, error: 'no dialog' };
    return this.click(label, d, 'prefix');
  },
});
