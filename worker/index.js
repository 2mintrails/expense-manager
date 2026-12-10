// Expense Manager server (Cloudflare Worker + one SQLite-backed Durable Object).
// The Worker checks the PIN and passes requests to the Store, which keeps
// all expenses and categories in its own private SQLite database.
import { DurableObject } from "cloudflare:workers";

const DEFAULT_CATEGORIES = ["Travel", "Rent", "Food", "Groceries", "Domestic Help", "Bills", "Shopping", "Health"];
const DEFAULT_INCOME = ["Salary", "Freelance", "Interest", "Other"];
const KINDS = ["expense", "income"];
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
    this.sql.exec(`CREATE TABLE IF NOT EXISTS series (id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL,
      amount INTEGER NOT NULL, category TEXT NOT NULL, mode TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      day INTEGER NOT NULL, start_ts INTEGER NOT NULL, until_ts INTEGER, active INTEGER NOT NULL DEFAULT 1,
      skips TEXT NOT NULL DEFAULT '[]')`);
    if (this.meta("v4", "") !== "done") {
      // the budgets set so far were Shivam's
      this.sql.exec(`INSERT OR IGNORE INTO budgets (owner, kind, name, amount)
        SELECT 'shivam', kind, name, budget FROM categories WHERE budget > 0`);
      this.setMeta("v4", "done");
    }
  }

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
    return this.sql.exec(`SELECT id, ts, amount, category, mode, note, kind, owner, series_id, month_key, updated_at FROM expenses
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
    if (old && old.series_id && old.month_key < ymOf(Date.now())) return "locked";
    let sid = old ? old.series_id : null;
    // Same id twice (an offline retry or an edit) just overwrites, so nothing is doubled.
    this.sql.exec(`INSERT INTO expenses (id, ts, amount, category, mode, note, kind, owner, series_id, month_key, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET ts = excluded.ts, amount = excluded.amount, category = excluded.category,
      mode = excluded.mode, note = excluded.note, kind = excluded.kind, month_key = excluded.month_key, updated_at = excluded.updated_at`,
      e.id, e.ts, e.amount, e.category, e.mode, e.note, e.kind, owner, sid, sid ? ymOf(e.ts) : null, e.saved);
    if (repeat === true && !sid) {
      sid = "s" + e.id.replace(/-/g, "").slice(0, 20);
      this.sql.exec(`INSERT OR REPLACE INTO series (id, owner, kind, amount, category, mode, note, day, start_ts, until_ts, active, skips)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '[]')`, sid, owner, e.kind, e.amount, e.category, e.mode, e.note, istParts(e.ts).d, e.ts, until || null);
      this.sql.exec(`UPDATE expenses SET series_id = ?, month_key = ? WHERE id = ?`, sid, ymOf(e.ts), e.id);
    } else if (sid) {
      // editing this month's copy updates what future months will add
      this.sql.exec(`UPDATE series SET amount = ?, category = ?, mode = ?, note = ?, kind = ? WHERE id = ?`, e.amount, e.category, e.mode, e.note, e.kind, sid);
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
            this.sql.exec(`INSERT OR IGNORE INTO expenses (id, ts, amount, category, mode, note, kind, owner, series_id, month_key, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, s.id + "-" + ym, ts, s.amount, s.category, s.mode, s.note, s.kind, s.owner, s.id, ym, ts);
            added++;
          }
        }
        m++; if (m > 11) { m = 0; y++; }
      }
    }
    return added;
  }
  allExpenses() {
    return this.sql.exec(`SELECT id, ts, amount, category, mode, note, kind, owner, series_id, month_key, updated_at FROM expenses ORDER BY ts`).toArray();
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
  const mode = kind === "income" ? "" : MODES.includes(m) ? m : null;
  if (!id || !category || mode === null) return null;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) return null;
  if (!Number.isFinite(ts) || ts < 946684800000 || ts > Date.now() + 366 * 864e5) return null;
  // saved = when the person tapped Save (sent by the app, so an offline entry keeps its real time)
  const now = Date.now(), sv = Math.round(Number(body.saved));
  const saved = Number.isFinite(sv) && sv > now - 400 * 864e5 && sv <= now + 5 * 60e3 ? Math.min(sv, now) : now;
  return { id, ts, amount, category, mode, note: cleanText(body.note, 120), kind, saved };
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
        const repeat = body.repeat === true ? true : body.repeat === false ? false : undefined;
        const until = body.until === null ? null : Number.isFinite(Number(body.until)) && body.until !== undefined ? Math.round(Number(body.until)) : undefined;
        const r = await store.addExpense(e, user.id, repeat, until);
        if (r === "forbidden") return json({ error: "view only", message: "That entry belongs to someone else." }, 403, headers);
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
