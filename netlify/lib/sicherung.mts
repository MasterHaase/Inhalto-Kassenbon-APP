// Tägliche Datensicherung aller Kunden
// - je Kunde eine Datei mit allen Belegen, Karten, Einstellungen und der Dateiliste (gzip, in Frankfurt)
// - eine Systemdatei mit Firmen, Benutzern, Zwei-Faktor-Daten (verschlüsselt) und Kurzbefehl-Schlüsseln (nur Hashwerte)
// - 35 Tage tägliche Stände, dazu der Stand vom 1. jedes Monats für 13 Monate
// - Papierkorb: gelöschte Dateien werden nach 30 Tagen endgültig entfernt
// - Umzug: noch nicht umgezogene Dateien werden nach Frankfurt kopiert
import { gzipSync, gunzipSync } from "node:zlib";
import { createHmac, timingSafeEqual } from "node:crypto";
import { dbx } from "./db.mts";
import { eu, alt } from "./speicher.mts";

export const sicherungStore = () => eu("sicherung");
const partKey = (id: string, n: number) => (n === 0 ? id : `${id}/p${n}`);
const tag = (d = new Date()) => d.toISOString().slice(0, 10);

// Aufruf der Hintergrundfunktion nur mit diesem Nachweis
export function laufToken(ts: number): string {
  return createHmac("sha256", "sicherung:" + (Netlify.env.get("SESSION_SECRET") || "")).update(String(ts)).digest("hex");
}
export async function starteSicherung(origin: string) {
  const ts = Date.now();
  const r = await fetch(`${origin}/.netlify/functions/sicherung-background`, { method: "POST", headers: { "x-ts": String(ts), "x-lauf": laufToken(ts) } });
  return r.status;
}

export function laufTokenOk(ts: number, t: string): boolean {
  if (!ts || Math.abs(Date.now() - ts) > 10 * 60_000) return false;
  const a = Buffer.from(laufToken(ts)), b = Buffer.from(String(t || ""));
  return a.length === b.length && timingSafeEqual(a, b);
}

const put = (key: string, data: unknown) => { const gz = gzipSync(Buffer.from(JSON.stringify(data))); return sicherungStore().set(key, gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) as ArrayBuffer); };
export async function lesen(key: string): Promise<any | null> {
  const b = await sicherungStore().get(key, { type: "arrayBuffer" });
  return b ? JSON.parse(gunzipSync(Buffer.from(b)).toString("utf8")) : null;
}

