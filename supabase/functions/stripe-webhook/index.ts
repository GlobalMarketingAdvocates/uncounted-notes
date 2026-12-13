// Uncounted — stripe-webhook edge function (skeleton, ready to configure).
//
// Receives Stripe events, verifies the signature, and updates
// public.profiles.plan / stripe_customer_id / stripe_subscription_id using
// the service-role key. This is the ONLY writer of plan fields.
//
// Deploy with JWT verification OFF (Stripe can't send a Supabase JWT):
//   supabase functions deploy stripe-webhook --no-verify-jwt
// Security comes from the Stripe signature check below instead.
//
// Secrets (edge-function secrets only):
//   STRIPE_WEBHOOK_SECRET  required (whsec_... from the webhook endpoint)
//   SUPABASE_SERVICE_ROLE_KEY is auto-injected by Supabase.
// Unconfigured -> 503 (Stripe will retry; nothing is silently dropped).
//
// JAMES / STRIPE DASHBOARD SETUP:
//   Developers -> Webhooks -> Add endpoint:
//     https://<project-ref>.supabase.co/functions/v1/stripe-webhook
//   Events: checkout.session.completed,
//           customer.subscription.updated,
//           customer.subscription.deleted
//   Copy the signing secret into STRIPE_WEBHOOK_SECRET.

import { createClient } from "jsr:@supabase/supabase-js@2";

const SIGNATURE_TOLERANCE_SECONDS = 300;

async function verifyStripeSignature(
  payload: string,
  signatureHeader: string,
  secret: string,
): Promise<boolean> {
  const parts = Object.fromEntries(
    signatureHeader.split(",").map((kv) => {
      const [k, v] = kv.split("=", 2);
      return [k?.trim(), v?.trim()];
    }),
  );
  const timestamp = Number(parts["t"]);
  const expected = parts["v1"];
  if (!timestamp || !expected) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > SIGNATURE_TOLERANCE_SECONDS) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${payload}`),
  );
  const actual = [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  // Constant-time comparison.
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) {
    diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
  if (!webhookSecret) {
    return new Response("Webhook not configured", { status: 503 });
  }

  const payload = await req.text();
  const signature = req.headers.get("stripe-signature") ?? "";
  if (!(await verifyStripeSignature(payload, signature, webhookSecret))) {
    return new Response("Invalid signature", { status: 400 });
  }

  let event: { type?: string; data?: { object?: Record<string, unknown> } };
  try {
    event = JSON.parse(payload);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  const admin = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  );

  const obj = event.data?.object ?? {};
  const metadata = (obj["metadata"] ?? {}) as Record<string, string>;
  const userId = metadata["user_id"] ??
    (typeof obj["client_reference_id"] === "string"
      ? obj["client_reference_id"]
      : null);

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        if (!userId) break;
        await admin.from("profiles").update({
          plan: metadata["plan"] === "migration" ? "migration" : "founding",
          stripe_customer_id: (obj["customer"] as string) ?? null,
          stripe_subscription_id: (obj["subscription"] as string) ?? null,
        }).eq("id", userId);
        break;
      }
      case "customer.subscription.updated": {
        if (!userId) break;
        const status = obj["status"] as string;
        if (status === "active" || status === "trialing") {
          await admin.from("profiles").update({
            plan: metadata["plan"] === "migration" ? "migration" : "founding",
            stripe_subscription_id: (obj["id"] as string) ?? null,
          }).eq("id", userId);
        } else if (
          status === "canceled" || status === "unpaid" ||
          status === "incomplete_expired"
        ) {
          await admin.from("profiles").update({ plan: "free" })
            .eq("id", userId);
        }
        break;
      }
      case "customer.subscription.deleted": {
        if (!userId) break;
        await admin.from("profiles")
          .update({ plan: "free", stripe_subscription_id: null })
          .eq("id", userId);
        break;
      }
      default:
        // Unhandled event types are acknowledged so Stripe stops retrying.
        break;
    }
  } catch {
    // 500 -> Stripe retries with backoff; better than losing a plan change.
    return new Response("Handler error", { status: 500 });
  }

  return new Response(JSON.stringify({ received: true }), {
    headers: { "Content-Type": "application/json" },
  });
});
