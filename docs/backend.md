# Uncounted backend — contract + provisioning runbook

Supabase backend, GitHub Pages frontend. Backend is early (James, Dec 13):
sign up → import Mem ZIP / Evernote ENEX → use it end-to-end for testing
before any marketing.

## CONTRACT for the build team (read this first)

### Frontend config — `config.js` (build team creates, director fills values)

```js
window.UNCOUNTED_CONFIG = {
  supabaseUrl: "",      // e.g. "https://<project-ref>.supabase.co"
  supabaseAnonKey: "",  // public anon/publishable key — RLS protects data
};
```

- **Both empty = guest/local mode**: IndexedDB only, no auth UI prompts,
  import/search/export all work offline. This is also the fallback if the
  backend is paused/unreachable — never hard-fail the app on backend errors.
- The anon key is **public by design** (safe in static code). The
  service-role key, OpenAI key, and Stripe secret key must **never** appear
  in frontend code — they live only as edge-function secrets.
- Load order: `config.js` before `app.js`; supabase-js v2 via CDN.

### Auth flow (supabase-js v2)

```js
const sb = supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
await sb.auth.signUp({ email, password });            // profile auto-created by trigger
await sb.auth.signInWithPassword({ email, password });
await sb.auth.signOut();
sb.auth.onAuthStateChange((_event, session) => { /* swap store */ });
```

- On sign-in: switch NoteStore to Supabase implementation, then sync
  (push local-only notes up, pull remote notes down, merge by rules below).
- On sign-out: fall back to local store; do not delete local data.
- Email confirmation: OFF during testing (see runbook) so signup is
  instant; turn ON before public marketing.

### Tables (exact names/columns — `supabase/migrations/0001_init.sql`)

| Table | Columns |
|---|---|
| `profiles` | `id` uuid PK → auth.users, `email`, `display_name`, `plan` (`free`\|`trial`\|`personal`\|`pro`\|`founding`\|`migration`), `plan_status`, `trial_ends_at`, `is_admin`, `stripe_customer_id`, `stripe_subscription_id`, `created_at`, `updated_at` |
| `collections` | `id`, `user_id`, `name`, `kind` (`notebook`\|`collection`), `parent_id` (stacks/nesting, nullable), `created_at`, `updated_at` |
| `notes` | `id`, `user_id`, `title`, `body_md`, `collection_id` (primary home, nullable), `tags` text[], `source` (`mem`\|`evernote`\|`manual`), `source_id` (nullable), `pinned`, `archived`, `created_at`, `updated_at`, `deleted_at` (soft delete), `fts` tsvector (generated, read-only) |
| `note_collections` | `note_id`, `collection_id`, `user_id`, `created_at` — extra memberships beyond `notes.collection_id` |
| `attachments` | `id`, `user_id`, `note_id` (nullable), `filename`, `mime`, `size`, `storage_path`, `created_at` |

- Every row carries `user_id` = `auth.uid()`; RLS restricts all CRUD to own
  rows. Client must set `user_id` on insert (no server default).
- `profiles.plan` / `plan_status` / `trial_ends_at` / `is_admin` are
  **not writable by regular users**: column grants allow the columns
  (for the admin UI), but the `profiles_guard_privileged` trigger
  rejects changes from any non-admin actor. Only admins, the Stripe
  webhook (service role), or the SQL editor can change them. Regular
  users may update only `display_name` in practice.
- **Trial**: signup trigger sets `plan='trial'`,
  `plan_status='trialing'`, `trial_ends_at = now() + 14 days`. Client
  enforces read-only (read/search/export still work) after expiry
  without a paid plan; admins and paid plans always write. RLS-level
  write enforcement is the documented follow-up before live charging.
- **Super admin**: `profiles.is_admin`. Admins can SELECT all profiles
  and call `admin_user_stats()` (per-user note/collection counts only,
  never note content), and update plan/trial/is_admin from the in-app
  Admin panel (visible only to admins). Notes RLS is unchanged — even
  admins cannot read other users' notes through the API.
- Attachments: bytes in private storage bucket `attachments` at path
  `<user_id>/<attachment_id>/<filename>`; `storage_path` stores that path.
  Upload via `sb.storage.from('attachments').upload(path, blob)`, download
  via `createSignedUrl(path, 3600)` (bucket is private — no public URLs).

