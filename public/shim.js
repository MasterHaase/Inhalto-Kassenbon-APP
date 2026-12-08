/* Verbindet die App mit dem eigenen Server (statt der Claude-Laufzeitumgebung).
   Stellt window.claude.use("db" | "assets" | "sample" | "downloads") bereit
   und zeigt bei Bedarf die Anmeldung. */
(function () {
  "use strict";
  const POLL_MS = 8000;
  const PART = 3_800_000;   // Teilgröße beim Hochladen großer Dateien
  const AI_MAX = 3_600_000; // Gesamtgröße der Bilder für das Auslesen

  class ApiError extends Error { constructor(msg, status, code) { super(msg); this.status = status; this.code = code; } }
  const codeOf = s => s === 400 ? "invalid_argument" : s === 403 ? "permission_denied" : s === 404 ? "not_found" : s === 413 ? "too_large" : s === 415 ? "unsupported_type" : s === 401 ? "permission_denied" : "unavailable";

  async function api(path, opts = {}) {
    const r = await fetch(path, { credentials: "same-origin", ...opts });
    if (r.status === 401) { showLogin(); throw new ApiError("Bitte anmelden.", 401, "permission_denied"); }
    if (r.status === 402) { showBlocked(); throw new ApiError("Konto gesperrt.", 402, "permission_denied"); }
    const ct = r.headers.get("content-type") || "";
    const body = ct.includes("application/json") ? await r.json().catch(() => ({})) : null;
    if (!r.ok) throw new ApiError((body && body.error) || ("Fehler " + r.status), r.status, codeOf(r.status));
    return body;
  }
  const jsonOpts = (method, data) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  const newId = () => { const a = "abcdefghijklmnopqrstuvwxyz0123456789"; let s = ""; const r = crypto.getRandomValues(new Uint8Array(20)); for (const x of r) s += a[x % a.length]; return s; };

  /* ---------- Datenbank mit Live-Abgleich (Abfrage alle paar Sekunden) ---------- */
  const feeds = new Map();
  function feed(col) {
    if (feeds.has(col)) return feeds.get(col);
    const f = { col, docs: new Map(), last: 0, loaded: false, listeners: new Set(), timer: null, busy: null, failed: null };
    f.sync = () => {
      if (f.busy) return f.busy;
      f.busy = (async () => {
        let changed = false;
        for (;;) {
          const r = await api(`/api/db/${col}?since=${f.last}&limit=300`);
          for (const d of r.docs) { changed = true; if (d.deleted) f.docs.delete(d.id); else f.docs.set(d.id, d); }
          f.last = r.last;
          if (!r.more) break;
        }
        const first = !f.loaded; f.loaded = true; f.failed = null;
        if (changed || first) emit(f);
      })().catch(e => { f.failed = e; if (!f.loaded) for (const l of f.listeners) l.err && l.err(e); })
        .finally(() => { f.busy = null; });
      return f.busy;
    };
    const loop = () => { clearTimeout(f.timer); f.timer = setTimeout(async () => { if (document.visibilityState === "visible") await f.sync(); loop(); }, POLL_MS); };
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") f.sync(); });
    f.start = () => { if (!f.timer) { f.sync(); loop(); } };
    feeds.set(col, f);
    return f;
  }
  function snapDoc(id, d) { return { id, exists: !!d, data: () => (d ? structuredClone(d.data) : undefined) }; }
  function emit(f) {
    const docs = [...f.docs.values()].sort((a, b) => a.seq - b.seq).map(d => snapDoc(d.id, d));
    for (const l of f.listeners) {
      try {
        if (l.docId) l.cb(snapDoc(l.docId, f.docs.get(l.docId)));
        else l.cb({ docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false } });
      } catch (e) { console.error(e); }
    }
  }
  function apply(col, d) { const f = feeds.get(col); if (!f) return; if (d.deleted) f.docs.delete(d.id); else f.docs.set(d.id, d); if (d.seq > f.last && f.loaded) {/* Abfrage holt den Rest */} emit(f); f.sync(); }

  function docRef(col, id) {
    const path = `/api/db/${col}/${encodeURIComponent(id)}`;
    return {
      id,
      async get() { const r = await api(path); return { id, exists: !!r.exists, data: () => (r.exists ? r.data : undefined) }; },
      async set(data) { const r = await api(path, jsonOpts("PUT", data)); apply(col, r); },
      async update(data) { const r = await api(path, jsonOpts("PATCH", data)); apply(col, r); },
      async delete() { await api(path, { method: "DELETE" }); apply(col, { id, deleted: true, seq: 0 }); },
      onSnapshot(cb, err) { const f = feed(col); const l = { cb, err, docId: id }; f.listeners.add(l); if (f.loaded) cb(snapDoc(id, f.docs.get(id))); f.start(); return () => f.listeners.delete(l); },
    };
  }
  const dbApi = {
    collection(col) {
      return {
        doc: (id) => docRef(col, id || newId()),
        onSnapshot(cb, err) { const f = feed(col); const l = { cb, err }; f.listeners.add(l); if (f.loaded) emit(f); f.start(); return () => f.listeners.delete(l); },
      };
    },
  };

  /* ---------- Dateien ---------- */
  const assetsApi = {
    async upload(blob, opts = {}) {
      const type = (opts.type || blob.type || "application/octet-stream").split(";")[0];
      const parts = Math.max(1, Math.ceil(blob.size / PART));
      const first = await api("/api/files", { method: "POST", headers: { "x-type": type, "x-parts": String(parts), "content-type": "application/octet-stream" }, body: blob.slice(0, PART) });
      for (let k = 1; k < parts; k++) await api(`/api/files/${first.id}/part/${k}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: blob.slice(k * PART, (k + 1) * PART) });
      return { id: first.id };
    },
    async delete(id) { await api(`/api/files/${id}`, { method: "DELETE" }); },
    async list() { return await api("/api/files"); },
  };

  /* ---------- Bon auslesen ---------- */
  async function shrink(blob, q) {
    const bmp = await createImageBitmap(blob);
    const c = document.createElement("canvas"); const s = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise(r => c.toBlob(r, "image/jpeg", q));
  }
  const sampleApi = {
    async limits() { return { images: { maxCount: 6 } }; },
    async json(prompt, opts = {}) {
      let imgs = (opts.images || []).slice(0, 6);
      for (const q of [0.7, 0.55, 0.45]) {
        if (imgs.reduce((s, b) => s + b.size, 0) <= AI_MAX) break;
        imgs = await Promise.all(imgs.map(b => shrink(b, q)));
      }
      const fd = new FormData(); fd.append("prompt", prompt);
      imgs.forEach((b, i) => fd.append("image", b, `bild${i + 1}.jpg`));
      return await api("/api/ai", { method: "POST", body: fd });
    },
  };

  /* ---------- Herunterladen ---------- */
  const MIME = { pdf: "application/pdf", zip: "application/zip", csv: "text/csv;charset=windows-1252", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", jpg: "image/jpeg", eml: "message/rfc822" };
  const downloadsApi = {
    async save({ filename, data }) {
      const ext = String(filename).split(".").pop().toLowerCase();
      const blob = data instanceof Blob ? data : new Blob([data], { type: MIME[ext] || "application/octet-stream" });
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = filename;
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    },
  };

  /* ---------- Anmeldung ---------- */
  let loginResolve = null; const ready = new Promise(r => (loginResolve = r));
  function showLogin(msg) {
    let el = document.getElementById("kbLogin");
    if (!el) {
      el = document.createElement("div"); el.id = "kbLogin";
      el.innerHTML = `<form class="kbl-card" autocomplete="on">
        <img src="logo.svg" alt="" width="56" height="56">
        <h1>Inhalto Kassenbon-App</h1>
        <label>E-Mail oder Name<input name="name" autocomplete="username" autocapitalize="none" inputmode="email" required></label>
        <label class="kbl-pw">Passwort<input name="password" type="password" autocomplete="current-password" required></label>
        <label class="kbl-code" hidden>Code aus der Authenticator-App<input name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="123456"></label>
        <p class="kbl-err" hidden></p>
        <button type="submit">Anmelden</button>
        <p class="kbl-buy">Noch keinen Zugang? <a href="kaufen.html">App kaufen</a></p>
        <p class="kbl-legal"><a href="impressum.html">Impressum</a> · <a href="datenschutz.html">Datenschutz</a> · <a href="agb.html">AGB</a> · <a href="avv.html">AVV</a></p></form>`;
      document.body.append(el);
      el.querySelector("form").addEventListener("submit", async ev => {
        ev.preventDefault(); const f = ev.target; const err = el.querySelector(".kbl-err"); err.hidden = true;
        const btn = f.querySelector("button"); btn.disabled = true;
        try {
          const zweiter = !!el.dataset.ticket;
          const r = zweiter
            ? await fetch("/api/session/login2", jsonOpts("POST", { ticket: el.dataset.ticket, code: f.code.value }))
            : await fetch("/api/session/login", jsonOpts("POST", { name: f.name.value, password: f.password.value }));
          const b = await r.json().catch(() => ({}));
          if (!r.ok) { if (zweiter && r.status === 401 && /abgelaufen/.test(b.error || "")) { delete el.dataset.ticket; el.querySelector(".kbl-code").hidden = true; el.querySelector(".kbl-pw").hidden = false; f.name.closest("label").hidden = false; f.code.required = false; } throw new Error(b.error || "Anmeldung fehlgeschlagen."); }
          if (b.mfa && b.ticket) { // Passwort stimmt, jetzt der Code
            el.dataset.ticket = b.ticket; f.name.closest("label").hidden = true; el.querySelector(".kbl-pw").hidden = true;
            const c = el.querySelector(".kbl-code"); c.hidden = false; f.code.required = true; f.code.value = ""; f.code.focus(); btn.textContent = "Bestätigen"; return;
          }
          window.kbUser = b.user; window.kbMe = b; demoHinweis(b); el.remove(); if (b.gesperrt) { showBlocked(); return; } loginResolve(); for (const f2 of feeds.values()) f2.sync();
        } catch (e) { err.textContent = e.message; err.hidden = false; } finally { btn.disabled = false; }
      });
    }
    if (msg) { const e = el.querySelector(".kbl-err"); e.textContent = msg; e.hidden = false; }
  }
  function showBlocked() {
    if (document.getElementById("kbBlocked")) return;
    const el = document.createElement("div"); el.id = "kbLogin"; el.setAttribute("id", "kbBlocked");
    el.style.cssText = "position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:var(--bg,#f4f6f5);padding:16px";
    el.innerHTML = `<div style="max-width:380px;background:#fff;border-radius:14px;padding:24px;text-align:center;box-shadow:0 8px 30px rgba(0,0,0,.08)">
      <h1 style="font-size:1.15rem;margin:0 0 8px">Konto gesperrt</h1>
      <p style="margin:0 0 16px">Dieses Konto ist im Moment gesperrt, z. B. weil das Abo abgelaufen ist. Deine Daten bleiben erhalten. Bitte wende dich an den Anbieter der App.</p>
      <button type="button" onclick="kbLogout()" style="padding:10px 16px;border-radius:10px;border:1px solid #ccc;background:#fff">Abmelden</button></div>`;
    document.body.append(el);
  }
  // Hinweis in Demo-Firmen: Beispieldaten, nichts wird verschickt
  function demoHinweis(me) {
    if (!me || !me.demo || document.getElementById("kbDemo")) return;
    const go = () => { const d = document.createElement("div"); d.id = "kbDemo"; d.textContent = "Demo mit Beispielbelegen · es wird nichts verschickt"; document.body.append(d); };
    document.body ? go() : document.addEventListener("DOMContentLoaded", go);
  }
  window.kbLogout = async () => { await fetch("/api/session/logout", { method: "POST" }); location.reload(); };

  (async () => {
    const r = await fetch("/api/session/me", { credentials: "same-origin" }).catch(() => null);
    if (r && r.ok) { const me = await r.json(); window.kbUser = me.user; window.kbMe = me; demoHinweis(me); if (me.gesperrt) { const go = () => showBlocked(); document.body ? go() : document.addEventListener("DOMContentLoaded", go); return; } loginResolve(); }
    else if (document.body) showLogin(); else document.addEventListener("DOMContentLoaded", () => showLogin());
  })();

  const APIS = { db: dbApi, assets: assetsApi, sample: sampleApi, downloads: downloadsApi };
  window.claude = { use: async (name) => { await ready; if (!APIS[name]) throw new ApiError("nicht verfügbar", 404, "capability_removed"); return APIS[name]; } };
})();
