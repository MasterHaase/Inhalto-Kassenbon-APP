// Nachweis für den Aufruf der Hintergrundfunktion „rechnungen“ (an Firma gebunden, 10 Minuten gültig)
import { createHmac, timingSafeEqual } from "node:crypto";
const tok = (ts: number, tenant: string) => createHmac("sha256", "rechnungen:" + (Netlify.env.get("SESSION_SECRET") || "")).update(`${ts}|${tenant}`).digest("hex");
export function rLaufOk(ts: number, tenant: string, t: string) {
  if (!ts || Math.abs(Date.now() - ts) > 10 * 60_000) return false;
  const a = Buffer.from(tok(ts, tenant)), b = Buffer.from(String(t || ""));
  return a.length === b.length && timingSafeEqual(a, b);
}
export async function rLaufStarten(origin: string, body: { tenant?: string; beleg?: string; empfang?: boolean } = {}) {
  const ts = Date.now();
  const r = await fetch(`${origin}/.netlify/functions/rechnungen-background`, { method: "POST", headers: { "x-ts": String(ts), "x-lauf": tok(ts, body.tenant || ""), "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.status;
}
