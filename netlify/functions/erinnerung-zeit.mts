// Zeitplan: stündlich prüfen, wem jetzt eine Erinnerung zusteht (Uhrzeit und Wochentag in Europe/Berlin)
import type { Config } from "@netlify/functions";
import { dbx } from "../lib/db.mts";
import { mailReady, sendeMail, heuteGesendet, protokoll, MAILS_PRO_TAG } from "../lib/mail.mts";
import { pushAn } from "../lib/push.mts";
import { zusammenfassung, berlinJetzt } from "../lib/erinnerung.mts";

export default async () => {
  const db = dbx(); const jetzt = berlinJetzt();
  const origin = Netlify.env.get("URL") || "https://kassenbon.inhalto.de";
  const faellig = await db.sql`SELECT e.* FROM erinnerung e JOIN tenants t ON t.id = e.tenant_id
    WHERE e.aktiv AND e.stunde = ${jetzt.stunde} AND (e.rhythmus = 'taeglich' OR e.wochentag = ${jetzt.wochentag})
      AND (e.zuletzt IS NULL OR e.zuletzt < NOW() - INTERVAL '50 minutes') AND COALESCE(t.status, 'aktiv') <> 'gesperrt'`;
  for (const e of faellig) {
    try {
      const seit = e.zuletzt ? new Date(e.zuletzt) : new Date(Date.now() - (e.rhythmus === "woechentlich" ? 7 : 1) * 86400e3);
      const z = await zusammenfassung(e.tenant_id, seit, origin);
      await db.sql`UPDATE erinnerung SET zuletzt = NOW() WHERE uid = ${e.uid}`;
      if (z.leer) continue; // nichts zu tun, nichts senden
      if (e.push) await pushAn(e.uid, { title: "Kassenbon-App", body: z.kurz, url: "/" });
      if (e.email && mailReady() && (await heuteGesendet(e.tenant_id)) < MAILS_PRO_TAG) {
        try { await sendeMail({ to: [e.email], subject: "Kassenbon-App: " + z.kurz.slice(0, 120), text: z.text, html: z.html }); await protokoll(e.tenant_id, e.uid, "erinnerung", e.email, true); }
        catch (err: any) { await protokoll(e.tenant_id, e.uid, "erinnerung", e.email, false, err?.message || ""); }
      }
    } catch (err) { console.error("erinnerung", e.uid, err); }
  }
  console.log(`Erinnerungen ${jetzt.stunde} Uhr: ${faellig.length} fällig`);
};

export const config: Config = { schedule: "2 * * * *" };
