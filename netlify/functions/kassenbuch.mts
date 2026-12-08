// Schnittstellen zu Kassenbuch-Programmen
// GET    /api/kassenbuch/liste             Verbindungen der Firma (ohne Schlüssel)
// POST   /api/kassenbuch/neu               Verbindung anlegen (nur Inhaber)
// DELETE /api/kassenbuch/loeschen/:id      Verbindung löschen (nur Inhaber)
// POST   /api/kassenbuch/test/:id          Testnachricht senden
// POST   /api/kassenbuch/senden/:id        Kassenbuch-Buchungen eines Monats senden (Daten kommen aus der App)
// POST   /api/kassenbuch/modus/:id         manuell | täglich um Uhrzeit (nur Inhaber)
// POST   /api/kassenbuch/stand             aktueller Kassenbuch-Stand aus der App (für das tägliche Senden)
// Format der Daten: "inhalto.kassenbuch.v1" (JSON, siehe unten)
import type { Config, Context } from "@netlify/functions";
import { dbx } from "../lib/db.mts";
import { readSession, json, unauthorized, forbidden, sameOrigin, gesperrt, newId, demoNein } from "../lib/auth.mts";
import { seal } from "../lib/geheim.mts";
import { zielPruefen, senden, buchungHash } from "../lib/kassenbuch.mts";
import { datevSenden } from "../lib/datev-upload.mts";
import { mailReady, adressen , datevMailReady, datevSmtp } from "../lib/mail.mts";

export const TYPEN: Record<string, string> = { webhook: "Eigene Schnittstelle (JSON per HTTPS)" };
const AUTH = new Set(["keine", "bearer", "header", "basic"]);

