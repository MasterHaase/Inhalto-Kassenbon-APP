#!/usr/bin/env python3
"""Erzeugt die Beispielbelege für Demo-Zugänge: netlify/lib/demo-belege.json
Alle Händler sind erfunden. Bilder sind gezeichnete Kassenbons (JPEG), Daten passen zu den Bildern.
Aufruf: python3 scripts/demo-belege.py
"""
import base64, io, json, os, random
from PIL import Image, ImageDraw, ImageFont, ImageFilter

FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
FONTB = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"
random.seed(7)

# tage = Tage vor dem Anlegen der Demo; geprueft = schon geprüft (sonst erscheint er in „zu prüfen“)
BONS = [
  dict(h="Frischmarkt Sonnental", adr="Hauptstr. 12, 83209 Musterdorf", tage=1, zeit="08:42", zahl="bar", kat="Lebensmittel", gepr=False,
       pos=[("Milch 3,5% 1L x6", 6.54, 7, "Lebensmittel"), ("Eier Freiland 10er", 3.29, 7, "Lebensmittel"), ("Butter 250g", 2.39, 7, "Lebensmittel"), ("Äpfel 2kg", 4.98, 7, "Lebensmittel"), ("Mineralwasser 6x1,5L", 3.54, 19, "Getränke"), ("Pfand", 1.50, 19, "Getränke")]),
  dict(h="Getränke Huber", adr="Am Bahnhof 3, 83209 Musterdorf", tage=2, zeit="10:15", zahl="ec", kat="Getränke", gepr=False,
       pos=[("Apfelschorle 20x0,5", 14.99, 19, "Getränke"), ("Helles Bier 20x0,5", 17.49, 19, "Getränke"), ("Pfand", 7.30, 19, "Getränke")]),
  dict(h="Bäckerei Morgenrot", adr="Kirchplatz 1, 83209 Musterdorf", tage=3, zeit="06:55", zahl="bar", kat="Lebensmittel", gepr=True,
       pos=[("Semmeln x20", 8.00, 7, "Lebensmittel"), ("Brezen x10", 7.50, 7, "Lebensmittel"), ("Bauernbrot 1kg", 4.20, 7, "Lebensmittel")]),
  dict(h="Tankstelle am Ring", adr="Ringstr. 40, 83209 Musterdorf", tage=5, zeit="17:31", zahl="kreditkarte", kat="Benzin und Diesel", gepr=True,
       pos=[("Diesel 48,20 L", 79.04, 19, "Benzin und Diesel")]),
  dict(h="Baumarkt Kellner", adr="Gewerbepark 7, 83210 Neustadt", tage=7, zeit="14:08", zahl="ec", kat="Instandhaltung", gepr=True,
       pos=[("Silikon weiß", 6.99, 19, "Instandhaltung"), ("Schrauben-Set", 9.49, 19, "Werkzeug und Material"), ("LED-Lampe E27 x4", 15.96, 19, "Leuchtmittel")]),
  dict(h="Bürowelt Seidl", adr="Marktplatz 9, 83210 Neustadt", tage=9, zeit="11:20", zahl="bar", kat="Bürobedarf", gepr=True,
       pos=[("Kopierpapier A4 500 Bl.", 5.99, 19, "Bürobedarf"), ("Kugelschreiber 10er", 4.49, 19, "Bürobedarf"), ("Ordner breit x3", 7.47, 19, "Bürobedarf")]),
  dict(h="Blumen Anna", adr="Seeweg 2, 83209 Musterdorf", tage=12, zeit="09:05", zahl="bar", kat="Deko und Blumen", gepr=True,
       pos=[("Tischgestecke x4", 36.00, 7, "Deko und Blumen")]),
  dict(h="Drogerie Klar", adr="Hauptstr. 30, 83209 Musterdorf", tage=16, zeit="16:44", zahl="ec", kat="Reinigungsmittel", gepr=True,
       pos=[("Spülmittel 1L x2", 3.90, 19, "Reinigungsmittel"), ("Müllbeutel 60L", 2.95, 19, "Reinigungsmittel"), ("Allzweckreiniger", 2.45, 19, "Reinigungsmittel")]),
  dict(h="Café Lindenhof", adr="Lindenallee 5, 83210 Neustadt", tage=20, zeit="12:47", zahl="kreditkarte", kat="Bewirtung", gepr=True,
       pos=[("Tagesgericht x2", 25.80, 19, "Bewirtung"), ("Apfelschorle x2", 7.00, 19, "Bewirtung"), ("Espresso x2", 5.20, 19, "Bewirtung")]),
  dict(h="Post-Shop Dorfmitte", adr="Hauptstr. 18, 83209 Musterdorf", tage=24, zeit="15:12", zahl="bar", kat="Porto", gepr=True,
       pos=[("Briefmarken 0,95 x20", 19.00, 0, "Porto")]),
  dict(h="Frischmarkt Sonnental", adr="Hauptstr. 12, 83209 Musterdorf", tage=33, zeit="18:02", zahl="bar", kat="Lebensmittel", gepr=True,
       pos=[("Tomaten 1kg", 2.99, 7, "Lebensmittel"), ("Mozzarella x4", 3.56, 7, "Lebensmittel"), ("Olivenöl 1L", 8.99, 7, "Lebensmittel"), ("Kaffee Bohnen 1kg", 13.99, 7, "Lebensmittel")]),
  dict(h="Getränke Huber", adr="Am Bahnhof 3, 83209 Musterdorf", tage=38, zeit="09:40", zahl="bar", kat="Getränke", gepr=True,
       pos=[("Mineralwasser 12x0,7", 7.99, 19, "Getränke"), ("Orangensaft 6x1L", 10.74, 19, "Getränke"), ("Pfand", 6.30, 19, "Getränke")]),
]

