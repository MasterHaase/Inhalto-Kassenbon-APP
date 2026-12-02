// Kleine Dokument-Datenbank für die App (wie die Datenbank der bisherigen Claude-App)
// GET    /api/db/:col?since=<seq>&limit=<n>   Änderungen seit seq (inkl. gelöschter)
// GET    /api/db/:col/:id                      ein Dokument
// PUT    /api/db/:col/:id                      ersetzen (anlegen)
// PATCH  /api/db/:col/:id                      Felder zusammenführen (null-Wert {"__delete__":true} löscht Feld)
// DELETE /api/db/:col/:id                      löschen
// POST   /api/db/:col/_import                  viele Dokumente auf einmal (Datenübernahme)
import type { Config, Context } from "@netlify/functions";
import { getDatabase } from "@netlify/database";
import { timingSafeEqual, createHash } from "node:crypto";
import { readSession, json, unauthorized, sameOrigin, gesperrt, LEGACY_TENANT } from "../lib/auth.mts";

const COLS = new Set(["belege", "bilder", "karten", "einstellungen", "eingang", "rechnungen"]);
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_DOC = 900_000; // Bytes je Dokument

function importAllowed(req: Request): boolean {
  const want = Netlify.env.get("IMPORT_TOKEN") || "";
  const got = req.headers.get("x-import-token") || "";
  if (want.length < 32 || !got) return false;
  const a = createHash("sha256").update(want).digest(), b = createHash("sha256").update(got).digest();
  return timingSafeEqual(a, b);
}

function splitUpdate(patch: Record<string, unknown>) {
  const set: Record<string, unknown> = {}; const del: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && !Array.isArray(v) && (v as any).__delete__ === true) del.push(k);
    else set[k] = v;
  }
  return { set, del };
}

const out = (r: any) => ({ id: r.id, data: r.deleted ? null : r.data, version: r.version, seq: Number(r.seq), deleted: r.deleted });

export default async (req: Request, context: Context) => {
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const { col, id } = context.params;
  if (!COLS.has(col)) return json({ error: "Unbekannte Sammlung." }, 404);
  const who = await readSession(context);
  // Datenübernahme per IMPORT_TOKEN: Firma aus Kopf x-tenant (Standard: erste Firma)
  const viaToken = !who && id === "_import" && importAllowed(req);
  if (!who && !viaToken) return unauthorized();
  if (who?.gesperrt) return gesperrt();
  const user = who ? who.uid : "import";
  const tenant = who ? who.tenant : (req.headers.get("x-tenant") || LEGACY_TENANT);
  const db = getDatabase();

  if (!id) {
    if (req.method !== "GET") return json({ error: "Methode nicht erlaubt." }, 405);
    const u = new URL(req.url);
    const since = Math.max(0, Number(u.searchParams.get("since")) || 0);
    const limit = Math.min(500, Math.max(1, Number(u.searchParams.get("limit")) || 200));
    const rows = await db.sql`SELECT id, data, version, seq, deleted FROM docs WHERE tenant_id = ${tenant} AND col = ${col} AND seq > ${since} ORDER BY seq ASC LIMIT ${limit + 1}`;
    const more = rows.length > limit;
    const docs = rows.slice(0, limit).map(out);
    return json({ docs, last: docs.length ? docs[docs.length - 1].seq : since, more });
  }

  if (id === "_import") {
    if (req.method !== "POST") return json({ error: "Methode nicht erlaubt." }, 405);
    const body = await req.json().catch(() => null) as { docs?: { id: string; data: Record<string, unknown> }[] } | null;
    const list = Array.isArray(body?.docs) ? body!.docs : [];
    let n = 0;
    for (const d of list) {
      if (!ID_RE.test(String(d.id)) || !d.data || typeof d.data !== "object") continue;
      const s = JSON.stringify(d.data); if (s.length > MAX_DOC) continue;
      await db.sql`INSERT INTO docs (tenant_id, col, id, data, updated_by) VALUES (${tenant}, ${col}, ${d.id}, ${s}::jsonb, ${user})
        ON CONFLICT (tenant_id, col, id) DO UPDATE SET data = EXCLUDED.data, version = docs.version + 1, seq = nextval('doc_seq'), deleted = FALSE, updated_at = NOW(), updated_by = EXCLUDED.updated_by`;
      n++;
    }
    return json({ imported: n });
  }

  if (!ID_RE.test(id)) return json({ error: "Ungültige Kennung." }, 400);

  if (req.method === "GET") {
    const rows = await db.sql`SELECT id, data, version, seq, deleted FROM docs WHERE tenant_id = ${tenant} AND col = ${col} AND id = ${id}`;
    if (!rows.length || rows[0].deleted) return json({ exists: false, id });
    return json({ exists: true, ...out(rows[0]) });
  }

  if (req.method === "PUT") {
    const data = await req.json().catch(() => null);
    if (!data || typeof data !== "object" || Array.isArray(data)) return json({ error: "Ungültige Daten." }, 400);
    const s = JSON.stringify(data); if (s.length > MAX_DOC) return json({ error: "Dokument zu groß." }, 413);
    const rows = await db.sql`INSERT INTO docs (tenant_id, col, id, data, updated_by) VALUES (${tenant}, ${col}, ${id}, ${s}::jsonb, ${user})
      ON CONFLICT (tenant_id, col, id) DO UPDATE SET data = EXCLUDED.data, version = docs.version + 1, seq = nextval('doc_seq'), deleted = FALSE, updated_at = NOW(), updated_by = EXCLUDED.updated_by
      RETURNING id, data, version, seq, deleted`;
    return json(out(rows[0]));
  }

  if (req.method === "PATCH") {
    const patch = await req.json().catch(() => null);
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) return json({ error: "Ungültige Daten." }, 400);
    const { set, del } = splitUpdate(patch);
    const s = JSON.stringify(set);
    const rows = await db.sql`UPDATE docs SET data = (data || ${s}::jsonb) - ${del}::text[], version = version + 1, seq = nextval('doc_seq'), updated_at = NOW(), updated_by = ${user}
      WHERE tenant_id = ${tenant} AND col = ${col} AND id = ${id} AND deleted = FALSE RETURNING id, data, version, seq, deleted`;
    if (!rows.length) return json({ error: "Dokument nicht gefunden." }, 404);
    if (JSON.stringify(rows[0].data).length > MAX_DOC) return json({ error: "Dokument zu groß." }, 413);
    return json(out(rows[0]));
  }

  if (req.method === "DELETE") {
    await db.sql`UPDATE docs SET data = '{}'::jsonb, deleted = TRUE, version = version + 1, seq = nextval('doc_seq'), updated_at = NOW(), updated_by = ${user}
      WHERE tenant_id = ${tenant} AND col = ${col} AND id = ${id}`;
    return json({ ok: true });
  }
  return json({ error: "Methode nicht erlaubt." }, 405);
};

export const config: Config = { path: ["/api/db/:col", "/api/db/:col/:id"] };
