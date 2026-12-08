// E-Mail-Versand und Erinnerungen
// GET  /api/mail/info              Stand: Versand eingerichtet?, eigene Erinnerung, Push-Schlüssel
// POST /api/mail/export            Monatspaket (vorher hochgeladene Datei) per E-Mail senden
// GET  /api/mail/dl/:token         Download-Link aus der E-Mail (signiert, 14 Tage gültig)
// POST /api/mail/erinnerung        Erinnerung speichern
// POST /api/mail/push              Pop-up-Mitteilungen für dieses Gerät an/aus
// POST /api/mail/test              Erinnerung sofort einmal senden
import type { Config, Context } from "@netlify/functions";
import { createHmac, timingSafeEqual } from "node:crypto";
import { dbx } from "../lib/db.mts";
import { holen } from "../lib/speicher.mts";
import { readSession, json, unauthorized, sameOrigin, gesperrt, demoNein } from "../lib/auth.mts";
import { mailReady, sendeMail, adressen, heuteGesendet, protokoll, MAX_ANHANG, MAILS_PRO_TAG } from "../lib/mail.mts";
import { vapid, pushAn } from "../lib/push.mts";
import { zusammenfassung } from "../lib/erinnerung.mts";

const ID_RE = /^[a-f0-9]{32}$/;
const partKey = (id: string, n: number) => (n === 0 ? id : `${id}/p${n}`);
const dlKey = () => createHmac("sha256", Netlify.env.get("SESSION_SECRET") || "").update("download-link").digest();
const signiere = (p: string) => createHmac("sha256", dlKey()).update(p).digest("base64url");
const origin = (req: Request) => new URL(req.url).origin;

async function dateiLesen(id: string, tenant: string) {
  const f = (await dbx().sql`SELECT id, type, size, parts, complete FROM files WHERE id = ${id} AND tenant_id = ${tenant} AND deleted_at IS NULL`)[0];
  if (!f || !f.complete) return null;
  const teile: Uint8Array[] = [];
  for (let k = 0; k < f.parts; k++) { const b = await holen(partKey(id, k)); if (!b) return null; teile.push(new Uint8Array(b)); }
  const out = new Uint8Array(teile.reduce((s, t) => s + t.length, 0)); let o = 0; for (const t of teile) { out.set(t, o); o += t.length; }
  return { type: f.type as string, data: out };
}

