import AppKit
import SwiftUI
import UniformTypeIdentifiers
import WebKit

/// Finder exposes local URLs to AppKit. WebKit file drops omit their filesystem paths.
private final class SourceDropWebView: WKWebView {
    private func movieURL(_ sender: NSDraggingInfo) -> URL? {
        let options: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
        guard let urls = sender.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: options) as? [URL],
              urls.count == 1, let url = urls.first,
              let type = try? url.resourceValues(forKeys: [.contentTypeKey]).contentType,
              type.conforms(to: .movie) || type.conforms(to: .video) else { return nil }
        return url
    }

    private func webPoint(_ sender: NSDraggingInfo) -> CGPoint {
        let point = convert(sender.draggingLocation, from: nil)
        return CGPoint(x: point.x, y: isFlipped ? point.y : bounds.height - point.y)
    }

    private func advertiseDrop(_ sender: NSDraggingInfo) -> NSDragOperation {
        let point = webPoint(sender)
        evaluateJavaScript("updateSourceDrop(\(point.x), \(point.y))", completionHandler: nil)
        return .copy
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        movieURL(sender) == nil ? super.draggingEntered(sender) : advertiseDrop(sender)
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        movieURL(sender) == nil ? super.draggingUpdated(sender) : advertiseDrop(sender)
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        evaluateJavaScript("document.getElementById('source-empty')?.classList.remove('drop-active')", completionHandler: nil)
        super.draggingExited(sender)
    }

    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool {
        movieURL(sender) != nil || super.prepareForDragOperation(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        guard let url = movieURL(sender) else { return super.performDragOperation(sender) }
        let point = webPoint(sender)
        callAsyncJavaScript("await receiveSourceDrop(path, x, y)", arguments: [
            "path": url.path, "x": point.x, "y": point.y
        ], in: nil, in: .page, completionHandler: nil)
        return true
    }
}

@MainActor
final class Workbench: ObservableObject {
    @Published private(set) var error: String?
    let webView: WKWebView
    private let bridge: WorkbenchBridge
    private var worker: Process?
    private var directory: URL?
    private var startup: Task<Void, Never>?
    private var quitObserver: (any NSObjectProtocol)?