export default async (req: Request, context: Context) => {
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const who = await readSession(context, req);
  if (!who) return unauthorized();
  if (who.gesperrt) return gesperrt();
  const { aktion, id } = context.params; const db = dbx();
  if (who.demo && req.method !== "GET" && aktion !== "stand") return demoNein();
  const meine = async () => id ? (await db.sql`SELECT * FROM kassenbuch_api WHERE id = ${id} AND tenant_id = ${who.tenant}`)[0] : null;
  const log = (art: string, v: any, ok: boolean, status: string, monat: string | null = null, anzahl: number | null = null) =>
    Promise.all([db.sql`INSERT INTO kassenbuch_log (tenant_id, api_id, uid, art, monat, anzahl, ok, status) VALUES (${who.tenant}, ${v.id}, ${who.uid}, ${art}, ${monat}, ${anzahl}, ${ok}, ${status.slice(0, 300)})`,
      db.sql`UPDATE kassenbuch_api SET zuletzt = NOW(), letzter_status = ${(ok ? "OK " : "Fehler ") + status.slice(0, 200)} WHERE id = ${v.id}`]);

  if (aktion === "liste" && req.method === "GET") {
    const rows = await db.sql`SELECT id, name, typ, url, auth_art, auth_name, secret_ende, aktiv, zuletzt, letzter_status, modus, stunde, auto_zuletzt FROM kassenbuch_api WHERE tenant_id = ${who.tenant} ORDER BY created_at`;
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
    if (r.ok) { const map = { ...(v.gesendet || {}) }; for (const x of buchungen) if (x?.id) map[x.id] = buchungHash({ ...x, monat }); await db.sql`UPDATE kassenbuch_api SET gesendet = ${JSON.stringify(map)}::jsonb WHERE id = ${v.id}`; }
    return json({ ok: r.ok, status: r.status, anzahl: buchungen.length }, r.ok ? 200 : 502);
  }

  // Täglich automatisch oder nur von Hand senden (nur Inhaber)
  if (aktion === "modus" && req.method === "POST") {
    if (who.role !== "inhaber") return forbidden();
    const v = await meine(); if (!v) return json({ error: "Nicht gefunden." }, 404);
    let b: any = {}; try { b = await req.json(); } catch {}
    const modus = b.modus === "taeglich" ? "taeglich" : "manuell", stunde = Math.min(23, Math.max(0, Number(b.stunde) || 0));
    await db.sql`UPDATE kassenbuch_api SET modus = ${modus}, stunde = ${stunde} WHERE id = ${v.id}`;
    return json({ ok: true, modus, stunde });
  }

  // Aktueller Kassenbuch-Stand aus der App (für das automatische Senden)
  if (aktion === "stand" && req.method === "POST") {
    const auto = Number((await db.sql`SELECT COUNT(*) AS n FROM kassenbuch_api WHERE tenant_id = ${who.tenant} AND aktiv AND modus = 'taeglich'`)[0].n)
      + Number((await db.sql`SELECT COUNT(*) AS n FROM datev_versand WHERE tenant_id = ${who.tenant} AND modus <> 'aus' AND (email IS NOT NULL OR bank_email IS NOT NULL)`)[0].n);
    if (!auto) return json({ ok: true, noetig: false });
    let b: any = {}; try { b = await req.json(); } catch {}
    const monate = b.monate && typeof b.monate === "object" ? Object.entries(b.monate).slice(0, 24) : [];
    for (const [m, d] of monate as any[]) {
      if (!/^\d{4}-\d{2}$/.test(m) || !Array.isArray(d?.buchungen)) continue;
      const bank = (Array.isArray(d.bank) ? d.bank : []).slice(0, 3000).filter((x: any) => x && typeof x.belegId === "string" && /^\d{4}-\d{2}-\d{2}$/.test(String(x.datum || "")))
        .map((x: any) => ({ belegId: x.belegId.slice(0, 80), datum: x.datum, zahlart: String(x.zahlart || "").slice(0, 20) }));
      const daten = JSON.stringify({ buchungen: d.buchungen.slice(0, 3000), summen: d.summen || null, gegenkonto: d.gegenkonto || null, bank });
      if (daten.length > 3_000_000) continue;
      await db.sql`INSERT INTO kassenbuch_stand (tenant_id, monat, daten, updated_at) VALUES (${who.tenant}, ${m}, ${daten}::jsonb, NOW())
        ON CONFLICT (tenant_id, monat) DO UPDATE SET daten = EXCLUDED.daten, updated_at = NOW()`;
    }
    return json({ ok: true, noetig: true });
  }

  // Belegbilder der Kasse an die DATEV-Upload-Adresse
  if (aktion === "datev" && req.method === "GET") {
    const c = (await db.sql`SELECT email, modus, stunde, wochentag, monatstag, ab_datum, bank_email, bank_ab, zuletzt, letzter_status, offen FROM datev_versand WHERE tenant_id = ${who.tenant}`)[0] || null;
    const n = c?.email ? Number((await db.sql`SELECT COUNT(*) AS n FROM datev_gesendet WHERE tenant_id = ${who.tenant} AND email = ${c.email}`)[0].n) : 0;
    const nb = c?.bank_email ? Number((await db.sql`SELECT COUNT(*) AS n FROM versand_log WHERE tenant_id = ${who.tenant} AND art = 'bank' AND ok`)[0].n) : 0;
    const re = (await db.sql`SELECT datev_email FROM postfach WHERE tenant_id = ${who.tenant}`)[0]?.datev_email || null;
    return json({ einstellung: c, gesendet: n, gesendetBank: nb, rechnungseingang: re, mail: datevMailReady(), smtp: datevSmtp(), darfAendern: who.role === "inhaber" });
  }
  if (aktion === "datev" && req.method === "POST") {
    if (who.role !== "inhaber") return forbidden();
    let b: any = {}; try { b = await req.json(); } catch {}
    const email = adressen(b.email)[0] || null, modus = ["aus", "taeglich", "woechentlich", "monatlich", "manuell"].includes(b.modus) ? b.modus : "aus";
    const wochentag = Math.min(7, Math.max(1, Number(b.wochentag) || 1)), monatstag = Math.min(28, Math.max(1, Number(b.monatstag) || 1));
    const stunde = Math.min(23, Math.max(0, Number(b.stunde) || 0)), ab = /^\d{4}-\d{2}-\d{2}$/.test(String(b.ab_datum || "")) ? String(b.ab_datum) : new Date().toISOString().slice(0, 8) + "01";
    const bankEmail = adressen(b.bank_email)[0] || null, bankAb = /^\d{4}-\d{2}-\d{2}$/.test(String(b.bank_ab || "")) ? String(b.bank_ab) : ab;
    if (modus !== "aus" && !email && !bankEmail) return json({ error: "Bitte die DATEV-Upload-Adresse eintragen." }, 400);
    if (email && bankEmail && email.toLowerCase() === bankEmail.toLowerCase()) return json({ error: "Kasse und Rechnungseingang brauchen zwei verschiedene DATEV-Upload-Adressen. Bitte in DATEV die Adresse für den Belegtyp Rechnungseingang nehmen." }, 400);
    await db.sql`INSERT INTO datev_versand (tenant_id, email, modus, stunde, wochentag, monatstag, ab_datum, bank_email, bank_ab, updated_at) VALUES (${who.tenant}, ${email}, ${modus}, ${stunde}, ${wochentag}, ${monatstag}, ${ab}, ${bankEmail}, ${bankAb}, NOW())
      ON CONFLICT (tenant_id) DO UPDATE SET email = EXCLUDED.email, modus = EXCLUDED.modus, stunde = EXCLUDED.stunde, wochentag = EXCLUDED.wochentag, monatstag = EXCLUDED.monatstag, ab_datum = EXCLUDED.ab_datum, bank_email = EXCLUDED.bank_email, bank_ab = EXCLUDED.bank_ab, updated_at = NOW()`;
    return json({ ok: true, email, modus, stunde, wochentag, monatstag, ab_datum: ab, bank_email: bankEmail, bank_ab: bankAb });
  }
  // Nochmal senden: Versandmarken ab Datum löschen (z. B. wenn DATEV die Mails abgelehnt hat), der nächste Versand schickt die Belege erneut
  if (aktion === "datev-neu" && req.method === "POST") {
    if (who.role !== "inhaber") return forbidden();
    let b: any = {}; try { b = await req.json(); } catch {}
    const art = b.art === "kasse" ? "kasse" : b.art === "bank" ? "bank" : null;
    const seit = /^\d{4}-\d{2}-\d{2}$/.test(String(b.seit || "")) ? String(b.seit) : null;
    if (!art || !seit) return json({ error: "Bitte Art und Datum wählen." }, 400);
    const c = (await db.sql`SELECT email, bank_email FROM datev_versand WHERE tenant_id = ${who.tenant}`)[0];
    const email = art === "kasse" ? c?.email : c?.bank_email;
    if (!email) return json({ error: "Für diese Art ist keine DATEV-Adresse eingetragen." }, 400);
    const ab = new Date(seit + "T00:00:00+01:00").toISOString();
    const weg = await db.sql`DELETE FROM datev_gesendet WHERE tenant_id = ${who.tenant} AND email = ${email} AND gesendet_at >= ${ab} RETURNING beleg_id`;
    const ids = weg.map((r: any) => r.beleg_id), feld = art === "kasse" ? "datevKasse" : "datevBank";
    if (ids.length) await db.sql`UPDATE docs SET data = data - ${feld}, version = version + 1, seq = nextval('doc_seq'), updated_at = NOW() WHERE tenant_id = ${who.tenant} AND col = 'belege' AND id = ANY(${ids}) AND NOT deleted`;
    await db.sql`INSERT INTO versand_log (tenant_id, beleg_id, art, an, ok, info) VALUES (${who.tenant}, ${null}, ${art}, ${email}, ${true}, ${`${ids.length} Belege ab ${seit} zum erneuten Senden freigegeben`})`;
    return json({ ok: true, anzahl: ids.length });
  }
  if (aktion === "datev-senden" && req.method === "POST") {
    let nur: string[] | undefined; try { const j = await req.json(); if (Array.isArray(j?.nurBank)) nur = j.nurBank.filter((x: any) => typeof x === "string" && x.length < 100); } catch {}
    const r = await datevSenden(who.tenant, 18000, nur);
    return json(r, r.fehler ? 400 : 200);
  }

  return json({ error: "Unbekannte Aktion." }, 404);
};

export const config: Config = { path: ["/api/kassenbuch/:aktion", "/api/kassenbuch/:aktion/:id"] };
