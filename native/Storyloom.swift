import AppKit
import AVKit
import AVFoundation
import SwiftUI
import UniformTypeIdentifiers

enum ExportKind {
    case timeline, word

    var filename: String {
        switch self {
        case .timeline: "storyloom-rough-cut.xml"
        case .word: "storyloom-script.docx"
        }
    }

    func data(for project: CutProject) throws -> Data {
        switch self {
        case .timeline: try ProjectExport.xml(project: project)
        case .word: try ProjectExport.word(project: project)
        }
    }
}

@MainActor
final class Review: ObservableObject {
    @Published var project: CutProject?
    @Published var title = "No project selected"
    @Published var status = ""
    @Published var cue: String?
    @Published var playingCard: Int?
    @Published var exporting = false
    let player = AVPlayer()
    private var playback: Task<Void, Never>?
    private(set) var projectURL: URL?
    private(set) var annotations: [[ScriptRun]] = []

    func open(_ url: URL) {
        stop()
        do {
            let opened = try JSONDecoder().decode(CutProject.self, from: Data(contentsOf: url))
            annotations = (try? ProjectExport.annotationRuns(project: opened)) ?? []
            project = opened
            projectURL = url
            title = url.deletingPathExtension().lastPathComponent
            if title.hasSuffix(".project") { title.removeLast(".project".count) }
            let offline = opened.sources.filter { !$0.online && $0.transcriptOnly != true }.count
            status = offline == 0 ? "Project opened." : "\(offline) offline sources. Relink them in Sources."
        } catch {
            status = error.localizedDescription
        }
    }

    func chooseProject() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.json]
        if panel.runModal() == .OK, let url = panel.url { open(url) }
    }

    func relink(_ source: Source) {
        let panel = NSOpenPanel()
        panel.message = "Locate \(source.name)"
        panel.allowedContentTypes = [.movie]
        guard panel.runModal() == .OK, let url = panel.url else { return }
        var candidate = source
        candidate.path = url.path
        guard candidate.online else {
            status = "The selected file does not match the source file size."
            return
        }
        stop()
        guard let index = project?.sources.firstIndex(where: { $0.key == source.key }) else { return }
        project?.sources[index] = candidate
        status = "Linked \(source.name) for this review."
    }

    func play(from card: Int = 0) {
        stop()
        guard let project else { return }
        playback = Task {
            do {
                let steps = try project.steps(includeUntimed: false, from: card)
                guard !steps.isEmpty else { throw StoryloomError("There are no timed cards to play.") }
                for step in steps {
                    try Task.checkCancellation()
                    playingCard = step.card
                    status = "Playing card \(step.card + 1) of \(project.cards.count)."
                    if let key = step.clip_id, let start = step.start, let end = step.end,
                       let url = project.sources.first(where: { $0.id == key })?.url {
                        cue = nil
                        try await playClip(url, from: start, to: end)
                    } else {
                        player.replaceCurrentItem(with: nil)
                        cue = step.cue
                        try await Task.sleep(for: .seconds(step.seconds))
                    }
                }
                status = "Playback complete."
                stop()
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                status = error.localizedDescription
                stop()
            }
        }
    }

    private func playClip(_ url: URL, from start: Double, to end: Double) async throws {
        let asset = AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
        let duration = try await asset.load(.duration).seconds
        try Task.checkCancellation()
        guard duration.isFinite, end <= duration + 0.05 else {
            throw StoryloomError("A source range falls outside \(url.lastPathComponent).")
        }
        let item = AVPlayerItem(asset: asset)
        let out = CMTime(seconds: min(duration, end), preferredTimescale: 60_000)
        item.forwardPlaybackEndTime = out
        player.replaceCurrentItem(with: item)
        let sought = await player.seek(to: CMTime(seconds: start, preferredTimescale: 60_000),
                                      toleranceBefore: .zero, toleranceAfter: .zero)
        try Task.checkCancellation()
        guard sought else { throw StoryloomError("Could not seek \(url.lastPathComponent).") }
        player.play()
        while player.currentTime() < out - CMTime(value: 1, timescale: 600) {
            if let error = item.error { throw error }
            try await Task.sleep(for: .milliseconds(10))
        }
        player.pause()
    }

    func stop() {
        playback?.cancel()
        playback = nil
        player.pause()
        cue = nil
        playingCard = nil
    }

    func export(_ kind: ExportKind) {
        guard let project else { return }
        let panel = NSSavePanel()
        let fileExtension = URL(fileURLWithPath: kind.filename).pathExtension
        panel.allowedContentTypes = [UTType(filenameExtension: fileExtension) ?? .data]
        panel.nameFieldStringValue = kind.filename
        guard panel.runModal() == .OK, let destination = panel.url else { return }
        exporting = true
        status = kind == .timeline ? "Exporting timeline XML…" : "Exporting Word script…"
        Task {
            defer { exporting = false }
            do {
                try await Task.detached {
                    try kind.data(for: project).write(to: destination, options: .atomic)
                }.value
                status = "Exported \(destination.lastPathComponent)."
            } catch {
                status = error.localizedDescription
            }
        }
    }
}

