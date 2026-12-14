// Expense Manager server (Cloudflare Worker + one SQLite-backed Durable Object).
// The Worker checks the PIN and passes requests to the Store, which keeps
// all expenses and categories in its own private SQLite database.
import { DurableObject } from "cloudflare:workers";

const DEFAULT_CATEGORIES = ["Travel", "Rent", "Food", "Groceries", "Domestic Help", "Bills", "Shopping", "Health"];
const DEFAULT_INCOME = ["Salary", "Freelance", "Interest", "Other"];
const KINDS = ["expense", "income", "cardpay"];   // cardpay = paying a credit card bill (leaves the bank, isn't spending)
const PAY_MODES = ["UPI", "Debit card", "Auto-debit"];
const MODES = ["UPI", "Credit card", "Debit card", "Cash", "Auto-debit"];
// The two people in the house. Each has their own PIN (a Cloudflare secret).
const USERS = [
  { id: "shivam", name: "Shivam", pinVar: "APP_PIN" },
  { id: "wife", name: "Wife", pinVar: "APP_PIN_WIFE" },
];
const USER_IDS = USERS.map((u) => u.id);
const MAX_FAILS = 5;               // wrong PINs allowed before a lockout
const LOCK_MS = 15 * 60 * 1000;    // first lockout; each further one doubles (15 min, 30, 1 h, 2 h … up to 24 h)
const LOCK_MAX_MS = 24 * 3600 * 1000;

