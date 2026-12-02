// Teilen-Ziel „Kassenbon“: nimmt Fotos, Screenshots und PDFs aus anderen Apps an (z. B. Lidl Plus, Penny, Mail),
// legt sie im gemeinsamen App-Ordner ab und öffnet die Kassenbon-App, die sie dann ausliest.
// Das Ablageformat entspricht dem Flutter-Plugin receive_sharing_intent (Schlüssel "ShareKey").
import UIKit
import UniformTypeIdentifiers

private struct GeteilteDatei: Codable {
    var path: String
    var mimeType: String?
    var type: String // "image" oder "file"
}

class ShareViewController: UIViewController {
    private var hostId = ""
    private var gruppe = ""
    private var dateien: [GeteilteDatei] = []

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
        let eigene = Bundle.main.bundleIdentifier ?? ""
        hostId = eigene.components(separatedBy: ".").dropLast().joined(separator: ".")
        gruppe = (Bundle.main.object(forInfoDictionaryKey: "AppGroupId") as? String).flatMap { $0.isEmpty || $0.hasPrefix("$(") ? nil : $0 } ?? "group.\(hostId)"
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        let anhaenge = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
        let gruppeLaden = DispatchGroup()
        let sperre = NSLock()
        for (i, a) in anhaenge.enumerated() {
            let istPdf = a.hasItemConformingToTypeIdentifier(UTType.pdf.identifier)
            let typ = istPdf ? UTType.pdf : UTType.image
            guard istPdf || a.hasItemConformingToTypeIdentifier(UTType.image.identifier) else { continue }
            gruppeLaden.enter()
            a.loadItem(forTypeIdentifier: typ.identifier, options: nil) { [weak self] daten, _ in
                defer { gruppeLaden.leave() }
                guard let self = self, let ziel = self.ordner() else { return }
                var datei: GeteilteDatei?
                if let url = daten as? URL {
                    let name = url.lastPathComponent.isEmpty ? "Beleg_\(i).\(istPdf ? "pdf" : "jpg")" : url.lastPathComponent
                    let neu = ziel.appendingPathComponent("\(UUID().uuidString.prefix(8))_\(name)")
                    if (try? FileManager.default.copyItem(at: url, to: neu)) != nil {
                        datei = GeteilteDatei(path: neu.absoluteString.removingPercentEncoding ?? neu.absoluteString, mimeType: UTType(filenameExtension: neu.pathExtension)?.preferredMIMEType, type: istPdf ? "file" : "image")
                    }
                } else if let bild = daten as? UIImage, let jpg = bild.jpegData(compressionQuality: 0.9) {
                    let neu = ziel.appendingPathComponent("Beleg_\(UUID().uuidString.prefix(8)).jpg")
                    if (try? jpg.write(to: neu)) != nil {
                        datei = GeteilteDatei(path: neu.absoluteString, mimeType: "image/jpeg", type: "image")
                    }
                } else if let roh = daten as? Data {
                    let neu = ziel.appendingPathComponent("Beleg_\(UUID().uuidString.prefix(8)).\(istPdf ? "pdf" : "jpg")")
                    if (try? roh.write(to: neu)) != nil {
                        datei = GeteilteDatei(path: neu.absoluteString, mimeType: istPdf ? "application/pdf" : "image/jpeg", type: istPdf ? "file" : "image")
                    }
                }
                if let d = datei { sperre.lock(); self.dateien.append(d); sperre.unlock() }
            }
        }
        gruppeLaden.notify(queue: .main) { [weak self] in self?.fertig() }
    }

    private func ordner() -> URL? {
        guard let basis = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: gruppe) else { return nil }
        let o = basis.appendingPathComponent("Geteilt", isDirectory: true)
        try? FileManager.default.createDirectory(at: o, withIntermediateDirectories: true)
        return o
    }

    private func fertig() {
        guard !dateien.isEmpty, let daten = try? JSONEncoder().encode(dateien) else {
            extensionContext?.cancelRequest(withError: NSError(domain: "Kassenbon", code: 1))
            return
        }
        let ud = UserDefaults(suiteName: gruppe)
        ud?.set(daten, forKey: "ShareKey")
        ud?.removeObject(forKey: "ShareMessageKey")
        ud?.synchronize()
        oeffneApp()
    }

    private func oeffneApp() {
        guard let url = URL(string: "ShareMedia-\(hostId):share") else { return }
        var r: UIResponder? = self
        if #available(iOS 18.0, *) {
            while let x = r {
                if let app = x as? UIApplication { app.open(url, options: [:], completionHandler: nil); break }
                r = x.next
            }
        } else {
            let sel = sel_registerName("openURL:")
            while let x = r {
                if x.responds(to: sel) { _ = x.perform(sel, with: url); break }
                r = x.next
            }
        }
        extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
    }
}
