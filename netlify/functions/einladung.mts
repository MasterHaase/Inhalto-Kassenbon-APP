// Einladung annehmen (öffentlich, nur mit gültigem Link)
// GET  /api/einladung/info     Kopf "x-einladung: <Schlüssel>"  → {art, firma, email, rolle}
// POST /api/einladung/annehmen {token, firma, name, email, passwort, agb, client?}
//      → legt Firma (bei Einladung für neue Firma) und Login an und meldet direkt an.
//        Mit client:"app" kommt zusätzlich der Sitzungsschlüssel für Apps zurück (siehe docs/API.md).
import type { Config, Context } from "@netlify/functions";
import { dbx } from "../lib/db.mts";
import { json, sameOrigin, hashPassword, newId, normEmail, validEmail, setSessionCookie, makeSession, sessionVer, whoById } from "../lib/auth.mts";
import { einladungLesen, hashEinladung, TOKEN_RE } from "../lib/einladung.mts";

const ungueltig = () => json({ error: "Dieser Einladungslink ist ungültig, schon benutzt oder abgelaufen. Bitte frag nach einem neuen Link." }, 410);

export default async (req: Request, context: Context) => {
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const aktion = context.params.aktion;
  const db = dbx();

  if (aktion === "info" && req.method === "GET") {
    const e = await einladungLesen(req.headers.get("x-einladung") || "");
    if (!e || e.used_at || new Date(e.expires_at).getTime() < Date.now() || (e.tenant_id && e.tstatus === "gesperrt")) return ungueltig();
    return json({ art: e.tenant_id ? "team" : "firma", firma: e.tenant_id ? e.tname : e.firma || "", email: e.email || "", emailFest: !!e.email, rolle: e.rolle, gueltig_bis: e.expires_at });
  }

  if (aktion === "annehmen" && req.method === "POST") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const token = String(b.token || "");
    if (!TOKEN_RE.test(token)) return ungueltig();
    const e = await einladungLesen(token);
    if (!e || e.used_at || new Date(e.expires_at).getTime() < Date.now()) return ungueltig();
    const email = e.email || normEmail(b.email);
    const name = String(b.name || "").trim().slice(0, 80);
    const firma = String(b.firma || e.firma || "").trim().slice(0, 120);
    const pw = String(b.passwort || "");
    if (!validEmail(email)) return json({ error: "Bitte eine gültige E-Mail-Adresse angeben." }, 400);
    if (pw.length < 10) return json({ error: "Das Passwort braucht mindestens 10 Zeichen." }, 400);
    if (!e.tenant_id && !firma) return json({ error: "Bitte den Firmennamen angeben." }, 400);
    if (!e.tenant_id && !b.agb) return json({ error: "Bitte AGB, Datenschutzhinweise und Auftragsverarbeitung bestätigen." }, 400);
    if ((await db.sql`SELECT 1 FROM users WHERE email = ${email}`).length) return json({ error: "Diese E-Mail-Adresse hat schon einen Zugang. Bitte melde dich an." }, 409);

    // Einladung verbrauchen (nur einmal möglich, auch bei zwei gleichzeitigen Klicks)
    const uid = newId();
    const claim = await db.sql`UPDATE einladungen SET used_at = NOW(), used_by = ${uid} WHERE token_hash = ${hashEinladung(token)} AND used_at IS NULL AND expires_at > NOW() RETURNING *`;
    if (!claim.length) return ungueltig();
    let tid = e.tenant_id as string | null;
    try {
      if (!tid) {
        tid = "k" + newId(6);
        await db.sql`INSERT INTO tenants (id, name, bezahlt_bis, notiz) VALUES (${tid}, ${firma}, ${e.bezahlt_bis}, ${[e.notiz, "über Einladungslink"].filter(Boolean).join(" · ").slice(0, 500)})`;
      }
      await db.sql`INSERT INTO users (id, tenant_id, email, name, pw_hash, role) VALUES (${uid}, ${tid}, ${email}, ${name || null}, ${hashPassword(pw)}, ${e.rolle === "inhaber" ? "inhaber" : "mitglied"})`;
    } catch (err: any) {
      console.error("Einladung annehmen", err?.message);
      await db.sql`UPDATE einladungen SET used_at = NULL, used_by = NULL WHERE token_hash = ${hashEinladung(token)} AND used_by = ${uid}`;
      if (!e.tenant_id && tid) await db.sql`DELETE FROM tenants WHERE id = ${tid} AND NOT EXISTS (SELECT 1 FROM users WHERE tenant_id = ${tid})`.catch(() => {});
      return json({ error: "Der Zugang konnte nicht angelegt werden. Bitte noch einmal versuchen." }, 500);
    }
    await setSessionCookie(context, uid);
    const who = await whoById(uid);
    return json({ ok: true, email, firma: who?.tenantName, ...(b.client === "app" ? { token: makeSession(uid, await sessionVer(uid)) } : {}) });
  }
  return json({ error: "Unbekannte Aktion." }, 404);
};

export const config: Config = {
  path: "/api/einladung/:aktion",
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
