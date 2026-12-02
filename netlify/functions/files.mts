// Belegbilder und Original-PDFs in Netlify Blobs
// POST   /api/files                 neue Datei anlegen; Body = erster (oder einziger) Teil, Kopf x-type, x-parts
// PUT    /api/files/:id/part/:n     weiterer Teil (für Dateien > 4 MB)
// GET    /api/files/:id             Datei ausliefern
// DELETE /api/files/:id             Datei löschen
// GET    /api/files                 Speicherbelegung
import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { getDatabase } from "@netlify/database";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { readSession, userFromToken, json, unauthorized, sameOrigin, gesperrt, LEGACY_TENANT } from "../lib/auth.mts";

const TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "application/pdf", "application/xml", "text/xml"]);
const MAX_PART = 4_200_000;
const MAX_PARTS = 12; // ca. 50 MB
const store = () => getStore({ name: "files", consistency: "strong" });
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
  const who = (await readSession(context)) || (req.method === "POST" ? await userFromToken(req) : null);
  if (!who && !importing) return unauthorized();
  if (who?.gesperrt) return gesperrt();
  const user = who ? who.uid : "import";
  const tenant = who ? who.tenant : (req.headers.get("x-tenant") || LEGACY_TENANT);
  const db = getDatabase();
  const { id, n } = context.params;

  if (!id && req.method === "GET") {
    const r = await db.sql`SELECT COALESCE(SUM(size),0) AS bytes, COUNT(*) AS files FROM files WHERE complete AND tenant_id = ${tenant}`;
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
      const ex = await db.sql`SELECT complete, tenant_id FROM files WHERE id = ${newId}`;
      if (ex.length && ex[0].tenant_id !== tenant) return json({ error: "Kennung bereits vergeben." }, 409);
      if (ex.length && ex[0].complete && !importing) return json({ id: newId, parts, exists: true });
      await db.sql`DELETE FROM files WHERE id = ${newId}`;
    }
    await store().set(partKey(newId, 0), body);
    await db.sql`INSERT INTO files (id, type, size, parts, complete, created_by, tenant_id) VALUES (${newId}, ${type}, ${body.byteLength}, ${parts}, ${parts === 1}, ${user}, ${tenant})`;
    return json({ id: newId, parts });
  }

  if (!id || !ID_RE.test(id)) return json({ error: "Ungültige Kennung." }, 400);
  const rows = await db.sql`SELECT id, type, size, parts, complete FROM files WHERE id = ${id} AND tenant_id = ${tenant}`;
  const f = rows[0];

  if (n !== undefined && req.method === "PUT") {
    const k = Number(n);
    if (!f || f.complete || !Number.isInteger(k) || k < 1 || k >= f.parts) return json({ error: "Ungültiger Teil." }, 400);
    const body = await req.arrayBuffer();
    if (!body.byteLength || body.byteLength > MAX_PART) return json({ error: "Teil zu groß oder leer." }, 413);
    await store().set(partKey(id, k), body);
    const done = k === f.parts - 1;
    await db.sql`UPDATE files SET size = size + ${body.byteLength}, complete = ${done} WHERE id = ${id}`;
    return json({ id, part: k, complete: done });
  }

  if (!f) return json({ error: "Datei nicht gefunden." }, 404);

  if (req.method === "DELETE") {
    for (let k = 0; k < f.parts; k++) await store().delete(partKey(id, k));
    await db.sql`DELETE FROM files WHERE id = ${id}`;
    return json({ ok: true });
  }

  if (req.method === "GET") {
    if (!f.complete) return json({ error: "Datei unvollständig." }, 409);
    const headers = { "content-type": f.type, "cache-control": "private, max-age=31536000, immutable", "content-length": String(f.size) };
    if (f.parts === 1) {
      const b = await store().get(id, { type: "arrayBuffer" });
      if (!b) return json({ error: "Datei fehlt." }, 404);
      return new Response(b, { headers });
    }
    const s = store();
    const stream = new ReadableStream({
      async start(ctrl) {
        for (let k = 0; k < f.parts; k++) {
          const b = await s.get(partKey(id, k), { type: "arrayBuffer" });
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

export const config: Config = { path: ["/api/files", "/api/files/:id", "/api/files/:id/part/:n"] };
