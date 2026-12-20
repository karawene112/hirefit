// HireFit — Paddle webhook.
// Paddle calls this when a payment completes or a subscription changes. It checks the message really came
// from Paddle (signature), then adds 10 scans for a pack, or turns the Unlimited plan on or off.
//
// Secrets (Supabase > Edge Functions > Secrets):
//   PADDLE_WEBHOOK_SECRET   the secret key of the notification destination in Paddle
//   PADDLE_PRICE_PACK       optional, price ID (pri_…) of the 10-scan pack (default: the live HireFit price)
//   PADDLE_PRICE_SUB        optional, price ID (pri_…) of the Unlimited monthly plan (default: the live HireFit price)
//   PACK_CREDITS            optional, scans per pack (default 10)
// Deployed with JWT verification off: Paddle doesn't send a Supabase sign-in, the signature check replaces it.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const SECRET = Deno.env.get("PADDLE_WEBHOOK_SECRET") ?? "";
const PRICE_PACK = Deno.env.get("PADDLE_PRICE_PACK") || "pri_01maa8r8hyd7s1f0s0aywmv0nm";
const PRICE_SUB = Deno.env.get("PADDLE_PRICE_SUB") || "pri_01maa8tegkhxvtc9k7jyebz20v";
const PACK_CREDITS = Number(Deno.env.get("PACK_CREDITS") ?? "10");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const enc = new TextEncoder();

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
// Paddle-Signature: ts=1671552777;h1=… (HMAC-SHA256 of "ts:body")
async function signatureOk(raw: string, header: string) {
  if (!SECRET) return false;
  let ts = ""; const sigs: string[] = [];
  for (const part of header.split(";")) {
    const i = part.indexOf("="); if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === "ts") ts = v; if (k === "h1") sigs.push(v.toLowerCase());
  }
  if (!ts || !sigs.length || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mine = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${ts}:${raw}`)));
  return sigs.some((s) => same(s, mine));
}

// Paddle's subscription statuses, in the words the database already uses
const STATUS: Record<string, string> = { active: "active", trialing: "on_trial", past_due: "past_due", paused: "paused", canceled: "expired" };

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  if (!SECRET) return new Response("webhook secret not set", { status: 503 });
  const raw = await req.text();
  if (!(await signatureOk(raw, req.headers.get("paddle-signature") ?? ""))) return new Response("bad signature", { status: 401 });

  let evt: any; try { evt = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }
  const type: string = evt?.event_type ?? "", d = evt?.data ?? {};
  let userId: string | null = d.custom_data?.user_id ?? null;
  if (userId && !UUID.test(userId)) userId = null;
  const prices: string[] = (d.items ?? []).map((i: any) => i?.price?.id).filter(Boolean);

  try {
    // One-time pack paid
    if (type === "transaction.completed" && PRICE_PACK && prices.includes(PRICE_PACK) && !d.subscription_id) {
      if (!userId) return new Response("no user");
      const qty = (d.items ?? []).filter((i: any) => i?.price?.id === PRICE_PACK).reduce((a: number, i: any) => a + (+i.quantity || 1), 0) || 1;
      const t = d.details?.totals ?? {};
      const { error } = await admin.rpc("apply_pack_order", {
        p_user: userId, p_order_id: String(d.id), p_credits: PACK_CREDITS * qty,
        p_amount: t.grand_total != null ? Math.round(+t.grand_total) : null, p_currency: d.currency_code ?? null, p_raw: evt,
      });
      if (error) throw error;
      return new Response("pack added");
    }

    // Unlimited plan started, renewed, changed or ended
    if (type.startsWith("subscription.")) {
      if (PRICE_SUB && prices.length && !prices.includes(PRICE_SUB)) return new Response("other product");
      if (!userId) {
        const { data: p } = await admin.from("profiles").select("id").eq("ls_subscription_id", String(d.id)).maybeSingle();
        userId = p?.id ?? null;
      }
      if (!userId) return new Response("no user");
      const status = STATUS[String(d.status)] ?? String(d.status ?? "");
      // Access lasts to the end of the paid period; a cancelled plan ends now (or on its scheduled date)
      const until = d.status === "canceled" ? (d.canceled_at ?? new Date().toISOString())
        : d.scheduled_change?.action === "cancel" ? d.scheduled_change.effective_at
        : d.current_billing_period?.ends_at ?? d.next_billed_at ?? null;
      const { error } = await admin.rpc("apply_subscription", {
        p_user: userId, p_sub_id: String(d.id), p_status: status, p_valid_until: until,
        p_customer_id: d.customer_id ? String(d.customer_id) : null, p_event: type, p_raw: evt,
      });
      if (error) throw error;
      return new Response("subscription saved");
    }
    return new Response("ignored");
  } catch (e) {
    console.error("paddle webhook", type, e);
    return new Response("error", { status: 500 }); // Paddle retries
  }
});