export async function sicherungLaufen(budgetMs = 12 * 60_000): Promise<string> {
  const t0 = Date.now(), db = dbx(), heute = tag(), info: string[] = [];
  const log = (await db.sql`INSERT INTO sicherung_log (info) VALUES ('läuft') RETURNING id`)[0].id;
  try {
    // 1. Sicherung je Kunde
    const tenants = await db.sql`SELECT * FROM tenants ORDER BY id`;
    let nDocs = 0;
    for (const t of tenants) {
      const docs = await db.sql`SELECT col, id, data, version, updated_at, updated_by FROM docs WHERE tenant_id = ${t.id} AND NOT deleted ORDER BY col, id`;
      const files = await db.sql`SELECT id, type, size, parts, created_at FROM files WHERE tenant_id = ${t.id} AND complete AND deleted_at IS NULL ORDER BY id`;
      await put(`taeglich/${heute}/${t.id}.json.gz`, { version: 1, erstellt: new Date().toISOString(), firma: { id: t.id, name: t.name }, docs, files });
      nDocs += docs.length;
    }
    const users = await db.sql`SELECT * FROM users ORDER BY tenant_id, created_at`;
    const mfa = await db.sql`SELECT * FROM mfa`;
    const tokens = await db.sql`SELECT token_hash, username, label, tenant_id, created_at FROM upload_tokens`;
    await put(`taeglich/${heute}/_system.json.gz`, { version: 1, erstellt: new Date().toISOString(), tenants, users, mfa, tokens });
    info.push(`${tenants.length} Kunden, ${nDocs} Einträge gesichert`);

    // 2. Alte Stände aufräumen (35 Tage, Monatsersten 400 Tage)
    const { blobs } = await sicherungStore().list({ prefix: "taeglich/" });
    const jetzt = Date.now(); let weg = 0;
    for (const b of blobs) {
      const d = b.key.split("/")[1]; const alter = (jetzt - Date.parse(d)) / 86400e3;
      if (alter > 35 && !(d.endsWith("-01") && alter < 400)) { await sicherungStore().delete(b.key); weg++; }
    }
    if (weg) info.push(`${weg} alte Sicherungsdateien entfernt`);

    // 3. Papierkorb leeren (älter als 30 Tage)
    const alteDateien = await db.sql`SELECT id, parts FROM files WHERE deleted_at < NOW() - INTERVAL '30 days' LIMIT 500`;
    for (const f of alteDateien) {
      for (let k = 0; k < f.parts; k++) { await eu().delete(partKey(f.id, k)); await alt().delete(partKey(f.id, k)); }
      await db.sql`DELETE FROM files WHERE id = ${f.id}`;
    }
    if (alteDateien.length) info.push(`${alteDateien.length} Dateien aus dem Papierkorb gelöscht`);

    // 4. Dateien nach Frankfurt umziehen (solange Zeit ist)
    const offen = await db.sql`SELECT id, parts FROM files WHERE NOT in_eu AND complete ORDER BY created_at LIMIT 2000`;
    let kopiert = 0, fehlt = 0;
    for (const f of offen) {
      if (Date.now() - t0 > budgetMs) break;
      let ok = true;
      for (let k = 0; k < f.parts; k++) {
        const key = partKey(f.id, k);
        if (await eu().getMetadata(key)) continue;
        const b = await alt().get(key, { type: "arrayBuffer" });
        if (!b) { ok = false; break; }
        await eu().set(key, b);
      }
      if (!ok) { fehlt++; continue; }
      for (let k = 0; k < f.parts; k++) await alt().delete(partKey(f.id, k));
      await db.sql`UPDATE files SET in_eu = TRUE WHERE id = ${f.id}`; kopiert++;
    }
    const rest = (await db.sql`SELECT COUNT(*) AS n FROM files WHERE NOT in_eu AND complete`)[0].n;
    info.push(`Umzug Frankfurt: ${kopiert} Dateien kopiert, ${Number(rest)} offen` + (fehlt ? `, ${fehlt} nicht gefunden` : ""));

    await db.sql`UPDATE sicherung_log SET ende = NOW(), ok = TRUE, info = ${info.join(" · ")} WHERE id = ${log}`;
    return info.join(" · ");
  } catch (e: any) {
    await db.sql`UPDATE sicherung_log SET ende = NOW(), ok = FALSE, info = ${String(e?.message || e).slice(0, 500)} WHERE id = ${log}`;
    throw e;
  }
}

// Kunden auf einen gesicherten Stand zurücksetzen: alle Einträge aus der Sicherung werden wiederhergestellt
// (geänderte und gelöschte kommen zurück; was danach neu angelegt wurde, bleibt erhalten)
export async function wiederherstellen(datum: string, tenant: string): Promise<{ docs: number; files: number }> {
  const s = await lesen(`taeglich/${datum}/${tenant}.json.gz`);
  if (!s) throw new Error("Sicherung nicht gefunden.");
  const db = dbx(); let n = 0, f = 0;
  for (const d of s.docs) {
    await db.sql`INSERT INTO docs (tenant_id, col, id, data, updated_by) VALUES (${tenant}, ${d.col}, ${d.id}, ${JSON.stringify(d.data)}::jsonb, 'sicherung')
      ON CONFLICT (tenant_id, col, id) DO UPDATE SET data = EXCLUDED.data, version = docs.version + 1, seq = nextval('doc_seq'), deleted = FALSE, updated_at = NOW(), updated_by = 'sicherung'`;
    n++;
  }
  for (const x of s.files) { const r = await db.sql`UPDATE files SET deleted_at = NULL WHERE id = ${x.id} AND tenant_id = ${tenant} AND deleted_at IS NOT NULL RETURNING id`; f += r.length; }
  return { docs: n, files: f };
}
