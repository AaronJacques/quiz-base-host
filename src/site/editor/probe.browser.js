/*
 * In-page probe for the quiz-base.de account menu, the Tafelquiz BOARD EDITOR
 * (`/configure-lobby?format=tafelquiz`, one page since the relaunch of 26.12.2026) and "Meine Boards".
 *
 * Same rules as src/site/tafelquiz/probe.browser.js: plain browser JavaScript,
 * one `({ ... })` object-literal expression, synchronous methods, JSON-serialisable
 * return values, no template literals with ${}.
 *
 * All DOM knowledge about the editor lives here (plus docs/SITE-NOTES.md).
 * Never reads e-mail addresses, passwords or tokens – the account check only
 * looks for fixed menu labels.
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
  norm(s) {
    return (s || '').replace(/\s+/g, ' ').trim();
  },
  btn(label, root, mode) {
    const bs = this.all('button', root || document);
    return (
      bs.find((b) => this.norm(b.getAttribute('aria-label')) === label) ||
      bs.find((b) => this.norm(b.textContent) === label) ||
      (mode === 'prefix' ? bs.find((b) => this.norm(b.textContent).startsWith(label)) : null) ||
      null
    );
  },
  click(label, root, mode) {
    const b = this.btn(label, root, mode);
    if (!b) return { ok: false, error: 'Button fehlt: ' + label };
    if (b.disabled) return { ok: false, error: 'Button gesperrt: ' + label };
    b.click();
    return { ok: true };
  },
  setInput(input, value) {
    const proto = Object.getPrototypeOf(input);
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  },
  dialogEl() {
    const d = this.one('[role=dialog],[role=alertdialog]');
    if (d) return d;
    const backdrop = document.querySelector('[data-testid=dialog-backdrop]');
    return backdrop ? backdrop.parentElement : null;
  },
  // ───────────────────────── account ─────────────────────────
  /**
   * Since the relaunch of 26.12.2026 the header shows EITHER "Anmelden" (logged out, opens a dialog with the login form)
   * OR the avatar button "Benutzermenü" / "Benutzermenü, neue Nachrichten" (logged in, opens the menu).
   * Old: always one button "Benutzermenu" (with u) whose menu held the login form when logged out.
   */
  menuButton() {
    return this.one('button[aria-label^="Benutzermen"]');
  },
  /** Opens/closes the user menu, or the login dialog when logged out ("the menu" for everything below). */
  toggleMenu() {
    const pass = this.one('input[type=password]');
    const dlg = pass && pass.closest('[role=dialog]');
    const b = dlg ? this.btn('Schließen', dlg) : this.menuButton() || this.btn('Anmelden', document.querySelector('header') || undefined);
    if (!b) return { ok: false, error: 'Benutzermenü fehlt' };
    b.click();
    return { ok: true };
  },
  /**
   * Login state from the OPEN user menu or login dialog: logged out = a password field, logged in = one of the
   * fixed account labels. Returns only those labels, never names or e-mails. A login dialog still open while the
   * header already shows the avatar button (session renewed meanwhile) counts as logged in.
   */
  account() {
    const known = ['Abmelden', 'Ausloggen', 'Meine Boards', 'Profil', 'Mein Profil', 'Einstellungen'];
    const labels = this.all('a, button, [role=menuitem]').map((e) => this.norm(e.textContent));
    const found = known.filter((k) => labels.indexOf(k) >= 0);
    const loginForm = !!this.one('input[type=password]');
    if (loginForm && this.one('button[aria-label^="Benutzermenü"]')) return { menuOpen: true, loggedIn: true, labels: found };
    const menuOpen = loginForm || found.length > 0;
    return { menuOpen: menuOpen, loggedIn: menuOpen ? !loginForm && found.length > 0 : null, labels: found };
  },

  /**
   * The login form of the OPEN user menu (logged out): input[type=email], input[type=password], button "Anmelden".
   * Writes the given values (the bot's own credentials from its environment) and never reads any field back.
   */
  fillLogin(email, password) {
    const mail = this.one('input[type=email]');
    const pass = this.one('input[type=password]');
    if (!mail || !pass) return { ok: false, error: 'Login-Formular fehlt' };
    this.setInput(mail, email);
    this.setInput(pass, password);
    return { ok: true };
  },
  submitLogin() {
    const pass = this.one('input[type=password]');
    if (!pass) return { ok: false, error: 'Login-Formular fehlt' };
    const form = pass.closest('form');
    const b = this.btn('Anmelden', form || undefined) || this.btn('Anmelden');
    if (!b) return { ok: false, error: 'Button fehlt: Anmelden' };
    if (b.disabled) return { ok: false, error: 'Button gesperrt: Anmelden' };
    b.click();
    return { ok: true };
  },
  /** After "Anmelden": is the form still there, and does it show an error? Returns only fixed words, no field values. */
  loginOutcome() {
    const pass = this.one('input[type=password]');
    if (!pass) return { form: false, rejected: false };
    const box = pass.closest('form') || (pass.parentElement && pass.parentElement.parentElement) || document.body;
    const text = this.t(box);
    return { form: true, rejected: /falsch|ungültig|ungueltig|invalid|nicht korrekt|incorrect|fehlgeschlagen|stimmen nicht/i.test(text) };
  },

  // ───────────────────────── editor: reading ─────────────────────────
  // Left section[aria-label=Board]: "Größe", with two rounds a switch, then the tiles (button[data-tile=<id>]): one per
  // category, followed by its questions. Only questions have an aria-label ("<category>, <points>: <text>").
  // Right: a panel for the pressed tile.
  // A narrow window hides one of the two, so nothing here asks for visibility.
  boardEl() {
    return document.querySelector('main section[aria-label="Board"]');
  },
  /** The right panel. Its aria-label is the category name, which may be "Board" too – hence by position. */
  panelEl() {
    const board = this.boardEl();
    return (board && Array.from(document.querySelectorAll('main section')).find((s) => s !== board)) || null;
  },
  text(el) {
    return el ? this.norm(el.textContent) : '';
  },
  pressed(el) {
    return !!el && el.getAttribute('aria-pressed') === 'true';
  },
  group(label, root) {
    const g = root && root.querySelector('[role=group][aria-label="' + label + '"]');
    return g ? Array.from(g.querySelectorAll('button')) : [];
  },
  /** Input/textarea of the panel by its <label> text. */
  field(labels) {
    const p = this.panelEl();
    const l = p && Array.from(p.querySelectorAll('label')).find((x) => labels.indexOf(this.text(x)) >= 0);
    return l ? document.getElementById(l.getAttribute('for')) : null;
  },
  roundButtons() {
    return this.group('Runde', this.boardEl());
  },
  /** The categories of the shown round with their tiles. */
  columns() {
    const board = this.boardEl();
    const out = [];
    if (!board) return out;
    for (const el of board.querySelectorAll('button[data-tile]')) {
      if (!el.hasAttribute('aria-label')) {
        out.push({ el: el, cells: [] });
      } else if (out.length) {
        const spans = el.querySelectorAll('span');
        const text = this.text(spans[spans.length - 1]);
        out[out.length - 1].cells.push({ el: el, points: parseInt(this.text(spans[0]), 10) || null, text: text === 'Frage fehlt' ? '' : text });
      }
    }
    return out;
  },
  /** Which panel is open: 'size', 'category', 'question' or null. */
  panelKind() {
    const p = this.panelEl();
    if (!p) return null;
    if (this.group('Runden', p).length) return 'size';
    if (this.group('Art der Antwort', p).length) return 'question';
    return this.field(['Name']) ? 'category' : null;
  },
  state() {
    const cols = this.columns();
    const kind = this.panelKind();
    const rounds = this.roundButtons();
    const panel = this.panelEl();
    let selected = null;
    cols.forEach((c, ci) => {
      if (this.pressed(c.el)) selected = { category: ci, row: null };
      c.cells.forEach((q, qi) => {
        if (this.pressed(q.el)) selected = { category: ci, row: qi };
      });
    });
    const roundName = kind === 'size' ? this.field(['Name von Runde 1', 'Name von Runde 2']) : null;
    const catName = kind === 'category' ? this.field(['Name']) : null;
    const title = document.querySelector('main input[placeholder="Name des Boards"]');
    const desc = document.querySelector('main input[placeholder="Beschreibung (optional)"]');
    return {
      ready: cols.length > 0,
      rounds: rounds.length || 1,
      round: Math.max(0, rounds.findIndex((b) => this.pressed(b))) + 1,
      columns: cols.map((c) => ({ name: this.text(c.el), cells: c.cells.map((q) => ({ points: q.points, text: q.text })) })),
      panel: kind,
      selected: selected,
      roundName: roundName ? roundName.value : null,
      categoryName: catName ? catName.value : null,
      question: kind === 'question' ? this.questionInfo(panel) : null,
      // Only shown when logged in.
      meta: title ? { title: title.value, description: desc ? desc.value : '' } : null,
    };
  },
  questionInfo(panel) {
    const q = this.field(['Frage']);
    const mc = this.pressed(this.group('Art der Antwort', panel).find((b) => this.text(b) === 'Vier Antworten'));
    // "Lösung" with a free answer, "Notiz" next to four answers – only the host sees both.
    const note = this.field(['Lösung', 'Notiz']);
    const correct = this.correctButtons(panel).findIndex((b) => this.pressed(b));
    const more = this.btnIn(panel, 'Mehr Punkte');
    return {
      text: q ? q.value : '',
      points: more ? parseInt(this.text(more.previousElementSibling), 10) || null : null,
      mc: mc,
      note: note ? note.value : '',
      options: mc ? this.optionInputs(panel).map((i) => i.value) : [],
      correct: mc && correct >= 0 ? correct : null,
    };
  },
  optionInputs(panel) {
    return Array.from(panel.querySelectorAll('[role=group][aria-label="Antworten"] input'));
  },
  correctButtons(panel) {
    return this.group('Antworten', panel).filter((b) => / ist richtig$/.test(b.getAttribute('aria-label') || ''));
  },
  /** Button by aria-label or text, visible or not. */
  btnIn(root, label) {
    return (root && Array.from(root.querySelectorAll('button')).find((b) => this.norm(b.getAttribute('aria-label')) === label || this.text(b) === label)) || null;
  },

  // ───────────────────────── editor: actions ─────────────────────────
  press(el, what) {
    if (!el) return { ok: false, error: what + ' fehlt' };
    if (el.disabled) return { ok: false, error: what + ' ist gesperrt' };
    el.click();
    return { ok: true };
  },
  type(el, value, what) {
    if (!el) return { ok: false, error: what + ' fehlt' };
    this.setInput(el, value);
    return { ok: true };
  },
  openSize() {
    const board = this.boardEl();
    return this.press(board && Array.from(board.querySelectorAll('button:not([data-tile])')).find((b) => this.text(b) === 'Größe'), '„Größe“');
  },
  setRounds(n) {
    return this.press(this.group('Runden', this.panelEl())[n - 1], 'Rundenzahl');
  },
  selectRound(n) {
    return this.press(this.roundButtons()[n - 1], 'Runde ' + n);
  },
  setRoundName(value) {
    return this.type(this.field(['Name von Runde 1', 'Name von Runde 2']), value, 'Name der Runde');
  },
  /** One click on the steppers of "Größe": categories of the shown round, questions of all its categories. */
  changeCategories(delta) {
    return this.press(this.btnIn(this.panelEl(), delta > 0 ? 'Mehr Kategorien' : 'Weniger Kategorien'), 'Kategorien-Zähler');
  },
  changeRows(delta) {
    return this.press(this.btnIn(this.panelEl(), delta > 0 ? 'Mehr Fragen' : 'Weniger Fragen'), 'Fragen-Zähler');
  },
  openCategory(c) {
    const col = this.columns()[c];
    return this.press(col && col.el, 'Kategorie ' + (c + 1));
  },
  setCategoryName(value) {
    return this.type(this.panelKind() === 'category' ? this.field(['Name']) : null, value, 'Kategoriename');
  },
  openQuestion(c, r) {
    const col = this.columns()[c];
    return this.press(col && col.cells[r] && col.cells[r].el, 'Frage ' + (r + 1) + ' in Kategorie ' + (c + 1));
  },
  setQuestionText(value) {
    return this.type(this.field(['Frage']), value, 'Fragefeld');
  },
  setMc(on) {
    return this.press(this.group('Art der Antwort', this.panelEl()).find((b) => this.text(b) === (on ? 'Vier Antworten' : 'Freie Antwort')), 'Art der Antwort');
  },
  setNote(value) {
    return this.type(this.field(['Lösung', 'Notiz']), value, 'Lösungsfeld');
  },
  setOption(k, value) {
    const p = this.panelEl();
    return this.type(p && this.optionInputs(p)[k], value, 'Antwort ' + (k + 1));
  },
  setCorrect(k) {
    const p = this.panelEl();
    return this.press(p && this.correctButtons(p)[k], 'Richtige Antwort ' + (k + 1));
  },
  /** One click on the points stepper (50 per click, 50–10000). */
  changePoints(delta) {
    return this.press(this.btnIn(this.panelEl(), delta > 0 ? 'Mehr Punkte' : 'Weniger Punkte'), 'Punkte-Zähler');
  },

  // ───────────────────────── saving ─────────────────────────
  // Logged in, name and description sit in the page header. "Speichern" saves a private draft ("Entwurf") and puts
  // its id into the URL (&board=<uuid>); saving again updates that board. Logged out it opens the login dialog.
  setMeta(field, value) {
    const el = document.querySelector('main input[placeholder="' + (field === 'title' ? 'Name des Boards' : 'Beschreibung (optional)') + '"]');
    return this.type(el, value, field === 'title' ? 'Name des Boards' : 'Beschreibung');
  },
  clickSave() {
    return this.press(this.btnIn(document.querySelector('main'), 'Speichern'), '„Speichern“');
  },
  /** boardId = saved. error: only quiz-base's fixed messages, never other page text. */
  saveResult() {
    const id = new URLSearchParams(location.search).get('board');
    const text = this.text(document.body);
    const errors = ['Fehler beim Speichern des Boards', 'Das Board konnte so nicht gespeichert werden', 'Gib dem Board einen Namen'];
    return { boardId: id && /^[0-9a-f-]{36}$/i.test(id) ? id : null, error: errors.find((e) => text.indexOf(e) >= 0) || null };
  },

  // ───────────────────────── "Meine Boards" (/profil/boards) ─────────────────────────
  // ul[aria-label=Boards][aria-busy] > li: a[href="/profil/boards/edit/<uuid>"] with the name as first text and a
  // status (Entwurf / In Prüfung / Veröffentlicht), button "Lobby erstellen", button[aria-label="Mehr Optionen"] →
  // [role=menu] with Bearbeiten · Lobby erstellen · Umbenennen · Veröffentlichen · Duplizieren · Löschen.
  boardCards() {
    return this.all('main ul[aria-label="Boards"] > li')
      .map((li) => {
        const a = li.querySelector('a[href*="/profil/boards/edit/"]');
        const menu = li.querySelector('button[aria-label="Mehr Optionen"]');
        if (!a || !menu) return null;
        // Leaf spans with text (the first span only holds an icon).
        const spans = Array.from(a.querySelectorAll('span')).filter((s) => !s.children.length).map((s) => this.text(s)).filter((x) => x);
        return { menu: menu, info: { name: spans[0] || '', status: spans.slice(1).find((x) => /^(Entwurf|In Prüfung|Veröffentlicht)$/.test(x)) || null } };
      })
      .filter((c) => c);
  },
  myBoards() {
    const main = document.querySelector('main');
    const list = main && main.querySelector('ul[aria-label="Boards"]');
    return {
      loaded: list ? list.getAttribute('aria-busy') !== 'true' : /Noch keine Boards/.test(this.t(main)),
      boards: this.boardCards().map((c) => c.info),
    };
  },
  /** Opens the "Mehr Optionen" menu of the first card with exactly this name. */
  openBoardMenu(name) {
    const want = this.norm(name).toLowerCase();
    const c = this.boardCards().find((x) => this.norm(x.info.name).toLowerCase() === want);
    if (!c) return { ok: false, error: 'Board nicht in „Meine Boards“: ' + name };
    if (c.menu.getAttribute('aria-expanded') !== 'true') c.menu.click();
    return { ok: true };
  },
  clickMenuItem(label) {
    const item = this.all('[role=menuitem]').find((m) => this.norm(m.innerText || m.textContent) === label);
    if (!item) return { ok: false, error: 'Menüpunkt fehlt: ' + label };
    if (item.disabled) return { ok: false, error: 'Menüpunkt gesperrt: ' + label };
    item.click();
    return { ok: true };
  },
  /** Confirm dialog (e.g. "Board löschen?" → "Löschen"). */
  confirmDialog(label) {
    const d = this.dialogEl();
    if (!d) return { ok: false, error: 'Bestätigungsdialog fehlt' };
    return this.click(label, d);
  },
})
