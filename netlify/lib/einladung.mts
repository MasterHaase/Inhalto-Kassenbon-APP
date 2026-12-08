// Einladungslinks: Der Link enthält einen Zufallsschlüssel, gespeichert wird nur dessen SHA-256-Hash.
// Ein Link gilt einmal und läuft nach einigen Tagen ab.
import { randomBytes, createHash } from "node:crypto";
import { dbx } from "./db.mts";

export const hashEinladung = (t: string) => createHash("sha256").update("einladung:" + t).digest("hex");
export const TOKEN_RE = /^[A-Za-z0-9_-]{30,60}$/;

export async function einladungErzeugen(o: { tenant: string | null; firma: string | null; email: string | null; rolle: string; bezahlt_bis: string | null; notiz: string | null; tage: number; von: string }) {
  const token = randomBytes(24).toString("base64url");
  const expires = new Date(Date.now() + Math.min(60, Math.max(1, o.tage)) * 86400e3).toISOString();
  await dbx().sql`INSERT INTO einladungen (token_hash, tenant_id, firma, email, rolle, bezahlt_bis, notiz, created_by, expires_at)
    VALUES (${hashEinladung(token)}, ${o.tenant}, ${o.firma}, ${o.email}, ${o.rolle}, ${o.bezahlt_bis}, ${o.notiz}, ${o.von}, ${expires})`;
  return { token, expires };
}

// Gültige, unbenutzte Einladung lesen (ohne sie zu verbrauchen)
export async function einladungLesen(token: string) {
  if (!TOKEN_RE.test(String(token || ""))) return null;
  const r = (await dbx().sql`SELECT e.*, t.name AS tname, t.status AS tstatus FROM einladungen e LEFT JOIN tenants t ON t.id = e.tenant_id
    WHERE e.token_hash = ${hashEinladung(token)}`)[0];
  return r || null;
}
