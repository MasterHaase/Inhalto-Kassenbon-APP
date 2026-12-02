// Stripe ohne Zusatzpaket: Formular-Anfragen an die REST-API und Prüfung der Webhook-Signatur
import { createHmac, timingSafeEqual, createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";

export const stripeKey = () => Netlify.env.get("STRIPE_SECRET_KEY") || "";
export const stripeReady = () => !!(stripeKey() && Netlify.env.get("STRIPE_PRICE_ID"));

// verschachtelte Objekte in Stripe-Formularschreibweise: a[b][0][c]=…
function form(obj: any, prefix = "", out: string[] = []): string[] {
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (v === undefined || v === null || v === "") continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") form(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

export async function stripe(method: "GET" | "POST", path: string, params?: any): Promise<any> {
  const body = params ? form(params).join("&") : undefined;
  const url = `https://api.stripe.com/v1/${path}` + (method === "GET" && body ? `?${body}` : "");
  const r = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${stripeKey()}`, "content-type": "application/x-www-form-urlencoded" },
    body: method === "POST" ? body : undefined,
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message || `Stripe-Fehler ${r.status}`);
  return j;
}

// Stripe-Signature: t=…,v1=…  (HMAC-SHA256 über "t.rohdaten", höchstens 5 Minuten alt)
export function verifyWebhook(raw: string, header: string | null, secret: string): boolean {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(",").map(p => p.split("=", 2))) as any;
  const t = Number(parts.t); if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const want = createHmac("sha256", secret).update(`${t}.${raw}`).digest();
  for (const p of header.split(",")) {
    const [k, v] = p.split("=", 2);
    if (k !== "v1" || !v) continue;
    const got = Buffer.from(v, "hex");
    if (got.length === want.length && timingSafeEqual(got, want)) return true;
  }
  return false;
}

// Startpasswort kurz verschlüsselt ablegen (Schlüssel aus SESSION_SECRET)
const key = () => createHash("sha256").update("kauf:" + (Netlify.env.get("SESSION_SECRET") || "")).digest();
export function seal(text: string): string {
  const iv = randomBytes(12); const c = createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b => b.toString("base64url")).join(".");
}
export function unseal(s: string): string | null {
  try {
    const [iv, tag, enc] = s.split(".").map(x => Buffer.from(x, "base64url"));
    const d = createDecipheriv("aes-256-gcm", key(), iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
  } catch { return null; }
}

// Ende des bezahlten Zeitraums (Unix-Sekunden) aus Abo oder Rechnung, als YYYY-MM-DD
export function periodEnd(sub: any): string | null {
  const t = sub?.current_period_end ?? sub?.items?.data?.[0]?.current_period_end;
  return t ? new Date(t * 1000).toISOString().slice(0, 10) : null;
}
