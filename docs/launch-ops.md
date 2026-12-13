# Mindtrotter launch ops — SMTP / confirm-email + Supabase pause mitigation

Prep only, written 2026-12-13. **Nothing in this doc has been flipped.**
No settings changed, no accounts created, nothing pushed. Facts below were
web-verified 2026-12-13 against the official sources cited at the end.

Current state (given): Supabase project ref `cwjddymusafiavdbazfc`
(Free, us-west-1), confirm-email **OFF** for James's testing, built-in
Supabase email rate-limited. Free-until-revenue rule applies throughout.

Owner key: **[James]** = only James can/should do it (his accounts, DNS,
money). **[Agent]** = an agent can do it once James/coordinator says go.
**[Either]** = whoever is driving the dashboard that day.

---

## Part 1 — Custom SMTP (Resend) + confirm-email, ready to flip

### Verified facts

- **Supabase built-in email is not production-usable**: 2 messages/hour on
  every plan, best-effort, and it refuses to send to addresses that aren't
  project-team members. Custom SMTP works on the Free plan and is the
  documented fix. Enabling custom SMTP **in the dashboard** raises the
  auth email rate limit to **30/hour** automatically (configurable after).
- **Resend free tier**: **100 emails/day, 3,000/month** (sent + received
  share the quota), **up to 3 verified domains**, no card required.
  Paid plans remove the daily cap (Pro from $20/mo — not needed now).
- **Resend SMTP credentials** (same for every account):
  host `smtp.resend.com`, username literally `resend`, password = a
  Resend API key (`re_…`). Ports: 465 (implicit TLS) or 587 (STARTTLS);
  2465/2587 are alternates.
- **Sender must be on a verified domain.** Verify a subdomain and you can
  only send from that subdomain, not the root. Resend's own best practice
  is sending from a subdomain, not the root domain.
- **Domain verification DNS** (exact values come from Resend's Records
  tab — copy/paste, never type from memory): one **MX** + one **TXT
  (SPF)** on a `send.<subdomain>` host, one **TXT (DKIM)** on
  `resend._domainkey.<subdomain>`. Often verifies within ~15 min, can
  take up to 72h. DMARC TXT is recommended after verification.
- **App code check** (`app.js`): `signUp` passes **no `emailRedirectTo`**,
  so confirmation links fall back to the Supabase **Site URL**. That makes
  Site URL load-bearing — if it's still the default `http://localhost:3000`,
  confirmation emails will send users to localhost. (Future agent fix,
  not done here: pass `emailRedirectTo: window.location.origin…` so the
  same build works on Pages now and a custom domain later.)
- Users created while confirm-email is OFF are implicitly confirmed;
  flipping it ON does **not** lock out James or existing testers.

### Decision 1 (James): which Resend account?

Account separation matters here (vault = one login per site; the training
project already needed its own browser profile for this reason).

| Option | Pros | Cons |
|---|---|---|
| **A. BarCrawling.app Resend** | Exists | **Don't.** Client/production brand; mixes quota + sender reputation with BarCrawling mail; wrong domain family entirely. |
| **B. yourfriendjamesreynolds training Resend** (interim) | Exists; `yourfriendjamesreynolds.com` already verified there; free; no new account | Shares the 100/day quota with training mail; sender `no-reply@mindtrotter.yourfriendjamesreynolds.com` reads odd/phishy to strangers; reputation shared with training sends; uses 1 of 3 free domain slots |
| **C. New dedicated Mindtrotter Resend account** (project email, own browser profile) | Clean separation like training; own quota/reputation; ready for own domain | **New account = James decision + James signup**; another login to keep separated from the vault |

**Recommendation:** B only as an interim for closed/private beta if James
wants confirm-email on before Mindtrotter has its own domain. Before any
public/Reddit launch: C + Mindtrotter's own domain (domain registration
is a small real cost — James's call under free-until-revenue; a notes app
asking people to confirm email from someone else's personal domain will
cost trust and deliverability). Do not use A under any option.

### Decision 2 (James): sending domain/address

- Interim (option B): verify subdomain `mindtrotter.yourfriendjamesreynolds.com`,
  send as **Mindtrotter <no-reply@mindtrotter.yourfriendjamesreynolds.com>**.
- Public launch: verify `auth.<mindtrotter-domain>` (or `mail.…`),
  send as **Mindtrotter <no-reply@auth.<mindtrotter-domain>>**.
  Supabase guidance: keep auth mail on its own subdomain, separate from
  any future marketing mail.

