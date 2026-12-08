// Rechnungen aus dem Postfach (Microsoft 365) und Versand-Protokoll
// GET  /api/postfach/info                 Einstellungen und Status (ohne Schlüssel)
// POST /api/postfach/einstellungen         Postfach, Ordner, Datum, DATEV-Adresse, Ausschlüsse (nur Inhaber)
// POST /api/postfach/verbinden             Anmeldung bei Microsoft starten, liefert die Adresse (nur Inhaber)
// GET  /api/postfach/rueckruf              Rückkehr von Microsoft (Prüfwert + PKCE)
// POST /api/postfach/trennen               Verbindung löschen (nur Inhaber)
// POST /api/postfach/abrufen               jetzt holen und senden (läuft im Hintergrund)
// POST /api/postfach/auslesen/:id          eine Rechnung neu auslesen (Hintergrund)
// GET  /api/postfach/protokoll?von&bis&art Versand-Protokoll
import type { Config, Context } from "@netlify/functions";
import { createHash, randomBytes } from "node:crypto";
import { dbx } from "../lib/db.mts";
import { readSession, json, unauthorized, forbidden, sameOrigin, gesperrt, demoNein } from "../lib/auth.mts";
import { seal, unseal } from "../lib/geheim.mts";
import { graphReady, pkce, anmeldeUrl, codeTauschen, gget, GraphFehler } from "../lib/graph.mts";
import { mailReady, adressen } from "../lib/mail.mts";
import { ausschlussListe } from "../lib/rechnungen.mts";
import { rLaufStarten } from "../lib/rlauf.mts";

const TAG = /^\d{4}-\d{2}-\d{2}$/;
const h = (s: string) => createHash("sha256").update(s).digest("hex");
const ziel = (req: Request) => `${new URL(req.url).origin}/api/postfach/rueckruf`;
const zurueck = (req: Request, q: string) => new Response(null, { status: 303, headers: { location: `${new URL(req.url).origin}/?postfach=${encodeURIComponent(q)}`, "cache-control": "no-store" } });