### Sync rules

- **Upsert by `id`** (client-generated UUIDs, stable across devices):
  `sb.from('notes').upsert(rows)` — same for collections/attachments.
- **Import dedupe**: unique index on `(user_id, source, source_id)` where
  `source_id` is not null. Set `source_id` deterministically on import
  (e.g. hash of source + original path/title) so re-importing the same
  export updates instead of duplicating. Upsert with
  `onConflict: 'user_id,source,source_id'` for imported notes.
- **Last-write-wins on `updated_at`**: client sets `updated_at` explicitly
  at edit time (no server trigger on notes, on purpose — offline edits keep
  their true edit time). On merge, newer `updated_at` wins per note.
- **Soft delete propagates**: deleting sets `deleted_at` + bumps
  `updated_at`; sync pushes tombstones, lists filter `deleted_at is null`.
  Hard delete only from an explicit "empty trash" action.
- **Search**: local full-text over synced notes for instant UX; server-side
  option: `.textSearch('fts', query, { type: 'websearch' })`.
- **Export** stays client-side (markdown ZIP from local/synced data) —
  export-anytime promise holds even if the backend is down.

### Edge functions

| Function | Call | Auth | Unconfigured |
|---|---|---|---|
| `ai-ask` | `sb.functions.invoke('ai-ask', { body: { question, excerpts: [{title, text}] } })` → `{ answer, model }` | user JWT | 503 `AI not configured` |
| `stripe-checkout` | `sb.functions.invoke('stripe-checkout', { body: { plan: 'founding' \| 'migration' } })` → `{ url }`, then `location.href = url` | user JWT | 503 `Checkout not configured` |
| `stripe-webhook` | Stripe → server only, never called by the client | Stripe signature | 503 |

UI must treat 503 from ai-ask/stripe-checkout as "opening soon" states,
never as errors that block note-taking. BYO-key AI remains the fallback
when hosted AI is unconfigured.

---

## Provisioning runbook (director / James)

### 1. Create the Supabase project (free)

1. supabase.com → New project. Name: `uncounted`. Region: closest to
   James/users (e.g. US West). Generate a strong database password and
   store it in the vault — it is not needed by the app, only for direct DB
   access.
2. Free plan. **Cost: $0.** Flag before any upgrade (see cost flags).

### 2. Apply the migration

- Fast path: Dashboard → SQL Editor → paste all of
  `supabase/migrations/0001_init.sql` → Run, then
  `supabase/migrations/0002_admin_trial.sql` → Run. Includes tables,
  RLS, triggers, storage bucket + policies, trial + super admin.
- CLI path (repeatable): `supabase link --project-ref <ref>` then
  `supabase db push`.
- Verify: Table Editor shows `profiles, collections, notes,
  note_collections, attachments`; Storage shows private bucket
  `attachments`; Authentication → Policies shows RLS enabled everywhere.

### 3. Auth settings

- Authentication → Providers → Email: enabled (email + password).
- **Confirm email: OFF for testing** — James and testers sign up and are in
  instantly; free-tier built-in email is rate-limited (a couple of emails
  per hour), so confirmation mail would throttle testing. Tradeoff: anyone
  can register an unowned email. **Turn confirm email ON (with custom SMTP,
  e.g. Resend) before public marketing.**
- Authentication → URL Configuration: Site URL = the GitHub Pages URL;
  add it (and `http://localhost:*` for local dev) to Redirect URLs.

### 4. Frontend config

Dashboard → Settings → API: copy Project URL + anon/publishable key into
`config.js` (shape in contract above). Commit it — the anon key is public;
RLS is the security boundary. **Never** commit the service-role key.

### 5. Edge functions + secrets

```bash
supabase functions deploy ai-ask
supabase functions deploy stripe-checkout
supabase functions deploy stripe-webhook --no-verify-jwt
supabase secrets set OPENAI_API_KEY=...        # when AI spend approved
supabase secrets set STRIPE_SECRET_KEY=... STRIPE_PRICE_FOUNDING_MONTHLY=price_...
supabase secrets set STRIPE_COUPON_MIGRATION=... STRIPE_WEBHOOK_SECRET=whsec_...
supabase secrets set APP_URL=https://<pages-url>
```

