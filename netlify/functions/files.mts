// Belegbilder und Original-PDFs in Netlify Blobs
// POST   /api/files                 neue Datei anlegen; Body = erster (oder einziger) Teil, Kopf x-type, x-parts
// PUT    /api/files/:id/part/:n     weiterer Teil (für Dateien > 4 MB)
// GET    /api/files/:id             Datei ausliefern
// DELETE /api/files/:id             Datei löschen
// GET    /api/files                 Speicherbelegung
import type { Config, Context } from "@netlify/functions";
import { holen, ablegen, eu, alt } from "../lib/speicher.mts";
import ALTBILDER from "../lib/altbilder.json" with { type: "json" };
import { dbx } from "../lib/db.mts";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { readSession, userFromToken, json, unauthorized, sameOrigin, gesperrt, LEGACY_TENANT } from "../lib/auth.mts";

const TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "application/pdf", "application/xml", "text/xml", "application/zip"]);
const MAX_PART = 4_200_000;
const MAX_PARTS = 12; // ca. 50 MB
const partKey = (id: string, n: number) => (n === 0 ? id : `${id}/p${n}`);
const ID_RE = /^[a-f0-9]{32}$/;

// Datenübernahme: mit IMPORT_TOKEN darf die bisherige Kennung (x-id) behalten werden
function importAllowed(req: Request): boolean {
  const want = Netlify.env.get("IMPORT_TOKEN") || "";
  const got = req.headers.get("x-import-token") || "";
  if (want.length < 32 || !got) return false;
  const a = createHash("sha256").update(want).digest(), b = createHash("sha256").update(got).digest();
  return timingSafeEqual(a, b);
}

