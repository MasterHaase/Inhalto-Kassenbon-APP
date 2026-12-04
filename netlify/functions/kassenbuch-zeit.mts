// Zeitplan: stündlich die Kassenbuch-Schnittstellen bedienen, die täglich zur eingestellten Uhrzeit (Europe/Berlin) senden
import type { Config } from "@netlify/functions";
import { dbx } from "../lib/db.mts";
import { autoSenden, berlinHeute } from "../lib/kassenbuch.mts";
import { datevSenden } from "../lib/datev-upload.mts";

export default async () => {
  const db = dbx(); const jetzt = berlinHeute();
  const faellig = await db.sql`SELECT k.*, t.name AS firma FROM kassenbuch_api k JOIN tenants t ON t.id = k.tenant_id
    WHERE k.aktiv AND k.modus = 'taeglich' AND k.stunde = ${jetzt.stunde}
      AND (k.auto_zuletzt IS NULL OR k.auto_zuletzt < NOW() - INTERVAL '50 minutes') AND COALESCE(t.status, 'aktiv') <> 'gesperrt'`;
  for (const v of faellig) {
    try {
      await db.sql`UPDATE kassenbuch_api SET auto_zuletzt = NOW() WHERE id = ${v.id}`;
      const r = await autoSenden(v, v.firma, jetzt.datum);
      if (!r) continue;
      const status = `${r.anzahl} Buchungen${r.entfernt ? `, ${r.entfernt} entfernt` : ""}: ${r.status}`;
      await db.sql`INSERT INTO kassenbuch_log (tenant_id, api_id, uid, art, monat, anzahl, ok, status) VALUES (${v.tenant_id}, ${v.id}, ${"auto"}, ${"taeglich"}, ${jetzt.datum.slice(0, 7)}, ${r.anzahl}, ${r.ok}, ${status.slice(0, 300)})`;
      await db.sql`UPDATE kassenbuch_api SET zuletzt = NOW(), letzter_status = ${((r.ok ? "OK automatisch " : "Fehler automatisch ") + status).slice(0, 250)} WHERE id = ${v.id}`;
    } catch (e) { console.error("kassenbuch auto", v.id, e); }
  }
  // Belegbilder an DATEV: zur eingestellten Uhrzeit, oder weiter, wenn beim letzten Lauf etwas übrig blieb
  const tag = new Date(jetzt.datum + "T12:00:00Z"), wochentag = tag.getUTCDay() || 7, monatstag = tag.getUTCDate();
  const dv = await db.sql`SELECT d.tenant_id FROM datev_versand d JOIN tenants t ON t.id = d.tenant_id
    WHERE (d.email IS NOT NULL OR d.bank_email IS NOT NULL) AND COALESCE(t.status, 'aktiv') <> 'gesperrt'
      AND ((d.stunde = ${jetzt.stunde} AND (d.modus = 'taeglich' OR (d.modus = 'woechentlich' AND d.wochentag = ${wochentag}) OR (d.modus = 'monatlich' AND d.monatstag = ${monatstag})))
        OR (d.offen AND d.modus IN ('taeglich', 'woechentlich', 'monatlich'))) AND (d.zuletzt IS NULL OR d.zuletzt < NOW() - INTERVAL '50 minutes')`;
  for (const d of dv) { try { const r = await datevSenden(d.tenant_id, 20000); console.log("DATEV", d.tenant_id, JSON.stringify(r)); } catch (e) { console.error("datev auto", d.tenant_id, e); } }
  console.log(`Kassenbuch automatisch ${jetzt.stunde} Uhr: ${faellig.length} fällig`);
};

export const config: Config = { schedule: "7 * * * *" };
