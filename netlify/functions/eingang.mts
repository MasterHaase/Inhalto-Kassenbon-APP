// Webhook für Brevo Inbound Parsing: Mails an <kennung>@belege.inhalto.de (Empfangsadresse je Firma).
// POST /api/eingang/<EINGANG_GEHEIMNIS>   Body: {"items":[{MessageId, From, To, Recipients, Subject, Attachments:[{Name, ContentType, ContentLength, DownloadToken}], ...}]}
// Antwortet sofort; Anhänge lädt und liest die Hintergrundfunktion. Unbekannte Adressen werden still verworfen.
import type { Config, Context } from "@netlify/functions";
import { webhookOk, annehmen } from "../lib/empfang.mts";
import { rLaufStarten } from "../lib/rlauf.mts";

const ok = () => new Response(null, { status: 200 });

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") return new Response("Nicht erlaubt", { status: 405 });
  if (!webhookOk(req, context.params.geheimnis || "")) return new Response("Nicht erlaubt", { status: 403 });
  const text = await req.text(); if (text.length > 5_000_000) return new Response("Zu groß", { status: 413 });
  let body: any; try { body = JSON.parse(text); } catch { return new Response("Ungültig", { status: 400 }); }
  const items = Array.isArray(body?.items) ? body.items : body && typeof body === "object" && body.Attachments ? [body] : [];
  const firmen = new Set<string>();
  try { for (const it of items.slice(0, 20)) for (const f of await annehmen(it)) firmen.add(f); }
  catch (e: any) { console.error("eingang", String(e?.message || "").slice(0, 120)); return new Response("Fehler", { status: 500 }); } // Brevo darf erneut zustellen (doppelte Mails erkennt die App)
  const origin = Netlify.env.get("URL") || new URL(req.url).origin;
  for (const f of firmen) { try { await rLaufStarten(origin, { tenant: f, empfang: true }); } catch {} } // sonst holt der stündliche Lauf sie
  return ok();
};

export const config: Config = { path: "/api/eingang/:geheimnis" };
