# Expenses — personal expense manager

A home-screen app for logging spends by hand: amount, category, UPI/Card/Cash and an optional note.
It shows this month against your budgets, a month-end summary in plain words, and lets you download everything as a CSV.

## How it fits together

| Piece | What it is | Why |
|---|---|---|
| `index.html` | The app you open on your phone. Hosted free on GitHub Pages. | The code is public, but it holds **no expenses** — only the screens. |
| `worker/index.js` | A small server on your Cloudflare account. | It receives each expense when you tap Save and keeps it. |
| The Store | A private SQLite database inside that server (a "Durable Object"). | This is where your expenses actually live. Only reachable through the server, and only with your PIN. |
| PIN | A secret you choose, saved in GitHub Secrets and handed to Cloudflare. | Every request must carry it. 8 wrong tries locks the server for 15 minutes. |
| `.github/workflows/deploy-worker.yml` | An automatic job on GitHub. | Whenever the server code changes, it sends the new version to Cloudflare for you. |

## One-time setup

1. **Add three secrets** — GitHub → this repo → Settings → Secrets and variables → Actions → *New repository secret*:
   - `CLOUDFLARE_API_TOKEN` — the same kind of token the desk ticker uses (Cloudflare → My Profile → API Tokens → template **Edit Cloudflare Workers**).
   - `CLOUDFLARE_ACCOUNT_ID` — Cloudflare dashboard → Workers & Pages → right-hand side, *Account ID*.
   - `EXPENSE_PIN` — any PIN you like (6+ digits recommended).
2. **Deploy the server** — Actions tab → *Deploy server to Cloudflare* → *Run workflow*. When it turns green, its log shows the server address, like `https://expense-manager.<your-subdomain>.workers.dev`.
3. **Turn on the app page** — Settings → Pages → Source: *Deploy from a branch*, Branch: `main`, folder `/ (root)` → Save. After a minute the app is at `https://2mintrails.github.io/expense-manager/`.
4. **On your iPhone** — open that page in Safari → Share → *Add to Home Screen*. Open it, paste the server address from step 2, enter your PIN → Connect.

## Everyday use

- **Add** — type the amount, tap a category and payment mode, Save. Change the date at the top to log something from an earlier day. **+ New** adds a category on the spot. With more than 7 categories, the page shows the 7 you use most (your own entries this month and last) plus **More ▾**, which holds the rest and + New; a category picked from More takes the last slot.
- **Month** — spent vs budget, safe-to-spend per day, each category's bar (orange = over budget), all entries. Tap an entry to edit or delete it. The **All categories ▾** button in the Spent card shows one category only (amount + entries); ✕ Clear filter goes back. Each entry shows its date and the time it was last saved (added or edited); entries from before v3.8 show the date only.
- **Summary** — the month in plain words, compared with the month before. Use ‹ › to see past months.
- **Settings** — rename categories, set your monthly budgets (0 = no limit), your name, the day your month starts (e.g. 25th for salary day; Home adds up each person's own month), download a CSV backup, or sign out.
- **Repeating entries** — tick "Repeats every month" (auto-ticked for Auto-debit), choose until you stop it or until a date. The server adds it on the same day each month (last day for short months). Past months are locked; from the current month's entry you can skip that month, stop repeating, or delete and stop.
- **No signal?** Saves are kept on the phone and sent automatically once you're back online ("waiting to sync").

## Two people (Home)

Shivam and Wife (each can rename themselves in Settings → Your name) sign in with their own PIN on an anonymous "Enter PIN" screen — the PIN decides who you are. 5 wrong tries locks it (15 min, doubling each time up to 24 h). Use 8+ digit PINs, so every entry is tagged to whoever added it.
The **Home | Shivam | Wife** switch on Month and Summary shows both of you added up, or one person.
You can see each other's entries but only edit your own. Category names are shared; budgets are per person (Home adds them up).

To turn on Wife's sign-in: add a repository secret **`EXPENSE_PIN_WIFE`** with her PIN, then run *Deploy server to Cloudflare* again.

## Changing the PIN

Update the `EXPENSE_PIN` (or `EXPENSE_PIN_WIFE`) secret, then re-run the deploy workflow. Each device will ask for the new PIN.

## Credit card bills (v4.2)
- **Settings → Credit cards:** add each card with its statement day. **Starting point** (one time per card): what it owes right now; card spends logged before that aren't billed again.
- **Add:** with Credit card picked, the button next to Auto-debit says which card (tap to change; remembers the last one).
- **Month → Credit cards:** *Bill generated* → pick the statement date, enter the final bill. The difference from the card spends (cashback/refund −, interest/fees +) is saved as a card adjustment, so Spent matches the bill; category charts keep what was bought. *Pay bill* → amount + UPI / Debit card / Auto-debit; it comes out of Left this month, Spent doesn't change. Part payments leave the rest due. *Undo bill* / *Undo last payment* reverse a mistake.
