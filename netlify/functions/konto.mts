// Konto, Team und Kundenverwaltung
// GET    /api/konto/team                 Benutzer der eigenen Firma
// POST   /api/konto/team                 Benutzer anlegen (Inhaber)          {email, name, rolle}
// POST   /api/konto/team/:id/reset       neues Startpasswort (Inhaber)
// DELETE /api/konto/team/:id             Benutzer sperren (Inhaber)
// PATCH  /api/konto/firma                Firmenname ändern (Inhaber)         {name}
// GET    /api/konto/kunden               alle Firmen mit Verbrauch (Betreiber)
// POST   /api/konto/kunden               Firma + Inhaber anlegen (Betreiber) {firma, email, name}
// PATCH  /api/konto/kunden/:id           Status, bezahlt bis, Notiz (Betreiber)
// POST   /api/konto/kunden/:id/reset     Inhaber: neues Startpasswort, Zwei-Faktor aus (Betreiber)
// GET    /api/konto/einladungen          offene Einladungslinks (Betreiber: alle neuen Firmen + eigenes Team; Inhaber: eigenes Team)
// POST   /api/konto/einladungen          Einladungslink erzeugen {art: "firma"|"team", firma, email, rolle, bezahlt_bis, notiz, tage}
// DELETE /api/konto/einladungen/:id      Einladung zurückziehen
// POST   /api/konto/demo                 Demo-Firma mit Beispielbelegen anlegen (Betreiber) {tage, name}
// POST   /api/konto/kunden/:id/loeschen  Demo-Firma samt Daten löschen (Betreiber, nur Demo-Firmen)
import type { Config, Context } from "@netlify/functions";
import { dbx } from "../lib/db.mts";
import { sicherungStore, lesen, wiederherstellen, starteSicherung } from "../lib/sicherung.mts";
import { readSession, json, unauthorized, forbidden, sameOrigin, hashPassword, newPassword, newId, normEmail, validEmail, bumpSessionVer } from "../lib/auth.mts";
import { einladungErzeugen } from "../lib/einladung.mts";
import { demoAnlegen } from "../lib/demo.mts";

const ID_RE = /^[a-z0-9_-]{2,40}$/;