    init() {
        let bridge = WorkbenchBridge()
        self.bridge = bridge
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "storyloom")
        webView = SourceDropWebView(frame: .zero, configuration: configuration)
        webView.registerForDraggedTypes(Array(Set(webView.registeredDraggedTypes + [.fileURL])))
        webView.navigationDelegate = bridge
        webView.uiDelegate = bridge
        bridge.onError = { [weak self] in self?.error = $0 }
        StoryloomAppDelegate.workbench = self
        quitObserver = NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification,
                                                               object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.stop() }
        }
    }

    func start() {
        guard startup == nil, worker?.isRunning != true else { return }
        stop()
        error = nil
        startup = Task {
            defer { startup = nil }
            do {
                try await launch()
            } catch is CancellationError {
                return
            } catch {
                stop()
                self.error = error.localizedDescription
            }
        }
    }

    private func launch() async throws {
        guard let resources = Bundle.main.resourceURL,
              let python = Bundle.main.object(forInfoDictionaryKey: "StoryloomPython") as? String,
              FileManager.default.isExecutableFile(atPath: python) else {
            throw StoryloomError("The Storyloom Python environment could not be found. Rebuild with a valid interpreter.")
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("storyloom-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        self.directory = directory
        let ready = directory.appendingPathComponent("ready")
        let log = directory.appendingPathComponent("backend.log")
        try Data().write(to: log)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: python)
        process.currentDirectoryURL = resources
        process.arguments = ["-B", "-m", "backend.standalone", "--desktop", ready.path]
        var environment = ProcessInfo.processInfo.environment
        environment["STORYLOOM_KEYCHAIN_HELPER"] = Bundle.main.executableURL?.path
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = try FileHandle(forWritingTo: log)
        try process.run()
        worker = process
        for _ in 0..<100 {
            try Task.checkCancellation()
            if !process.isRunning {
                let details = (try? String(contentsOf: log, encoding: .utf8))?.split(separator: "\n").last
                throw StoryloomError("Storyloom’s backend could not start. \(details.map(String.init) ?? "")")
            }
            if let address = try? String(contentsOf: ready, encoding: .utf8),
               let url = URL(string: address), url.host == "127.0.0.1", url.port != nil {
                bridge.origin = url
                webView.load(URLRequest(url: url))
                return
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw StoryloomError("Storyloom’s backend did not start in time.")
    }

    func stop() {
        startup?.cancel()
        if let worker, worker.isRunning { worker.terminate() }
        worker = nil
        if let directory { try? FileManager.default.removeItem(at: directory) }
        directory = nil
    }

    func retry() {
        stop()
        start()
    }

    func open(_ url: URL) {
        bridge.openProject(url, in: webView)
    }

    func prepareToQuit() async -> Bool {
        guard let state = try? await webView.callAsyncJavaScript(
            "return {dirty: projectRevision !== savedRevision, busy: jobBusy}",
            arguments: [:], in: nil, contentWorld: .page) as? [String: Any] else { return true }
        if state["busy"] as? Bool == true {
            let alert = NSAlert()
            alert.messageText = "A job is still running"
            alert.informativeText = "Finish or cancel it in Storyloom before quitting so processing files can be cleaned up."
            alert.addButton(withTitle: "Keep Working")
            alert.runModal()
            return false
        }
        guard state["dirty"] as? Bool == true else { return true }
        let alert = NSAlert()
        alert.messageText = "Save changes before quitting?"
        alert.informativeText = "Your saved project will be updated with the current script and story work."
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Discard Changes")
        alert.addButton(withTitle: "Cancel")
        let choice: NSApplication.ModalResponse
        if let window = webView.window, window.isVisible {
            choice = await alert.beginSheetModal(for: window)
        } else {
            choice = alert.runModal()
        }
        switch choice {
        case .alertFirstButtonReturn:
            return (try? await webView.callAsyncJavaScript("return await saveProject()", arguments: [:],
                in: nil, contentWorld: .page)) as? Bool == true
        case .alertSecondButtonReturn: return true
        default: return false
        }
    }

    func command(_ name: String) {
        Task {
            do {
                _ = try await webView.callAsyncJavaScript("return await performAppCommand(command)",
                    arguments: ["command": name], in: nil, contentWorld: .page)
            } catch {
                NSAlert(error: error).runModal()
            }
        }
    }

    func edit(_ url: URL) {
        bridge.openProject(url, in: webView, editCards: true)
    }
}

private final class WorkbenchBridge: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply {
    var origin: URL?
    var onError: ((String) -> Void)?
    private var pendingProject: (url: URL, editCards: Bool)?
    private var pageLoaded = false
    private var projectURL: URL?
    private let recentProjectKey = "LastWorkbenchProject"
    private let recentProjectsKey = "StoryloomRecentProjects"

    private func recentPaths() -> [String] {
        var paths = UserDefaults.standard.stringArray(forKey: recentProjectsKey) ?? []
        if let legacy = UserDefaults.standard.string(forKey: recentProjectKey), !paths.contains(legacy) {
            paths.append(legacy)
        }
        return Array(paths.prefix(12))
    }

    private func rememberProject(_ path: String) {
        let paths = [path] + recentPaths().filter { $0 != path }
        UserDefaults.standard.set(Array(paths.prefix(12)), forKey: recentProjectsKey)
        UserDefaults.standard.set(path, forKey: recentProjectKey)
        projectURL = URL(fileURLWithPath: path)
        NSDocumentController.shared.noteNewRecentDocumentURL(URL(fileURLWithPath: path))
    }

    func openProject(_ url: URL, in webView: WKWebView, editCards: Bool = false) {
        guard pageLoaded else { pendingProject = (url, editCards); return }
        do {
            let text = try String(contentsOf: url, encoding: .utf8)
            Task {
                do {
                    _ = try await webView.callAsyncJavaScript("return await openFromApp(text, name, path, editCards)", arguments: [
                        "text": text, "name": url.lastPathComponent, "path": url.path, "editCards": editCards
                    ], in: nil, contentWorld: .page)
                } catch {
                    NSAlert(error: error).runModal()
                }
            }
        } catch {
            let alert = NSAlert(error: error)
            alert.runModal()
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        pageLoaded = false
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageLoaded = true
        if let url = pendingProject?.url, FileManager.default.fileExists(atPath: url.path) {
            openProject(url, in: webView, editCards: pendingProject?.editCards ?? false)
        }
        pendingProject = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        onError?("Could not open the Storyloom workspace. \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if url.scheme == "http", url.host == origin?.host, url.port == origin?.port {
            decisionHandler(.allow)
        } else {
            if action.navigationType == .linkActivated, url.scheme == "https", ["chatgpt.com", "code.claude.com", "support.claude.com", "developers.openai.com", "rampantoctopus.com"].contains(url.host ?? "") {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.begin { completionHandler($0 == .OK ? panel.urls : nil) }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: message.hasPrefix("Start a new project?") ? "Start New Project" : "Replace")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let request = message.body as? [String: Any],
              let action = request["action"] as? String else {
            replyHandler(nil, "Invalid Storyloom action.")
            return
        }
        switch action {
        case "chatgptSignIn":
            guard let origin, let components = URLComponents(url: origin, resolvingAgainstBaseURL: false),
                  let secret = components.queryItems?.first(where: { $0.name == "session" })?.value,
                  let endpoint = URL(string: "/chatgpt/start", relativeTo: origin)?.absoluteURL else {
                replyHandler(nil, "The local sign-in service is unavailable."); return
            }
            var call = URLRequest(url: endpoint)
            call.httpMethod = "POST"
            call.setValue(secret, forHTTPHeaderField: "x-local-token")
            call.setValue("application/json", forHTTPHeaderField: "Content-Type")
            call.httpBody = try? JSONSerialization.data(withJSONObject: [
                "account": request["account"] as? String ?? "",
                "consent": request["consent"] as? Bool ?? false])
            Task { @MainActor in
                do {
                    let (data, response) = try await URLSession.shared.data(for: call)
                    guard let response = response as? HTTPURLResponse,
                          response.statusCode == 200,
                          let result = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let address = result["url"] as? String, let url = URL(string: address),
                          url.scheme == "https", url.host == "auth.openai.com",
                          url.path == "/api/accounts/authorize" else {
                        replyHandler(nil, "ChatGPT sign-in could not start. Check the connection status in Storyloom."); return
                    }
                    guard NSWorkspace.shared.open(url) else {
                        replyHandler(nil, "Could not open the system browser."); return
                    }
                    replyHandler(true, nil)
                } catch { replyHandler(nil, "Could not reach the local ChatGPT sign-in service.") }
            }
        case "copy":
            guard let text = request["text"] as? String else { replyHandler(nil, "Missing text."); return }
            NSPasteboard.general.clearContents()
            let copied = NSPasteboard.general.setString(text, forType: .string)
            replyHandler(copied, copied ? nil : "Could not copy to the clipboard.")
        case "saveProject":
            guard let encoded = request["data"] as? String, let data = Data(base64Encoded: encoded),
                  (try? JSONSerialization.jsonObject(with: data)) != nil else {
                replyHandler(nil, "Storyloom could not prepare the project.")
                return
            }
            let saveAs = request["saveAs"] as? Bool ?? false
            let write: (URL) -> Void = { url in
                do {
                    try data.write(to: url, options: .atomic)
                    self.rememberProject(url.path)
                    replyHandler(["name": url.lastPathComponent, "path": url.path], nil)
                } catch { replyHandler(nil, error.localizedDescription) }
            }
            if !saveAs, let url = projectURL {
                write(url)
                return
            }
            let panel = NSSavePanel()
            panel.title = request["newProject"] as? Bool == true || projectURL == nil ? "Create Storyloom Project" : "Save Project As"
            panel.message = "Transcripts, pitches and edits stay in this project file. Processing work is kept beside it and cleaned after each job. Source media stays in place."
            panel.allowedContentTypes = [.json]
            panel.nameFieldStringValue = (request["name"] as? String) ?? projectURL?.lastPathComponent ?? "My Story.project.json"
            if let url = projectURL { panel.directoryURL = url.deletingLastPathComponent() }
            panel.begin { result in
                guard result == .OK, let url = panel.url else { replyHandler(NSNull(), nil); return }
                write(url)
            }
        case "saveFile":
            guard let name = request["name"] as? String, !name.isEmpty, !name.contains("/"),
                  let encoded = request["data"] as? String, let data = Data(base64Encoded: encoded) else {
                replyHandler(nil, "Storyloom could not prepare the file.")
                return
            }
            let panel = NSSavePanel()
            panel.nameFieldStringValue = name
            if let type = UTType(filenameExtension: (name as NSString).pathExtension) {
                panel.allowedContentTypes = [type]
            }
            panel.begin { result in
                guard result == .OK, let url = panel.url else { replyHandler(NSNull(), nil); return }
                do {
                    try data.write(to: url, options: .atomic)
                    if name == "storyloom.project.json" {
                        self.rememberProject(url.path)
                    }
                    replyHandler(["name": url.lastPathComponent, "path": url.path], nil)
                } catch {
                    replyHandler(nil, error.localizedDescription)
                }
            }
        case "pickSource", "openProject":
            let panel = NSOpenPanel()
            panel.allowedContentTypes = action == "pickSource" ? [.movie] : [.json]
            panel.begin { result in
                guard result == .OK, let url = panel.url else { replyHandler(NSNull(), nil); return }
                if action == "pickSource" { replyHandler(url.path, nil); return }
                do {
                    let text = try String(contentsOf: url, encoding: .utf8)
                    replyHandler(["text": text, "path": url.path, "name": url.lastPathComponent], nil)
                } catch {
                    replyHandler(nil, error.localizedDescription)
                }
            }
        case "recentProjects":
            let projects: [[String: Any]] = recentPaths().map { path in
                let url = URL(fileURLWithPath: path)
                return ["path": path, "name": url.lastPathComponent,
                        "available": FileManager.default.isReadableFile(atPath: path)]
            }
            replyHandler(projects, nil)
        case "openRecent":
            guard let path = request["path"] as? String, recentPaths().contains(path) else {
                replyHandler(nil, "Choose a project from the recent list.")
                return
            }
            let url = URL(fileURLWithPath: path)
            do {
                let text = try String(contentsOf: url, encoding: .utf8)
                replyHandler(["text": text, "path": path, "name": url.lastPathComponent], nil)
            } catch {
                replyHandler(nil, "This project is unavailable. Connect its drive or use Open Project to locate it.")
            }
        case "rememberProject":
            if let path = request["path"] as? String, path.hasPrefix("/") {
                rememberProject(path)
            }
            replyHandler(true, nil)
        case "closeProject":
            projectURL = nil
            replyHandler(true, nil)
        case "confirmCloseProject":
            let alert = NSAlert()
            alert.messageText = "Save changes before closing the project?"
            alert.addButton(withTitle: "Save")
            alert.addButton(withTitle: "Discard Changes")
            alert.addButton(withTitle: "Cancel")
            let finish: (NSApplication.ModalResponse) -> Void = { choice in
                switch choice {
                case .alertFirstButtonReturn: replyHandler("save", nil)
                case .alertSecondButtonReturn: replyHandler("discard", nil)
                default: replyHandler("cancel", nil)
                }
            }
            if let window = NSApp.keyWindow { alert.beginSheetModal(for: window, completionHandler: finish) }
            else { finish(alert.runModal()) }
        case "aiSettings":
            let defaults = UserDefaults.standard
            if !defaults.bool(forKey: "StoryloomChatGPTPlanDefaultV2") {
                var settings = defaults.dictionary(forKey: "StoryloomAI") ?? [:]
                settings["provider"] = "chatgpt-plan"
                defaults.set(settings, forKey: "StoryloomAI")
                defaults.set(true, forKey: "StoryloomChatGPTPlanDefaultV2")
            }
            if let provider = request["provider"] as? String,
               let endpoint = request["endpoint"] as? String, let model = request["model"] as? String {
                defaults.set(["provider": provider, "endpoint": endpoint, "model": model], forKey: "StoryloomAI")
            }
            replyHandler(defaults.dictionary(forKey: "StoryloomAI") ?? [:], nil)
        default:
            replyHandler(nil, "Unknown Storyloom action.")
        }
    }
}

struct WorkbenchView: View {
    @ObservedObject var workbench: Workbench

    var body: some View {
        Group {
            if let error = workbench.error {
                ContentUnavailableView {
                    Label("Storyloom couldn’t start", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(error)
                } actions: {
                    Button("Try Again") { workbench.retry() }
                }
            } else {
                EmbeddedEditor(webView: workbench.webView)
            }
        }
        .frame(minWidth: 720, minHeight: 510)
        .onAppear { workbench.start() }
        .onOpenURL { workbench.open($0) }
    }
}

private struct EmbeddedEditor: NSViewRepresentable {
    let webView: WKWebView

    func makeNSView(context: Context) -> WKWebView { webView }
    func updateNSView(_ view: WKWebView, context: Context) {}
}

@MainActor
final class StoryloomAppDelegate: NSObject, NSApplicationDelegate {
    static weak var workbench: Workbench?
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let workbench = Self.workbench else { return .terminateNow }
        Task { sender.reply(toApplicationShouldTerminate: await workbench.prepareToQuit()) }
        return .terminateLater
    }
}
