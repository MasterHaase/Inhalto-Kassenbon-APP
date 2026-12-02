// Zeitplan: stündlich die Kassenbuch-Schnittstellen bedienen, die täglich zur eingestellten Uhrzeit (Europe/Berlin) senden
import type { Config } from "@netlify/functions";
import { dbx } from "../lib/db.mts";
import { autoSenden, berlinHeute } from "../lib/kassenbuch.mts";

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
  console.log(`Kassenbuch automatisch ${jetzt.stunde} Uhr: ${faellig.length} fällig`);
};

export const config: Config = { schedule: "7 * * * *" };
