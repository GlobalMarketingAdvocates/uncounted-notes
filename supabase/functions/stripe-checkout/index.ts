// Uncounted — stripe-checkout edge function (skeleton, ready to configure).
//
// POST { plan: "personal" | "pro" } -> { url: string }
// NOTE round 2: UI plan names are personal/pro ($7.99/$9.99). This
// skeleton still has one price env var; wire two prices + migration
// coupon before configuring secrets / live charging (James approves).
// Auth: Supabase user JWT in Authorization header (verified via getUser).
// Redirects the browser to Stripe-hosted Checkout; no card data touches us.
//
// Pricing model:
//   founding  = $6/mo subscription (STRIPE_PRICE_FOUNDING_MONTHLY)
//   migration = same subscription + STRIPE_COUPON_MIGRATION applied, which
//               James configures in Stripe as 50% off for 12 months
//               ($6 x 12 x 50% = $36 first year), then regular $6/mo.
//
// Secrets (edge-function secrets only, never in static code):
//   STRIPE_SECRET_KEY            required
//   STRIPE_PRICE_FOUNDING_MONTHLY required (price_... id)
//   STRIPE_COUPON_MIGRATION      required only for the migration plan
//   APP_URL                      required, the public site origin (custom domain)
// Unconfigured -> clean 503 so the UI can say "checkout opening soon".
//
// JAMES / STRIPE DASHBOARD SETUP:
//   1. Product "Uncounted Founding" -> recurring price $6.00/month.
//   2. Coupon: 50% off, duration "repeating", 12 months (migration deal).
//   3. Copy price id + coupon id into the secrets above.
//   4. Point a webhook at the stripe-webhook function (see that file).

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

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
  const priceId = Deno.env.get("STRIPE_PRICE_FOUNDING_MONTHLY");
  const appUrl = (Deno.env.get("APP_URL") ?? "").replace(/\/$/, "");
  if (!stripeKey || !priceId || !appUrl) {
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

  let plan = "founding";
  try {
    const payload = await req.json();
    if (payload?.plan === "migration" || payload?.plan === "founding") {
      plan = payload.plan;
    }
  } catch {
    // Empty body = founding plan.
  }

  const form = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": "1",
    client_reference_id: user.id,
    "metadata[user_id]": user.id,
    "metadata[plan]": plan,
    "subscription_data[metadata][user_id]": user.id,
    "subscription_data[metadata][plan]": plan,
    // Success/cancel URLs come from server config, never from the client.
    success_url: `${appUrl}/?checkout=success`,
    cancel_url: `${appUrl}/?checkout=cancelled`,
  });
  if (user.email) form.set("customer_email", user.email);

  if (plan === "migration") {
    const coupon = Deno.env.get("STRIPE_COUPON_MIGRATION");
    if (!coupon) return json({ error: "Checkout not configured" }, 503);
    form.set("discounts[0][coupon]", coupon);
  }

  const stripeRes = await fetch(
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

  if (!stripeRes.ok) {
    return json({ error: `Stripe error (${stripeRes.status})` }, 502);
  }

  const session = await stripeRes.json();
  if (typeof session?.url !== "string") {
    return json({ error: "Stripe returned no checkout URL" }, 502);
  }
  return json({ url: session.url });
});
