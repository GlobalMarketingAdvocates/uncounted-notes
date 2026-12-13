# Mindtrotter landing/app split — hosting plan

Status: **research + plan only** (Dec 13, 2026). No accounts created, nothing
pushed, no app code changed. Coordinator handles any pushes; James does
account creation and GoDaddy DNS himself.

## TL;DR recommendation

- **App host: Cloudflare Pages (Free plan)**, Git-connected to the existing
  repo, custom subdomain `mindtrotter.yourfriendjamesreynolds.com` via a
  GoDaddy CNAME. No nameserver move needed (it's a subdomain, not an apex).
- **Landing/pitch stays on GitHub Pages**, but as a *landing-only build*:
  no app section, no auth form, no import, no upgrade buttons, no
  `app.js`/`config.js`/Supabase/JSZip scripts. CTAs link out to the app URL.
- **One repo, one small build script, two outputs** (see §4). Each host only
  ever receives its own files — that is what makes the split real. Simply
  unlinking `app.html` on GitHub Pages would still host the app there.
- Give the **clean subdomain to the app**, not the landing. The app origin
  is where IndexedDB guest notes, the Supabase session, the BYO AI key, and
  the PWA install live; moving it later strands guest data. A landing page
  can move domains any time with zero data loss.
- Cut over **before** public marketing and before Stripe charging, per
  James's hosting model. Do the parity deploy to Cloudflare first, strip
  the landing second (checklist in §7).

---

## 1. Why move at all (GitHub Pages policy)

GitHub's own Pages limits doc: Pages "is not intended for or allowed to be
used as a free web-hosting service to run your online business, e-commerce
site, or any other website that is primarily directed at either
facilitating commercial transactions or providing commercial software as a
service (SaaS)," and shouldn't be used for sensitive transactions like
sending passwords.
Source: https://github.com/github/docs/blob/main/content/pages/getting-started-with-github-pages/github-pages-limits.md

Today the combined page does all of that on `globalmarketingadvocates.github.io`:
email+password sign-in, the full notes app, and upgrade buttons wired to a
Stripe-checkout edge function. That is exactly what must move.

**Residual grey area (flagged, James's call):** even a landing-only page on
GitHub Pages that advertises pricing and links to checkout is arguably
"directed at facilitating commercial transactions." GitHub permits
showcase pages and some monetization (donation/crowdfunding links), but
there is no explicit blessing for a SaaS pitch page. The split below
follows James's stated model (Pages = pitch only) and removes every
functional/commercial element from Pages; if James wants zero grey area,
Cloudflare Free can host the landing too at $0 and the split becomes
unnecessary. That decision is his, not made here.

## 2. Cloudflare Pages Free — verified terms

Checked Dec 13, 2026 against official Cloudflare pages (docs pages show
"Updated: 2026-11-28" / "2026-12-03"; product page crawled same day).

| Item | Free plan | Source |
|---|---|---|
| Price | $0 "forever" | https://www.cloudflare.com/en-ca/products/pages/ |
| Bandwidth / requests | "All plans come with unlimited sites, seats, requests, and bandwidth"; static-asset requests "free and unlimited" on free and paid plans | product page above; https://developers.cloudflare.com/pages/functions/pricing |
| Builds | 500/month, 1 at a time, 20-min timeout | https://developers.cloudflare.com/pages/platform/limits |
| Custom domains | 100 per project | limits page above |
| Files | 20,000 per site, max 25 MiB per file | limits page above |
| Projects | 100 per account | limits page above |
| Users/seats | Unlimited dashboard users; public **and private** GitHub repos supported | limits page; https://developers.cloudflare.com/pages/get-started |
| Functions (if ever added) | Count toward Workers Free quota: 100,000 requests/day shared, resets midnight UTC | https://developers.cloudflare.com/pages/functions/pricing |
| Deployment retention | 30 days; 100 most recent + current production always kept (rollback window) | limits page above |

Mindtrotter today is ~30 files, largest `app.js` ≈ 93 KB — nowhere near
any of these limits. We use **zero** Pages Functions (backend is Supabase),
so the Workers quota never comes into play; every request is a static
asset = free and unlimited.

### Commercial use — read this precisely

- **No non-commercial restriction found** in Cloudflare's Pages limits,
  pricing, or product pages. Unlike GitHub Pages and Vercel Hobby, there
  is no "personal/non-commercial only" clause. Cloudflare Community
  answers state commercial use of the Free plan is OK (no SLA, no support
  beyond account/billing):
  https://community.cloudflare.com/t/is-commercial-use-allowed-on-the-free-plan-for-pages-functions-kv/971058
  — community, not contract; treat as corroboration, not a guarantee.
- **One clause that matters for Stripe:** Cloudflare's Self-Serve
  Subscription Agreement §2.2.1(h) reportedly bars *processing or
  collecting credit-card information on a web property receiving Free
  Services*. (Surfaced via community/secondary reporting; **re-verify in
  the agreement text at signup** — not independently confirmed from the
  official terms page in this pass.) Mindtrotter's design already complies:
  upgrade buttons redirect to **Stripe-hosted Checkout**; no card fields
  ever render on our origin. **Rule going forward: never embed a card
  form / Stripe Elements on the free host without re-checking terms.**
- Free = no SLA and Cloudflare can change/end free services. Acceptable
  for launch; the site is static and redeployable elsewhere in an hour.

### Account requirement (James step)

Yes — a Cloudflare account is required. Flow per official docs: sign in to
the Cloudflare dashboard → Workers & Pages → Create application → continue
to Pages → Import an existing Git repository → authenticate GitHub →
select repo → set build config → Save and Deploy.
Source: https://developers.cloudflare.com/pages/get-started
(and the Git integration guide it links). Whether signup asks for a card
was **not verified**; the plan itself is $0 — do not select any paid plan
or Workers Paid upsell.

### Gotchas specific to us

1. **Cloudflare now steers new projects to Workers.** Current Pages docs
   open with "For new static sites and full-stack applications, start with
   Cloudflare Workers" (https://developers.cloudflare.com/pages/get-started).
   Pages is still supported, with an official Pages→Workers migration
   guide, and static-asset pricing is identical. **Why Pages anyway:**
   Pages supports a custom *subdomain* on external DNS via CNAME without
   moving nameservers (see §6); that is exactly our GoDaddy situation.
   If James ever moves `yourfriendjamesreynolds.com` DNS to Cloudflare,
   re-evaluate Workers then. Either way the app files don't change.
2. **Choose Git integration from the start**, not Direct Upload — Git
   deploys on every push like GitHub Pages does today, and Direct Upload
   projects can't be converted to Git later.
3. **Preview deployments are public** `*.pages.dev` URLs (per branch/PR).
   The app will be reachable there too. Password sign-in will work on
   previews (Supabase auth isn't origin-locked), email-confirm links will
   point at production (Site URL), and guest notes there are a separate
   IndexedDB. Options: leave it (code is already public), or gate previews
   with Cloudflare Access. Decide at setup; not a blocker.
4. **Supabase + Stripe need no Cloudflare-side config.** Browser calls go
   directly to `*.supabase.co`; edge functions already send
   `Access-Control-Allow-Origin: *` (`supabase/functions/*/index.ts`).
   Stripe webhook still points at Supabase, unchanged. Only return URLs
   change (§5).
5. New accounts have a temporary cap on project creation in the first
   48 hours (limits page) — irrelevant for one project, noted for
   completeness.

## 3. Alternatives compared

| | Cloudflare Pages Free | Netlify Free | Vercel Hobby |
|---|---|---|---|
| Commercial use on free | No restriction found (see §2) | **Explicitly allowed**: "Netlify's Free plan has no restriction on commercial use, so you can launch a product and charge for it within the plan's credit limit" — https://www.netlify.com/solutions/web-applications/ | **Prohibited**: Terms §4, "You shall only use the Services under a Hobby plan for your personal or non-commercial use," with removal without notice — https://vercel.com/legal/terms |
| Allowance | Unlimited static bandwidth/requests; 500 builds/mo | 300 credits/mo **hard limit**, shared pool: production deploy 15 credits, bandwidth 20 credits/GB (≈15 GB max), requests 2/10k — https://www.netlify.com/pricing/ and https://docs.netlify.com/manage/billing/billing-for-credit-based-plans/how-credits-work/ | Generous allowances, moot given the ban |
| At the limit | Static site keeps serving | **All projects on the team pause** until next cycle ("Site not available") — credits doc above | Features pause ~30 days |
| Fit for Mindtrotter | ✅ Recommended | ⚠️ Viable fallback, but James's Netlify credits were already exhausted Dec 13 on another project (cycle Nov 19–Dec 18), and a hard-pause host is a bad home for a paid notes app | ❌ Disqualified for a charging SaaS |

## 4. Current code structure (inspected, read-only)

- `index.html` (384 lines) is **one combined page**: header with auth
  state/Sign-in button → hero with working import dropzone
  (`#hero-file-input`, `#hero-dropzone`) → Mem/Evernote/migrate/feature
  sections → **`#app` section (lines ~148–284)**: auth panel, trial
  banner, admin panel, capture bar, three-pane library → **pricing
  section with `data-upgrade` buttons** → FAQ → mobile nav → scripts:
  JSZip CDN, supabase-js CDN, `config.js`, `app.js`. Hash anchors only
  (`#app`, `#pricing`, …); **no router, no separate routes**.
- `app.js` (1,970 lines) is one IIFE: pure parsers (Node-testable) →
  IndexedDB store → Supabase sync → UI → auth wiring → upgrade handler
  that invokes the `stripe-checkout` edge function and redirects to the
  returned Stripe URL. It **assumes all DOM ids exist** (e.g.
  `$("hero-file-input").addEventListener`, `document.getElementById("app")`)
  — so you cannot just delete the `#app` section and keep `app.js` on the
  landing; it would throw. Landing build must drop `app.js` entirely
  (plus `config.js`, supabase-js, JSZip), or app.js needs null-guards.
- `config.js`: `appName`, `supabaseUrl`, publishable key. **No `appUrl` /
  landing URL yet.** All asset paths are relative — the site is already
  host-portable (README confirms: no hosting branding, relative paths).
- `manifest.webmanifest`: `start_url: "."`, `scope: "."` — relative, so it
  works unchanged on the app host. It should ship **only** with the app
  build (landing shouldn't be installable as the app).
- `supabase/functions/stripe-checkout/index.ts`: success/cancel URLs are
  server-side from the **`APP_URL` edge-function secret**:
  `${APP_URL}/?checkout=success` and `?checkout=cancelled`. Note:
  `app.js` currently does **not** read the `checkout` query param — add
  handling (banner + profile refresh) before charging, regardless of host.
- Auth: `signUp({email, password})` with **no `emailRedirectTo`**;
  `docs/backend.md` says Supabase Site URL = GitHub Pages URL, confirm-email
  currently OFF for testing. When confirm-email turns on, email links land
  on Site URL / the redirect allowlist — both must point at the app host.
- **Origin-bound data (the big one):** guest notes (IndexedDB db
  `uncounted`), sync queue + migrated flags + BYO OpenAI key
  (localStorage), Supabase session, and PWA install are all per-origin.
  Guest notes created on `github.io` will **not** appear on the new domain.
  Signed-in users are fine (library pulls from Supabase; first sign-in
  offers local→account migration). Pre-cutover, any real guest users need
  "sign in to sync, or export a ZIP" messaging. Today that's mostly James
  testing — another reason to cut over before marketing.

### Target builds

One repo + a tiny build script (e.g. `scripts/build.mjs`, no dependencies)
that emits two output folders from marked-up source:

- **`dist-landing/` → GitHub Pages**: landing `index.html` (hero, Mem/
  Evernote/migrate/features/pricing-copy/FAQ), `styles.css`, `assets/`.
  Changes vs today: hero import dropzone and header Sign-in become plain
  CTA links to the app URL; `#app` section, auth/admin markup, mobile app
  nav, manifest link, and all four script tags removed; pricing buttons
  become links to the app (upgrade itself happens in-app); canonical/OG
  URLs absolute.
- **`dist-app/` → Cloudflare Pages**: full app page (initially the current
  combined page for parity; optionally app-only later — keeping the
  landing sections in the app build is harmless and preserves the
  import-on-hero flow), `app.js`, `config.js`, `styles.css`, `assets/`,
  `manifest.webmanifest`, plus `_headers`/`_redirects` if needed
  (e.g. `/?checkout=*` needs no redirect; SPA fallback not required —
  single page, hash anchors).

How each host builds it:

- **Cloudflare Pages**: Git integration, production branch `main`, build
  command `node scripts/build.mjs app`, output directory `dist-app`.
  (Docs: leave build command blank only if no build step; we will have
  one.) Every push redeploys — same cadence as today.
- **GitHub Pages**: today it serves the repo root as-is (`.nojekyll`
  present). Landing-only output requires switching Pages source to
  **GitHub Actions** (`node scripts/build.mjs landing` + deploy-pages) —
  a repo-settings change for James/coordinator — or a dedicated landing
  branch. Actions is cleaner. Until that switch flips, GitHub Pages keeps
  serving the combined page, so sequence matters (§7).

## 5. URL/config touchpoints

| Touchpoint | Today | After cutover |
|---|---|---|
| `config.js` | Supabase URL + key only | Add `appUrl` (and maybe `landingUrl`); landing CTAs and any cross-links read from one place. Safe to add early with current URL as value. |
| Supabase Auth → URL Configuration | Site URL = GitHub Pages URL; redirect URLs include it + `http://localhost:*` (per `docs/backend.md`) | Site URL = `https://mindtrotter.yourfriendjamesreynolds.com`; redirect allowlist += app domain, `https://<project>.pages.dev` (optional, previews), keep localhost; remove github.io after cutover. **Add new URLs before cutover** so nothing breaks mid-flip. |
| `app.js` signUp | No `emailRedirectTo` (falls back to Site URL) | Pass explicit `emailRedirectTo: appUrl` so confirm/reset emails are host-correct even if Site URL lags. Safe pre-cutover change. |
| Stripe `APP_URL` secret (Supabase edge fn) | Unset/placeholder (checkout 503s, "opening soon") | `https://mindtrotter.yourfriendjamesreynolds.com` → success/cancel return to the app. Set at charging time, not before. |
| Stripe webhook | → Supabase `stripe-webhook` fn | Unchanged (host-independent). |
| Manifest | `start_url "."` on combined page | App build only; value unchanged. Installed PWAs from github.io origin won't migrate — users reinstall from app domain. |
| Canonical / OG / meta | Relative `og:image`, no canonical | Absolute URLs: landing canonical = landing URL, app canonical = app domain. |
| README / docs/backend.md | "GitHub Pages" hosting, Site URL instructions | Update at cutover so runbooks match reality. |

## 6. DNS: `mindtrotter.yourfriendjamesreynolds.com`

- It's a **subdomain**, so per Cloudflare docs it does **not** need to be a
  Cloudflare zone and nameservers stay at GoDaddy:
  https://developers.cloudflare.com/pages/configuration/custom-domains
- Order matters: **(1)** add the custom domain inside the Pages project
  (Workers & Pages → project → Custom domains → Set up a custom domain),
  **(2)** then in GoDaddy add one record:
  `CNAME  mindtrotter  →  <project>.pages.dev`
  (exact target shown in the Cloudflare dashboard). Cloudflare issues the
  TLS cert automatically; check for conflicting CAA records if cert
  issuance stalls (docs page above).
- James does GoDaddy himself (standing rule — GoDaddy blocks Muse's
  browser). Give him the exact record; verify via Cloudflare dashboard
  status, **not** `dig` (VM DNS is filtered — standing lesson).
- Landing URL decision: landing stays at
  `https://globalmarketingadvocates.github.io/uncounted-notes/` unless
  James later points a (different) subdomain at GitHub Pages via CNAME
  file + DNS. Do **not** put the landing on
  `mindtrotter.yourfriendjamesreynolds.com` and the app elsewhere — see
  origin-permanence reasoning in the TL;DR.
- Rollback DNS: delete/repoint the single CNAME; nothing else in the zone
  is touched. Note Cloudflare's warning: flipping a Pages custom-domain
  DNS entry away and back can leave it inactive until re-verified — for
  rollback prefer removing the domain in the dashboard too, and treat
  DNS flip-flopping as a last resort (docs page above).

## 7. Cutover checklist (in order)

**Phase 0 — safe pre-cutover code (coordinator pushes; behavior unchanged)**
1. `config.js`: add `appUrl` (current github.io URL for now).
2. `app.js`: explicit `emailRedirectTo`; handle `?checkout=success|cancelled`
   (banner + profile refresh); null-guard hero/app element wiring if the
   landing will ever ship a reduced script (not needed if landing ships
   no JS — preferred).
3. Add `scripts/build.mjs` producing `dist-landing/` + `dist-app/`; test
   both outputs locally (`python3 -m http.server` in each) and run
   `node tests/run-tests.js`. GitHub Pages still serves root — no live
   change yet.

**Phase 1 — James: accounts (his hands only)**
4. Create Cloudflare account (free plan; decline paid upsells), verify email.
5. Workers & Pages → Create → Pages → Import existing Git repository →
   authorize GitHub (scope to this repo if offered; org approval for
   GlobalMarketingAdvocates may be required) → select repo.
6. Build settings: production branch `main`, build command
   `node scripts/build.mjs app`, output `dist-app`. Deploy; note the
   `<project>.pages.dev` URL.
7. **Parity test on pages.dev**: landing renders, import Mem ZIP + ENEX,
   sign in/out, sync round-trip, export, trial banner, admin panel,
   upgrade button still says "checkout opening soon" (Stripe unconfigured).

**Phase 2 — domain + backend URLs**
8. Cloudflare dashboard: add custom domain
   `mindtrotter.yourfriendjamesreynolds.com` to the project.
9. James in GoDaddy: `CNAME mindtrotter → <project>.pages.dev`. Wait for
   Cloudflare to show domain active + cert issued.
10. Supabase Auth URL Configuration: add app domain (+ pages.dev if
    wanted) to Redirect URLs; **then** set Site URL to the app domain.
11. Re-test on the real domain: signup (confirm-email flow if on),
    sign-in, import, sync, export, PWA install prompt/manifest.

**Phase 3 — landing strip + flip**
12. `config.js` `appUrl` → `https://mindtrotter.yourfriendjamesreynolds.com`;
    landing CTAs now point at the app.
13. Switch GitHub Pages source to GitHub Actions landing build
    (James/coordinator, repo settings). Verify github.io URL now serves
    landing-only: no auth form, no import, no app.js in page source,
    CTAs land on the app domain.
14. Remove github.io from Supabase redirect allowlist. Update README +
    `docs/backend.md` hosting/Site-URL lines.
15. Only after all of the above: Stripe configuration (`APP_URL` secret =
    app domain, prices/coupon/webhook) and public marketing.

**Rollback**
- Before Phase 3: nothing user-facing changed; delete the Cloudflare
  project / CNAME and stop.
- After Phase 3: revert the Pages-source switch (or redeploy previous
  landing build), point Supabase Site URL back, remove CNAME + custom
  domain. Signed-in data is safe in Supabase throughout; guest IndexedDB
  exists separately per origin, so a rollback doesn't delete notes — it
  changes which origin's local copy the user sees. Cloudflare deployment
  rollback covers bad app deploys within the 30-day/100-deployment window.

## 8. Risks / open decisions for James

1. **Landing-on-Pages grey area** (§1) — accept, or move landing to
   Cloudflare too and retire the split.
2. **Guest-data stranding** at cutover (§4) — mitigate with sign-in/export
   messaging; trivial if done pre-marketing, painful after.
3. **Cloudflare Free terms**: no SLA/support; card-collection clause means
   hosted-checkout-only forever on free (§2); re-verify agreement at signup.
4. **Pages vs Workers direction** (§2 gotcha 1) — Pages is supported but
   not where new features land; migration path exists if that ever matters.
5. **Public preview URLs** for the app (§2 gotcha 3) — leave or Access-gate.
6. Pre-existing, not hosting: checkout skeleton still has one price env
   var vs personal/pro UI plans; `?checkout=` param unhandled; confirm-email
   + custom SMTP still pending before marketing (per `docs/backend.md`).
