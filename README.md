# Mindtrotter

**Your mind roams. Your notes follow. No feed, no rot.**

Live at https://mindtrotter.yourfriendjamesreynolds.com

We never count your notes.

A local-first notes home for people moving from Mem (shutting down: read-only
Dec 18, 2026, closes Jan 15, 2027) or leaving Evernote (50-note free tier,
1,000-note Starter cap, $249.99/yr Advanced). 14-day free trial, then
Personal $7.99/month ($69.99/yr) or Pro $9.99/month ($99.99/yr) — the
prices Evernote charged before the squeeze; migration first year half
price. Paid plans never count notes; export anytime.

Mindtrotter is an independent product. It is not affiliated with, endorsed by,
or sponsored by Mem or Evernote. Mem and Evernote are trademarks of their
respective owners, referenced here only to describe import compatibility.

## What's live in v1 (static, GitHub Pages)

- **Mem ZIP import** — `notes/` markdown, `collections/` indexes mapped to
  collections (a note can live in several), `attachments/` stored as files,
  `export-report.md` detected and flagged. Mem's in-file frontmatter format is
  undocumented, so parsing is defensive: frontmatter if present, `#hashtags`
  in the body as a tag fallback, filename/heading as title fallback, folder
  path as collection fallback. Mem Chat history is not in the export and
  cannot be imported by anyone.
- **Evernote ENEX import** — notebook-by-notebook files, filename becomes the
  notebook; titles, body (lists/links/checkboxes flattened to markdown),
  tags (nested tags arrive flat from ENEX), created/updated dates, author,
  and embedded resources preserved. Encrypted sections export locked from
  Evernote; Mindtrotter counts and flags them in the import report.
- **Best-of-both shell** — Evernote familiarity (three panes:
  notebooks/collections + tags | note list with snippets/dates | editor,
  pin/archive, green accent) with Mem polish (capture-first bar, stream view,
  multi-collection membership, soft neutrals, prominent Ask).
- **Full-text search** on-device, collection/tag filters, sort.
- **Create/edit/delete** with soft-delete Trash (restore or delete forever).
- **Export anytime** — one click, Markdown ZIP with frontmatter
  (title/tags/collections/dates/pin/archive/source) + attachments.
  The export re-imports cleanly.
- **Optional AI ask, bring your own key** — paste your own OpenAI API key;
  it stays in your browser's local storage, and only your question plus
  excerpts from top matching notes go directly from your browser to OpenAI.
  No key = no AI. We don't fake it.
- **Local-first guest mode** — notes and files live in IndexedDB in your
  browser, no account needed. Sign in free to sync. Export backups regularly.

## Accounts + sync (live when configured)

Email+password auth (supabase-js), session persistence, sign in/out in the
header + app panel. Signed in: Supabase is the source of truth, IndexedDB
is the offline cache; writes land locally first and push, failures queue
and retry on reconnect (last-write-wins on client `updated_at`, soft-delete
tombstones propagate). First sign-in with local notes offers
migrate-local-to-account. Attachments upload to the private `attachments`
storage bucket under `<user_id>/…`; downloads use signed URLs. Guest mode
or empty `config.js` = local-only, clearly labeled, never hard-fails if
the backend is paused/unreachable.

Still opening soon (labeled in-app, never faked): hosted AI (BYO-key until
revenue covers it), Stripe checkout (wired to the `stripe-checkout` edge
function; 503 = "checkout opening soon"), web clipper, OCR.

## Trial + super admin (round 2)

- Signup starts a **14-day free trial** (full access, no card). Banner
  shows days remaining; after expiry without a paid plan the library is
  read-only — read/search/export always work, nothing is deleted.
  Client-enforced today; RLS write gate is the pre-charging follow-up
  (see migration `0002_admin_trial.sql`).
- **Super admin**: `profiles.is_admin` gates an in-app Admin panel
  (user table: email, plan, trial, note/collection counts; extend
  trial, set plan, toggle admin). Admins never see note content.
  Granting James admin = one SQL update by his signup email; full
  steps in `docs/backend.md`. No email/password hardcoded anywhere.
- Product UI carries **no hosting-provider branding** and only relative
  paths, so a custom domain swap needs no code changes.

## Name (FINAL — James, Dec 13, 2026)

**Mindtrotter** — wanderer + anti-brainrot positioning: "Your mind
roams. Your notes follow. No feed, no rot." Renamed from the working
name "Uncounted" Dec 13, 2026. Runtime brand comes from `appName` in
`config.js`; static landing copy in `index.html`, sample-note text and
export filename in `app.js` were renamed in the same pass. Internal
storage keys (IndexedDB name, localStorage prefixes, config global)
intentionally keep legacy "uncounted" names so guest data is not
orphaned. Repo and Supabase project/org names also keep legacy names
(invisible to users; renaming risks breakage). Approved line in
hero/trial copy: "See your whole life already there — it just feels
like your app again, before you pay the price you remember."

## James test checklist