private struct PreviewPlayer: NSViewRepresentable {
    let player: AVPlayer

    func makeNSView(context: Context) -> AVPlayerView {
        let view = AVPlayerView()
        view.controlsStyle = .inline
        view.player = player
        return view
    }

    func updateNSView(_ view: AVPlayerView, context: Context) {
        if view.player !== player { view.player = player }
    }
}

struct ReviewView: View {
    @ObservedObject var review: Review
    @Environment(\.openWindow) private var openWindow
    let editProject: (URL) -> Void

    var body: some View {
        Group {
            if let project = review.project {
                VSplitView {
                    preview(project)
                    script(project)
                }
            } else {
                ContentUnavailableView {
                    Label("Open a Storyloom project", systemImage: "film")
                } description: {
                    Text("Choose a saved project to review its script and source clips.")
                } actions: {
                    Button("Open Project…") { review.chooseProject() }
                        .buttonStyle(.borderedProminent)
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !review.status.isEmpty {
                VStack(spacing: 0) {
                    Divider()
                    Text(review.status)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 9)
                }
                .background(.bar)
            }
        }
        .frame(minWidth: 720, minHeight: 510)
        .navigationTitle(review.project == nil ? "Storyloom" : review.title)
        .toolbar {
            Button("Open Project…") { review.chooseProject() }
                .keyboardShortcut("o")
                .help("Open a saved Storyloom project JSON")
            Button("Edit in Storyloom") {
                guard let url = review.projectURL else { return }
                openWindow(id: "workbench")
                editProject(url)
            }
            .disabled(review.projectURL == nil)
            Button("Play Script", systemImage: "play.fill") { review.play() }
                .disabled(review.project?.cards.isEmpty ?? true)
            Button("Stop", systemImage: "stop.fill") {
                review.stop()
                review.status = "Playback stopped."
            }
            .disabled(review.playingCard == nil)
            Button("Export Timeline XML…") { review.export(.timeline) }
                .help("Save an editable timeline for Premiere Pro or DaVinci Resolve")
                .disabled(!(review.project?.cards.contains { !$0.sources.isEmpty } ?? false) || review.exporting)
            Button("Export Word Script…") { review.export(.word) }
                .help("Save the two-column script as a Word document (.docx)")
                .disabled((review.project?.cards.isEmpty ?? true) || review.exporting)
        }
        .onOpenURL { review.open($0) }
    }

    private func preview(_ project: CutProject) -> some View {
        HStack(alignment: .top, spacing: 18) {
            ZStack {
                PreviewPlayer(player: review.player)
                if let cue = review.cue {
                    Text(cue)
                        .font(.title3)
                        .multilineTextAlignment(.center)
                        .foregroundStyle(.white)
                        .padding(24)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(.black)
                }
            }
            .frame(minWidth: 350, minHeight: 170)
            .background(.black)
            .clipShape(.rect(cornerRadius: 10))
            VStack(alignment: .leading, spacing: 10) {
                Text("Sources").font(.headline)
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(project.sources) { source in
                            let online = source.online
                            HStack(spacing: 8) {
                                Image(systemName: online ? "checkmark.circle.fill" : "exclamationmark.circle.fill")
                                    .foregroundStyle(online ? Color.green : Color.orange)
                                    .accessibilityHidden(true)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(source.name).lineLimit(2)
                                    Text(online ? source.frameRateLabel : source.transcriptOnly == true ? "Transcript only" : "Offline")
                                        .help(source.frame_rate + " fps")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer(minLength: 4)
                                Button {
                                    review.relink(source)
                                } label: {
                                    Image(systemName: "link")
                                }
                                .disabled(source.transcriptOnly == true)
                                .help(source.transcriptOnly == true ? "Link video in the Sources workspace" : "Relink \(source.name)")
                                .accessibilityLabel("Relink \(source.name)")
                            }
                        }
                    }
                    .padding(2)
                }
            }
            .padding(12)
            .frame(width: 250)
            .frame(maxHeight: .infinity)
            .background(.quaternary.opacity(0.35), in: .rect(cornerRadius: 10))
        }
        .padding(20)
    }

    private func script(_ project: CutProject) -> some View {
        let names = Dictionary(uniqueKeysWithValues: project.sources.map { ($0.key, $0.name) })
        let timings = project.cards.enumerated().map { index, card in
            try? card.steps(at: index, includeUntimed: false)
        }
        let runtime = timings.compactMap { $0 }.flatMap { $0 }.reduce(0) { $0 + $1.duration }
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Two-column script").font(.headline)
                Spacer()
                Text(project.cards.count == 1 ? "1 card" : "\(project.cards.count) cards")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if runtime > 0 {
                    Label("\(clock(runtime)) timed", systemImage: "clock")
                        .font(.caption.monospacedDigit())
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(.quaternary, in: Capsule())
                }
            }
            .padding(.horizontal, 20)
            if project.cards.isEmpty {
                ContentUnavailableView("No script in this project", systemImage: "doc.text")
            } else {
                ScrollViewReader { scroll in
                    List {
                        ForEach(Array(project.cards.enumerated()), id: \.offset) { index, card in
                            scriptRow(card, index: index, timing: timings[index], sourceNames: names)
                                .id(index)
                        }
                    }
                    .listStyle(.plain)
                    .onChange(of: review.playingCard) { _, card in
                        if let card { scroll.scrollTo(card, anchor: .center) }
                    }
                }
            }
        }
        .padding(.top, 14)
        .frame(minHeight: 190)
    }

    private func scriptRow(_ card: Card, index: Int, timing: [Step]?, sourceNames: [String: String]) -> some View {
        let playing = review.playingCard == index
        return HStack(alignment: .top, spacing: 16) {
            Button {
                review.play(from: index)
            } label: {
                Image(systemName: playing ? "speaker.wave.2.fill" : "play.circle")
                    .font(.body)
                    .foregroundStyle(playing ? Color.accentColor : Color.secondary)
                    .frame(width: 26)
            }
            .buttonStyle(.borderless)
            .help("Play from card \(index + 1)")
            .accessibilityLabel("Play from card \(index + 1)")
            VStack(alignment: .leading, spacing: 5) {
                let names = card.sources.reduce(into: [String]()) { names, source in
                    let name = source.speaker.flatMap { $0.isEmpty ? nil : $0 } ?? "Unknown speaker"
                    if names.last != name { names.append(name) }
                }
                if !names.isEmpty {
                    Text(names.joined(separator: " → "))
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(.quaternary, in: Capsule())
                }
                HStack(alignment: .top, spacing: 16) {
                    VStack(alignment: .leading, spacing: 5) {
                        Text("Video").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        Text(card.video)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    VStack(alignment: .leading, spacing: 5) {
                        Text("Audio").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        if review.annotations.indices.contains(index) {
                            let output = review.annotations[index].reduce(into: AttributedString()) { result, run in
                                var text = AttributedString(run.text)
                                if run.strike == true { text.strikethroughStyle = .single }
                                if run.splice == true { text.font = .body.monospaced() }
                                result.append(text)
                            }
                            Text(output)
                        } else if !card.audio.isEmpty {
                            Text(card.audio)
                        }
                        cardTiming(timing, sourceNames: sourceNames)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .textSelection(.enabled)
        .padding(.vertical, 7)
        .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20))
        .listRowBackground(playing ? Color.accentColor.opacity(0.16) : Color.clear)
        .contextMenu {
            Button("Play from this card") { review.play(from: index) }
        }
    }

    @ViewBuilder
    private func cardTiming(_ timing: [Step]?, sourceNames: [String: String]) -> some View {
        if let timing {
            if timing.isEmpty { Text("Untimed") }
            ForEach(Array(timing.enumerated()), id: \.offset) { _, step in
                if let key = step.clip_id, let start = step.start, let end = step.end {
                    Label {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(sourceNames[key] ?? "Missing source")
                            Text("\(clock(start, precise: true))–\(clock(end, precise: true))")
                        }
                    } icon: {
                        Image(systemName: "film")
                    }
                    .help("In and out offsets from the start of the source clip")
                } else {
                    Label("\(clock(step.seconds, precise: true)) cue", systemImage: "clock")
                }
            }
        } else {
            Label("Timing unavailable", systemImage: "exclamationmark.circle")
                .foregroundStyle(.orange)
        }
    }

    private func clock(_ seconds: Double, precise: Bool = false) -> String {
        guard seconds.isFinite, seconds >= 0, seconds < Double(Int64.max) else { return "—" }
        return Duration.seconds(seconds).formatted(.time(pattern: .minuteSecond(
            padMinuteToLength: 2, fractionalSecondsLength: precise ? 2 : 0
        )))
    }
}

@main
struct StoryloomApp: App {
    @NSApplicationDelegateAdaptor(StoryloomAppDelegate.self) private var appDelegate
    @StateObject private var review = Review()
    @StateObject private var workbench = Workbench()

    init() {
        let args = CommandLine.arguments
        if args.count == 2, args[1] == "--keychain" { exit(CredentialStore.run()) }
        if args.count == 4, ["--export", "--export-docx"].contains(args[1]) {
            do {
                let project = try JSONDecoder().decode(CutProject.self, from: Data(contentsOf: URL(fileURLWithPath: args[2])))
                let kind: ExportKind = args[1] == "--export" ? .timeline : .word
                try kind.data(for: project).write(to: URL(fileURLWithPath: args[3]), options: .atomic)
                exit(0)
            } catch {
                FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
                exit(1)
            }
        }
        if let existing = NSRunningApplication.runningApplications(withBundleIdentifier: "com.rampantoctopus.storyloom.preview")
            .first(where: { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier && !$0.isTerminated }) {
            existing.activate(options: [])
            exit(0)
        }
    }

    var body: some Scene {
        Window("Storyloom", id: "workbench") {
            WorkbenchView(workbench: workbench)
        }
        .defaultSize(width: 1120, height: 800)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Project…") { workbench.command("new") }.keyboardShortcut("n")
                Button("Open Project…") { workbench.command("open") }.keyboardShortcut("o")
                Divider()
                OpenReviewCommand()
            }
            CommandGroup(replacing: .undoRedo) {
                Button("Undo") { workbench.command("undo") }.keyboardShortcut("z")
                Button("Redo") { workbench.command("redo") }.keyboardShortcut("z", modifiers: [.command, .shift])
            }
            CommandGroup(replacing: .saveItem) {
                Button("Save") { workbench.command("save") }.keyboardShortcut("s")
                Button("Save As…") { workbench.command("saveAs") }.keyboardShortcut("s", modifiers: [.command, .shift])
                Button("Close Project") { workbench.command("close") }.keyboardShortcut("w", modifiers: [.command, .shift])
            }
            CommandGroup(after: .importExport) {
                Menu("Export") {
                    Button("Word Script…") { workbench.command("exportWord") }
                    Button("HTML Script…") { workbench.command("exportHTML") }
                    Button("Timeline XML…") { workbench.command("exportXML") }
                    Button("Selects Reel XML…") { workbench.command("exportSelects") }
                    Divider()
                    Button("Source Transcript…") { workbench.command("exportTranscript") }
                }
            }
            CommandMenu("Playback") {
                Button("Play / Pause") { workbench.command("playPause") }.keyboardShortcut(.return, modifiers: [.command])
                Button("Stop") { workbench.command("stop") }.keyboardShortcut(".")
                Divider()
                Button("Previous Card") { workbench.command("previous") }.keyboardShortcut(.leftArrow, modifiers: [.command, .option])
                Button("Next Card") { workbench.command("next") }.keyboardShortcut(.rightArrow, modifiers: [.command, .option])
            }
            CommandGroup(replacing: .help) {
                Button("Storyloom Help") { workbench.command("help") }
            }
        }
        Window("Script Preview", id: "review") {
            ReviewView(review: review, editProject: workbench.edit)
        }
        .defaultSize(width: 960, height: 700)
    }
}

private struct OpenReviewCommand: View {
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Button("Open Script Preview Window") { openWindow(id: "review") }
    }
}
