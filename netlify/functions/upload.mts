// Eingang für den iPhone-Kurzbefehl: Bild oder PDF hochladen, die App liest es beim nächsten Öffnen aus.
// POST /api/upload   Kopf: Authorization: Bearer kb_…   Body: die Datei (JPEG, PNG, HEIC oder PDF)
import type { Config, Context } from "@netlify/functions";
import { ablegen, holen } from "../lib/speicher.mts";
import { createHash } from "node:crypto";
import { dbx } from "../lib/db.mts";
import { randomBytes } from "node:crypto";
import { userFromToken, readSession, json, unauthorized, gesperrt } from "../lib/auth.mts";

const TYPES: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/heic": "heic", "image/webp": "webp", "application/pdf": "pdf" };
const MAX = 5_800_000;

function sniff(b: Uint8Array): string | null {
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return "application/pdf";
  if (String.fromCharCode(...b.slice(4, 12)).match(/ftyp(heic|heix|mif1|msf1)/)) return "image/heic";
  if (String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

// Bildmaße aus dem Dateikopf (nur fürs Protokoll)
function masse(b: Uint8Array, type: string): { w?: number; h?: number } {
  try {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (type === "image/png") return { w: v.getUint32(16), h: v.getUint32(20) };
    if (type === "image/jpeg") {
      let i = 2;
      while (i < b.length - 9) {
        if (b[i] !== 0xff) { i++; continue; }
        const m = b[i + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: v.getUint16(i + 5), w: v.getUint16(i + 7) };
        i += 2 + v.getUint16(i + 2);
      }
    }
  } catch {}
  return {};
}

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") return json({ error: "Bitte per POST senden." }, 405);
  const who = (await userFromToken(req)) || (await readSession(context, req));
  if (!who) return unauthorized();
  if (who.gesperrt) return gesperrt();
  const user = who.uid;
  const buf = new Uint8Array(await req.arrayBuffer());
  if (!buf.byteLength) return json({ error: "Keine Datei empfangen." }, 400);
  if (buf.byteLength > MAX) return json({ error: "Datei zu groß (max. 5 MB). Bitte im Kurzbefehl die Bildgröße verkleinern." }, 413);
  const type = sniff(buf);
  if (!type || !TYPES[type]) return json({ error: "Nur Fotos (JPEG, PNG, HEIC) oder PDF." }, 415);

  console.log("upload", type, buf.byteLength, JSON.stringify(masse(buf, type)));
  const id = randomBytes(16).toString("hex");
  await ablegen(id, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  // Prüfen, ob die Datei vollständig und unverändert gespeichert wurde
  const sha = (x: Uint8Array) => createHash("sha256").update(x).digest("hex").slice(0, 8);
  const zur = await holen(id);
  const pruef = zur ? (zur.byteLength === buf.byteLength && sha(new Uint8Array(zur)) === sha(buf) ? "gespeichert ok" : `gespeichert ABWEICHEND ${zur.byteLength}`) : "gespeichert FEHLT";
  const ende = type === "image/jpeg" ? (buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9 ? "Ende ok" : "Ende FEHLT") : "";
  console.log("upload-pruef", pruef, ende, sha(buf));
  const db = dbx();
  await db.sql`INSERT INTO files (id, type, size, parts, complete, created_by, tenant_id) VALUES (${id}, ${type}, ${buf.byteLength}, 1, TRUE, ${user}, ${who.tenant})`;
  const name = (new URL(req.url).searchParams.get("name") || `Kurzbefehl.${TYPES[type]}`).replace(/[^\w.\- äöüÄÖÜß]/g, "").slice(0, 80);
  const doc = { fileId: id, type, name, von: who.name, erstellt: Date.now(), bytes: buf.byteLength, ...masse(buf, type) };
  const docId = randomBytes(10).toString("hex");
  await db.sql`INSERT INTO docs (tenant_id, col, id, data, updated_by) VALUES (${who.tenant}, 'eingang', ${docId}, ${JSON.stringify(doc)}::jsonb, ${user})`;
  const m = masse(buf, type), fmt = `${TYPES[type].toUpperCase()}${m.w ? `, ${m.w}×${m.h}` : ""}, ${(buf.byteLength / 1048576).toFixed(1)} MB, ${pruef}${ende ? ", " + ende : ""}, ${sha(buf)}`;
  return json({ ok: true, nachricht: `Beleg ist angekommen (${fmt}). Er wird beim Öffnen der App ausgelesen.`, format: fmt });
};

export const config: Config = { path: "/api/upload", rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ["ip", "domain"] } };
