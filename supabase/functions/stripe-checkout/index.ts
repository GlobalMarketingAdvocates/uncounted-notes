// Mindtrotter — stripe-checkout edge function.
//
// POST { plan: "personal" | "pro",
//        interval: "monthly" | "yearly",
//        migration?: boolean } -> { url: string }
// Auth: Supabase user JWT in Authorization header (verified via getUser).
// Redirects the browser to Stripe-hosted Checkout; no card data touches us.
// The stripe-webhook function is what actually grants the plan after payment.
//
// Pricing (James, Dec 13 2026):
//   Personal  $7.99/month  or  $69.99/year
//   Pro       $9.99/month  or  $99.99/year
//   Migration (coming from Mem/Evernote): first year half price —
//   $34.99 Personal / $49.99 Pro on the yearly prices — via a 50%-off
//   coupon repeating for 12 months, then the regular price. (The coupon
//   would also halve a monthly plan for 12 months if migration=true is
//   sent with interval="monthly"; the advertised first-year amounts
//   assume yearly billing. Stripe rounds the half-cent on $69.99/2.)
//
// Secrets (edge-function secrets only, never in static code):
//   STRIPE_SECRET_KEY             required (sk_live_... / sk_test_...)
//   STRIPE_PRICE_PERSONAL_MONTHLY required (price_... id, $7.99/month)
//   STRIPE_PRICE_PERSONAL_YEARLY  required (price_... id, $69.99/year)
//   STRIPE_PRICE_PRO_MONTHLY      required (price_... id, $9.99/month)
//   STRIPE_PRICE_PRO_YEARLY       required (price_... id, $99.99/year)
//   STRIPE_COUPON_MIGRATION       required only when migration=true
//   APP_URL                       required, the public site origin
//                                 (custom domain, no trailing path)
// Unconfigured (any required secret above missing) -> clean 503
// "Checkout not configured" so the UI can say "checkout opening soon".
// Never fake a success URL.
//
// JAMES / STRIPE DASHBOARD SETUP (one-time):
//   1. Product catalog -> Add product "Mindtrotter Personal":
//        - recurring price $7.99 USD, billed monthly
//        - recurring price $69.99 USD, billed yearly
//   2. Product catalog -> Add product "Mindtrotter Pro":
//        - recurring price $9.99 USD, billed monthly
//        - recurring price $99.99 USD, billed yearly
//   3. Product catalog -> Coupons -> Create coupon (migration deal):
//        - 50% off, duration "repeating", 12 months
//        - (applies to both products; no product restriction needed)
//   4. Copy the four price ids (price_...) and the coupon id into the
//      edge-function secrets listed above, plus STRIPE_SECRET_KEY from
//      Developers -> API keys and APP_URL = the live site origin.
//   5. Webhook: point an endpoint at the stripe-webhook function —
//      see the header of supabase/functions/stripe-webhook/index.ts
//      for the exact events and its STRIPE_WEBHOOK_SECRET.
//   Test first with test-mode keys/prices/coupon and a Stripe test card;
//   only swap in live keys when James approves live charging.

import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

type Plan = "personal" | "pro";
type Interval = "monthly" | "yearly";

// Env-var price map: plan + interval -> secret holding the Stripe price id.
const PRICE_ENV: Record<Plan, Record<Interval, string>> = {
  personal: {
    monthly: "STRIPE_PRICE_PERSONAL_MONTHLY",
    yearly: "STRIPE_PRICE_PERSONAL_YEARLY",
  },
  pro: {
    monthly: "STRIPE_PRICE_PRO_MONTHLY",
    yearly: "STRIPE_PRICE_PRO_YEARLY",
  },
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
  const appUrl = (Deno.env.get("APP_URL") ?? "").replace(/\/$/, "");
  if (!stripeKey || !appUrl) {
    return json({ error: "Checkout not configured" }, 503);
  }

  const authHeader = req.headers.get("Authorization") ?? "";
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    { global: { headers: { Authorization: authHeader } } },
  );
  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (userError || !userData.user) return json({ error: "Unauthorized" }, 401);
  const user = userData.user;

  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return json({ error: "Invalid request body" }, 400);
  }

  const plan = payload?.plan;
  const interval = payload?.interval;
  const migration = payload?.migration ?? false;
  if (plan !== "personal" && plan !== "pro") {
    return json({ error: "Invalid plan" }, 400);
  }
  if (interval !== "monthly" && interval !== "yearly") {
    return json({ error: "Invalid interval" }, 400);
  }
  if (typeof migration !== "boolean") {
    return json({ error: "Invalid migration flag" }, 400);
  }

  const priceId = Deno.env.get(PRICE_ENV[plan][interval]);
  if (!priceId) {
    return json({ error: "Checkout not configured" }, 503);
  }

  let coupon: string | undefined;
  if (migration) {
    coupon = Deno.env.get("STRIPE_COUPON_MIGRATION");
    if (!coupon) return json({ error: "Checkout not configured" }, 503);
  }

  const form = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": "1",
    client_reference_id: user.id,
    "metadata[user_id]": user.id,
    "metadata[plan]": plan,
    "metadata[interval]": interval,
    "metadata[migration]": String(migration),
    "subscription_data[metadata][user_id]": user.id,
    "subscription_data[metadata][plan]": plan,
    "subscription_data[metadata][interval]": interval,
    "subscription_data[metadata][migration]": String(migration),
    // Success/cancel URLs come from server config, never from the client.
    success_url: `${appUrl}/?checkout=success`,
    cancel_url: `${appUrl}/?checkout=cancelled`,
  });
  if (user.email) form.set("customer_email", user.email);
  if (coupon) form.set("discounts[0][coupon]", coupon);

  let stripeRes: Response;
  try {
    stripeRes = await fetch(
      "https://api.stripe.com/v1/checkout/sessions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${stripeKey}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form,
        signal: AbortSignal.timeout(30_000),
      },
    );
  } catch {
    return json({ error: "Stripe unreachable" }, 502);
  }

  if (!stripeRes.ok) {
    return json({ error: `Stripe error (${stripeRes.status})` }, 502);
  }

  const session = await stripeRes.json().catch(() => null);
  if (typeof session?.url !== "string") {
    return json({ error: "Stripe returned no checkout URL" }, 502);
  }
  return json({ url: session.url });
});
