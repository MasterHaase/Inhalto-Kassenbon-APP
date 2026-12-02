// Eingang für den iPhone-Kurzbefehl: Bild oder PDF hochladen, die App liest es beim nächsten Öffnen aus.
// POST /api/upload   Kopf: Authorization: Bearer kb_…   Body: die Datei (JPEG, PNG, HEIC oder PDF)
import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { getDatabase } from "@netlify/database";
import { randomBytes } from "node:crypto";
import { userFromToken, readSession, json, unauthorized, gesperrt } from "../lib/auth.mts";

const TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/heic": "heic", "image/webp": "webp", "application/pdf": "pdf" };
const MAX = 4_200_000;

function sniff(b: Uint8Array): string | null {
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return "application/pdf";
  if (String.fromCharCode(...b.slice(4, 12)).match(/ftyp(heic|heix|mif1|msf1)/)) return "image/heic";
  if (String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") return json({ error: "Bitte per POST senden." }, 405);
  const who = (await userFromToken(req)) || (await readSession(context));
  if (!who) return unauthorized();
  if (who.gesperrt) return gesperrt();
  const user = who.uid;
  const buf = new Uint8Array(await req.arrayBuffer());
  if (!buf.byteLength) return json({ error: "Keine Datei empfangen." }, 400);
  if (buf.byteLength > MAX) return json({ error: "Datei zu groß (max. 4 MB). Bitte im Kurzbefehl die Bildgröße verkleinern." }, 413);
  const type = sniff(buf);
  if (!type || !TYPES[type]) return json({ error: "Nur Fotos (JPEG, PNG, HEIC) oder PDF." }, 415);

  const id = randomBytes(16).toString("hex");
  await getStore({ name: "files", consistency: "strong" }).set(id, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  const db = getDatabase();
  await db.sql`INSERT INTO files (id, type, size, parts, complete, created_by, tenant_id) VALUES (${id}, ${type}, ${buf.byteLength}, 1, TRUE, ${user}, ${who.tenant})`;
  const name = (new URL(req.url).searchParams.get("name") || `Kurzbefehl.${TYPES[type]}`).replace(/[^\w.\- äöüÄÖÜß]/g, "").slice(0, 80);
  const doc = { fileId: id, type, name, von: who.name, erstellt: Date.now() };
  const docId = randomBytes(10).toString("hex");
  await db.sql`INSERT INTO docs (tenant_id, col, id, data, updated_by) VALUES (${who.tenant}, 'eingang', ${docId}, ${JSON.stringify(doc)}::jsonb, ${user})`;
  return json({ ok: true, nachricht: "Beleg ist angekommen. Er wird beim Öffnen der App ausgelesen." });
};

export const config: Config = { path: "/api/upload", rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ["ip", "domain"] } };
