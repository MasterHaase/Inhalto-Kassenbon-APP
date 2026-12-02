// Zwei-Faktor-Anmeldung mit Authenticator-App (TOTP nach RFC 6238: SHA-1, 30 Sekunden, 6 Ziffern)
import { createHmac, randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { dbx } from "./db.mts";
import { seal, unseal } from "./geheim.mts";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(buf: Buffer): string {
  let bits = 0, val = 0, out = "";
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function unbase32(s: string): Buffer {
  const clean = s.replace(/=+$/, "").toUpperCase(); let bits = 0, val = 0; const out: number[] = [];
  for (const c of clean) { const i = B32.indexOf(c); if (i < 0) continue; val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export function totp(secretB32: string, step: number): string {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", unbase32(secretB32)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, "0");
}
const eq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const hashCode = (c: string) => createHash("sha256").update(c.replace(/[^a-z0-9]/gi, "").toLowerCase()).digest("hex");

export async function mfaStatus(uid: string): Promise<{ aktiv: boolean; codesUebrig: number }> {
  const r = (await dbx().sql`SELECT aktiv, recovery FROM mfa WHERE uid = ${uid}`)[0];
  return { aktiv: !!r?.aktiv, codesUebrig: r?.aktiv ? (r.recovery || []).length : 0 };
}

// Neues Geheimnis anlegen (noch nicht aktiv, erst nach Bestätigung mit einem Code)
export async function mfaStart(uid: string, label: string): Promise<{ secret: string; uri: string }> {
  const secret = base32(randomBytes(20));
  await dbx().sql`INSERT INTO mfa (uid, secret_enc, aktiv) VALUES (${uid}, ${seal(secret)}, FALSE)
    ON CONFLICT (uid) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, aktiv = FALSE, recovery = '[]'::jsonb, last_step = 0 WHERE mfa.aktiv = FALSE`;
  const row = (await dbx().sql`SELECT aktiv FROM mfa WHERE uid = ${uid}`)[0];
  if (row?.aktiv) throw new Error("Die Zwei-Faktor-Anmeldung ist schon aktiv.");
  const uri = `otpauth://totp/${encodeURIComponent("Inhalto Kassenbon:" + label)}?secret=${secret}&issuer=${encodeURIComponent("Inhalto Kassenbon")}&algorithm=SHA1&digits=6&period=30`;
  return { secret, uri };
}

// Code prüfen (Authenticator ±30 s oder einmaliger Wiederherstellungscode). Gibt true zurück, wenn gültig.
export async function mfaCheck(uid: string, code: string, auchInaktiv = false): Promise<boolean> {
  const db = dbx();
  const r = (await db.sql`SELECT secret_enc, aktiv, recovery, last_step FROM mfa WHERE uid = ${uid}`)[0];
  if (!r || (!r.aktiv && !auchInaktiv)) return false;
  const c = String(code || "").replace(/\s/g, "");
  if (/^\d{6}$/.test(c)) {
    const secret = unseal(r.secret_enc); if (!secret) return false;
    const now = Math.floor(Date.now() / 30000);
    for (const s of [now - 1, now, now + 1]) {
      if (s <= Number(r.last_step)) continue; // derselbe Code darf nicht zweimal benutzt werden
      if (eq(totp(secret, s), c)) { await db.sql`UPDATE mfa SET last_step = ${s} WHERE uid = ${uid}`; return true; }
    }
    return false;
  }
  if (r.aktiv && /^[a-z0-9-]{10,14}$/i.test(c)) {
    const h = hashCode(c); const list: string[] = r.recovery || [];
    if (list.includes(h)) { await db.sql`UPDATE mfa SET recovery = ${JSON.stringify(list.filter(x => x !== h))}::jsonb WHERE uid = ${uid}`; return true; }
  }
  return false;
}

// Nach erfolgreicher Bestätigung einschalten, 10 Wiederherstellungscodes erzeugen (nur einmal sichtbar)
export async function mfaActivate(uid: string): Promise<string[]> {
  const a = "abcdefghjkmnpqrstuvwxyz23456789";
  const codes = Array.from({ length: 10 }, () => { const b = randomBytes(10); let s = ""; for (let i = 0; i < 10; i++) s += a[b[i] % a.length]; return s.slice(0, 5) + "-" + s.slice(5); });
  await dbx().sql`UPDATE mfa SET aktiv = TRUE, recovery = ${JSON.stringify(codes.map(hashCode))}::jsonb WHERE uid = ${uid}`;
  return codes;
}
export async function mfaOff(uid: string) { await dbx().sql`DELETE FROM mfa WHERE uid = ${uid}`; }
