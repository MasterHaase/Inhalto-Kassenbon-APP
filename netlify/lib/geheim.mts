// Verschlüsseln kleiner Geheimnisse (Startpasswort, Zwei-Faktor-Schlüssel) mit einem aus SESSION_SECRET abgeleiteten Schlüssel
import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";

const key = () => createHash("sha256").update("kauf:" + (Netlify.env.get("SESSION_SECRET") || "")).digest();
export function seal(text: string): string {
  const iv = randomBytes(12); const c = createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b => b.toString("base64url")).join(".");
}
export function unseal(s: string): string | null {
  try {
    const [iv, tag, enc] = s.split(".").map(x => Buffer.from(x, "base64url"));
    const d = createDecipheriv("aes-256-gcm", key(), iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
  } catch { return null; }
}