export default async (req: Request, context: Context) => {
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const who = await readSession(context, req);
  if (!who) return unauthorized();
  const db = dbx();
  const { bereich, id, aktion } = context.params;
  const body = async () => { try { return await req.json(); } catch { return {}; } };

  /* ---------- Team der eigenen Firma ---------- */
  if (bereich === "team") {
    if (req.method === "GET" && !id) {
      const rows = await db.sql`SELECT id, email, name, role, disabled, created_at, last_login FROM users WHERE tenant_id = ${who.tenant} ORDER BY created_at`;
      const t = (await db.sql`SELECT status, bezahlt_bis, stripe_customer FROM tenants WHERE id = ${who.tenant}`)[0];
      return json({ firma: who.tenantName, ich: who.uid, rolle: who.role, benutzer: rows, abo: !!t?.stripe_customer, bezahlt_bis: t?.bezahlt_bis || null });
    }
    if (who.role !== "inhaber") return forbidden();
    if (req.method === "POST" && !id) {
      const b: any = await body();
      const email = normEmail(b.email);
      if (!validEmail(email)) return json({ error: "Bitte eine gültige E-Mail-Adresse angeben." }, 400);
      const ex = await db.sql`SELECT tenant_id FROM users WHERE email = ${email}`;
      if (ex.length) return json({ error: "Diese E-Mail-Adresse hat schon einen Zugang." }, 409);
      const pw = newPassword();
      const rolle = b.rolle === "inhaber" ? "inhaber" : "mitglied";
      await db.sql`INSERT INTO users (id, tenant_id, email, name, pw_hash, role) VALUES (${newId()}, ${who.tenant}, ${email}, ${String(b.name || "").slice(0, 80) || null}, ${hashPassword(pw)}, ${rolle})`;
      return json({ ok: true, email, passwort: pw });
    }
    if (!id || !/^[a-f0-9]{24}$/.test(id)) return json({ error: "Ungültige Kennung." }, 400);
    const u = (await db.sql`SELECT id FROM users WHERE id = ${id} AND tenant_id = ${who.tenant}`)[0];
    if (!u) return json({ error: "Benutzer nicht gefunden." }, 404);
    if (req.method === "POST" && aktion === "reset") {
      const pw = newPassword();
      await db.sql`UPDATE users SET pw_hash = ${hashPassword(pw)}, disabled = FALSE WHERE id = ${id}`;
      await db.sql`DELETE FROM mfa WHERE uid = ${id}`;   // Zwei-Faktor zurücksetzen (z. B. Handy verloren)
      await bumpSessionVer(id);                          // überall abmelden
      return json({ ok: true, passwort: pw });
    }
    if (req.method === "DELETE") {
      if (id === who.uid) return json({ error: "Du kannst dich nicht selbst sperren." }, 400);
      await db.sql`UPDATE users SET disabled = TRUE WHERE id = ${id}`;
      await db.sql`DELETE FROM upload_tokens WHERE username = ${id}`;
      return json({ ok: true });
    }
    return json({ error: "Methode nicht erlaubt." }, 405);
  }

  /* ---------- Einladungslinks ---------- */
  if (bereich === "einladungen") {
    if (who.role !== "inhaber" && !who.admin) return forbidden();
    if (who.demo) return json({ error: "In der Demo können keine Einladungen erstellt werden." }, 403);
    if (req.method === "GET" && !id) {
      const rows = who.admin
        ? await db.sql`SELECT e.token_hash AS id, e.tenant_id, e.firma, e.email, e.rolle, e.bezahlt_bis, e.notiz, e.created_at, e.expires_at, e.used_at, t.name AS tname
            FROM einladungen e LEFT JOIN tenants t ON t.id = e.tenant_id WHERE (e.tenant_id IS NULL OR e.tenant_id = ${who.tenant}) AND (e.used_at IS NULL OR e.used_at > NOW() - INTERVAL '30 days') ORDER BY e.created_at DESC LIMIT 50`
        : await db.sql`SELECT e.token_hash AS id, e.tenant_id, e.firma, e.email, e.rolle, e.bezahlt_bis, e.notiz, e.created_at, e.expires_at, e.used_at, t.name AS tname
            FROM einladungen e LEFT JOIN tenants t ON t.id = e.tenant_id WHERE e.tenant_id = ${who.tenant} AND (e.used_at IS NULL OR e.used_at > NOW() - INTERVAL '30 days') ORDER BY e.created_at DESC LIMIT 50`;
      return json({ einladungen: rows.map((r: any) => ({ ...r, art: r.tenant_id ? "team" : "firma" })) });
    }
    if (req.method === "POST" && !id) {
      const b: any = await body();
      const art = b.art === "firma" ? "firma" : "team";
      if (art === "firma" && !who.admin) return forbidden();
      if (art === "team" && who.role !== "inhaber") return forbidden();
      const email = b.email ? normEmail(b.email) : null;
      if (email && !validEmail(email)) return json({ error: "Bitte eine gültige E-Mail-Adresse angeben oder das Feld leer lassen." }, 400);
      if (email && (await db.sql`SELECT 1 FROM users WHERE email = ${email}`).length) return json({ error: "Diese E-Mail-Adresse hat schon einen Zugang." }, 409);
      const r = await einladungErzeugen({
        tenant: art === "team" ? who.tenant : null, firma: art === "firma" ? String(b.firma || "").trim().slice(0, 120) || null : null, email,
        rolle: art === "firma" ? "inhaber" : (b.rolle === "inhaber" ? "inhaber" : "mitglied"),
        bezahlt_bis: art === "firma" && /^\d{4}-\d{2}-\d{2}$/.test(String(b.bezahlt_bis || "")) ? b.bezahlt_bis : null,
        notiz: art === "firma" ? String(b.notiz || "").slice(0, 500) || null : null, tage: Number(b.tage) || 14, von: who.uid,
      });
      return json({ ok: true, link: `${new URL(req.url).origin}/einladung.html#${r.token}`, gueltig_bis: r.expires });
    }
    if (req.method === "DELETE" && id && /^[a-f0-9]{64}$/.test(id)) {
      const r = who.admin
        ? await db.sql`DELETE FROM einladungen WHERE token_hash = ${id} AND used_at IS NULL AND (tenant_id IS NULL OR tenant_id = ${who.tenant}) RETURNING 1`
        : await db.sql`DELETE FROM einladungen WHERE token_hash = ${id} AND used_at IS NULL AND tenant_id = ${who.tenant} RETURNING 1`;
      return r.length ? json({ ok: true }) : json({ error: "Einladung nicht gefunden." }, 404);
    }
    return json({ error: "Methode nicht erlaubt." }, 405);
  }

  /* ---------- Demo-Zugang (nur Betreiber) ---------- */
  if (bereich === "demo" && req.method === "POST") {
    if (!who.admin) return forbidden();
    const b: any = await body();
    return json({ ok: true, ...(await demoAnlegen(Number(b.tage) || 14, b.name)) });
  }

  if (bereich === "firma" && req.method === "PATCH") {
    if (who.role !== "inhaber") return forbidden();
    const b: any = await body();
    const name = String(b.name || "").trim().slice(0, 120);
    if (!name) return json({ error: "Bitte einen Firmennamen angeben." }, 400);
    await db.sql`UPDATE tenants SET name = ${name} WHERE id = ${who.tenant}`;
    return json({ ok: true });
  }

  /* ---------- Kundenverwaltung (nur Betreiber) ---------- */
  if (bereich === "kunden") {
    if (!who.admin) return forbidden();
    if (req.method === "GET") {
      const monat = new Date().toISOString().slice(0, 7);
      const vor = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
      const rows = await db.sql`
        SELECT t.id, t.name, t.status, t.bezahlt_bis, t.notiz, t.created_at, t.stripe_subscription, t.demo, t.ablauf,
          (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id AND NOT u.disabled) AS benutzer,
          (SELECT string_agg(u.email, ', ') FROM users u WHERE u.tenant_id = t.id AND u.role = 'inhaber') AS inhaber,
          (SELECT COUNT(*) FROM docs d WHERE d.tenant_id = t.id AND d.col = 'belege' AND NOT d.deleted) AS belege,
          (SELECT COALESCE(SUM(size),0) FROM files f WHERE f.tenant_id = t.id AND f.deleted_at IS NULL) AS bytes,
          (SELECT ai_calls FROM usage x WHERE x.tenant_id = t.id AND x.monat = ${monat}) AS ai_monat,
          (SELECT input_tokens FROM usage x WHERE x.tenant_id = t.id AND x.monat = ${monat}) AS in_monat,
          (SELECT output_tokens FROM usage x WHERE x.tenant_id = t.id AND x.monat = ${monat}) AS out_monat,
          (SELECT ai_calls FROM usage x WHERE x.tenant_id = t.id AND x.monat = ${vor}) AS ai_vormonat
        FROM tenants t ORDER BY t.created_at`;
      return json({ kunden: rows.map((r: any) => ({ ...r, belege: Number(r.belege), bytes: Number(r.bytes), benutzer: Number(r.benutzer), ai_monat: Number(r.ai_monat || 0), in_monat: Number(r.in_monat || 0), out_monat: Number(r.out_monat || 0), ai_vormonat: Number(r.ai_vormonat || 0) })) });
    }
    if (req.method === "POST" && !id) {
      const b: any = await body();
      const firma = String(b.firma || "").trim().slice(0, 120);
      const email = normEmail(b.email);
      if (!firma) return json({ error: "Bitte den Firmennamen angeben." }, 400);
      if (!validEmail(email)) return json({ error: "Bitte eine gültige E-Mail-Adresse angeben." }, 400);
      if ((await db.sql`SELECT 1 FROM users WHERE email = ${email}`).length) return json({ error: "Diese E-Mail-Adresse hat schon einen Zugang." }, 409);
      const tid = "k" + newId(6);
      const pw = newPassword();
      const bis = /^\d{4}-\d{2}-\d{2}$/.test(String(b.bezahlt_bis || "")) ? b.bezahlt_bis : null;
      await db.sql`INSERT INTO tenants (id, name, bezahlt_bis, notiz) VALUES (${tid}, ${firma}, ${bis}, ${String(b.notiz || "").slice(0, 500) || null})`;
      await db.sql`INSERT INTO users (id, tenant_id, email, name, pw_hash, role) VALUES (${newId()}, ${tid}, ${email}, ${String(b.name || "").slice(0, 80) || null}, ${hashPassword(pw)}, 'inhaber')`;
      return json({ ok: true, id: tid, email, passwort: pw });
    }
    // Support: Inhaber eines Kunden bekommt neues Startpasswort, Zwei-Faktor wird zurückgesetzt
    if (req.method === "POST" && id && ID_RE.test(id) && aktion === "reset") {
      const u = (await db.sql`SELECT id, email FROM users WHERE tenant_id = ${id} AND role = 'inhaber' AND NOT disabled ORDER BY created_at LIMIT 1`)[0];
      if (!u) return json({ error: "Kein Inhaber-Login mit E-Mail für diesen Kunden." }, 404);
      const pw = newPassword();
      await db.sql`UPDATE users SET pw_hash = ${hashPassword(pw)} WHERE id = ${u.id}`;
      await db.sql`DELETE FROM mfa WHERE uid = ${u.id}`; await bumpSessionVer(u.id);
      return json({ ok: true, email: u.email, passwort: pw });
    }
    // Demo-Firma samt Beispieldaten löschen (echte Kunden lassen sich hier nicht löschen)
    if (req.method === "POST" && id && ID_RE.test(id) && aktion === "loeschen") {
      const t = (await db.sql`SELECT demo FROM tenants WHERE id = ${id}`)[0];
      if (!t) return json({ error: "Kunde nicht gefunden." }, 404);
      if (!t.demo) return json({ error: "Nur Demo-Firmen können gelöscht werden." }, 400);
      const uids = (await db.sql`SELECT id FROM users WHERE tenant_id = ${id}`).map((r: any) => r.id);
      for (const u of uids) { await db.sql`DELETE FROM mfa WHERE uid = ${u}`; await db.sql`DELETE FROM session_ver WHERE uid = ${u}`; }
      await db.sql`DELETE FROM upload_tokens WHERE tenant_id = ${id}`;
      await db.sql`DELETE FROM docs WHERE tenant_id = ${id}`;
      await db.sql`DELETE FROM usage WHERE tenant_id = ${id}`;
      await db.sql`DELETE FROM einladungen WHERE tenant_id = ${id}`;
      await db.sql`DELETE FROM users WHERE tenant_id = ${id}`;
      try { await db.sql`DELETE FROM tenants WHERE id = ${id} AND demo`; }
      catch { await db.sql`UPDATE tenants SET status = 'gesperrt', ablauf = NOW() WHERE id = ${id}`; return json({ ok: true, info: "Die Demo hatte weitere Daten und wurde nur gesperrt." }); }
      return json({ ok: true });
    }
    if (req.method === "PATCH" && id && ID_RE.test(id)) {
      const b: any = await body();
      const t = (await db.sql`SELECT id FROM tenants WHERE id = ${id}`)[0];
      if (!t) return json({ error: "Kunde nicht gefunden." }, 404);
      if (b.status !== undefined) {
        if (!["aktiv", "gesperrt"].includes(b.status)) return json({ error: "Ungültiger Status." }, 400);
        if (id === who.tenant && b.status === "gesperrt") return json({ error: "Die eigene Firma kann nicht gesperrt werden." }, 400);
        await db.sql`UPDATE tenants SET status = ${b.status} WHERE id = ${id}`;
      }
      if (b.bezahlt_bis !== undefined) {
        const bis = /^\d{4}-\d{2}-\d{2}$/.test(String(b.bezahlt_bis || "")) ? b.bezahlt_bis : null;
        await db.sql`UPDATE tenants SET bezahlt_bis = ${bis} WHERE id = ${id}`;
      }
      if (b.notiz !== undefined) await db.sql`UPDATE tenants SET notiz = ${String(b.notiz || "").slice(0, 500) || null} WHERE id = ${id}`;
      if (b.name !== undefined && String(b.name).trim()) await db.sql`UPDATE tenants SET name = ${String(b.name).trim().slice(0, 120)} WHERE id = ${id}`;
      return json({ ok: true });
    }
    return json({ error: "Methode nicht erlaubt." }, 405);
  }
  /* ---------- Datensicherung (nur Betreiber) ---------- */
  if (bereich === "sicherung") {
    if (!who.admin) return forbidden();
    if (req.method === "GET" && !id) {
      const { blobs } = await sicherungStore().list({ prefix: "taeglich/" });
      const tage = [...new Set(blobs.map(b => b.key.split("/")[1]))].sort().reverse();
      const log = await db.sql`SELECT start, ende, ok, info FROM sicherung_log ORDER BY id DESC LIMIT 10`;
      return json({ tage, log });
    }
    if (req.method === "POST" && id === "jetzt") return json({ ok: true, status: await starteSicherung(new URL(req.url).origin) });
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(id) || !aktion || !/^[a-z0-9_-]{2,40}$/.test(aktion)) return json({ error: "Ungültig." }, 400);
    if (req.method === "GET") {
      const d = await lesen(`taeglich/${id}/${aktion}.json.gz`); if (!d) return json({ error: "Nicht gefunden." }, 404);
      return new Response(JSON.stringify(d), { headers: { "content-type": "application/json", "content-disposition": `attachment; filename="Sicherung_${aktion}_${id}.json"`, "cache-control": "no-store" } });
    }
    if (req.method === "POST") { try { return json({ ok: true, ...(await wiederherstellen(id, aktion)) }); } catch (e: any) { return json({ error: e.message }, 404); } }
    return json({ error: "Methode nicht erlaubt." }, 405);
  }
  return json({ error: "Unbekannter Bereich." }, 404);
};

export const config: Config = {
  path: ["/api/konto/:bereich", "/api/konto/:bereich/:id", "/api/konto/:bereich/:id/:aktion"],
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