export default async (req: Request, context: Context) => {
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const importing = importAllowed(req);
  const who = (await readSession(context, req)) || (req.method === "POST" ? await userFromToken(req) : null);
  if (!who && !importing) return unauthorized();
  if (who?.gesperrt) return gesperrt();
  const user = who ? who.uid : "import";
  const tenant = who ? who.tenant : (req.headers.get("x-tenant") || LEGACY_TENANT);
  const db = dbx();
  const { id, n } = context.params;

  // Prüfung: fehlen Bilddateien zu Belegen? (GET /api/files?pruefen=1, nur lesend)
  if (!id && req.method === "GET" && new URL(req.url).searchParams.get("pruefen")) {
    const belege = await db.sql`SELECT id, data FROM docs WHERE tenant_id = ${tenant} AND col = 'belege' AND NOT deleted`;
    const refs = new Map<string, string>();
    for (const b of belege) for (const k of [...(b.data?.bildIds || []), b.data?.originalId]) if (k) refs.set(String(k), b.id);
    const ids = [...refs.keys()], hex = ids.filter(x => ID_RE.test(x)), dbIds = ids.filter(x => x.startsWith("db:"));
    const rows = hex.length ? await db.sql`SELECT id, tenant_id, complete, deleted_at, parts, in_eu FROM files WHERE id = ANY(${hex})` : [];
    const by = new Map(rows.map((r: any) => [r.id, r]));
    const ohneZeile = hex.filter(x => !by.has(x)), fremd = rows.filter((r: any) => r.tenant_id !== tenant), geloescht = rows.filter((r: any) => r.deleted_at), unvollst = rows.filter((r: any) => !r.complete);
    const stich = rows.filter((r: any) => r.tenant_id === tenant && !r.deleted_at && r.complete).slice(0, 15);
    let euOk = 0, altOk = 0, keiner = 0;
    for (const r of stich) { if (await eu().getMetadata(r.id)) euOk++; else if (await alt().getMetadata(r.id)) altOk++; else keiner++; }
    const bilder = dbIds.length ? await db.sql`SELECT COUNT(*) AS n FROM docs WHERE tenant_id = ${tenant} AND col = 'bilder' AND id = ANY(${dbIds.map(x => x.slice(3))}) AND NOT deleted` : [{ n: 0 }];
    const alleFiles = await db.sql`SELECT tenant_id, COUNT(*) AS n FROM files WHERE deleted_at IS NULL GROUP BY tenant_id`;
    return json({ tenant, belege: belege.length, verweise: ids.length, dateiVerweise: hex.length, ohneZeile: ohneZeile.length, beispielOhneZeile: ohneZeile.slice(0, 3),
      fremderMandant: fremd.length, geloescht: geloescht.length, unvollstaendig: unvollst.length, sonstigeKennung: ids.length - hex.length - dbIds.length,
      dbBilder: dbIds.length, dbBilderVorhanden: Number(bilder[0].n), stichprobe: { geprueft: stich.length, euOk, altOk, keiner }, dateienJeMandant: alleFiles });
  }

  // Alte Bilder zuordnen: fehlt zu einem Beleg die Datei mit der alten Kennung, wird unter den schon hochgeladenen
  // Dateien des Mandanten die inhaltsgleiche gesucht (Größe + SHA-256 aus der Liste der alten App) und unter der
  // alten Kennung kopiert. Nichts wird gelöscht. Mehrfach aufrufen, bis offen = 0 (Zeitbudget je Aufruf).
  if (!id && req.method === "POST" && new URL(req.url).searchParams.get("zuordnen")) {
    if (!who) return unauthorized();
    const t0 = Date.now();
    const belege = await db.sql`SELECT data FROM docs WHERE tenant_id = ${tenant} AND col = 'belege' AND NOT deleted`;
    const refs = new Set<string>();
    for (const b of belege) for (const k of [...(b.data?.bildIds || []), ...(b.data?.zusatzFotos || []), b.data?.originalId, b.data?.thumbId]) if (k && ID_RE.test(String(k))) refs.add(String(k));
    const da = new Set((refs.size ? await db.sql`SELECT id FROM files WHERE id = ANY(${[...refs]})` : []).map((r: any) => r.id));
    const fehlend = [...refs].filter(x => !da.has(x));
    const ziel = fehlend.filter(x => (ALTBILDER as any)[x]);
    const kandidaten = await db.sql`SELECT id, type, size, parts FROM files WHERE tenant_id = ${tenant} AND complete AND deleted_at IS NULL`;
    const nachGroesse = new Map<number, any[]>();
    for (const r of kandidaten) { const s = Number(r.size); if (!nachGroesse.has(s)) nachGroesse.set(s, []); nachGroesse.get(s)!.push(r); }
    let zugeordnet = 0, ohneTreffer = 0, abweichend = 0; const beispiele: string[] = [];
    for (const alt0 of ziel) {
      if (Date.now() - t0 > 18000) break;
      const [groesse, sha] = (ALTBILDER as any)[alt0];
      let ok = false;
      for (const c of nachGroesse.get(groesse) || []) {
        const teile: ArrayBuffer[] = []; let ganz = true;
        for (let k = 0; k < c.parts; k++) { const b = await holen(partKey(c.id, k)); if (!b) { ganz = false; break; } teile.push(b); }
        if (!ganz) continue;
        const h = createHash("sha256"); for (const t of teile) h.update(new Uint8Array(t));
        if (h.digest("hex") !== sha) { abweichend++; continue; }
        for (let k = 0; k < teile.length; k++) await ablegen(partKey(alt0, k), teile[k]);
        await db.sql`INSERT INTO files (id, type, size, parts, complete, created_by, tenant_id, in_eu) VALUES (${alt0}, ${c.type}, ${c.size}, ${c.parts}, TRUE, ${user}, ${tenant}, TRUE) ON CONFLICT (id) DO NOTHING`;
        zugeordnet++; ok = true; break;
      }
      if (!ok) { ohneTreffer++; if (beispiele.length < 3) beispiele.push(alt0); }
    }
    const offen = ziel.length - zugeordnet - ohneTreffer;
    return json({ fehlend: fehlend.length, nichtInListe: fehlend.length - ziel.length, zugeordnet, ohneTreffer, abweichend, beispielOhneTreffer: beispiele, offen });
  }

  if (!id && req.method === "GET") {
    const r = await db.sql`SELECT COALESCE(SUM(size),0) AS bytes, COUNT(*) AS files FROM files WHERE complete AND deleted_at IS NULL AND tenant_id = ${tenant}`;
    return json({ usage: { bytes: Number(r[0].bytes), files: Number(r[0].files) } });
  }

  if (!id && req.method === "POST") {
    const type = (req.headers.get("x-type") || req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!TYPES.has(type)) return json({ error: "Dateityp nicht erlaubt." }, 415);
    const parts = Math.min(MAX_PARTS, Math.max(1, Number(req.headers.get("x-parts")) || 1));
    const body = await req.arrayBuffer();
    if (!body.byteLength || body.byteLength > MAX_PART) return json({ error: "Teil zu groß oder leer." }, 413);
    // Datenübernahme: mit IMPORT_TOKEN oder angemeldet darf die bisherige Kennung (x-id) behalten werden.
    // Angemeldet wird eine schon vorhandene, vollständige Datei nicht überschrieben.
    const wantId = req.headers.get("x-id") || "";
    const keep = ID_RE.test(wantId) && (importing || !!who);
    const newId = keep ? wantId : randomBytes(16).toString("hex");
    if (keep) {
      const ex = await db.sql`SELECT complete, tenant_id, deleted_at FROM files WHERE id = ${newId}`;
      if (ex.length && ex[0].tenant_id !== tenant) return json({ error: "Kennung bereits vergeben." }, 409);
      if (ex.length && ex[0].complete && !ex[0].deleted_at && !importing) return json({ id: newId, parts, exists: true });
      await db.sql`DELETE FROM files WHERE id = ${newId}`;
    }
    await ablegen(partKey(newId, 0), body);
    await db.sql`INSERT INTO files (id, type, size, parts, complete, created_by, tenant_id) VALUES (${newId}, ${type}, ${body.byteLength}, ${parts}, ${parts === 1}, ${user}, ${tenant})`;
    return json({ id: newId, parts });
  }

  if (!id || !ID_RE.test(id)) return json({ error: "Ungültige Kennung." }, 400);
  const rows = await db.sql`SELECT id, type, size, parts, complete FROM files WHERE id = ${id} AND tenant_id = ${tenant} AND deleted_at IS NULL`;
  const f = rows[0];

  if (n !== undefined && req.method === "PUT") {
    const k = Number(n);
    if (!f || f.complete || !Number.isInteger(k) || k < 1 || k >= f.parts) return json({ error: "Ungültiger Teil." }, 400);
    const body = await req.arrayBuffer();
    if (!body.byteLength || body.byteLength > MAX_PART) return json({ error: "Teil zu groß oder leer." }, 413);
    await ablegen(partKey(id, k), body);
    const done = k === f.parts - 1;
    await db.sql`UPDATE files SET size = size + ${body.byteLength}, complete = ${done} WHERE id = ${id}`;
    return json({ id, part: k, complete: done });
  }

  if (!f) return json({ error: "Datei nicht gefunden." }, 404);

  if (req.method === "DELETE") {
    // Papierkorb: Datei bleibt 30 Tage erhalten und wird dann von der täglichen Sicherung endgültig gelöscht
    await db.sql`UPDATE files SET deleted_at = NOW() WHERE id = ${id}`;
    return json({ ok: true });
  }

  if (req.method === "GET") {
    if (!f.complete) return json({ error: "Datei unvollständig." }, 409);
    const headers = { "content-type": f.type, "cache-control": "private, max-age=31536000, immutable", "content-length": String(f.size) };
    if (f.parts === 1) {
      const b = await holen(id);
      if (!b) return json({ error: "Datei fehlt." }, 404);
      return new Response(b, { headers });
    }
    const stream = new ReadableStream({
      async start(ctrl) {
        for (let k = 0; k < f.parts; k++) {
          const b = await holen(partKey(id, k));
          if (!b) { ctrl.error(new Error("Teil fehlt")); return; }
          ctrl.enqueue(new Uint8Array(b));
        }
        ctrl.close();
      },
    });
    return new Response(stream, { headers });
  }
  return json({ error: "Methode nicht erlaubt." }, 405);
};

export const config: Config = { path: ["/api/files", "/api/files/:id", "/api/files/:id/part/:n", "/_blob/:id"] };