### Runbook (in order — order protects James's signup/admin flip)

**Step 0 — James first, while confirm-email is still OFF. [James + Agent]**
1. James signs up in the app with his real email (instant, no confirm).
2. Agent/coordinator runs the admin SQL from `docs/backend.md` §6
   (`update public.profiles set is_admin = true where email = '…'`)
   in the Supabase SQL editor.
3. James reloads, confirms the Admin panel appears. Keep that session.
   *Everything after this can break email without ever locking James out.*

**Step 1 — Resend domain. [James signs in; Either drives]**
1. Sign into the chosen Resend account (training account = its separate
   browser profile; never overwrite the BarCrawling vault login).
2. Domains → Add Domain → enter the subdomain from Decision 2 → pick the
   default/US region → leave return-path default.
3. Open the domain's **Records** tab; keep it open for Step 2.
   Check the account's domain count first (free = 3).

**Step 2 — DNS in GoDaddy. [James — GoDaddy blocks the cloud browser]**
Domain Portfolio → `yourfriendjamesreynolds.com` → DNS → Add New Record,
three times. GoDaddy's **Name** field takes only the part *before* the
root domain (typing the full name creates a doubled domain that never
verifies). For the interim subdomain, names are:

| Type | Name (GoDaddy) | Value | Priority | TTL |
|---|---|---|---|---|
| MX | `send.mindtrotter` | exact value from Resend (e.g. `feedback-smtp.<region>.amazonses.com`) | 10 | 600 or default |
| TXT | `send.mindtrotter` | exact SPF value from Resend (`v=spf1 include:amazonses.com ~all` shape) | — | 600 or default |
| TXT | `resend._domainkey.mindtrotter` | exact DKIM value from Resend (`p=…`) | — | 600 or default |

- These sit on `send.mindtrotter…` / `resend._domainkey.mindtrotter…` —
  they do **not** touch the root MX records (ImprovMX forwarding etc.).
  Do not edit or delete any existing root records.
