// Kassenbuch-Schnittstelle: Ziel prüfen, senden, automatisch täglich senden
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createHash } from "node:crypto";
import { dbx } from "./db.mts";
import { unseal } from "./geheim.mts";

// Nur öffentliche HTTPS-Ziele (keine internen Adressen)
export function privat(ip: string): boolean {
  if (isIP(ip) === 6) { const x = ip.toLowerCase(); if (x === "::1" || x === "::" || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe80")) return true; const m = x.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/); return m ? privat(m[1]) : false; }
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}
export async function zielPruefen(url: string): Promise<string | null> {
  let u: URL; try { u = new URL(url); } catch { return "Die Adresse ist ungültig."; }
  if (u.protocol !== "https:") return "Die Adresse muss mit https:// beginnen.";
  if (u.username || u.password) return "Zugangsdaten bitte nicht in die Adresse schreiben, sondern unten bei Anmeldung.";
  if (u.port && u.port !== "443") return "Nur der Standard-Port 443 ist erlaubt.";
  try { const ips = await lookup(u.hostname, { all: true }); if (!ips.length || ips.some(x => privat(x.address))) return "Diese Adresse ist nicht erlaubt (interne Adresse)."; }
  catch { return "Der Server der Adresse wurde nicht gefunden."; }
  return null;
}

export async function senden(v: any, body: unknown): Promise<{ ok: boolean; status: string }> {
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


export const buchungHash = (b: any) => createHash("sha1").update(JSON.stringify(b)).digest("hex").slice(0, 16);

// Berlin-Datum (YYYY-MM-DD) und Stunde
export function berlinHeute(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(d).map(x => [x.type, x.value]));
  return { datum: `${p.year}-${p.month}-${p.day}`, stunde: Number(p.hour) };
}

// Neue und geänderte Buchungen bis gestern senden; entfernte melden. Gibt null zurück, wenn nichts zu tun war.
export async function autoSenden(v: any, firma: string, heute: string) {
  const db = dbx();
  const [y, m] = heute.slice(0, 7).split("-").map(Number);
  const vor = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  const monate = [vor, heute.slice(0, 7)];
  const staende = await db.sql`SELECT monat, daten FROM kassenbuch_stand WHERE tenant_id = ${v.tenant_id} AND monat = ANY(${monate})`;
  const gesendet: Record<string, string> = v.gesendet || {};
  const aktuell = new Map<string, any>();
  for (const st of staende) for (const b of st.daten?.buchungen || []) if (b?.id && b.datum && b.datum < heute) aktuell.set(b.id, { ...b, monat: st.monat });
  const neu: any[] = [];
  for (const [id, b] of aktuell) { const h = buchungHash(b); if (gesendet[id] !== h) neu.push({ ...b, geaendert: !!gesendet[id] }); }
  const geladeneMonate = new Set(staende.map((s: any) => s.monat));
  const entfernt = Object.keys(gesendet).filter(id => !aktuell.has(id) && geladeneMonate.has(String(id).split("|")[1] || ""));
  if (!neu.length && !entfernt.length) return null;
  const r = await senden(v, { format: "inhalto.kassenbuch.v1", test: false, modus: "taeglich", firma, erstellt: new Date().toISOString(), buchungen: neu, entfernt });
  if (r.ok) {
    const map = { ...gesendet };
    for (const b of neu) { const { geaendert, ...rein } = b; map[b.id] = buchungHash(rein); }
    for (const id of entfernt) delete map[id];
    await db.sql`UPDATE kassenbuch_api SET gesendet = ${JSON.stringify(map)}::jsonb WHERE id = ${v.id}`;
  }
  return { ...r, anzahl: neu.length, entfernt: entfernt.length };
}
