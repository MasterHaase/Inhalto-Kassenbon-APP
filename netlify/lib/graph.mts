// Microsoft 365 (Graph): Anmeldung des Kunden und Lesen seines Postfachs. Nur Leserechte.
// Rechte: Mail.Read (eigenes Postfach), Mail.Read.Shared (geteiltes Postfach, z. B. buchhaltung@), offline_access.
// App-Zugang nur über Netlify-Variablen MS_CLIENT_ID und MS_CLIENT_SECRET (nie im Code).
import { createHash, randomBytes } from "node:crypto";

export const SCOPES = "offline_access openid email https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Mail.Read.Shared";
const G = "https://graph.microsoft.com/v1.0";
const seg = () => (Netlify.env.get("MS_TENANT") || "organizations").replace(/[^\w.-]/g, "");
export const graphReady = () => !!(Netlify.env.get("MS_CLIENT_ID") && Netlify.env.get("MS_CLIENT_SECRET"));

export class GraphFehler extends Error { constructor(msg: string, public status = 0, public anmeldung = false) { super(msg); } }

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}
export function anmeldeUrl(redirect: string, state: string, challenge: string, hint?: string) {
  const p = new URLSearchParams({ client_id: Netlify.env.get("MS_CLIENT_ID") || "", response_type: "code", redirect_uri: redirect, response_mode: "query",
    scope: SCOPES, state, code_challenge: challenge, code_challenge_method: "S256", prompt: "select_account" });
  if (hint) p.set("login_hint", hint);
  return `https://login.microsoftonline.com/${seg()}/oauth2/v2.0/authorize?${p}`;
}

async function token(form: Record<string, string>) {
  const body = new URLSearchParams({ client_id: Netlify.env.get("MS_CLIENT_ID") || "", client_secret: Netlify.env.get("MS_CLIENT_SECRET") || "", scope: SCOPES, ...form });
  const r = await fetch(`https://login.microsoftonline.com/${seg()}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(20_000) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    // Nur den Fehlercode protokollieren, keine Schlüssel
    console.error("graph token", r.status, j.error || "", (j.error_codes || []).join(","));
    const abgelaufen = j.error === "invalid_grant" || j.error === "interaction_required";
    throw new GraphFehler(abgelaufen ? "Die Verbindung zum Postfach ist abgelaufen. Bitte in der App neu verbinden." : "Anmeldung bei Microsoft fehlgeschlagen.", r.status, abgelaufen);
  }
  return { access: String(j.access_token), refresh: j.refresh_token ? String(j.refresh_token) : null };
}
export const codeTauschen = (code: string, redirect: string, verifier: string) => token({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier });
export const erneuern = (refresh: string) => token({ grant_type: "refresh_token", refresh_token: refresh });

// GET mit Wiederholung bei 429/503 (Retry-After), Zeitlimit je Anfrage
export async function gget(access: string, pfad: string, roh = false): Promise<any> {
  const url = pfad.startsWith("https://") ? pfad : G + pfad;
  if (!url.startsWith(G + "/")) throw new GraphFehler("Ungültige Adresse.");
  for (let i = 0; ; i++) {
    const r = await fetch(url, { headers: { authorization: `Bearer ${access}`, prefer: 'IdType="ImmutableId"', accept: roh ? "*/*" : "application/json" }, signal: AbortSignal.timeout(45_000) });
    if ((r.status === 429 || r.status === 503 || r.status === 504) && i < 3) {
      const w = Math.min(20, Number(r.headers.get("retry-after")) || 2 * (i + 1));
      await new Promise(res => setTimeout(res, w * 1000)); continue;
    }
    if (!r.ok) {
      const j: any = await r.json().catch(() => ({}));
      console.error("graph", r.status, j?.error?.code || "");
      if (r.status === 401) throw new GraphFehler("Die Verbindung zum Postfach ist abgelaufen. Bitte neu verbinden.", 401, true);
      if (r.status === 403 || r.status === 404) throw new GraphFehler("Kein Zugriff auf das Postfach oder den Ordner. Bitte Postfach-Adresse und Freigabe prüfen.", r.status);
      throw new GraphFehler(`Microsoft 365 antwortet mit Fehler ${r.status}.`, r.status);
    }
    return roh ? new Uint8Array(await r.arrayBuffer()) : r.json();
  }
}

export const basis = (mailbox: string | null, konto: string | null) =>
  !mailbox || (konto && mailbox.toLowerCase() === konto.toLowerCase()) ? "/me" : `/users/${encodeURIComponent(mailbox)}`;

// Ordner nach Namen finden: „Posteingang“/„Inbox“ = Posteingang, sonst Unterordner des Posteingangs oder oberste Ebene
export async function ordnerFinden(access: string, b: string, name: string): Promise<{ id: string; name: string } | null> {
  const n = name.trim(); if (!n) return null;
  if (/^(posteingang|inbox)$/i.test(n)) { const f = await gget(access, `${b}/mailFolders/inbox?$select=id,displayName`); return { id: f.id, name: f.displayName || n }; }
  const q = encodeURIComponent(`displayName eq '${n.replace(/'/g, "''")}'`);
  for (const p of [`${b}/mailFolders/inbox/childFolders?$filter=${q}&$select=id,displayName`, `${b}/mailFolders?$filter=${q}&$select=id,displayName`]) {
    const j = await gget(access, p); if (j.value?.length) return { id: j.value[0].id, name: j.value[0].displayName };
  }
  return null;
}

export async function* mails(access: string, b: string, ordnerId: string, abIso: string) {
  let url = `${b}/mailFolders/${encodeURIComponent(ordnerId)}/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${abIso} and hasAttachments eq true`)}&$orderby=receivedDateTime asc&$select=id,internetMessageId,subject,from,receivedDateTime&$top=25`;
  while (url) { const j = await gget(access, url); for (const m of j.value || []) yield m; url = j["@odata.nextLink"] || ""; }
}
export async function anhaenge(access: string, b: string, msgId: string) {
  const j = await gget(access, `${b}/messages/${encodeURIComponent(msgId)}/attachments?$select=id,name,contentType,size,isInline`);
  return (j.value || []).filter((a: any) => String(a["@odata.type"] || "").endsWith("fileAttachment"));
}
export const anhangLaden = (access: string, b: string, msgId: string, aid: string): Promise<Uint8Array> =>
  gget(access, `${b}/messages/${encodeURIComponent(msgId)}/attachments/${encodeURIComponent(aid)}/$value`, true);
