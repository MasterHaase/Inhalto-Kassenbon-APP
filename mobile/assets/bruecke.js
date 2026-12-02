// Brücke zwischen der Web-App (kassenbon.inhalto.de) und der Store-App.
// Wird nur in der Store-App beim Laden jeder Seite eingefügt. Die Web-App selbst bleibt unverändert.
(function () {
  if (window.__inhaltoApp) return;
  window.__inhaltoApp = true;

  // Wartet, bis die Verbindung zur App bereit ist, und ruft dann eine Funktion der App auf
  var bereit = new Promise(function (ok) {
    if (window.flutter_inappwebview && window.flutter_inappwebview.callHandler) return ok();
    window.addEventListener("flutterInAppWebViewPlatformReady", function () { ok(); }, { once: true });
  });
  function app(name) {
    var args = Array.prototype.slice.call(arguments, 1);
    return bereit.then(function () { return window.flutter_inappwebview.callHandler.apply(null, [name].concat(args)); });
  }

  // 1) Kauf- und Abo-Hinweise ausblenden (Apple und Google erlauben keinen Kauf außerhalb des Stores aus der App heraus)
  var css = ".kbl-buy,#btnAbo,#aboTxt,a[href*='kaufen.html'],a[href*='/api/kauf']{display:none!important}";
  function stil() {
    var ziel = document.head || document.documentElement;
    if (!ziel || document.getElementById("inhaltoAppStil")) return; // ganz am Anfang gibt es noch kein Dokument
    var s = document.createElement("style"); s.id = "inhaltoAppStil"; s.textContent = css;
    ziel.appendChild(s);
  }
  stil(); document.addEventListener("DOMContentLoaded", stil);

  // 2) Knopf „Kamera“: statt der Browser-Kamera den Dokumentenscanner des Telefons öffnen
  document.addEventListener("click", function (e) {
    var b = e.target && e.target.closest && e.target.closest("#btnCam");
    if (!b) return;
    e.preventDefault(); e.stopImmediatePropagation();
    app("scannen");
  }, true);

  // 3) Dateien aus dem Scanner oder vom Teilen-Menü in die App übernehmen (wie „Dateien wählen“)
  function angemeldet() {
    return !!(window.kbUser && !document.getElementById("kbLogin") && document.getElementById("inFiles"));
  }
  function warteAufAnmeldung() {
    return new Promise(function (ok) {
      (function pruefe() { if (angemeldet()) ok(); else setTimeout(pruefe, 400); })();
    });
  }
  function ausBase64(b64) {
    var s = atob(b64), a = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
    return a;
  }
  var holtGerade = false;
  window.__inhaltoAbholen = function () {
    if (holtGerade) return; holtGerade = true;
    warteAufAnmeldung().then(function () { return app("holeDateien"); }).then(function (liste) {
      if (!liste || !liste.length) return;
      var dt = new DataTransfer();
      liste.forEach(function (f) { dt.items.add(new File([ausBase64(f.b64)], f.name, { type: f.type })); });
      var inp = document.getElementById("inFiles");
      inp.files = dt.files;
      inp.dispatchEvent(new Event("change", { bubbles: true }));
    }).catch(function (e) { console.error("inhalto: Dateien übernehmen", e); })
      .then(function () { holtGerade = false; });
  };

  // 4) Exporte (ZIP, PDF, CSV, Excel) speichern oder teilen: in Teilen an die App geben
  var TEIL = 1536 * 1024; // in Stücken, damit auch große ZIP-Dateien durchgehen
  function stueckLesen(blob) {
    return new Promise(function (ok, fehler) {
      var fr = new FileReader();
      fr.onload = function () { ok(String(fr.result).split(",")[1] || ""); };
      fr.onerror = function () { fehler(fr.error); };
      fr.readAsDataURL(blob);
    });
  }
  function speichern(blob, name) {
    var id = String(Date.now()) + Math.random().toString(36).slice(2, 7);
    var p = app("speichernStart", id, name, blob.type || "");
    for (var pos = 0; pos < blob.size; pos += TEIL) {
      (function (stueck) { p = p.then(function () { return stueckLesen(stueck); }).then(function (b64) { return app("speichernTeil", id, b64); }); })(blob.slice(pos, pos + TEIL));
    }
    return p.then(function () { return app("speichernEnde", id); });
  }
  window.__inhaltoLaden = function (url, name) {
    fetch(url, { credentials: "include" }).then(function (r) { if (!r.ok) throw new Error(r.status); return r.blob(); })
      .then(function (b) { return speichern(b, name || url.split("/").pop() || "Datei"); })
      .catch(function (e) { console.error("inhalto: Laden", e); });
  };
  var klick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    var href = this.href || "";
    if (this.hasAttribute("download") && /^(blob|data):/.test(href)) {
      var name = this.getAttribute("download") || "Datei";
      fetch(href).then(function (r) { return r.blob(); }).then(function (b) { return speichern(b, name); })
        .catch(function (e) { console.error("inhalto: Speichern", e); });
      return;
    }
    return klick.call(this);
  };

  // 5) Mitteilungen: die Web-App fragt nach Web-Push, die App liefert stattdessen echte App-Mitteilungen
  var erlaubnis = "default";
  app("pushStatus").then(function (s) { if (s) erlaubnis = s; });
  function Mitteilung() {}
  Object.defineProperty(Mitteilung, "permission", { get: function () { return erlaubnis; } });
  Mitteilung.requestPermission = function () {
    return app("pushErlauben").then(function (s) { erlaubnis = s || "denied"; return erlaubnis; });
  };
  window.Notification = Mitteilung;
  window.PushManager = function () {};
  function abo(token) {
    var endpoint = "fcm:" + token;
    return { endpoint: endpoint, toJSON: function () { return { endpoint: endpoint, keys: { p256dh: "app", auth: "app" } }; },
      unsubscribe: function () { return Promise.resolve(true); } };
  }
  var registrierung = {
    pushManager: {
      getSubscription: function () { return app("pushToken").then(function (t) { return t ? abo(t) : null; }); },
      subscribe: function () {
        return app("pushToken").then(function (t) {
          if (!t) throw new Error("Mitteilungen sind in der App noch nicht eingerichtet.");
          return abo(t);
        });
      }
    },
    showNotification: function () { return Promise.resolve(); }
  };
  try {
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {
      register: function () { return Promise.resolve(registrierung); },
      getRegistration: function () { return Promise.resolve(registrierung); },
      ready: Promise.resolve(registrierung),
      addEventListener: function () {}
    } });
  } catch (e) { console.error("inhalto: serviceWorker", e); }
})();
