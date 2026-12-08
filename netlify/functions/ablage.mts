// Ablage „Meine Dateien“: Exporte, die der Sprachassistent (oder der Nutzer) erstellt hat
// GET    /api/ablage                 Liste
// POST   /api/ablage                 neue Datei; Body = erster Teil; Kopf x-name (URI-kodiert), x-art, x-monat, x-type, x-parts, x-anfrage
// PUT    /api/ablage/:id/part/:n     weiterer Teil (Dateien > 4 MB)
// GET    /api/ablage/:id             Datei herunterladen
// DELETE /api/ablage/:id             Datei löschen
// POST   /api/ablage/senden          {ids, an, replyTo, text} per E-Mail senden (nur nach Bestätigung in der App)
import type { Config, Context } from "@netlify/functions";
import { randomBytes } from "node:crypto";
import { eu } from "../lib/speicher.mts";
import { dbx } from "../lib/db.mts";
import { readSession, json, unauthorized, sameOrigin, gesperrt, demoNein } from "../lib/auth.mts";
import { mailReady, sendeMail, adressen, heuteGesendet, protokoll, MAX_ANHANG, MAILS_PRO_TAG } from "../lib/mail.mts";

const MAX_PART = 4_200_000, MAX_PARTS = 12;
const ID_RE = /^[a-f0-9]{24}$/;
const TYPEN = new Set(["application/pdf", "application/zip", "text/csv", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream"]);
const store = () => eu("ablage");
const key = (tenant: string, id: string, n: number) => `${tenant}/${id}${n ? "/p" + n : ""}`;
const sauber = (s: unknown, n: number) => String(s || "").replace(/[\u0000-\u001f\\/:*?"<>|]+/g, " ").trim().slice(0, n);

async function lesen(tenant: string, row: any): Promise<Uint8Array | null> {
  const teile: Uint8Array[] = [];
  for (let n = 0; n < row.parts; n++) { const b = await store().get(key(tenant, row.id, n), { type: "arrayBuffer" }); if (!b) return null; teile.push(new Uint8Array(b)); }
  const out = new Uint8Array(teile.reduce((s, t) => s + t.length, 0)); let o = 0; for (const t of teile) { out.set(t, o); o += t.length; } return out;
}

export default async (req: Request, context: Context) => {
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const who = await readSession(context, req);
  if (!who) return unauthorized();
  if (who.gesperrt) return gesperrt();
  const db = dbx(), t = who.tenant, { id, n } = context.params;

  if (id === "senden" && req.method === "POST") {
    if (who.demo) return demoNein();
    if (!mailReady()) return json({ error: "Der E-Mail-Versand ist noch nicht eingerichtet." }, 503);
    let b: any = {}; try { b = await req.json(); } catch {}
    const an = adressen(b.an), replyTo = adressen(b.replyTo)[0];
    const ids = (Array.isArray(b.ids) ? b.ids : []).filter((x: any) => ID_RE.test(String(x))).slice(0, 20);
    if (!an.length) return json({ error: "Bitte eine gültige E-Mail-Adresse angeben." }, 400);
    if (!ids.length) return json({ error: "Keine Datei gewählt." }, 400);
    if ((await heuteGesendet(t)) >= MAILS_PRO_TAG) return json({ error: "Heute wurden schon sehr viele E-Mails gesendet. Bitte morgen noch einmal." }, 429);
    const rows = await db.sql`SELECT * FROM ablage WHERE tenant_id = ${t} AND fertig AND id = ANY(${ids}) ORDER BY name`;
    if (!rows.length) return json({ error: "Die Dateien wurden nicht gefunden." }, 404);
    const summe = rows.reduce((s: number, r: any) => s + r.groesse, 0);
    if (summe > MAX_ANHANG) return json({ error: `Die Dateien sind zusammen zu groß für eine E-Mail (${(summe / 1048576).toFixed(1)} MB, höchstens 9 MB). Bitte weniger Dateien wählen oder herunterladen.` }, 413);
    const anhang = []; for (const r of rows) { const d = await lesen(t, r); if (!d) return json({ error: `Datei ${r.name} fehlt im Speicher.` }, 404); anhang.push({ name: r.name, data: d }); }
    const betreff = sauber(b.betreff, 150) || (rows.length === 1 ? rows[0].name : `${rows.length} Dateien aus der Kassenbon-App`);
    const text = String(b.text || "").slice(0, 3000) || `Guten Tag,\n\nanbei ${rows.length === 1 ? "die Datei" : "die Dateien"} aus der Inhalto Kassenbon-App:\n${rows.map((r: any) => "- " + r.name).join("\n")}\n\nViele Grüße\n${who.tenantName || ""}`;
    try { await sendeMail({ to: an, replyTo, subject: betreff, text, anhang }); }
    catch (e: any) { await protokoll(t, who.uid, "ablage", an.join(","), false, e?.message || ""); return json({ error: e?.message || "Senden fehlgeschlagen." }, 502); }
    await protokoll(t, who.uid, "ablage", an.join(","), true, rows.map((r: any) => r.name).join(", ").slice(0, 280));
    await db.sql`UPDATE ablage SET gesendet_an = ${an.join(", ")}, gesendet_am = NOW() WHERE tenant_id = ${t} AND id = ANY(${rows.map((r: any) => r.id)})`;
    return json({ ok: true, an, anzahl: rows.length });
  }

  if (!id && req.method === "GET") {
    const rows = await db.sql`SELECT id, name, art, monat, typ, groesse, anfrage, von, gesendet_an, gesendet_am, created_at FROM ablage WHERE tenant_id = ${t} AND fertig ORDER BY created_at DESC LIMIT 300`;
    return json({ dateien: rows, mail: mailReady() });
  }

  if (!id && req.method === "POST") {
    const parts = Math.min(MAX_PARTS, Math.max(1, Number(req.headers.get("x-parts")) || 1));
    let name = ""; try { name = decodeURIComponent(req.headers.get("x-name") || ""); } catch {}
    name = sauber(name, 140); if (!name) return json({ error: "Dateiname fehlt." }, 400);
    const typ0 = String(req.headers.get("x-type") || "").split(";")[0], typ = TYPEN.has(typ0) ? typ0 : "application/octet-stream";
    const monat = /^\d{4}-\d{2}$/.test(req.headers.get("x-monat") || "") ? req.headers.get("x-monat") : null;
    const art = sauber(req.headers.get("x-art"), 30) || "datei";
    let anfrage = ""; try { anfrage = sauber(decodeURIComponent(req.headers.get("x-anfrage") || ""), 300); } catch {}
    const body = await req.arrayBuffer();
    if (!body.byteLength || body.byteLength > MAX_PART) return json({ error: "Teil zu groß oder leer." }, 413);
    const nid = randomBytes(12).toString("hex");
    await store().set(key(t, nid, 0), body);
    await db.sql`INSERT INTO ablage (id, tenant_id, name, art, monat, typ, groesse, parts, fertig, anfrage, von)
      VALUES (${nid}, ${t}, ${name}, ${art}, ${monat}, ${typ}, ${body.byteLength}, ${parts}, ${parts === 1}, ${anfrage || null}, ${who.name})`;
    return json({ id: nid });
  }

  if (id && ID_RE.test(id) && n && req.method === "PUT") {
    const row = (await db.sql`SELECT * FROM ablage WHERE tenant_id = ${t} AND id = ${id}`)[0];
    const k = Number(n); if (!row || !(k >= 1 && k < row.parts)) return json({ error: "Unbekannter Teil." }, 404);
    const body = await req.arrayBuffer(); if (!body.byteLength || body.byteLength > MAX_PART) return json({ error: "Teil zu groß oder leer." }, 413);
    await store().set(key(t, id, k), body);
    await db.sql`UPDATE ablage SET groesse = groesse + ${body.byteLength}, fertig = ${k === row.parts - 1} WHERE tenant_id = ${t} AND id = ${id}`;
    return json({ ok: true });
  }

  if (id && ID_RE.test(id) && req.method === "GET") {
    const row = (await db.sql`SELECT * FROM ablage WHERE tenant_id = ${t} AND id = ${id} AND fertig`)[0];
    if (!row) return json({ error: "Nicht gefunden." }, 404);
    const d = await lesen(t, row); if (!d) return json({ error: "Datei fehlt im Speicher." }, 404);
    const enc = encodeURIComponent(row.name), ascii = row.name.replace(/[^\x20-\x7e]/g, "_");
    return new Response(d, { headers: { "content-type": row.typ, "content-length": String(d.length), "cache-control": "private, no-store", "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${enc}` } });
  }

  if (id && ID_RE.test(id) && req.method === "DELETE") {
    const row = (await db.sql`SELECT * FROM ablage WHERE tenant_id = ${t} AND id = ${id}`)[0];
    if (!row) return json({ ok: true });
    for (let k = 0; k < row.parts; k++) await store().delete(key(t, id, k)).catch(() => {});
    await db.sql`DELETE FROM ablage WHERE tenant_id = ${t} AND id = ${id}`;
    return json({ ok: true });
  }
  return json({ error: "Unbekannte Aktion." }, 404);
};

export const config: Config = { path: ["/api/ablage", "/api/ablage/:id", "/api/ablage/:id/part/:n"] };