export default async (req: Request, context: Context) => {
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const who = await readSession(context, req);
  const { aktion, id } = context.params; const db = dbx();
  if (aktion === "rueckruf" && req.method === "GET") {
    const u = new URL(req.url), state = u.searchParams.get("state") || "", code = u.searchParams.get("code") || "";
    if (!who) return zurueck(req, "anmelden");
    const st = state ? (await db.sql`DELETE FROM oauth_state WHERE state_hash = ${h(state)} RETURNING tenant_id, uid, verifier_enc, mailbox, created_at`)[0] : null;
    await db.sql`DELETE FROM oauth_state WHERE created_at < NOW() - INTERVAL '1 hour'`;
    if (!st || st.uid !== who.uid || st.tenant_id !== who.tenant || Date.now() - new Date(st.created_at).getTime() > 10 * 60_000) return zurueck(req, "ungueltig");
    if (!code) return zurueck(req, u.searchParams.get("error") === "access_denied" ? "abgelehnt" : "fehler");
    try {
      const tok = await codeTauschen(code, ziel(req), unseal(st.verifier_enc) || "");
      if (!tok.refresh) return zurueck(req, "fehler");
      const me = await gget(tok.access, "/me?$select=mail,userPrincipalName");
      const konto = String(me.mail || me.userPrincipalName || "").toLowerCase().slice(0, 200);
      const mailbox = (st.mailbox || konto).toLowerCase();
      await db.sql`INSERT INTO postfach (tenant_id, konto, mailbox, refresh_enc, created_by, fehler) VALUES (${who.tenant}, ${konto}, ${mailbox}, ${seal(tok.refresh)}, ${who.uid}, NULL)
        ON CONFLICT (tenant_id) DO UPDATE SET konto = EXCLUDED.konto, mailbox = EXCLUDED.mailbox, refresh_enc = EXCLUDED.refresh_enc, fehler = NULL, updated_at = NOW(),
          stand = CASE WHEN postfach.mailbox = EXCLUDED.mailbox THEN postfach.stand ELSE '{}'::jsonb END`;
      // Zugriff auf das Postfach gleich prüfen
      try { await gget(tok.access, `${mailbox === konto ? "/me" : `/users/${encodeURIComponent(mailbox)}`}/mailFolders/inbox?$select=id`); }
      catch (e) { await db.sql`UPDATE postfach SET fehler = ${e instanceof GraphFehler ? e.message : "Kein Zugriff auf das Postfach."} WHERE tenant_id = ${who.tenant}`; return zurueck(req, "keinzugriff"); }
      return zurueck(req, "ok");
    } catch { return zurueck(req, "fehler"); }
  }

  if (!who) return unauthorized();
  if (who.gesperrt) return gesperrt();
  if (who.demo && req.method !== "GET") return demoNein();
  const inhaber = who.role === "inhaber";
  const cfg = async () => (await db.sql`SELECT * FROM postfach WHERE tenant_id = ${who.tenant}`)[0];

  if (aktion === "info" && req.method === "GET") {
    const c = await cfg();
    return json({ graph: graphReady(), mail: mailReady(), darfAendern: inhaber, rueckruf: ziel(req),
      verbunden: !!c?.refresh_enc, konto: c?.konto || null, mailbox: c?.mailbox || "", ordner: c?.ordner || "Posteingang, Bearbeitet", import_ab: c?.import_ab || "2026-09-01",
      senden_ab: c?.senden_ab || null, datev_email: c?.datev_email || "", modus: c?.modus || "auto", ausschluss: c?.ausschluss ?? "faktura@das-optimum.de",
      zuletzt: c?.zuletzt || null, letzter_status: c?.letzter_status || null, fehler: c?.fehler || null, laeuft: !!(c?.laeuft_seit && Date.now() - new Date(c.laeuft_seit).getTime() < 15 * 60_000) });
  }

  if (aktion === "einstellungen" && req.method === "POST") {
    if (!inhaber) return forbidden();
    let b: any = {}; try { b = await req.json(); } catch {}
    const mailbox = adressen(b.mailbox)[0] || null;
    const ordner = String(b.ordner || "").split(",").map((s: string) => s.trim().replace(/[^\p{L}\p{N} _.-]/gu, "").slice(0, 60)).filter(Boolean).slice(0, 5).join(", ") || "Posteingang";
    const import_ab = TAG.test(b.import_ab || "") ? b.import_ab : "2026-09-01";
    const senden_ab = b.senden_ab && !isNaN(Date.parse(b.senden_ab)) ? new Date(b.senden_ab).toISOString() : null;
    const datev_email = adressen(b.datev_email)[0] || null;
    if (b.datev_email && !datev_email) return json({ error: "Die DATEV-Adresse ist ungültig." }, 400);
    if (senden_ab && !datev_email) return json({ error: "Für den Versand an DATEV bitte die DATEV-Upload-Adresse (Rechnungseingang) eintragen." }, 400);
    const kasse = (await db.sql`SELECT email FROM datev_versand WHERE tenant_id = ${who.tenant}`)[0]?.email;
    if (datev_email && kasse && datev_email === String(kasse).toLowerCase()) return json({ error: "Das ist die Adresse für die Kasse. Für Rechnungen gibt es in DATEV eine eigene Adresse (Rechnungseingang)." }, 400);
    const modus = b.modus === "pruefen" ? "pruefen" : "auto";
    const ausschluss = ausschlussListe(b.ausschluss).join("\n");
    const alt = await cfg();
    const reset = !alt || alt.import_ab !== import_ab || (mailbox && alt.mailbox !== mailbox) || alt.ordner !== ordner;
    await db.sql`INSERT INTO postfach (tenant_id, mailbox, ordner, import_ab, senden_ab, datev_email, modus, ausschluss, created_by) VALUES (${who.tenant}, ${mailbox}, ${ordner}, ${import_ab}, ${senden_ab}, ${datev_email}, ${modus}, ${ausschluss}, ${who.uid})
      ON CONFLICT (tenant_id) DO UPDATE SET mailbox = COALESCE(EXCLUDED.mailbox, postfach.mailbox), ordner = EXCLUDED.ordner, import_ab = EXCLUDED.import_ab, senden_ab = EXCLUDED.senden_ab,
        datev_email = EXCLUDED.datev_email, modus = EXCLUDED.modus, ausschluss = EXCLUDED.ausschluss, updated_at = NOW(), stand = CASE WHEN ${reset} THEN '{}'::jsonb ELSE postfach.stand END`;
    return json({ ok: true });
  }

  if (aktion === "verbinden" && req.method === "POST") {
    if (!inhaber) return forbidden();
    if (!graphReady()) return json({ error: "Der Microsoft-Zugang der App ist noch nicht eingerichtet (MS_CLIENT_ID, MS_CLIENT_SECRET)." }, 503);
    let b: any = {}; try { b = await req.json(); } catch {}
    const mailbox = adressen(b.mailbox)[0] || (await cfg())?.mailbox || null;
    const state = randomBytes(32).toString("base64url"), p = pkce();
    await db.sql`INSERT INTO oauth_state (state_hash, tenant_id, uid, verifier_enc, mailbox) VALUES (${h(state)}, ${who.tenant}, ${who.uid}, ${seal(p.verifier)}, ${mailbox})`;
    return json({ url: anmeldeUrl(ziel(req), state, p.challenge) });
  }

  if (aktion === "trennen" && req.method === "POST") {
    if (!inhaber) return forbidden();
    await db.sql`UPDATE postfach SET refresh_enc = NULL, konto = NULL, fehler = NULL, updated_at = NOW() WHERE tenant_id = ${who.tenant}`;
    return json({ ok: true });
  }

  if (aktion === "abrufen" && req.method === "POST") {
    const c = await cfg(); if (!c?.refresh_enc) return json({ error: "Bitte zuerst das Postfach verbinden." }, 400);
    if (c.laeuft_seit && Date.now() - new Date(c.laeuft_seit).getTime() < 15 * 60_000) return json({ ok: true, laeuft: true });
    const st = await rLaufStarten(new URL(req.url).origin, { tenant: who.tenant });
    return json({ ok: st === 202, laeuft: true });
  }

  if (aktion === "auslesen" && req.method === "POST" && id) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return json({ error: "Ungültig." }, 400);
    const d = (await db.sql`SELECT data->>'belegtyp' AS t FROM docs WHERE tenant_id = ${who.tenant} AND col = 'belege' AND id = ${id} AND NOT deleted`)[0];
    if (d?.t !== "rechnung") return json({ error: "Nicht gefunden." }, 404);
    await db.sql`UPDATE docs SET data = data || '{"status":"lesen"}'::jsonb, version = version + 1, seq = nextval('doc_seq'), updated_at = NOW() WHERE tenant_id = ${who.tenant} AND col = 'belege' AND id = ${id}`;
    await rLaufStarten(new URL(req.url).origin, { tenant: who.tenant, beleg: id });
    return json({ ok: true });
  }

  if (aktion === "protokoll" && req.method === "GET") {
    const u = new URL(req.url);
    const von = TAG.test(u.searchParams.get("von") || "") ? u.searchParams.get("von")! : "2000-01-01";
    const bis = TAG.test(u.searchParams.get("bis") || "") ? u.searchParams.get("bis")! : "2999-12-31";
    const art = ["kasse", "rechnung", "bank"].includes(u.searchParams.get("art") || "") ? u.searchParams.get("art") : null;
    const rows = await db.sql`SELECT beleg_id, art, an, datei, ok, info, belegdatum, name, betrag, created_at FROM versand_log
      WHERE tenant_id = ${who.tenant} AND created_at >= (${von}::date AT TIME ZONE 'Europe/Berlin') AND created_at < ((${bis}::date + 1) AT TIME ZONE 'Europe/Berlin') AND (${art}::text IS NULL OR art = ${art})
      ORDER BY created_at DESC LIMIT 5000`;
    return json({ eintraege: rows.map((r: any) => ({ ...r, betrag: r.betrag == null ? null : Number(r.betrag) })) });
  }
  return json({ error: "Unbekannt." }, 404);
};

export const config: Config = { path: ["/api/postfach/:aktion", "/api/postfach/:aktion/:id"] };
