// HireFit — Polar webhook.
// Polar calls this when an order is paid or a subscription changes. It checks the message really came
// from Polar (Standard Webhooks signature), then adds 10 scans for a pack, or turns Unlimited on or off.
// The buyer's HireFit user id travels in the checkout link as ?reference_id=…, which Polar copies into
// the metadata of the order and the subscription.
//
// Secrets (Supabase > Edge Functions > Secrets):
//   POLAR_WEBHOOK_SECRET   the secret of the webhook endpoint in Polar (Settings > Webhooks)
//   POLAR_PRODUCT_PACK     optional, product id of the 10-scan pack (default: the live HireFit product)
//   POLAR_PRODUCT_SUB      optional, product id of the Unlimited monthly plan (default: the live HireFit product)
//   PACK_CREDITS           optional, scans per pack (default 10)
// Deployed with JWT verification off: Polar doesn't send a Supabase sign-in, the signature check replaces it.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const SECRET = Deno.env.get("POLAR_WEBHOOK_SECRET") ?? "";
const PRODUCT_PACK = Deno.env.get("POLAR_PRODUCT_PACK") || "a6763e16-e89a-4893-95b1-8980c851189e";
const PRODUCT_SUB = Deno.env.get("POLAR_PRODUCT_SUB") || "57c5b121-eae7-4a41-ad03-d10ab72de17f";
const PACK_CREDITS = Number(Deno.env.get("PACK_CREDITS") ?? "10");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const enc = new TextEncoder();

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const b64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf)));

// Standard Webhooks: webhook-signature "v1,<base64 HMAC-SHA256 of id.timestamp.body>".
// Polar uses the secret's own bytes as the HMAC key.
async function signatureOk(raw: string, h: Headers) {
  if (!SECRET) return false;
  const id = h.get("webhook-id") ?? "", ts = h.get("webhook-timestamp") ?? "", sig = h.get("webhook-signature") ?? "";
  if (!id || !ts || !sig || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const keyBytes = SECRET.startsWith("whsec_") ? Uint8Array.from(atob(SECRET.slice(6)), (c) => c.charCodeAt(0)) : enc.encode(SECRET);
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mine = b64(await crypto.subtle.sign("HMAC", key, enc.encode(`${id}.${ts}.${raw}`)));
  return sig.split(" ").some((p) => { const [v, s] = p.split(","); return v === "v1" && !!s && same(s, mine); });
}

// Polar's subscription statuses, in the words the database already uses
const STATUS: Record<string, string> = {
  active: "active", trialing: "on_trial", past_due: "past_due", unpaid: "past_due",
  canceled: "expired", incomplete: "past_due", incomplete_expired: "expired",
};

function userFrom(d: any): string | null {
  const m = d?.metadata ?? {}, c = d?.customer?.external_id ?? null;
  for (const v of [m.reference_id, m.user_id, c]) if (typeof v === "string" && UUID.test(v)) return v;
  return null;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  if (!SECRET) return new Response("webhook secret not set", { status: 503 });
  const raw = await req.text();
  if (!(await signatureOk(raw, req.headers))) return new Response("bad signature", { status: 403 });

  let evt: any; try { evt = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }
  const type: string = evt?.type ?? "", d = evt?.data ?? {};
  let userId = userFrom(d);

  try {
    // One-time pack paid
    if (type === "order.paid" && d.product_id === PRODUCT_PACK && !d.subscription_id) {
      if (!userId) return new Response("no user");
      const { error } = await admin.rpc("apply_pack_order", {
        p_user: userId, p_order_id: String(d.id), p_credits: PACK_CREDITS,
        p_amount: d.total_amount ?? d.amount ?? null, p_currency: d.currency ?? null, p_raw: evt,
      });
      if (error) throw error;
      return new Response("pack added");
    }

    // Unlimited plan started, renewed, changed or ended
    if (type.startsWith("subscription.")) {
      if (d.product_id && d.product_id !== PRODUCT_SUB) return new Response("other product");
      if (!userId) {
        const { data: p } = await admin.from("profiles").select("id").eq("ls_subscription_id", String(d.id)).maybeSingle();
        userId = p?.id ?? null;
      }
      if (!userId) return new Response("no user");
      const revoked = type === "subscription.revoked" || d.status === "canceled";
      const status = revoked ? "expired" : d.cancel_at_period_end ? "cancelled" : (STATUS[String(d.status)] ?? String(d.status ?? ""));
      // Access lasts to the end of the paid period; a revoked plan ends now
      const until = revoked ? (d.ended_at ?? new Date().toISOString()) : (d.ends_at ?? d.current_period_end ?? null);
      const { error } = await admin.rpc("apply_subscription", {
        p_user: userId, p_sub_id: String(d.id), p_status: status, p_valid_until: until,
        p_customer_id: d.customer_id ? String(d.customer_id) : null, p_event: type, p_raw: evt,
      });
      if (error) throw error;
      return new Response("subscription saved");
    }
    return new Response("ignored");
  } catch (e) {
    console.error("polar webhook", type, e);
    return new Response("error", { status: 500 }); // Polar retries
  }
});