1. Open the site → **Sign in** → Create account (email + password).
2. Import a Mem ZIP and/or Evernote ENEX (drop on the hero or in the app).
3. Notes appear in the three-pane library; check notebooks/tags/dates.
4. Search a word only one note contains; open it; edit; pin; archive.
5. Capture a thought in the top bar. Delete a note; restore from Trash.
6. Export Markdown ZIP; re-import it — duplicates should be skipped.
7. Sign out, sign back in (or open a second browser) — library syncs back.
8. Ask your notes: BYO-key path today; hosted AI says "opening soon".
9. Trial banner shows days left; Admin button appears only for admins.
10. Upgrade buttons: "checkout opening soon" until Stripe keys are set.

## Free-tier audit (completely free until revenue)

| Feature | Free route | Limit | What breaks first |
|---|---|---|---|
| Hosting | GitHub Pages (public repo) | Soft bandwidth ~100 GB/mo | Nothing realistic at launch scale |
| Database + auth + sync | Supabase free tier | 500 MB DB; pauses after ~1 week inactivity | Pause during quiet weeks (app falls back to local mode, data intact; unpause in dashboard) |
| Attachment storage | Supabase Storage free | 1 GB total | Big Evernote libraries fill it — in-app warning over 100 MB/import; local mode is the free alternative |
| Auth email | Supabase built-in mailer, confirm-email OFF for testing | A few emails/hour | Turn confirm-email ON before marketing with custom SMTP (Resend free tier is the candidate) |
| AI ask | Bring-your-own OpenAI key + local full-text search | User's own key/spend | Hosted AI is NOT free (OpenAI usage = spend) — ships only after revenue; UI never implies free hosted AI |
| Payments | Stripe integration free; fees only per transaction | $0 fixed cost | Needs James's Stripe setup (below) before checkout goes live |
| ZIP/search/import/export | Client-side JS (JSZip CDN w/ SRI) | User's device/browser quota | Very large libraries: import in batches |

Stripe setup for James (one-time, $0 fixed, after he approves pricing):
products/prices for Personal $7.99/mo ($69.99/yr) and Pro $9.99/mo
($99.99/yr); 50%-off repeating 12-month migration coupon; edge-function
secrets; webhook at the `stripe-webhook` function. The checkout
function skeleton still has a single price env var — wire both prices
before configuring. Until then upgrade buttons honestly say
"checkout opening soon" and the 14-day trial is free.

## Architecture

One repo, no build step, no Lovable. GitHub Pages serves the static
frontend free (public repo — public code, private notes). A backend slots
in later without a rewrite:

```
UI  ->  NoteStore facade  ->  IndexedDB cache (always)
                          ->  Supabase push/pull (signed in)
```

- The UI never touches IndexedDB directly; all note CRUD/import/export goes
  through the store interface (`listNotes`, `listAttachments`, `putNote`,
  `putNotes`, `removeNote`, `putAttachment`, `removeAttachment`).
- Note model is sync-ready: stable UUID `id`, `createdAt`/`updatedAt`,
  soft-delete via `deletedAt`, `source` (`mem` | `evernote` | `manual`),
  multi-collection `collections[]`, `tags[]`, `pinned`, `archived`.
- No secrets in static code, ever. Phase 2: Supabase anon key + row-level
  security is fine in the frontend; Stripe/AI secrets live only in edge
  functions.
- Runtime dependencies: JSZip + supabase-js via CDN, both pinned with SRI
  hashes. `config.js` holds the public Supabase URL + publishable key
  (RLS is the security boundary). Backend contract: `docs/backend.md`;
  schema/RLS/storage: `supabase/migrations/0001_init.sql`; edge functions:
  `supabase/functions/` (ai-ask, stripe-checkout, stripe-webhook).

## Files

| File | Purpose |
|---|---|
| `index.html` | Landing + app shell |
| `styles.css` | Editorial landing, three-pane app, mobile bottom nav |
| `app.js` | Pure parsers (Node-testable) + NoteStore/sync + auth + UI |
| `config.js` | Public Supabase URL + publishable key |
| `supabase/` | Migration (schema/RLS/storage) + edge functions |
| `docs/backend.md` | Backend contract + provisioning runbook |
| `screenshots/` | Desktop + mobile app-shell screenshots |
| `tests/run-tests.js` | Node tests, no dependencies |
| `.nojekyll` | Serve files as-is on GitHub Pages |

## Develop / test

```sh
node tests/run-tests.js          # 18 tests incl. trial/admin + scale smoke
python3 -m http.server 8000      # then open http://localhost:8000
```

## Known v1 limits

- Guest mode is one browser; signed-in sync is bounded by free-tier limits
  above. Browser storage quotas cap very large local libraries (import in
  batches; keep original exports as master backup).
- Evernote tables/ink/complex formatting flatten to readable text. Script
  markup inside ENEX notes is kept as inert text, never executed. Export
  filenames are ASCII-folded slugs (titles inside files keep full Unicode).
- Attachments are stored and downloadable, and included in export; they are
  not rendered inline in the note body yet.
- AI ask requires your own OpenAI key and sends excerpts to OpenAI.
