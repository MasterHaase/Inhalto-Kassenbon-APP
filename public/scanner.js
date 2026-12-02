// Live-Scanner: Kamera, Bon-Erkennung, automatisches Auslösen, mehrere Bons hintereinander.
// Erkennt den hellen Bon auf dunklerem Untergrund, wartet bis das Bild ruhig ist, löst aus,
// schneidet den Bon aus und gibt ihn an die normale Verarbeitung (window.kbEnqueue).
(() => {
  "use strict";
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
  const $ = s => document.querySelector(s);

  const css = `
.scn{position:fixed;inset:0;background:#000;z-index:90;display:flex;flex-direction:column;color:#fff}
.scn[hidden]{display:none}
.scn .stage{position:relative;flex:1;min-height:0;overflow:hidden}
.scn video,.scn canvas.ov{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}
.scn .flash{position:absolute;inset:0;background:#fff;opacity:0;pointer-events:none;transition:opacity .25s}
.scn .flash.on{opacity:.85;transition:none}
.scn .top{position:absolute;left:0;right:0;top:0;padding:calc(env(safe-area-inset-top) + 10px) 14px 10px;display:flex;justify-content:space-between;align-items:center;gap:10px;background:linear-gradient(#000a,#0000)}
.scn .msg{font-size:1rem;font-weight:600;text-shadow:0 1px 3px #000}
.scn .cnt{background:#0f6b5a;border-radius:20px;padding:6px 12px;font-weight:700;white-space:nowrap}
.scn .bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 16px calc(env(safe-area-inset-bottom) + 14px);background:#000}
.scn .bar button{background:#222;color:#fff;border:1px solid #444;border-radius:10px;min-height:46px;padding:0 14px;font-weight:600;font-size:.95rem}
.scn .bar button.on{background:#0f6b5a;border-color:#0f6b5a}
.scn .shot{width:72px;height:72px;border-radius:50%!important;background:#fff!important;border:5px solid #888!important;padding:0!important;flex:none}
.scn .thumbs{position:absolute;left:10px;bottom:10px;display:flex;gap:6px}
.scn .thumbs img{width:44px;height:60px;object-fit:cover;border-radius:4px;border:2px solid #fff;box-shadow:0 1px 4px #000}`;
  const st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);

  const el = document.createElement("div"); el.className = "scn"; el.hidden = true;
  el.innerHTML = `<div class="stage"><video playsinline muted autoplay></video><canvas class="ov"></canvas><div class="flash"></div>
    <div class="top"><span class="msg">Kamera wird gestartet …</span><span class="cnt">0 Bons</span></div><div class="thumbs"></div></div>
    <div class="bar"><button type="button" data-a="auto" class="on">Automatisch</button><button type="button" class="shot" data-a="shot" aria-label="Jetzt auslösen"></button><button type="button" data-a="fertig">Fertig</button></div>`;
  document.body.appendChild(el);
  const video = el.querySelector("video"), ov = el.querySelector("canvas.ov"), msg = el.querySelector(".msg"), cnt = el.querySelector(".cnt"),
        flash = el.querySelector(".flash"), thumbs = el.querySelector(".thumbs");

  // Button neben „Foto aufnehmen“
  const btns = $(".add-btns");
  if (btns) {
    const b = document.createElement("button"); b.className = "btn primary"; b.type = "button"; b.id = "btnScan";
    b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="M8 12h8"/></svg>Scanner · mehrere Bons`;
    b.style.gridColumn = "1 / -1"; b.onclick = start; btns.prepend(b);
    // iPhone/iPad: Apples eigener Dokumentenscanner über den Kurzbefehl „Bons scannen“ (deutlich besser als jede Web-Kamera)
    if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
      const a = document.createElement("a"); a.className = "btn primary"; a.id = "btnIosScan";
      a.href = "shortcuts://run-shortcut?name=" + encodeURIComponent("Bons scannen");
      a.innerHTML = b.innerHTML.replace("Scanner · mehrere Bons", "iPhone-Scanner");
      a.style.gridColumn = "1 / -1"; a.title = "Startet den Kurzbefehl „Bons scannen“ mit dem Dokumentenscanner des iPhones";
      b.className = "btn"; b.innerHTML = b.innerHTML.replace("Scanner · mehrere Bons", "Scanner in der App");
      btns.prepend(a);
    }
  }

  let stream = null, timer = null, auto = true, n = 0, busy = false;
  let prev = null, prevGray = null, still = 0, armed = true, lost = 0, lastShotBox = null;
  const W = 160; // Analysebreite
  const work = document.createElement("canvas"), wctx = work.getContext("2d", { willReadFrequently: true });

  // Auslöse-Ton wie bei der Kamera (per Web Audio erzeugt, keine Datei nötig). iOS erlaubt Ton erst nach einem Antippen, daher beim Start freischalten.
  let actx = null;
  function tonAn() { try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === "suspended") actx.resume(); const b = actx.createBuffer(1, 1, 22050), s = actx.createBufferSource(); s.buffer = b; s.connect(actx.destination); s.start(0); } catch (e) {} }
  function klick() {
    try {
      if (!actx) return; const t = actx.currentTime, sr = actx.sampleRate;
      const mk = (at, len, vol) => { const n = Math.floor(sr * len), b = actx.createBuffer(1, n, sr), d = b.getChannelData(0);
        for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 3);
        const src = actx.createBufferSource(), g = actx.createGain(), f = actx.createBiquadFilter(); f.type = "bandpass"; f.frequency.value = 2500; f.Q.value = 0.8;
        g.gain.value = vol; src.buffer = b; src.connect(f); f.connect(g); g.connect(actx.destination); src.start(t + at); };
      mk(0, 0.045, 0.9); mk(0.07, 0.06, 0.7); // „klick-klack“ wie ein Kameraverschluss
    } catch (e) {}
  }

  async function start() {
    tonAn();
    el.hidden = false; n = 0; cnt.textContent = "0 Bons"; thumbs.innerHTML = ""; armed = true; still = 0; prev = null; prevGray = null;
    msg.textContent = "Kamera wird gestartet …";
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 3840 }, height: { ideal: 2160 } } });
    } catch (e) {
      msg.textContent = e && e.name === "NotAllowedError" ? "Kein Kamerazugriff. Bitte in den Browser-Einstellungen erlauben." : "Kamera konnte nicht gestartet werden.";
      return;
    }
    video.srcObject = stream; try { await video.play(); } catch (e) {}
    msg.textContent = "Bon auf dunklen Untergrund legen";
    timer = setInterval(tick, 140);
  }
  function stop() {
    clearInterval(timer); timer = null;
    if (stream) for (const t of stream.getTracks()) t.stop();
    stream = null; video.srcObject = null; el.hidden = true;
  }
  el.querySelector(".bar").onclick = e => {
    const a = e.target.closest("button")?.dataset.a; if (!a) return;
    if (a === "fertig") stop();
    if (a === "shot") shoot(prev && prev.ok ? prev : null);
    if (a === "auto") { auto = !auto; e.target.classList.toggle("on", auto); e.target.textContent = auto ? "Automatisch" : "Von Hand"; }
  };

  // Helle, zusammenhängende Fläche (Bon) im verkleinerten Bild finden
  function detect() {
    const vw = video.videoWidth, vh = video.videoHeight; if (!vw || !vh) return null;
    const H = Math.round(W * vh / vw); work.width = W; work.height = H;
    wctx.drawImage(video, 0, 0, W, H);
    const d = wctx.getImageData(0, 0, W, H).data, g = new Uint8Array(W * H), hist = new Uint32Array(256);
    for (let i = 0; i < W * H; i++) { const v = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8; g[i] = v; hist[v]++; }
    // Otsu-Schwelle
    let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sB = 0, wB = 0, best = 0, thr = 128; const tot = W * H;
    for (let i = 0; i < 256; i++) { wB += hist[i]; if (!wB) continue; const wF = tot - wB; if (!wF) break; sB += i * hist[i];
      const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF); if (v > best) { best = v; thr = i; } }
    // größte helle Fläche (4er-Nachbarschaft)
    const lab = new Int32Array(W * H), stack = new Int32Array(W * H); let bestC = null, id = 0;
    for (let s = 0; s < W * H; s++) {
      if (g[s] <= thr || lab[s]) continue; id++;
      let sp = 0, cntPx = 0, x0 = W, x1 = 0, y0 = H, y1 = 0, edge = 0; stack[sp++] = s; lab[s] = id;
      while (sp) { const p = stack[--sp], x = p % W, y = (p / W) | 0; cntPx++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x === 0 || y === 0 || x === W - 1 || y === H - 1) edge++;
        if (x > 0 && g[p - 1] > thr && !lab[p - 1]) { lab[p - 1] = id; stack[sp++] = p - 1; }
        if (x < W - 1 && g[p + 1] > thr && !lab[p + 1]) { lab[p + 1] = id; stack[sp++] = p + 1; }
        if (y > 0 && g[p - W] > thr && !lab[p - W]) { lab[p - W] = id; stack[sp++] = p - W; }
        if (y < H - 1 && g[p + W] > thr && !lab[p + W]) { lab[p + W] = id; stack[sp++] = p + W; } }
      if (!bestC || cntPx > bestC.n) bestC = { n: cntPx, x0, x1, y0, y1, edge };
    }
    const r = { W, H, g, thr, ok: false, hint: "Bon auf dunklen Untergrund legen" };
    if (!bestC) return r;
    const bw = bestC.x1 - bestC.x0 + 1, bh = bestC.y1 - bestC.y0 + 1, area = bw * bh / tot, fill = bestC.n / (bw * bh);
    Object.assign(r, { x: bestC.x0, y: bestC.y0, w: bw, h: bh });
    if (bestC.edge > (W + H) * 0.6) r.hint = "Untergrund zu hell. Bitte dunklen Untergrund nehmen";
    else if (area < 0.06) r.hint = "Näher heran";
    else if (area > 0.97) r.hint = "Etwas weiter weg";
    else if (fill < 0.45) r.hint = "Bon gerade hinlegen";
    else { r.ok = true; r.hint = "Ruhig halten …"; }
    return r;
  }
  const iou = (a, b) => { if (!a || !b) return 0; const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
    const i = Math.max(0, x1 - x0) * Math.max(0, y1 - y0); return i / (a.w * a.h + b.w * b.h - i); };

  function draw(r) {
    const vw = video.videoWidth, vh = video.videoHeight; const cw = ov.clientWidth, ch = ov.clientHeight;
    ov.width = cw * devicePixelRatio; ov.height = ch * devicePixelRatio; const c = ov.getContext("2d"); c.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0); c.clearRect(0, 0, cw, ch);
    if (!r || r.w == null || !vw) return;
    const s = Math.min(cw / vw, ch / vh), ox = (cw - vw * s) / 2, oy = (ch - vh * s) / 2, k = vw / r.W * s;
    c.lineWidth = 4; c.strokeStyle = !armed ? "#9aa" : r.ok ? (still > 3 ? "#2ecc71" : "#f1c40f") : "#e67e22";
    c.strokeRect(ox + r.x * k, oy + r.y * k, r.w * k, r.h * k);
  }

  function tick() {
    if (busy || !video.videoWidth) return;
    const r = detect(); if (!r) return;
    // Bewegung: mittlere Helligkeitsänderung zum letzten Bild
    let motion = 99;
    if (prevGray && prevGray.length === r.g.length) { let s = 0; for (let i = 0; i < r.g.length; i += 3) s += Math.abs(r.g[i] - prevGray[i]); motion = s / (r.g.length / 3); }
    prevGray = r.g;
    if (!armed) { // nach dem Auslösen: warten, bis ein neuer Bon liegt
      if (!r.ok || iou(r, lastShotBox) < 0.6 || motion > 12) lost++; else lost = Math.max(0, lost - 1);
      if (lost >= 3) { armed = true; still = 0; }
      msg.textContent = "Erfasst. Nächsten Bon hinlegen";
      prev = r; draw(r); return;
    }
    if (r.ok && prev && prev.ok && iou(r, prev) > 0.9 && motion < 4) still++; else still = 0;
    msg.textContent = r.ok ? (auto ? (still > 3 ? "Gleich …" : "Ruhig halten …") : "Bereit, auslösen") : r.hint;
    prev = r; draw(r);
    if (auto && r.ok && still >= 6) shoot(r);
  }

  async function shoot(r) {
    if (busy || !video.videoWidth) return; busy = true;
    try {
      const vw = video.videoWidth, vh = video.videoHeight; let sx = 0, sy = 0, sw = vw, sh = vh;
      if (r && r.ok) { const k = vw / r.W, mx = r.w * 0.04 + 2, my = r.h * 0.03 + 2;
        sx = Math.max(0, Math.floor((r.x - mx) * k)); sy = Math.max(0, Math.floor((r.y - my) * k));
        sw = Math.min(vw - sx, Math.ceil((r.w + 2 * mx) * k)); sh = Math.min(vh - sy, Math.ceil((r.h + 2 * my) * k)); }
      const c = document.createElement("canvas"); c.width = sw; c.height = sh; c.getContext("2d").drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
      klick(); flash.classList.add("on"); setTimeout(() => flash.classList.remove("on"), 60); try { navigator.vibrate && navigator.vibrate(60); } catch (e) {}
      const blob = await new Promise(res => c.toBlob(res, "image/jpeg", 0.9)); if (!blob) return;
      n++; cnt.textContent = n === 1 ? "1 Bon" : n + " Bons";
      const im = document.createElement("img"); im.src = URL.createObjectURL(blob); thumbs.prepend(im); while (thumbs.children.length > 4) thumbs.lastChild.remove();
      const f = new File([blob], `Scan_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}_${n}.jpg`, { type: "image/jpeg" });
      if (window.kbEnqueue) window.kbEnqueue([f]);
      armed = false; lost = 0; still = 0; lastShotBox = r && r.ok ? r : prev;
    } finally { busy = false; }
  }
})();
