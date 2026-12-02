// Schnittstellen zu Kassenbuch-Programmen
// GET    /api/kassenbuch/liste             Verbindungen der Firma (ohne Schlüssel)
// POST   /api/kassenbuch/neu               Verbindung anlegen (nur Inhaber)
// DELETE /api/kassenbuch/loeschen/:id      Verbindung löschen (nur Inhaber)
// POST   /api/kassenbuch/test/:id          Testnachricht senden
// POST   /api/kassenbuch/senden/:id        Kassenbuch-Buchungen eines Monats senden (Daten kommen aus der App)
// Format der Daten: "inhalto.kassenbuch.v1" (JSON, siehe unten)
import type { Config, Context } from "@netlify/functions";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { dbx } from "../lib/db.mts";
import { readSession, json, unauthorized, forbidden, sameOrigin, gesperrt, newId } from "../lib/auth.mts";
import { seal, unseal } from "../lib/geheim.mts";

export const TYPEN: Record<string, string> = { webhook: "Eigene Schnittstelle (JSON per HTTPS)" };
const AUTH = new Set(["keine", "bearer", "header", "basic"]);

// Nur öffentliche HTTPS-Ziele (keine internen Adressen)
function privat(ip: string): boolean {
  if (isIP(ip) === 6) { const x = ip.toLowerCase(); if (x === "::1" || x === "::" || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe80")) return true; const m = x.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/); return m ? privat(m[1]) : false; }
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}
async function zielPruefen(url: string): Promise<string | null> {
  let u: URL; try { u = new URL(url); } catch { return "Die Adresse ist ungültig."; }
  if (u.protocol !== "https:") return "Die Adresse muss mit https:// beginnen.";
  if (u.username || u.password) return "Zugangsdaten bitte nicht in die Adresse schreiben, sondern unten bei Anmeldung.";
  if (u.port && u.port !== "443") return "Nur der Standard-Port 443 ist erlaubt.";
  try { const ips = await lookup(u.hostname, { all: true }); if (!ips.length || ips.some(x => privat(x.address))) return "Diese Adresse ist nicht erlaubt (interne Adresse)."; }
  catch { return "Der Server der Adresse wurde nicht gefunden."; }
  return null;
}

async function senden(v: any, body: unknown): Promise<{ ok: boolean; status: string }> {
  const fehler = await zielPruefen(v.url); if (fehler) return { ok: false, status: fehler };
  const h: Record<string, string> = { "content-type": "application/json", "user-agent": "Inhalto-Kassenbon-App/1" };
  const geheim = v.secret_enc ? unseal(v.secret_enc) || "" : "";
  if (v.auth_art === "bearer") h.authorization = "Bearer " + geheim;
  else if (v.auth_art === "header" && v.auth_name) h[v.auth_name] = geheim;
  else if (v.auth_art === "basic") h.authorization = "Basic " + Buffer.from(`${v.auth_name || ""}:${geheim}`).toString("base64");
  try {
    const r = await fetch(v.url, { method: "POST", headers: h, body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(15000) });
    const t = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
    if (r.status >= 300 && r.status < 400) return { ok: false, status: `Umleitung (${r.status}) wird nicht befolgt. Bitte die endgültige Adresse eintragen.` };
    return { ok: r.ok, status: `${r.status}${t ? ": " + t : ""}` };
  } catch (e: any) { return { ok: false, status: e?.name === "TimeoutError" ? "Keine Antwort innerhalb von 15 Sekunden." : "Verbindung fehlgeschlagen: " + (e?.message || "") }; }
}

export default async (req: Request, context: Context) => {
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const who = await readSession(context);
  if (!who) return unauthorized();
  if (who.gesperrt) return gesperrt();
  const { aktion, id } = context.params; const db = dbx();
  const meine = async () => id ? (await db.sql`SELECT * FROM kassenbuch_api WHERE id = ${id} AND tenant_id = ${who.tenant}`)[0] : null;
  const log = (art: string, v: any, ok: boolean, status: string, monat: string | null = null, anzahl: number | null = null) =>
    Promise.all([db.sql`INSERT INTO kassenbuch_log (tenant_id, api_id, uid, art, monat, anzahl, ok, status) VALUES (${who.tenant}, ${v.id}, ${who.uid}, ${art}, ${monat}, ${anzahl}, ${ok}, ${status.slice(0, 300)})`,
      db.sql`UPDATE kassenbuch_api SET zuletzt = NOW(), letzter_status = ${(ok ? "OK " : "Fehler ") + status.slice(0, 200)} WHERE id = ${v.id}`]);

  if (aktion === "liste" && req.method === "GET") {
    const rows = await db.sql`SELECT id, name, typ, url, auth_art, auth_name, secret_ende, aktiv, zuletzt, letzter_status FROM kassenbuch_api WHERE tenant_id = ${who.tenant} ORDER BY created_at`;
    return json({ verbindungen: rows, typen: TYPEN, darfAendern: who.role === "inhaber" });
  }

  if (aktion === "neu" && req.method === "POST") {
    if (who.role !== "inhaber") return forbidden();
    let b: any = {}; try { b = await req.json(); } catch {}
    const name = String(b.name || "").trim().slice(0, 80), typ = TYPEN[b.typ] ? b.typ : "", url = String(b.url || "").trim().slice(0, 500);
    const auth_art = AUTH.has(b.auth_art) ? b.auth_art : "keine", auth_name = String(b.auth_name || "").trim().slice(0, 80) || null, geheim = String(b.geheim || "").slice(0, 2000);
    if (!name) return json({ error: "Bitte einen Namen angeben (z. B. Hotelsoftware)." }, 400);
    if (!typ) return json({ error: "Unbekannte Art der Schnittstelle." }, 400);
    const fehler = await zielPruefen(url); if (fehler) return json({ error: fehler }, 400);
    if (auth_art === "header" && !/^[A-Za-z0-9-]{1,60}$/.test(auth_name || "")) return json({ error: "Bitte einen gültigen Header-Namen angeben (z. B. X-API-Key)." }, 400);
    if (auth_art !== "keine" && !geheim) return json({ error: "Bitte den Schlüssel bzw. das Passwort eintragen." }, 400);
    if (Number((await db.sql`SELECT COUNT(*) AS n FROM kassenbuch_api WHERE tenant_id = ${who.tenant}`)[0].n) >= 5) return json({ error: "Höchstens 5 Schnittstellen je Firma." }, 400);
    const nid = newId(8);
    await db.sql`INSERT INTO kassenbuch_api (id, tenant_id, name, typ, url, auth_art, auth_name, secret_enc, secret_ende, created_by)
      VALUES (${nid}, ${who.tenant}, ${name}, ${typ}, ${url}, ${auth_art}, ${auth_art === "keine" ? null : auth_name}, ${geheim ? seal(geheim) : null}, ${geheim ? geheim.slice(-4) : null}, ${who.uid})`;
    return json({ ok: true, id: nid });
  }

  if (aktion === "loeschen" && req.method === "DELETE") {
    if (who.role !== "inhaber") return forbidden();
    const v = await meine(); if (!v) return json({ error: "Nicht gefunden." }, 404);
    await db.sql`DELETE FROM kassenbuch_api WHERE id = ${v.id}`;
    return json({ ok: true });
  }

  if (aktion === "test" && req.method === "POST") {
    const v = await meine(); if (!v) return json({ error: "Nicht gefunden." }, 404);
    const r = await senden(v, { format: "inhalto.kassenbuch.v1", test: true, firma: who.tenantName, erstellt: new Date().toISOString(), buchungen: [] });
    await log("test", v, r.ok, r.status);
    return json({ ok: r.ok, status: r.status });
  }

  if (aktion === "senden" && req.method === "POST") {
    const v = await meine(); if (!v) return json({ error: "Nicht gefunden." }, 404);
    if (!v.aktiv) return json({ error: "Diese Schnittstelle ist ausgeschaltet." }, 400);
    let b: any = {}; try { b = await req.json(); } catch {}
    const monat = /^\d{4}-\d{2}$/.test(String(b.monat || "")) ? String(b.monat) : null;
    const buchungen = Array.isArray(b.buchungen) ? b.buchungen.slice(0, 2000) : [];
    if (!monat || !buchungen.length) return json({ error: "Keine Kassenbuch-Buchungen für diesen Monat." }, 400);
    const daten = { format: "inhalto.kassenbuch.v1", test: false, firma: who.tenantName, monat, erstellt: new Date().toISOString(), gegenkonto: b.gegenkonto || null, summen: b.summen || null, buchungen };
    if (JSON.stringify(daten).length > 3_000_000) return json({ error: "Zu viele Daten auf einmal." }, 413);
    const r = await senden(v, daten);
    await log("senden", v, r.ok, r.status, monat, buchungen.length);
    return json({ ok: r.ok, status: r.status, anzahl: buchungen.length }, r.ok ? 200 : 502);
  }

  return json({ error: "Unbekannte Aktion." }, 404);
};

export const config: Config = { path: ["/api/kassenbuch/:aktion", "/api/kassenbuch/:aktion/:id"] };