Each function degrades to a clean 503 until its secrets exist, so deploy
order doesn't block testing signup/import/sync. Stripe dashboard setup
(product, $6/mo price, 50%-off-12-months migration coupon = $36 first
year, webhook endpoint + events) is documented in the function files.
**Flag OpenAI/Stripe costs to James before setting those secrets** — AI
usage is per-token spend; Stripe takes its standard cut per transaction.

### 6. Grant James super admin (after he signs up)

1. James signs up in the app with his email (14-day trial starts).
2. Director: Supabase Dashboard → SQL Editor → run (replace the email):

   ```sql
   update public.profiles set is_admin = true
    where email = '<james-signup-email>';
   ```

   No password is involved and none goes in chat or code. The SQL
   editor runs as a privileged role, so the guard trigger allows it.
3. James reloads / signs in again → **Admin** button appears in the
   header → user table with plan/trial/counts and management actions.
4. Verify a non-admin cannot self-promote: as a normal user,
   `update profiles set is_admin = true` via the API must error with
   "plan, trial, and admin fields are not client-writable".

### 7. Smoke test (the James test)

1. Open the site → sign up with email/password → lands in app, profile
   row exists with `plan='trial'` and `trial_ends_at` 14 days out;
   trial banner shows days remaining.
2. Import Mem ZIP fixture + ENEX fixture → notes/collections/tags/dates
   present; rows in `notes`/`collections`; attachments in bucket.
3. Reload / second browser → sign in → same notes (sync works).
4. Search finds imported note; export ZIP downloads; re-import = no dupes.
5. Sign out → guest/local mode still works.

## Free-tier limits, pause risk, cost flags

Verified Dec 13, 2026 against secondary sources quoting Supabase's official
pricing/docs (fetched Nov–Dec 2026); re-check supabase.com/pricing before
quoting publicly:

- **$0 free plan**: 2 active projects, **500 MB database** per project,
  **1 GB file storage** (50 MB max upload), **50,000 MAU**, 5 GB egress,
  500k edge-function invocations, no automatic backups, 1-day log
  retention. Sources: stacksfree.com (official pages fetched 2026-11-14),
  wowsql.com (read 2026-11-29), stacksmesh.com (checked 2026-12-08).
- **Pause risk (the big one)**: free projects pause after ~1 week of low
  activity; while paused, sign-in and data stop working until manually
  resumed in the dashboard (restore window ~1 year). James knows this
  tradeoff from BarCrawling. Mitigations, in order:
  1. Real usage (James testing + early users) normally keeps it active —
     a few DB requests a day is typically enough.
  2. Keep-alive ping: a scheduled lightweight query (e.g. GitHub Actions
     cron hitting the REST API with the anon key) — cheap insurance, but
     check Supabase fair-use expectations before relying on it long-term.
  3. **Upgrade trigger**: first paying users or any marketing push →
     Pro (~$25/mo, never pauses, daily backups). Flag to James before
     incurring; do not let a Reddit launch land on a pausable project.
- **Attachment math**: 1 GB free storage fills fast with Evernote
  libraries. Watch bucket size during import testing; Pro (100 GB) or
  per-plan storage caps are the lever. Database 500 MB is plenty for
  text notes (roughly hundreds of thousands of typical notes).
- **No backups on free**: export-anytime (client ZIP) is the user-level
  safety net; before charging money, Pro backups or scheduled `pg_dump`
  become mandatory.
- Auth email: built-in sender is heavily rate-limited on free — fine with
  confirm-email off; custom SMTP (Resend) required before confirm-email on.

## Unverified / to confirm at provisioning

- Exact current free-tier numbers on supabase.com/pricing (secondary
  sources above agree, but director should eyeball the official page).
- Migration applied cleanly on a live project (no live DB yet — SQL was
  reviewed, not executed).
- `fts` generated column with `array_to_string(tags, ' ')` — standard
  pattern, but confirm no immutability error on first run; fallback is a
  trigger-maintained tsvector.
- Edge functions deployed + invoked (Deno runtime not available locally).