export default async (req: Request, context: Context) => {
  const { aktion, token } = context.params;
  const db = dbx();

  /* Download-Link (ohne Anmeldung, nur mit gültiger Signatur) */
  if (aktion === "dl" && req.method === "GET") {
    const [p, sig] = String(token || "").split(".");
    let ok = false; try { ok = !!p && !!sig && timingSafeEqual(Buffer.from(signiere(p)), Buffer.from(sig)); } catch {}
    if (!ok) return new Response("Link ungültig.", { status: 403 });
    let d: any; try { d = JSON.parse(Buffer.from(p, "base64url").toString()); } catch { return new Response("Link ungültig.", { status: 403 }); }
    if (!d.e || d.e < Date.now() / 1000) return new Response("Dieser Link ist abgelaufen. Bitte neu senden lassen.", { status: 410, headers: { "content-type": "text/plain; charset=utf-8" } });
    const f = await dateiLesen(d.f, d.t);
    if (!f) return new Response("Datei nicht mehr vorhanden.", { status: 404 });
    const name = String(d.n || "Export.zip").replace(/[^\w.\-äöüÄÖÜß ]/g, "_");
    return new Response(f.data, { headers: { "content-type": f.type, "content-disposition": `attachment; filename="${name}"`, "cache-control": "private, no-store" } });
  }

  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const who = await readSession(context, req);
  if (!who) return unauthorized();
  if (who.gesperrt) return gesperrt();
  if (who.demo && req.method !== "GET") return demoNein();

  if (aktion === "info" && req.method === "GET") {
    const e = (await db.sql`SELECT aktiv, rhythmus, wochentag, stunde, email, push FROM erinnerung WHERE uid = ${who.uid}`)[0] || null;
    const u = (await db.sql`SELECT email FROM users WHERE id = ${who.uid}`)[0];
    let vapidKey = ""; try { vapidKey = (await vapid()).publicKey; } catch (err) { console.error("vapid", err); }
    const geraete = Number((await db.sql`SELECT COUNT(*) AS n FROM push_abo WHERE uid = ${who.uid}`)[0].n);
    return json({ mail: mailReady(), erinnerung: e, vorschlagEmail: u?.email || "", vapidKey, geraete });
  }

  if (aktion === "export" && req.method === "POST") {
    if (!mailReady()) return json({ error: "Der E-Mail-Versand ist noch nicht eingerichtet." }, 503);
    let b: any = {}; try { b = await req.json(); } catch {}
    const an = adressen(b.an), cc = adressen(b.cc), replyTo = adressen(b.replyTo)[0];
    if (!an.length) return json({ error: "Bitte eine gültige Empfänger-Adresse in den Einstellungen eintragen." }, 400);
    if (!ID_RE.test(String(b.fileId || ""))) return json({ error: "Datei fehlt." }, 400);
    if ((await heuteGesendet(who.tenant)) >= MAILS_PRO_TAG) return json({ error: "Heute wurden schon sehr viele E-Mails gesendet. Bitte morgen noch einmal." }, 429);
    const name = String(b.name || "Export.zip").slice(0, 120);
    const f = await dateiLesen(String(b.fileId), who.tenant);
    if (!f) return json({ error: "Die Exportdatei wurde nicht gefunden." }, 404);
    const betreff = String(b.betreff || "Belege").replace(/[\r\n]/g, " ").slice(0, 150);
    let text = String(b.text || "").slice(0, 5000), anhang: any[] = [], link = "";
    if (f.data.length <= MAX_ANHANG) anhang = [{ name, data: f.data }];
    else {
      const p = Buffer.from(JSON.stringify({ f: b.fileId, t: who.tenant, n: name, e: Math.floor(Date.now() / 1000) + 14 * 86400 })).toString("base64url");
      link = `${origin(req)}/api/mail/dl/${p}.${signiere(p)}`;
      text += `\n\nDie Datei ist zu groß für einen Anhang (${(f.data.length / 1048576).toFixed(1)} MB). Download (14 Tage gültig):\n${link}`;
    }
    try { await sendeMail({ to: an, cc, replyTo, subject: betreff, text, anhang }); }
    catch (e: any) { await protokoll(who.tenant, who.uid, "export", an.join(","), false, e?.message || ""); return json({ error: e?.message || "Senden fehlgeschlagen." }, 502); }
    await protokoll(who.tenant, who.uid, "export", an.concat(cc).join(","), true, link ? "link" : "anhang");
    return json({ ok: true, an, cc, alsLink: !!link });
  }

  if (aktion === "erinnerung" && req.method === "POST") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const rhythmus = b.rhythmus === "woechentlich" ? "woechentlich" : "taeglich";
    const wochentag = Math.min(7, Math.max(1, Number(b.wochentag) || 1)), stunde = Math.min(23, Math.max(0, Number(b.stunde) || 0));
    const email = adressen(b.email)[0] || null;
    await db.sql`INSERT INTO erinnerung (uid, tenant_id, aktiv, rhythmus, wochentag, stunde, email, push, updated_at)
      VALUES (${who.uid}, ${who.tenant}, ${!!b.aktiv}, ${rhythmus}, ${wochentag}, ${stunde}, ${email}, ${!!b.push}, NOW())
      ON CONFLICT (uid) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, aktiv = EXCLUDED.aktiv, rhythmus = EXCLUDED.rhythmus, wochentag = EXCLUDED.wochentag,
        stunde = EXCLUDED.stunde, email = EXCLUDED.email, push = EXCLUDED.push, updated_at = NOW()`;
    return json({ ok: true, email });
  }

  if (aktion === "push" && req.method === "POST") {
    let b: any = {}; try { b = await req.json(); } catch {}
    const s = b.abo || {};
    if (b.aus) { if (s.endpoint) await db.sql`DELETE FROM push_abo WHERE endpoint = ${String(s.endpoint)} AND uid = ${who.uid}`; return json({ ok: true }); }
    if (!/^https:\/\//.test(String(s.endpoint || "")) || !s.keys?.p256dh || !s.keys?.auth) return json({ error: "Ungültige Anmeldung für Mitteilungen." }, 400);
    await db.sql`INSERT INTO push_abo (endpoint, uid, tenant_id, p256dh, auth, geraet) VALUES (${String(s.endpoint).slice(0, 1000)}, ${who.uid}, ${who.tenant}, ${String(s.keys.p256dh).slice(0, 200)}, ${String(s.keys.auth).slice(0, 100)}, ${String(req.headers.get("user-agent") || "").slice(0, 200)})
      ON CONFLICT (endpoint) DO UPDATE SET uid = EXCLUDED.uid, tenant_id = EXCLUDED.tenant_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`;
    return json({ ok: true });
  }

  if (aktion === "test" && req.method === "POST") {
    const e = (await db.sql`SELECT * FROM erinnerung WHERE uid = ${who.uid}`)[0];
    if (!e) return json({ error: "Bitte die Erinnerung zuerst speichern." }, 400);
    const seit = new Date(Date.now() - (e.rhythmus === "woechentlich" ? 7 : 1) * 86400e3);
    const z = await zusammenfassung(who.tenant, seit, origin(req));
    const erg: string[] = [];
    if (e.push) { const n = await pushAn(who.uid, { title: "Kassenbon-App", body: z.kurz, url: "/" }); erg.push(n ? `Mitteilung an ${n} Gerät${n === 1 ? "" : "e"}` : "keine Mitteilung (kein Gerät angemeldet)"); }
    if (e.email) {
      if (!mailReady()) erg.push("E-Mail-Versand noch nicht eingerichtet");
      else if ((await heuteGesendet(who.tenant)) >= MAILS_PRO_TAG) erg.push("Tageslimit für E-Mails erreicht");
      else { try { await sendeMail({ to: [e.email], subject: "Kassenbon-App: " + z.kurz.slice(0, 120), text: z.text, html: z.html }); await protokoll(who.tenant, who.uid, "test", e.email, true); erg.push("E-Mail an " + e.email); }
        catch (err: any) { await protokoll(who.tenant, who.uid, "test", e.email, false, err?.message || ""); erg.push("E-Mail fehlgeschlagen: " + (err?.message || "")); } }
    }
    return json({ ok: true, ergebnis: erg.join(", ") || "Weder E-Mail noch Mitteilung eingestellt.", kurz: z.kurz });
  }

  return json({ error: "Unbekannte Aktion." }, 404);
};

export const config: Config = { path: ["/api/mail/:aktion", "/api/mail/:aktion/:token"] };
