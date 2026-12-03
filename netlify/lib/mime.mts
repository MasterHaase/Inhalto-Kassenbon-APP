// PDFs aus signierten Mails (S/MIME, smime.p7m) und MIME-Text herausholen. Nur Lesen, keine Signaturprüfung.

// Inhalt (eContent) einer PKCS#7-SignedData-Struktur: BER/DER, auch mit unbestimmter Länge und gestückelten OCTET STRINGs
const ID_DATA = [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01];
type Knoten = { tag: number; start: number; ende: number; kinder?: Knoten[]; inhalt?: [number, number] };

function lies(b: Uint8Array, pos: number, tiefe = 0): Knoten {
  if (tiefe > 40 || pos + 2 > b.length) throw new Error("BER");
  const tag = b[pos]; let p = pos + 1;
  if ((tag & 0x1f) === 0x1f) { while (b[p] & 0x80) p++; p++; }
  let len = b[p++]; let unbestimmt = false;
  if (len === 0x80) unbestimmt = true;
  else if (len & 0x80) { const n = len & 0x7f; if (n > 4) throw new Error("BER"); len = 0; for (let i = 0; i < n; i++) len = len * 256 + b[p++]; }
  const konstr = !!(tag & 0x20);
  if (!konstr) { if (unbestimmt || p + len > b.length) throw new Error("BER"); return { tag, start: pos, ende: p + len, inhalt: [p, p + len] }; }
  const kinder: Knoten[] = []; let q = p;
  if (unbestimmt) { while (!(b[q] === 0 && b[q + 1] === 0)) { const k = lies(b, q, tiefe + 1); kinder.push(k); q = k.ende; if (q >= b.length) throw new Error("BER"); } return { tag, start: pos, ende: q + 2, kinder }; }
  const e = p + len; if (e > b.length) throw new Error("BER");
  while (q < e) { const k = lies(b, q, tiefe + 1); kinder.push(k); q = k.ende; }
  return { tag, start: pos, ende: e, kinder };
}
function oktette(b: Uint8Array, k: Knoten, out: Uint8Array[]) { if (k.inhalt) out.push(b.subarray(k.inhalt[0], k.inhalt[1])); else for (const c of k.kinder || []) oktette(b, c, out); }
function suche(b: Uint8Array, k: Knoten): Uint8Array | null {
  const ks = k.kinder || [];
  for (let i = 0; i < ks.length; i++) {
    const c = ks[i];
    if (c.tag === 0x06 && c.ende - c.start === ID_DATA.length && ID_DATA.every((v, j) => b[c.start + j] === v) && ks[i + 1]?.tag === 0xa0) {
      const out: Uint8Array[] = []; oktette(b, ks[i + 1], out); if (out.length) return Buffer.concat(out);
    }
    const r = c.kinder ? suche(b, c) : null; if (r) return r;
  }
  return null;
}
export function p7mInhalt(b: Uint8Array): Uint8Array | null { try { return suche(b, lies(b, 0)); } catch { return null; } }

// MIME rekursiv: PDF-Teile (base64) einsammeln, verschachtelte p7m mit auswerten
function kopf(h: string, name: string) { const m = new RegExp(`^${name}:\\s*([^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*)`, "im").exec(h); return m ? m[1].replace(/\r?\n[ \t]+/g, " ") : ""; }
function teile(text: string, tiefe: number, out: { name: string; data: Uint8Array }[]) {
  if (tiefe > 8 || out.length >= 10) return;
  const t = text.search(/\r?\n\r?\n/); if (t < 0) return;
  const h = text.slice(0, t), body = text.slice(t).replace(/^\r?\n\r?\n/, "");
  const ct = kopf(h, "Content-Type"), cte = kopf(h, "Content-Transfer-Encoding").toLowerCase(), cd = kopf(h, "Content-Disposition");
  const bnd = /boundary="?([^";]+)"?/i.exec(ct)?.[1];
  if (/^multipart\//i.test(ct) && bnd) { for (const s of body.split("--" + bnd).slice(1)) { if (s.startsWith("--")) break; teile(s.replace(/^\r?\n/, ""), tiefe + 1, out); } return; }
  const name = (/filename\*?="?([^";\r\n]+)"?/i.exec(cd)?.[1] || /name="?([^";\r\n]+)"?/i.exec(ct)?.[1] || "").trim();
  if (cte !== "base64") return;
  const data = Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
  if (/pkcs7-mime/i.test(ct) || /\.p7m$/i.test(name)) { const inn = p7mInhalt(data); if (inn) teile(Buffer.from(inn).toString("latin1"), tiefe + 1, out); return; }
  if (data.length > 4 && data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46) out.push({ name: name || "Rechnung.pdf", data });
}

// smime.p7m-Anhang oder rohe Mail: enthaltene PDFs
export function pdfsAusSignatur(b: Uint8Array): { name: string; data: Uint8Array }[] {
  const out: { name: string; data: Uint8Array }[] = [];
  const inn = b[0] === 0x30 ? p7mInhalt(b) : b;
  if (inn) teile(Buffer.from(inn).toString("latin1"), 0, out);
  return out;
}
