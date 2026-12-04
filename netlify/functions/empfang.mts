// Empfangsadresse je Firma (Weg 2): Einstellungen und Eingangsliste
// GET  /api/empfang/info           Adresse, Schalter, letzte Mails
// POST /api/empfang/einstellungen  aktiv, senden, nur_absender, datev_email, modus (nur Inhaber); legt die Adresse beim ersten Mal an
// POST /api/empfang/neu            neue Adresse erzeugen, die alte gilt danach nicht mehr (nur Inhaber)
// POST /api/empfang/verarbeiten    offene Mails jetzt verarbeiten (Hintergrund)
import type { Config, Context } from "@netlify/functions";
import { dbx } from "../lib/db.mts";
import { readSession, json, unauthorized, forbidden, sameOrigin, gesperrt } from "../lib/auth.mts";
import { datevMailReady, adressen } from "../lib/mail.mts";
import { ausschlussListe } from "../lib/rechnungen.mts";
import { empfangReady, kennungAus, adresse, domain } from "../lib/empfang.mts";
import { rLaufStarten } from "../lib/rlauf.mts";

export default async (req: Request, context: Context) => {
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const who = await readSession(context);
  if (!who) return unauthorized();
  if (who.gesperrt) return gesperrt();
  const db = dbx(), inhaber = who.role === "inhaber", { aktion } = context.params;
  const cfg = async () => (await db.sql`SELECT * FROM empfang WHERE tenant_id = ${who.tenant}`)[0];
  const neueKennung = async () => {
    const name = (await db.sql`SELECT name FROM tenants WHERE id = ${who.tenant}`)[0]?.name || "firma";
    for (let i = 0; i < 5; i++) { const k = kennungAus(name); if (!(await db.sql`SELECT 1 FROM empfang WHERE kennung = ${k}`).length) return k; }
    throw new Error("Keine freie Adresse gefunden.");
  };

  if (aktion === "info" && req.method === "GET") {
    const c = await cfg(), pf = (await db.sql`SELECT datev_email, modus, ausschluss FROM postfach WHERE tenant_id = ${who.tenant}`)[0];
    const mails = await db.sql`SELECT eingang, absender, betreff, status, belege, info FROM empfang_mail WHERE tenant_id = ${who.tenant} ORDER BY eingang DESC LIMIT 40`;
    return json({ eingerichtet: empfangReady(), mail: datevMailReady(), darfAendern: inhaber, domain: domain(),
      adresse: c ? adresse(c.kennung) : null, aktiv: c?.aktiv ?? true, senden: c?.senden ?? false, nur_absender: c?.nur_absender || "",
      datev_email: pf?.datev_email || "", modus: pf?.modus || "auto", ausschluss: pf?.ausschluss ?? "",
      zuletzt: c?.zuletzt || null, letzter_status: c?.letzter_status || null, laeuft: !!(c?.laeuft_seit && Date.now() - new Date(c.laeuft_seit).getTime() < 15 * 60_000),
      mails });
  }

  if (aktion === "einstellungen" && req.method === "POST") {
    if (!inhaber) return forbidden();
    let b: any = {}; try { b = await req.json(); } catch {}
    const datev_email = adressen(b.datev_email)[0] || null;
    if (b.datev_email && !datev_email) return json({ error: "Die DATEV-Adresse ist ungültig." }, 400);
    const senden = !!b.senden;
    if (senden && !datev_email) return json({ error: "Für den Versand an DATEV bitte die DATEV-Upload-Adresse (Rechnungseingang) eintragen." }, 400);
    const kasse = (await db.sql`SELECT email FROM datev_versand WHERE tenant_id = ${who.tenant}`)[0]?.email;
    if (datev_email && kasse && datev_email === String(kasse).toLowerCase()) return json({ error: "Das ist die Adresse für die Kasse. Für Rechnungen gibt es in DATEV eine eigene Adresse (Rechnungseingang)." }, 400);
    if (datev_email && datev_email.endsWith("@" + domain())) return json({ error: "Das ist die Empfangsadresse der App. Bitte die DATEV-Upload-Adresse eintragen." }, 400);
    const nur = ausschlussListe(b.nur_absender).join("\n"), modus = b.modus === "pruefen" ? "pruefen" : "auto";
    const c = await cfg();
    if (c) await db.sql`UPDATE empfang SET aktiv = ${b.aktiv !== false}, senden = ${senden}, nur_absender = ${nur}, updated_at = NOW() WHERE tenant_id = ${who.tenant}`;
    else await db.sql`INSERT INTO empfang (tenant_id, kennung, aktiv, senden, nur_absender, created_by) VALUES (${who.tenant}, ${await neueKennung()}, ${b.aktiv !== false}, ${senden}, ${nur}, ${who.uid})`;
    // DATEV-Adresse Rechnungseingang und Prüfmodus gelten für Postfach und Empfangsadresse gemeinsam
    await db.sql`INSERT INTO postfach (tenant_id, datev_email, modus, created_by) VALUES (${who.tenant}, ${datev_email}, ${modus}, ${who.uid})
      ON CONFLICT (tenant_id) DO UPDATE SET datev_email = COALESCE(EXCLUDED.datev_email, postfach.datev_email), modus = EXCLUDED.modus, updated_at = NOW()`;
    return json({ ok: true, adresse: adresse((await cfg()).kennung) });
  }

  if (aktion === "neu" && req.method === "POST") {
    if (!inhaber) return forbidden();
    const k = await neueKennung();
    await db.sql`INSERT INTO empfang (tenant_id, kennung, created_by) VALUES (${who.tenant}, ${k}, ${who.uid})
      ON CONFLICT (tenant_id) DO UPDATE SET kennung = EXCLUDED.kennung, updated_at = NOW()`;
    return json({ ok: true, adresse: adresse(k) });
  }

  if (aktion === "verarbeiten" && req.method === "POST") {
    const c = await cfg(); if (!c) return json({ error: "Noch keine Empfangsadresse angelegt." }, 400);
    if (c.laeuft_seit && Date.now() - new Date(c.laeuft_seit).getTime() < 15 * 60_000) return json({ ok: true, laeuft: true });
    // abgebrochene Mails dürfen nochmal
    await db.sql`UPDATE empfang_mail SET versuche = 0 WHERE tenant_id = ${who.tenant} AND status = 'fehler'`;
    const st = await rLaufStarten(new URL(req.url).origin, { tenant: who.tenant, empfang: true });
    return json({ ok: st === 202, laeuft: true });
  }
  return json({ error: "Unbekannt." }, 404);
};

export const config: Config = { path: "/api/empfang/:aktion" };
