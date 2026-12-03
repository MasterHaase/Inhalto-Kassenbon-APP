// E-Mail-Versand über Brevo (Server in der EU). Schlüssel nur als Netlify-Variable BREVO_API_KEY.
// Absender: MAIL_FROM (z. B. noreply@inhalto.de, Domain muss bei Brevo bestätigt sein).
import { dbx } from "./db.mts";

export const mailReady = () => !!(Netlify.env.get("BREVO_API_KEY") && Netlify.env.get("MAIL_FROM"));
export const MAX_ANHANG = 9_000_000; // größere Pakete gehen als Download-Link
export const MAILS_PRO_TAG = 40;

export type Mail = { to: string[]; cc?: string[]; replyTo?: string; subject: string; text: string; html?: string; anhang?: { name: string; data: Uint8Array }[] };

export async function sendeMail(m: Mail): Promise<void> {
  const key = Netlify.env.get("BREVO_API_KEY") || "", from = Netlify.env.get("MAIL_FROM") || "";
  if (!key || !from) throw new Error("Der E-Mail-Versand ist noch nicht eingerichtet.");
  const body: any = {
    sender: { email: from, name: Netlify.env.get("MAIL_FROM_NAME") || "Inhalto Kassenbon-App" },
    to: m.to.map(email => ({ email })),
    subject: m.subject,
    textContent: m.text,
    htmlContent: m.html || `<div style="font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap">${esc(m.text)}</div>`,
  };
  if (m.cc?.length) body.cc = m.cc.map(email => ({ email }));
  if (m.replyTo) body.replyTo = { email: m.replyTo };
  if (m.anhang?.length) body.attachment = m.anhang.map(a => ({ name: a.name, content: Buffer.from(a.data).toString("base64") }));
  const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": key, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) { const t = await r.text().catch(() => ""); console.error("Brevo", r.status, t.slice(0, 300)); throw new Error(r.status === 401 ? "Der Mail-Schlüssel ist ungültig." : "Die E-Mail konnte nicht gesendet werden (" + r.status + ")."); }
}

export const esc = (s: string) => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
export const adressen = (s: unknown) => String(s || "").split(/[;,\s]+/).map(x => x.trim().toLowerCase()).filter(x => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(x)).slice(0, 5);

export async function heuteGesendet(tenant: string): Promise<number> {
  const r = await dbx().sql`SELECT COUNT(*) AS n FROM mail_log WHERE tenant_id = ${tenant} AND ok AND art <> 'datev' AND created_at > NOW() - INTERVAL '1 day'`;
  return Number(r[0].n);
}
export async function protokoll(tenant: string, uid: string | null, art: string, an: string, ok: boolean, info = "") {
  await dbx().sql`INSERT INTO mail_log (tenant_id, uid, art, an, ok, info) VALUES (${tenant}, ${uid}, ${art}, ${an.slice(0, 300)}, ${ok}, ${info.slice(0, 300)})`;
}