- No quotes around TXT values; GoDaddy handles that.
- Optional after verification: DMARC TXT at Name `_dmarc.mindtrotter`,
  value `v=DMARC1; p=none;` to start (check whether a root `_dmarc`
  already exists first — don't create conflicts; `p=none` is monitor-only).
- **Verification is judged in the Resend dashboard only** (domain flips
  to Verified; Resend also offers its dns.email checker). This VM's DNS
  is filtered/synthesized — `dig` from here proves nothing either way.
  Wait ~15 min, re-check Resend; up to 72h worst case.

**Step 3 — Resend API key. [James/Either in Resend dashboard]**
API Keys → Create API Key → name `mindtrotter-supabase-smtp`,
permission **Sending access**, restrict to the new domain if offered.
Copy it once; it goes **only** into Supabase's SMTP password field in
Step 5 — never into chat, code, this repo, or a file.

**Step 4 — Supabase URLs + templates (confirm still OFF). [Either]**
Project `cwjddymusafiavdbazfc` dashboard:
1. Authentication → URL Configuration:
   - **Site URL** = the live GitHub Pages URL (exact, https; coordinator
     to fill in the real URL — it isn't recorded in this repo).
     This is where confirmation links land today (see app-code note).
   - **Redirect URLs** allowlist, add each on its own line:
     - `<PAGES_URL>/**`
     - `http://localhost:8000/**` (local dev per README)
     - Later, custom domain: add `https://<domain>/**`, then move
       Site URL to `https://<domain>` once it's live and tested.
       Keep the Pages entry until the domain is proven.
2. Authentication → Emails → Templates (label may read "Email Templates"):
   - **Confirm sign up**: subject `Confirm your Mindtrotter account`.
     Keep the `{{ .ConfirmationURL }}` link exactly as-is. Short, plain,
     Mindtrotter-branded, no tagline/marketing copy (Supabase warns
     promotional auth mail trips spam filters), no "Supabase" wording.
   - Same light touch for **Reset password**, **Magic link**,
     **Invite user**, **Change email address** subjects/bodies.
     (App has no reset/magic-link UI yet — templates still matter the
     day those ship, and Invite is used in Step 6 testing.)

**Step 5 — Supabase custom SMTP. [Either; James pastes the key]**
Authentication → Emails → SMTP Settings (older layout: Project Settings →
Authentication → SMTP Settings) → **Enable custom SMTP** ON, then:

| Field | Value |
|---|---|
| Sender email | `no-reply@mindtrotter.yourfriendjamesreynolds.com` (interim) |
| Sender name | `Mindtrotter` |
| Host | `smtp.resend.com` |
| Port | `465` (use `587` only if 465 fails) |
| Username | `resend` |
| Password | the Step 3 API key |
| Minimum interval between emails | leave default if shown |

Save. Dashboard-enable auto-raises the auth email limit to 30/hour —
**leave it at 30/hour for now**: Resend free caps at 100/day, and
30/hour already lets a bot burn the day's quota in ~3 hours. Raise it
(Authentication → Rate Limits) only with a launch surge plan, and note
Supabase's abuse warning: public signup + confirm-email is a spam-bot
target; CAPTCHA on auth is the documented mitigation to consider
before marketing, not after an incident.

**Step 6 — Test SMTP before flipping confirm. [Either]**
1. Authentication → Users → Invite user → an address James controls
   that is **not** his admin account (plus-address is fine).
2. Verify: email arrives, From shows Mindtrotter + the new sender,
   link lands on the Pages Site URL (not localhost), Resend dashboard
   shows the send as delivered. Delete the invited test user after.
3. If it fails: check Resend Logs (domain mismatch = sender not on the
   verified subdomain), domain still Verified, key permission, port.
   Confirm-email is still OFF, so nothing is broken for real users yet.

**Step 7 — Flip confirm-email ON, last. [James says go; Either flips]**
Authentication → Sign In / Providers → Email → **Confirm email** ON → Save.
Immediately run the test procedure below in the same sitting.

**Rollback (any time):** Confirm email OFF restores instant signup
(existing confirmed users unaffected); disabling custom SMTP reverts to
built-in 2/hour team-only mail — only as a last resort, it breaks
confirmation for the public. Neither rollback touches note data.

### Test procedure (after Step 7)

1. Fresh browser/incognito → sign up with a new plus-address James
   controls → app says check email, no session yet.
2. Confirmation email arrives from the Mindtrotter sender (check spam
   folder too; note placement), link opens the Pages URL, account
   confirms, sign-in works, trial banner shows, profile row exists.
3. James's original admin account still signs in, Admin panel intact.
4. Wrong-password and unconfirmed-account sign-in attempts fail cleanly.
5. Resend dashboard: sends logged/delivered, quota usage sane.
6. Repeat signup once from a different mailbox provider (e.g. Gmail vs
   Outlook) if available — deliverability differs by provider.

---

## Part 2 — Supabase Free pause mitigation (zero-cost first)

### Verified facts

- Free projects pause after **too little database activity over ~7 days**;
  paid plans never pause. Owner gets a warning email ~a week before and
  another when it happens. Paused = API/sign-in down, data/settings kept,
  resumable from the dashboard (restore window ~1 year).
- What counts: opening the project in the dashboard or **sending real
  requests / API calls from the app**. "A few requests a day is usually
  enough … though that isn't a guarantee." The exact threshold is **not
  published** — any keep-alive is insurance, not a promise. Supabase's
  only documented prevention is a paid plan.
- **Does a REST ping count?** It's the documented *kind* of activity
  (API call hitting the database), so a small REST query a few times a
  day is a sound bet — with the no-guarantee caveat above. A bare
  auth-health or REST-root ping may never touch Postgres, so the draft
  workflow instead queries a real table as anon: anon has no grants
  (migration 0001), so Postgres denies it (401 / 42501, verified live
  2026-12-13) and **zero data is returned**, but the database did the
  work. That is the harmless endpoint; no note data is touched.
- **GitHub Actions**: standard runners are free/unlimited on **public**
  repos (this repo is public for Pages). Caveat: scheduled workflows in
  public repos are **auto-disabled after 60 days with no repository
  activity** — any commit resets the clock, and a disabled schedule
  fails silently, so check the Actions tab if the repo goes quiet.
- **Supabase Pro**: from **$25/mo** per org (includes $10 compute credit
  covering one Micro project), never pauses, daily backups (7-day
  retention), bigger quotas. The $25 is a floor; overages/add-ons extra.

### Options compared

| Option | Cost | New account? | Verdict |
|---|---|---|---|
| Real usage (James + testers daily) | $0 | No | Primary defense while testing; not enough alone in quiet weeks |
| **GitHub Actions keep-alive** in this repo | $0 (public repo) | No | **Recommended now.** Drafted locally at `.github/workflows/keepalive.yml`, **not pushed** — coordinator decides. 3 pings/day, reads public URL+publishable key from `config.js`, no secrets, fails red if paused (HTTP 540) |
| cron-job.org-style external cron | $0 | **Yes — flag** | Works and avoids the 60-day rule, but a new account/service to own; only if Actions route proves unreliable. Publishable key in its headers is public-safe, never a service key |
| Supabase Pro | $25/mo | No | The only guarantee. Trigger below |

Optional hardening later (needs a DB migration, coordinator's call, not
done here): a tiny `keepalive` table or RPC that anon may read/execute
returning a constant `1`, so the ping gets a clean 200 instead of a
designed 401. Current draft works without any schema change.

### Pro upgrade trigger (any one = bring it to James before spending)

- First paying user, or any public/Reddit marketing push (never launch
  onto a pausable project).
- A pause warning arrives despite keep-alive + real usage.
- Storage approaching 1 GB (big Evernote imports) or DB approaching
  500 MB — watch both during import testing.
- Backups become non-optional (charging money = Pro daily backups or a
  scheduled `pg_dump` routine; Free has no automatic backups).

### If it pauses anyway [James/Either]

Dashboard → organization → project → **Resume project** → confirm.
Data/settings return as-were; then sign-in + sync smoke test, check the
Actions keep-alive runs, and treat it as a Pro-trigger conversation.

---

## Ready-to-flip checklist

SMTP / confirm-email:
- [ ] James decision: Resend account (recommendation: training account
      interim only; dedicated account + own domain before public launch;
      never BarCrawling's)
- [ ] James decision: sending subdomain/address (interim:
      `no-reply@mindtrotter.yourfriendjamesreynolds.com`)
- [ ] James signed up + admin flip verified (confirm still OFF)
- [ ] Resend domain added; Records tab open
- [ ] James added MX + SPF TXT + DKIM TXT in GoDaddy (names above)
- [ ] Resend dashboard shows domain **Verified** (not dig)
- [ ] Sending-access API key created, domain-restricted, pasted only
      into Supabase
- [ ] Site URL = live Pages URL; redirect allowlist set (+ localhost)
- [ ] Templates: subjects/branding set, `{{ .ConfirmationURL }}` intact
- [ ] Custom SMTP saved (table in Step 5); rate limit left at 30/hour
- [ ] Invite-user test delivered, From + landing URL correct
- [ ] James says go → Confirm email ON → full test procedure passed

Pause mitigation:
- [ ] Coordinator decision: push `.github/workflows/keepalive.yml`
      (drafted locally, unpushed) and manually run it once
      (workflow_dispatch) to see a green "database is alive" run
- [ ] Calendar/agent check: repo activity at least every ~50 days, or
      re-enable the workflow in the Actions tab
- [ ] Supabase warning-email inbox is one James actually reads
- [ ] Pro trigger list agreed; no upgrade without James's explicit go

## Sources (verified 2026-12-13)

- Resend pricing / free limits: https://resend.com/pricing ·
  https://resend.com/docs/knowledge-base/account-quotas-and-limits
- Resend domain verification + subdomain rule:
  https://resend.com/docs/add-a-domain
- Resend GoDaddy DNS records:
  https://resend.com/docs/guides/dns/godaddy
- Resend + Supabase (SMTP/integration):
  https://resend.com/docs/knowledge-base/getting-started-with-resend-and-supabase
- Supabase custom SMTP (built-in 2/hr, team-only, 30/hr after enable):
  https://supabase.com/docs/guides/auth/auth-smtp
- Supabase auth rate limits: https://supabase.com/docs/guides/auth/rate-limits
- Supabase redirect URLs / Site URL fallback:
  https://supabase.com/docs/guides/auth/redirect-urls
- Supabase email templates + Confirm email toggle:
  https://supabase.com/docs/guides/auth/auth-email-templates
- Supabase free-project pausing:
  https://supabase.com/kb/faqs/platform/free-project-pausing
- GitHub Actions billing (public repos free):
  https://docs.github.com/en/billing/concepts/product-billing/github-actions
- GitHub-hosted runners (free/unlimited on public):
  https://docs.github.com/en/actions/reference/runners/github-hosted-runners
- cron-job.org free tier (secondary): https://freetier.wiki/services/cron-job-org/