export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS expenses (
      id TEXT PRIMARY KEY, ts INTEGER NOT NULL, amount INTEGER NOT NULL,
      category TEXT NOT NULL, mode TEXT NOT NULL, note TEXT NOT NULL DEFAULT '')`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS expenses_ts ON expenses (ts)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS categories (
      name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'expense', budget INTEGER NOT NULL DEFAULT 0,
      pos INTEGER NOT NULL, PRIMARY KEY (kind, name))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    // v2: income. Each entry and category gets a kind ("expense" or "income").
    const hasKind = (t) => this.sql.exec(`PRAGMA table_info(${t})`).toArray().some((c) => c.name === "kind");
    if (!hasKind("expenses")) this.sql.exec(`ALTER TABLE expenses ADD COLUMN kind TEXT NOT NULL DEFAULT 'expense'`);
    if (!hasKind("categories")) {
      // a category name may now exist once per kind
      this.sql.exec(`CREATE TABLE categories2 (name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'expense',
        budget INTEGER NOT NULL DEFAULT 0, pos INTEGER NOT NULL, PRIMARY KEY (kind, name))`);
      this.sql.exec(`INSERT INTO categories2 (name, kind, budget, pos) SELECT name, 'expense', budget, pos FROM categories`);
      this.sql.exec(`DROP TABLE categories`);
      this.sql.exec(`ALTER TABLE categories2 RENAME TO categories`);
    }
    const seed = (kind, names) => {
      const n = this.sql.exec(`SELECT COUNT(*) AS n FROM categories WHERE kind = ?`, kind).one().n;
      if (n === 0) names.forEach((name, i) =>
        this.sql.exec(`INSERT INTO categories (name, kind, budget, pos) VALUES (?, ?, 0, ?)`, name, kind, i));
    };
    // v3: "Card" was split into Credit card / Debit card; old card entries were debit.
    this.sql.exec(`UPDATE expenses SET mode = 'Debit card' WHERE mode = 'Card'`);
    seed("expense", DEFAULT_CATEGORIES);
    seed("income", DEFAULT_INCOME);
    // v4: two people. Every entry has an owner; budgets are per person.
    const hasOwner = this.sql.exec(`PRAGMA table_info(expenses)`).toArray().some((c) => c.name === "owner");
    if (!hasOwner) this.sql.exec(`ALTER TABLE expenses ADD COLUMN owner TEXT NOT NULL DEFAULT 'shivam'`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS budgets (owner TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
      amount INTEGER NOT NULL, PRIMARY KEY (owner, kind, name))`);
    // v5: repeating entries. A "series" adds the same entry every month on the same day.
    const cols = this.sql.exec(`PRAGMA table_info(expenses)`).toArray().map((c) => c.name);
    if (!cols.includes("series_id")) this.sql.exec(`ALTER TABLE expenses ADD COLUMN series_id TEXT`);
    if (!cols.includes("month_key")) this.sql.exec(`ALTER TABLE expenses ADD COLUMN month_key TEXT`);
    // v6: when each entry was last saved (added or edited). Older entries have none.
    if (!cols.includes("updated_at")) this.sql.exec(`ALTER TABLE expenses ADD COLUMN updated_at INTEGER`);
    // v7: credit cards. A card spend or bill payment says which card; bills hold each statement's final amount.
    if (!cols.includes("card_id")) this.sql.exec(`ALTER TABLE expenses ADD COLUMN card_id TEXT`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
      stmt_day INTEGER NOT NULL, pos INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS bills (id TEXT PRIMARY KEY, owner TEXT NOT NULL, card_id TEXT NOT NULL,
      stmt_ts INTEGER NOT NULL, amount INTEGER NOT NULL, spends INTEGER NOT NULL DEFAULT 0, start INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS series (id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL,
      amount INTEGER NOT NULL, category TEXT NOT NULL, mode TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      day INTEGER NOT NULL, start_ts INTEGER NOT NULL, until_ts INTEGER, active INTEGER NOT NULL DEFAULT 1,
      skips TEXT NOT NULL DEFAULT '[]')`);
    const scols = this.sql.exec(`PRAGMA table_info(series)`).toArray().map((c) => c.name);
    if (!scols.includes("card_id")) this.sql.exec(`ALTER TABLE series ADD COLUMN card_id TEXT`);
    if (this.meta("v4", "") !== "done") {
      // the budgets set so far were Shivam's
      this.sql.exec(`INSERT OR IGNORE INTO budgets (owner, kind, name, amount)
        SELECT 'shivam', kind, name, budget FROM categories WHERE budget > 0`);
      this.setMeta("v4", "done");
    }
    // v8: simple card dues (one number per person) replaces per-card bills. What each person owed on their
    // cards at the switch becomes their starting dues; card spends from then on add to it, payments take it down.
    if (this.meta("v8", "") !== "done") {
      const now = Date.now();
      for (const u of USERS) {
        const mine = this.listCards().filter((c) => c.owner === u.id);
        if (mine.length && !this.meta("dues:" + u.id, ""))
          this.setMeta("dues:" + u.id, JSON.stringify({ amount: mine.reduce((t, c) => t + c.due + c.unbilled, 0), ts: now }));
      }
      this.setMeta("v8", "done");
    }
  }
  // ---- card dues (simple) ----
  // dues = starting amount + card spends since then − bills paid since then − cashback since then
  listDues() {
    const one = (q, ...a) => (this.sql.exec(q, ...a).toArray()[0] || {}).v || 0;
    return USERS.map((u) => {
      const st = this.meta("dues:" + u.id, "");
      if (!st) return { owner: u.id, set: false, amount: 0 };
      const { amount, ts } = JSON.parse(st);
      const spends = one(`SELECT SUM(amount) AS v FROM expenses WHERE owner = ? AND kind = 'expense' AND mode = 'Credit card' AND ts > ?`, u.id, ts);
      const paid = one(`SELECT SUM(amount) AS v FROM expenses WHERE owner = ? AND kind = 'cardpay' AND ts > ?`, u.id, ts);
      const cashback = -one(`SELECT SUM(amount) AS v FROM expenses WHERE owner = ? AND kind = 'cardadj' AND id LIKE 'cb-%' AND ts > ?`, u.id, ts);
      return { owner: u.id, set: true, start: amount, since: ts, amount: amount + spends - paid - cashback };
    });
  }
  setDues(owner, amount) { this.setMeta("dues:" + owner, JSON.stringify({ amount, ts: Date.now() })); return this.listDues(); }

  meta(k, fallback) {
    const row = this.sql.exec(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0];
    return row ? row.v : fallback;
  }
  setMeta(k, v) {
    this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, String(v));
  }

  // Returns "ok", "wrong" or "locked". `match` is computed by the Worker.
  recordPin(match, now) {
    const lockUntil = Number(this.meta("lockUntil", 0));
    if (lockUntil > now) return "locked";
    if (match) { this.setMeta("fails", 0); this.setMeta("locks", 0); return "ok"; }
    const fails = Number(this.meta("fails", 0)) + 1;
    if (fails >= MAX_FAILS) {
      const locks = Number(this.meta("locks", 0));
      this.setMeta("fails", 0); this.setMeta("locks", locks + 1);
      this.setMeta("lockUntil", now + Math.min(LOCK_MAX_MS, LOCK_MS * 2 ** locks));
      return "locked";
    }
    this.setMeta("fails", fails);
    return "wrong";
  }

  // Category names are shared by the house; each person has their own budget per category.
  listCategories(kind) {
    const rows = this.sql.exec(`SELECT name FROM categories WHERE kind = ? ORDER BY pos`, kind).toArray();
    const budgets = this.sql.exec(`SELECT owner, name, amount FROM budgets WHERE kind = ?`, kind).toArray();
    return rows.map((r) => {
      const b = {};
      USER_IDS.forEach((u) => { b[u] = 0; });
      budgets.filter((x) => x.name === r.name).forEach((x) => { b[x.owner] = x.amount; });
      return { name: r.name, budgets: b };
    });
  }
  saveCategories(kind, list, owner) {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`DELETE FROM categories WHERE kind = ?`, kind);
      list.forEach((c, i) => this.sql.exec(`INSERT INTO categories (name, kind, budget, pos) VALUES (?, ?, 0, ?)`, c.name, kind, i));
      // this person's budgets are replaced; others keep theirs (unless the category was removed)
      this.sql.exec(`DELETE FROM budgets WHERE kind = ? AND owner = ?`, kind, owner);
      list.forEach((c) => { if (c.budget > 0) this.sql.exec(`INSERT INTO budgets (owner, kind, name, amount) VALUES (?, ?, ?, ?)`, owner, kind, c.name, c.budget); });
      this.sql.exec(`DELETE FROM budgets WHERE kind = ? AND name NOT IN (SELECT name FROM categories WHERE kind = ?)`, kind, kind);
    });
    return this.listCategories(kind);
  }

  listExpenses(from, to) {
    return this.sql.exec(`SELECT id, ts, amount, category, mode, note, kind, owner, series_id, month_key, updated_at, card_id FROM expenses
      WHERE ts >= ? AND ts < ? ORDER BY ts DESC`, from, to).toArray();
  }
  // Display names: each person can rename themselves in Settings.
  names() {
    return Object.fromEntries(USERS.map((u) => [u.id, this.meta("name:" + u.id, u.name)]));
  }
  setName(id, name) {
    this.setMeta("name:" + id, name);
    return this.names();
  }
  // The day each person's month starts (1–28), e.g. salary day.
  starts() {
    return Object.fromEntries(USERS.map((u) => [u.id, Number(this.meta("start:" + u.id, 1))]));
  }
  themes() {
    return Object.fromEntries(USERS.map((u) => [u.id, this.meta("theme:" + u.id, "dark")]));
  }
  setTheme(id, t) {
    this.setMeta("theme:" + id, t);
    return this.themes();
  }
  setStart(id, day) {
    this.setMeta("start:" + id, day);
    return this.starts();
  }
  ownerOf(id) {
    const row = this.sql.exec(`SELECT owner FROM expenses WHERE id = ?`, id).toArray()[0];
    return row ? row.owner : null;
  }
  row(id) { return this.sql.exec(`SELECT * FROM expenses WHERE id = ?`, id).toArray()[0] || null; }
  // Saves an entry. Returns "ok", "forbidden" (someone else's) or "locked" (a past month of a repeating entry).
  // repeat: true = start repeating monthly (until = last date or null), false = stop repeating, undefined = no change.
  addExpense(e, owner, repeat, until) {
    const old = this.row(e.id);
    if (old && old.owner !== owner) return "forbidden";
    if (e.card_id && !this.card(e.card_id, owner)) return "badcard";
    if (old && old.kind === "cardadj") return "forbidden";
    if (old && old.series_id && old.month_key < ymOf(Date.now())) return "locked";
    let sid = old ? old.series_id : null;
    // Same id twice (an offline retry or an edit) just overwrites, so nothing is doubled.
    this.sql.exec(`INSERT INTO expenses (id, ts, amount, category, mode, note, kind, owner, series_id, month_key, updated_at, card_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET ts = excluded.ts, amount = excluded.amount, category = excluded.category,
      mode = excluded.mode, note = excluded.note, kind = excluded.kind, month_key = excluded.month_key, updated_at = excluded.updated_at, card_id = excluded.card_id`,
      e.id, e.ts, e.amount, e.category, e.mode, e.note, e.kind, owner, sid, sid ? ymOf(e.ts) : null, e.saved, e.card_id);
    if (e.kind === "cardpay") {   // cashback on that bill: lowers Spent and the dues, never touches the bank
      this.sql.exec(`DELETE FROM expenses WHERE id = ?`, "cb-" + e.id);
      if (e.cashback > 0)
        this.sql.exec(`INSERT INTO expenses (id, ts, amount, category, mode, note, kind, owner, updated_at) VALUES (?, ?, ?, 'Cashback', '', '', 'cardadj', ?, ?)`,
          "cb-" + e.id, e.ts, -e.cashback, owner, e.saved);
    }
    if (repeat === true && !sid) {
      sid = "s" + e.id.replace(/-/g, "").slice(0, 20);
      this.sql.exec(`INSERT OR REPLACE INTO series (id, owner, kind, amount, category, mode, note, day, start_ts, until_ts, active, skips)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '[]')`, sid, owner, e.kind, e.amount, e.category, e.mode, e.note, istParts(e.ts).d, e.ts, until || null);
      this.sql.exec(`UPDATE series SET card_id = ? WHERE id = ?`, e.card_id, sid);
      this.sql.exec(`UPDATE expenses SET series_id = ?, month_key = ? WHERE id = ?`, sid, ymOf(e.ts), e.id);
    } else if (sid) {
      // editing this month's copy updates what future months will add
      this.sql.exec(`UPDATE series SET amount = ?, category = ?, mode = ?, note = ?, kind = ?, card_id = ? WHERE id = ?`, e.amount, e.category, e.mode, e.note, e.kind, e.card_id, sid);
      if (repeat === false) this.sql.exec(`UPDATE series SET active = 0 WHERE id = ?`, sid);
      if (repeat === true && until !== undefined) this.sql.exec(`UPDATE series SET until_ts = ?, active = 1 WHERE id = ?`, until || null, sid);
    }
    return "ok";
  }
  // how: "skip" (remove this month, keep repeating), "stop" (keep entry, stop repeating),
  // "delete" (remove entry and stop). Plain entries ignore how.
  deleteExpense(id, owner, how) {
    const old = this.row(id);
    if (!old) return "ok";
    if (old.owner !== owner) return "forbidden";
    if (old.kind === "cardadj") return "forbidden";   // removed with its bill / payment
    if (old.kind === "cardpay") this.sql.exec(`DELETE FROM expenses WHERE id = ?`, "cb-" + id);
    if (old.series_id && old.month_key < ymOf(Date.now())) return "locked";
    if (old.series_id && how === "stop") { this.sql.exec(`UPDATE series SET active = 0 WHERE id = ?`, old.series_id); return "ok"; }
    if (old.series_id && how === "delete") this.sql.exec(`UPDATE series SET active = 0 WHERE id = ?`, old.series_id);
    if (old.series_id && how !== "delete") {
      const s = this.sql.exec(`SELECT skips FROM series WHERE id = ?`, old.series_id).toArray()[0];
      if (s) { const k = JSON.parse(s.skips); if (!k.includes(old.month_key)) k.push(old.month_key); this.sql.exec(`UPDATE series SET skips = ? WHERE id = ?`, JSON.stringify(k), old.series_id); }
    }
    this.sql.exec(`DELETE FROM expenses WHERE id = ? AND owner = ?`, id, owner);
    return "ok";
  }
  listSeries() {
    return this.sql.exec(`SELECT id, owner, day, until_ts, active FROM series`).toArray();
  }
  // Adds every repeating entry that is due up to now (safe to run any number of times).
  generateDue(now = Date.now()) {
    const nowYM = ymOf(now);
    let added = 0;
    for (const s of this.sql.exec(`SELECT * FROM series WHERE active = 1`).toArray()) {
      const skips = JSON.parse(s.skips || "[]");
      let { y, m } = istParts(s.start_ts);
      for (let guard = 0; guard < 600; guard++) {
        const ym = y + "-" + String(m + 1).padStart(2, "0");
        if (ym > nowYM) break;
        const dim = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
        const ts = Date.UTC(y, m, Math.min(s.day, dim), 3, 30); // 9:00 AM India time
        if (s.until_ts && ts > s.until_ts) { this.sql.exec(`UPDATE series SET active = 0 WHERE id = ?`, s.id); break; }
        if (ts > s.start_ts && ts <= now && !skips.includes(ym)) {
          const exists = this.sql.exec(`SELECT 1 FROM expenses WHERE series_id = ? AND month_key = ?`, s.id, ym).toArray().length;
          if (!exists) {
            this.sql.exec(`INSERT OR IGNORE INTO expenses (id, ts, amount, category, mode, note, kind, owner, series_id, month_key, updated_at, card_id)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, s.id + "-" + ym, ts, s.amount, s.category, s.mode, s.note, s.kind, s.owner, s.id, ym, ts, s.card_id || null);
            added++;
          }
        }
        m++; if (m > 11) { m = 0; y++; }
      }
    }
    return added;
  }
  // ---- credit cards ----
  card(id, owner) { return this.sql.exec(`SELECT * FROM cards WHERE id = ? AND owner = ?`, id, owner).toArray()[0] || null; }
  // Every card with where it stands: spends since the last statement, and what's billed but not yet paid.
  listCards() {
    const one = (q, ...a) => (this.sql.exec(q, ...a).toArray()[0] || {}).v || 0;
    return this.sql.exec(`SELECT * FROM cards ORDER BY owner, pos`).toArray().map((c) => {
      const last = this.sql.exec(`SELECT * FROM bills WHERE card_id = ? ORDER BY stmt_ts DESC LIMIT 1`, c.id).toArray()[0] || null;
      const lastStmt = last ? last.stmt_ts : 0;
      const unbilled = one(`SELECT SUM(amount) AS v FROM expenses WHERE card_id = ? AND kind = 'expense' AND ts > ?`, c.id, lastStmt);
      const billed = one(`SELECT SUM(amount) AS v FROM bills WHERE card_id = ?`, c.id);
      const paid = one(`SELECT SUM(amount) AS v FROM expenses WHERE card_id = ? AND kind = 'cardpay'`, c.id);
      const lastPay = this.sql.exec(`SELECT id, amount, ts FROM expenses WHERE card_id = ? AND kind = 'cardpay' ORDER BY ts DESC LIMIT 1`, c.id).toArray()[0] || null;
      return { id: c.id, owner: c.owner, name: c.name, stmt_day: c.stmt_day, pos: c.pos, active: !!c.active,
        unbilled, billed, paid, due: billed - paid, last_bill: last, last_pay: lastPay };
    }).filter((c) => c.active);   // removed cards are gone from the app (their logged spends stay as entries)
  }
  // Saves one person's list of cards. Cards left out are removed from the app (entries logged on them stay).
  saveCards(owner, list) {
    const keep = [];
    list.forEach((c, i) => {
      const id = c.id && this.card(c.id, owner) ? c.id : "c" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      this.sql.exec(`INSERT INTO cards (id, owner, name, stmt_day, pos, active) VALUES (?, ?, ?, ?, ?, 1)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, stmt_day = excluded.stmt_day, pos = excluded.pos, active = 1`, id, owner, c.name, c.stmt_day, i);
      keep.push(id);
    });
    for (const c of this.sql.exec(`SELECT id FROM cards WHERE owner = ?`, owner).toArray())
      if (!keep.includes(c.id)) {
        this.sql.exec(`UPDATE cards SET active = 0 WHERE id = ?`, c.id);
        for (const b of this.sql.exec(`SELECT id FROM bills WHERE card_id = ? AND start = 1`, c.id).toArray())
          this.sql.exec(`DELETE FROM expenses WHERE id = ?`, "adj-" + b.id);
        this.sql.exec(`DELETE FROM bills WHERE card_id = ? AND start = 1`, c.id);   // its starting point goes too
      }
    return this.listCards();
  }
  // Card spends this person logged from a date that aren't on another card (for a starting bill that covers them).
  startPreview(owner, cardId, fromTs) {
    const r = this.sql.exec(`SELECT SUM(amount) AS v, COUNT(*) AS n FROM expenses WHERE owner = ? AND kind = 'expense' AND mode = 'Credit card'
      AND ts >= ? AND ts <= ? AND (card_id IS NULL OR card_id = ?)`, owner, fromTs, Date.now(), cardId).toArray()[0] || {};
    return { spends: r.v || 0, count: r.n || 0 };
  }
  // Starting point: what the card owes right now. Spends before now aren't billed again.
  // covers: the amount is a bill for the card spends already logged from fromTs, so they're linked to the card
  // and the difference (cashback −, charges +) is kept as a card adjustment, like a real bill.
  // Can be changed until the card's first real bill.
  setCardStart(owner, cardId, amount, covers, fromTs) {
    const c = this.card(cardId, owner);
    if (!c) return "forbidden";
    if (this.sql.exec(`SELECT 1 FROM bills WHERE card_id = ? AND start = 0`, cardId).toArray().length) return "locked";
    for (const b of this.sql.exec(`SELECT id FROM bills WHERE card_id = ? AND start = 1`, cardId).toArray())
      this.sql.exec(`DELETE FROM expenses WHERE id = ?`, "adj-" + b.id);
    this.sql.exec(`DELETE FROM bills WHERE card_id = ? AND start = 1`, cardId);
    const now = Date.now(), id = "b" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    let spends = 0;
    if (covers) {
      spends = this.startPreview(owner, cardId, fromTs).spends;
      this.sql.exec(`UPDATE expenses SET card_id = ? WHERE owner = ? AND kind = 'expense' AND mode = 'Credit card'
        AND ts >= ? AND ts <= ? AND card_id IS NULL`, cardId, owner, fromTs, now);
    }
    this.sql.exec(`INSERT INTO bills (id, owner, card_id, stmt_ts, amount, spends, start, created) VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
      id, owner, cardId, now, amount, spends, now);
    if (covers && amount !== spends)
      this.sql.exec(`INSERT INTO expenses (id, ts, amount, category, mode, note, kind, owner, updated_at, card_id) VALUES (?, ?, ?, 'Card adjustment', 'Credit card', ?, 'cardadj', ?, ?, ?)`,
        "adj-" + id, now, amount - spends, c.name, owner, now, cardId);
    return "ok";
  }
  // A statement came: the card spends since the last one are billed at the amount the bank asked for.
  // The difference (cashback, refunds, interest, fees) is kept as a card adjustment, so Spent matches the bill.
  addBill(owner, cardId, stmtTs, amount) {
    const c = this.card(cardId, owner);
    if (!c) return { r: "forbidden" };
    const last = this.sql.exec(`SELECT stmt_ts FROM bills WHERE card_id = ? ORDER BY stmt_ts DESC LIMIT 1`, cardId).toArray()[0];
    const lastStmt = last ? last.stmt_ts : 0;
    if (stmtTs <= lastStmt) return { r: "early" };
    const spends = (this.sql.exec(`SELECT SUM(amount) AS v FROM expenses WHERE card_id = ? AND kind = 'expense' AND ts > ? AND ts <= ?`, cardId, lastStmt, stmtTs).toArray()[0] || {}).v || 0;
    const id = "b" + crypto.randomUUID().replace(/-/g, "").slice(0, 12), now = Date.now();
    this.sql.exec(`INSERT INTO bills (id, owner, card_id, stmt_ts, amount, spends, start, created) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`, id, owner, cardId, stmtTs, amount, spends, now);
    if (amount !== spends)
      this.sql.exec(`INSERT INTO expenses (id, ts, amount, category, mode, note, kind, owner, updated_at, card_id) VALUES (?, ?, ?, 'Card adjustment', 'Credit card', ?, 'cardadj', ?, ?, ?)`,
        "adj-" + id, Math.min(stmtTs, now), amount - spends, c.name, owner, now, cardId);
    return { r: "ok", spends };
  }
  // What a bill with this statement date would cover: card spends since the last statement, up to the date.
  billPreview(cardId, stmtTs) {
    const last = this.sql.exec(`SELECT stmt_ts FROM bills WHERE card_id = ? ORDER BY stmt_ts DESC LIMIT 1`, cardId).toArray()[0];
    const from = last ? last.stmt_ts : 0;
    const spends = (this.sql.exec(`SELECT SUM(amount) AS v FROM expenses WHERE card_id = ? AND kind = 'expense' AND ts > ? AND ts <= ?`, cardId, from, stmtTs).toArray()[0] || {}).v || 0;
    const first = (this.sql.exec(`SELECT MIN(ts) AS v FROM expenses WHERE card_id = ? AND kind = 'expense' AND ts > ? AND ts <= ?`, cardId, from, stmtTs).toArray()[0] || {}).v || null;
    return { spends, from, first };
  }
  // Undo the latest bill of a card (and its adjustment).
  removeLastBill(owner, cardId) {
    if (!this.card(cardId, owner)) return "forbidden";
    const last = this.sql.exec(`SELECT id FROM bills WHERE card_id = ? ORDER BY stmt_ts DESC LIMIT 1`, cardId).toArray()[0];
    if (!last) return "ok";
    this.sql.exec(`DELETE FROM bills WHERE id = ?`, last.id);
    this.sql.exec(`DELETE FROM expenses WHERE id = ?`, "adj-" + last.id);
    return "ok";
  }
  allExpenses() {
    return this.sql.exec(`SELECT id, ts, amount, category, mode, note, kind, owner, series_id, month_key, updated_at, card_id FROM expenses ORDER BY ts`).toArray();
  }
}

// ---------- helpers ----------
// Dates are worked out in India time (UTC+5:30).
function istParts(ms) { const d = new Date(ms + 5.5 * 3600 * 1000); return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate() }; }
function ymOf(ms) { const p = istParts(ms); return p.y + "-" + String(p.m + 1).padStart(2, "0"); }
function cors(env, origin) {
  const allowed = (env.ALLOWED_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : allowed[0] || "null",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-PIN",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers: { ...headers, "Content-Type": "application/json" } });
}
async function pinMatches(given, real) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(given))),
    crypto.subtle.digest("SHA-256", enc.encode(String(real))),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}
function cleanText(s, max) {
  return String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}
function validExpense(body) {
  const amount = Math.round(Number(body.amount));
  const ts = Math.round(Number(body.ts));
  const id = cleanText(body.id, 64);
  const category = cleanText(body.category, 40);
  const kind = KINDS.includes(body.kind) ? body.kind : "expense";
  const m = body.mode === "Card" ? "Debit card" : body.mode; // older app versions
  const mode = kind === "income" ? "" : kind === "cardpay" ? (PAY_MODES.includes(m) ? m : null) : MODES.includes(m) ? m : null;
  // which card: only for a credit card spend or a bill payment
  const card_id = (kind === "cardpay" || mode === "Credit card") && /^c[a-f0-9]{12}$/.test(String(body.card_id || "")) ? body.card_id : null;
  if (!id || !category || mode === null) return null;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) return null;
  if (!Number.isFinite(ts) || ts < 946684800000 || ts > Date.now() + 366 * 864e5) return null;
  // saved = when the person tapped Save (sent by the app, so an offline entry keeps its real time)
  const now = Date.now(), sv = Math.round(Number(body.saved));
  const saved = Number.isFinite(sv) && sv > now - 400 * 864e5 && sv <= now + 5 * 60e3 ? Math.min(sv, now) : now;
  const cb = Math.round(Number(body.cashback));
  const cashback = kind === "cardpay" && Number.isFinite(cb) && cb > 0 && cb <= 100000000 ? cb : 0;
  return { id, ts, amount, category, mode, note: cleanText(body.note, 120), kind, saved, card_id, cashback };
}
function validCategories(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > 50) return null;
  const seen = new Set();
  const out = [];
  for (const c of list) {
    const name = cleanText(c && c.name, 40);
    const budget = Math.round(Number(c && c.budget) || 0);
    if (!name || seen.has(name.toLowerCase()) || budget < 0 || budget > 100000000) return null;
    seen.add(name.toLowerCase());
    out.push({ name, budget });
  }
  return out;
}
function validCards(list) {
  if (!Array.isArray(list) || list.length > 12) return null;
  const out = [], seen = new Set();
  for (const c of list) {
    const name = cleanText(c && c.name, 30), day = Math.round(Number(c && c.stmt_day));
    if (!name || seen.has(name.toLowerCase()) || !(day >= 1 && day <= 31)) return null;
    seen.add(name.toLowerCase());
    out.push({ id: /^c[a-f0-9]{12}$/.test(String(c.id || "")) ? c.id : null, name, stmt_day: day });
  }
  return out;
}
function csvCell(v) {
  const s = String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ---------- the Worker ----------
export default {
  // Runs once a day (see wrangler.toml) so repeating entries appear even if nobody opens the app.
  async scheduled(event, env) {
    await env.STORE.get(env.STORE.idFromName("me")).generateDue();
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = cors(env, request.headers.get("Origin") || "");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (!url.pathname.startsWith("/api/")) return json({ error: "not found" }, 404, headers);
    if (!env.APP_PIN) return json({ error: "server has no PIN set" }, 500, headers);

    const store = env.STORE.get(env.STORE.idFromName("me"));
    // Whose PIN is this? That decides who is signed in.
    const given = request.headers.get("X-PIN") || "";
    let user = null;
    for (const u of USERS) {
      if (env[u.pinVar] && (await pinMatches(given, env[u.pinVar]))) { user = u; break; }
    }
    const pinState = await store.recordPin(!!user, Date.now());
    if (pinState === "locked") return json({ error: "locked", message: "Too many attempts. Try again later." }, 429, headers);
    if (pinState !== "ok") return json({ error: "wrong pin" }, 401, headers);

    const path = url.pathname;
    try {
      if (path === "/api/ping" && request.method === "GET") return json({ ok: true }, 200, headers);
      const meReply = async () => {
        const [names, starts, themes] = await Promise.all([store.names(), store.starts(), store.themes()]);
        return { user: user.id, name: names[user.id], users: USERS.map((u) => ({ id: u.id, name: names[u.id], start: starts[u.id], theme: themes[u.id], ready: !!env[u.pinVar] })) };
      };
      if (path === "/api/me" && request.method === "GET") return json(await meReply(), 200, headers);
      if (path === "/api/me" && request.method === "PUT") {
        const body = await request.json().catch(() => ({}));
        if (body.name !== undefined) {
          const name = cleanText(body.name, 24);
          if (!name) return json({ error: "bad name" }, 400, headers);
          await store.setName(user.id, name);
        }
        if (body.start !== undefined) {
          const day = Math.round(Number(body.start));
          if (!(day >= 1 && day <= 28)) return json({ error: "bad start day" }, 400, headers);
          await store.setStart(user.id, day);
        }
        if (body.theme !== undefined) {
          if (!["dark", "light", "auto"].includes(body.theme)) return json({ error: "bad theme" }, 400, headers);
          await store.setTheme(user.id, body.theme);
        }
        return json(await meReply(), 200, headers);
      }

      const kind = KINDS.includes(url.searchParams.get("kind")) ? url.searchParams.get("kind") : "expense";
      if (path === "/api/categories" && request.method === "GET")
        return json(await store.listCategories(kind), 200, headers);
      if (path === "/api/categories" && request.method === "PUT") {
        const list = validCategories(await request.json());
        if (!list) return json({ error: "bad categories" }, 400, headers);
        return json(await store.saveCategories(kind, list, user.id), 200, headers);
      }

      if (path === "/api/expenses" && request.method === "GET") {
        const from = Number(url.searchParams.get("from"));
        const to = Number(url.searchParams.get("to"));
        if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return json({ error: "bad range" }, 400, headers);
        await store.generateDue(); // add any repeating entries that have come due
        return json(await store.listExpenses(from, to), 200, headers);
      }
      if (path === "/api/expenses" && request.method === "POST") {
        const body = await request.json();
        const e = validExpense(body);
        if (!e) return json({ error: "bad expense" }, 400, headers);
        const repeat = e.kind === "cardpay" ? undefined : body.repeat === true ? true : body.repeat === false ? false : undefined;
        const until = body.until === null ? null : Number.isFinite(Number(body.until)) && body.until !== undefined ? Math.round(Number(body.until)) : undefined;
        const r = await store.addExpense(e, user.id, repeat, until);
        if (r === "forbidden") return json({ error: "view only", message: "That entry belongs to someone else." }, 403, headers);
        if (r === "badcard") return json({ error: "bad card", message: "That card isn't one of yours." }, 400, headers);
        if (r === "locked") return json({ error: "locked", message: "Past months of a repeating entry can't be changed." }, 403, headers);
        await store.generateDue();
        return json({ ok: true }, 200, headers);
      }
      const del = path.match(/^\/api\/expenses\/([A-Za-z0-9-]{1,80})$/);
      if (del && request.method === "DELETE") {
        const r = await store.deleteExpense(del[1], user.id, url.searchParams.get("series") || "skip");
        if (r === "forbidden") return json({ error: "view only", message: "That entry belongs to someone else." }, 403, headers);
        if (r === "locked") return json({ error: "locked", message: "Past months of a repeating entry can't be deleted." }, 403, headers);
        return json({ ok: true }, 200, headers);
      }

      // ---- card dues ----
      if (path === "/api/dues" && request.method === "GET") return json(await store.listDues(), 200, headers);
      if (path === "/api/dues" && request.method === "PUT") {
        const amount = Math.round(Number((await request.json()).amount));
        if (!Number.isFinite(amount) || amount < 0 || amount > 100000000) return json({ error: "bad amount" }, 400, headers);
        return json(await store.setDues(user.id, amount), 200, headers);
      }
      // ---- credit cards (per card, no longer shown in the app) ----
      if (path === "/api/cards" && request.method === "GET") return json(await store.listCards(), 200, headers);
      if (path === "/api/cards" && request.method === "PUT") {
        const list = validCards(await request.json());
        if (!list) return json({ error: "bad cards" }, 400, headers);
        return json(await store.saveCards(user.id, list), 200, headers);
      }
      const spv = path.match(/^\/api\/cards\/(c[a-f0-9]{12})\/startpreview$/);
      if (spv && request.method === "GET") {
        const from = Math.round(Number(url.searchParams.get("from")));
        if (!Number.isFinite(from)) return json({ error: "bad date" }, 400, headers);
        if (!(await store.card(spv[1], user.id))) return json({ error: "view only" }, 403, headers);
        return json(await store.startPreview(user.id, spv[1], from), 200, headers);
      }
      const sp = path.match(/^\/api\/cards\/(c[a-f0-9]{12})\/spends$/);
      if (sp && request.method === "GET") {
        const to = Math.round(Number(url.searchParams.get("to")));
        if (!Number.isFinite(to)) return json({ error: "bad date" }, 400, headers);
        return json(await store.billPreview(sp[1], to), 200, headers);
      }
      const cm = path.match(/^\/api\/cards\/(c[a-f0-9]{12})\/(start|bill)$/);
      if (cm) {
        const body = request.method === "POST" ? await request.json() : {};
        const amount = Math.round(Number(body.amount));
        const amountOk = Number.isFinite(amount) && amount >= 0 && amount <= 100000000;
        if (cm[2] === "start" && request.method === "POST") {
          if (!amountOk) return json({ error: "bad amount" }, 400, headers);
          const from = Math.round(Number(body.from));
          const r = await store.setCardStart(user.id, cm[1], amount, body.covers === true && Number.isFinite(from), from);
          if (r === "forbidden") return json({ error: "view only" }, 403, headers);
          if (r === "locked") return json({ error: "locked", message: "This card already has a bill, so its starting point can't change." }, 403, headers);
          return json(await store.listCards(), 200, headers);
        }
        if (cm[2] === "bill" && request.method === "POST") {
          const stmt = Math.round(Number(body.stmt_ts));
          if (!amountOk || !Number.isFinite(stmt) || stmt > Date.now() + 864e5) return json({ error: "bad bill" }, 400, headers);
          const r = await store.addBill(user.id, cm[1], stmt, amount);
          if (r.r === "forbidden") return json({ error: "view only" }, 403, headers);
          if (r.r === "early") return json({ error: "early", message: "That statement date is before this card's last bill." }, 400, headers);
          return json(await store.listCards(), 200, headers);
        }
        if (cm[2] === "bill" && request.method === "DELETE") {
          const r = await store.removeLastBill(user.id, cm[1]);
          if (r === "forbidden") return json({ error: "view only" }, 403, headers);
          return json(await store.listCards(), 200, headers);
        }
      }

      if (path === "/api/series" && request.method === "GET") return json(await store.listSeries(), 200, headers);

      if (path === "/api/export" && request.method === "GET") {
        const rows = await store.allExpenses();
        const names = await store.names();
        const lines = ["date,time,person,type,amount,category,mode,note"];
        for (const r of rows) {
          const d = new Date(r.ts + 5.5 * 3600 * 1000); // shown in India time
          const iso = d.toISOString();
          lines.push([iso.slice(0, 10), iso.slice(11, 16), names[r.owner] || r.owner, r.kind, r.amount, r.category, r.mode, r.note].map(csvCell).join(","));
        }
        return new Response(lines.join("\n") + "\n", {
          status: 200,
          headers: { ...headers, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="expenses.csv"' },
        });
      }
      return json({ error: "not found" }, 404, headers);
    } catch (err) {
      return json({ error: "server error" }, 500, headers);
    }
  },
};