def eur(x): return f"{x:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")

def mwst(pos):
  s = {}
  for _, b, satz, _k in pos: s[satz] = s.get(satz, 0) + b
  out = []
  for satz, brutto in sorted(s.items(), reverse=True):
    netto = round(brutto / (1 + satz / 100), 2); out.append(dict(satz=satz, netto=netto, steuer=round(brutto - netto, 2), brutto=round(brutto, 2)))
  return out

def bild(b, nr):
  f = ImageFont.truetype(FONT, 17); fb = ImageFont.truetype(FONTB, 21); fs = ImageFont.truetype(FONT, 14)
  W = 460; zeilen = 14 + len(b["pos"]) + 2 * len(mwst(b["pos"])); H = 120 + zeilen * 24 + 80
  im = Image.new("RGB", (W, H), (250, 249, 244)); d = ImageDraw.Draw(im); y = 22
  def c(t, font=f, dy=24): nonlocal y; w = d.textlength(t, font=font); d.text(((W - w) / 2, y), t, fill=(30, 30, 30), font=font); y += dy
  def lr(l, r, font=f): nonlocal y; d.text((24, y), l, fill=(30, 30, 30), font=font); w = d.textlength(r, font=font); d.text((W - 24 - w, y), r, fill=(30, 30, 30), font=font); y += 24
  c(b["h"], fb, 30); c(b["adr"], fs, 20); c("USt-IdNr. DE000000000 (Beispiel)", fs, 30)
  d.line((20, y, W - 20, y), fill=(120, 120, 120)); y += 10
  for t, betrag, satz, _k in b["pos"]: lr(t[:26], f"{eur(betrag)} {'A' if satz == 19 else 'B' if satz == 7 else 'C'}")
  d.line((20, y, W - 20, y), fill=(120, 120, 120)); y += 8
  summe = round(sum(p[1] for p in b["pos"]), 2)
  lr("SUMME EUR", eur(summe), fb); y += 4
  lr({"bar": "BAR", "ec": "girocard", "kreditkarte": "VISA"}[b["zahl"]], eur(summe))
  if b["zahl"] == "bar": lr("Gegeben", eur(float(int(summe) + 1 if summe % 1 else summe))); lr("Rückgeld", eur(round((int(summe) + 1 if summe % 1 else summe) - summe, 2)))
  y += 6
  for m in mwst(b["pos"]): lr(f"{'A' if m['satz'] == 19 else 'B' if m['satz'] == 7 else 'C'} {m['satz']}% Netto {eur(m['netto'])}", f"MwSt {eur(m['steuer'])}", fs)
  y += 8
  # Platz für das Datum lassen: der Server schreibt es beim Anlegen der Demo hinein (Glyphen unten)
  zeile = f"__________  {b['zeit']}  Bon-Nr. {nr}"; x0 = (W - d.textlength(zeile, font=fs)) / 2
  rest = zeile[10:]; d.text((x0 + d.textlength("_" * 10, font=fs), y), rest, fill=(30, 30, 30), font=fs); b["_xy"] = (int(x0), int(y)); y += 22; c("Vielen Dank für Ihren Einkauf!", fs, 22); c("BEISPIELBELEG - DEMO", fs, 22)
  im = im.crop((0, 0, W, min(H, y + 20))).filter(ImageFilter.GaussianBlur(0.3))
  return im

def jpg(im, q): buf = io.BytesIO(); im.save(buf, "JPEG", quality=q, optimize=True); return buf.getvalue()

out = []
for i, b in enumerate(BONS):
  nr = f"{4711 + i * 37}"
  im = bild(b, nr)
  th = im.copy(); th.thumbnail((200, 400))
  summe = round(sum(p[1] for p in b["pos"]), 2)
  out.append(dict(tage=b["tage"], uhrzeit=b["zeit"], haendler=b["h"], betrag=summe, zahlart=b["zahl"], kategorie=b["kat"], belegnummer=nr, geprueft=b["gepr"],
    artikel=", ".join(p[0] for p in b["pos"]), positionen=[dict(text=t, betrag=x, satz=s, kategorie=k) for t, x, s, k in b["pos"]], mwst=mwst(b["pos"]),
    bild=base64.b64encode(jpg(im, 90)).decode(), datumXY=b["_xy"], thumb="data:image/jpeg;base64," + base64.b64encode(jpg(th, 60)).decode()))
# Glyphen für das Datum (Graustufen-Maske, 0 = Papier, 255 = Tinte)
fs = ImageFont.truetype(FONT, 14); glyphen = {}
for ch in "0123456789.":
  w = int(fs.getlength(ch)); g = Image.new("L", (w, 18), 0); ImageDraw.Draw(g).text((0, 0), ch, fill=255, font=fs)
  g = g.filter(ImageFilter.GaussianBlur(0.3)); glyphen[ch] = dict(w=w, h=18, m=base64.b64encode(g.tobytes()).decode())
out = dict(glyphen=glyphen, belege=out)
ziel = os.path.join(os.path.dirname(__file__), "..", "netlify", "lib", "demo-belege.json")
json.dump(out, open(ziel, "w"), ensure_ascii=False)
print(len(out["belege"]), "Belege,", os.path.getsize(ziel) // 1024, "KB")
