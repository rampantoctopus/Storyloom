import AppKit
import AVKit
import AVFoundation
import SwiftUI
import UniformTypeIdentifiers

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

    func open(_ url: URL) {
        stop()
        do {
            let opened = try JSONDecoder().decode(CutProject.self, from: Data(contentsOf: url))
            project = opened
            title = url.lastPathComponent
            let offline = opened.sources.filter { !$0.online }.count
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
                let steps = try project.steps(includeUntimed: false).filter { $0.card >= card }
                guard !steps.isEmpty else { throw StoryloomError("There are no timed cards to play.") }
                for step in steps {
                    try Task.checkCancellation()
                    playingCard = step.card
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

    func export() {
        guard let project else { return }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.xml]
        panel.nameFieldStringValue = "storyloom-rough-cut.xml"
        guard panel.runModal() == .OK, let destination = panel.url else { return }
        exporting = true
        Task {
            defer { exporting = false }
            do {
                try await Task.detached {
                    try XMLExport.data(project: project).write(to: destination, options: .atomic)
                }.value
                status = "Exported \(destination.lastPathComponent)."
            } catch {
                status = error.localizedDescription
            }
        }
    }
}

struct ReviewView: View {
    @ObservedObject var review: Review

    var body: some View {
        VSplitView {
            VStack(alignment: .leading, spacing: 12) {
                Text(review.title).font(.title2.weight(.semibold))
                HStack(alignment: .top, spacing: 16) {
                    ZStack {
                        VideoPlayer(player: review.player)
                        if let cue = review.cue {
                            Text(cue)
                                .font(.title3)
                                .foregroundStyle(.white)
                                .padding(24)
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .background(.black)
                        }
                    }
                    .frame(minWidth: 350, minHeight: 170)
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Sources").font(.headline)
                        ScrollView {
                            ForEach(review.project?.sources ?? []) { source in
                                HStack {
                                    VStack(alignment: .leading) {
                                        Text(source.name).lineLimit(2)
                                        Text(source.online ? source.frame_rate + " fps" : "Offline")
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Button("Relink…") { review.relink(source) }
                                }
                            }
                        }
                    }
                    .frame(width: 245)
                }
            }
            .padding()
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Video").frame(maxWidth: .infinity, alignment: .leading)
                    Text("Audio").frame(maxWidth: .infinity, alignment: .leading)
                }.font(.headline)
                List {
                    ForEach(Array((review.project?.cards ?? []).enumerated()), id: \.offset) { index, card in
                        HStack(alignment: .top) {
                            Text(card.video).frame(maxWidth: .infinity, alignment: .leading)
                            Text(card.audio).frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .textSelection(.enabled)
                        .padding(.vertical, 5)
                        .listRowBackground(review.playingCard == index ? Color.accentColor.opacity(0.17) : Color.clear)
                        .contextMenu {
                            Button("Play from this card") { review.play(from: index) }
                        }
                    }
                }.listStyle(.plain)
                Text(review.status).font(.callout).foregroundStyle(.secondary)
            }
            .padding()
            .frame(minHeight: 190)
        }
        .frame(minWidth: 720, minHeight: 510)
        .toolbar {
            Button("Open Project…", systemImage: "folder") { review.chooseProject() }
                .keyboardShortcut("o")
            Button("Play Script", systemImage: "play.fill") { review.play() }.disabled(review.project == nil)
            Button("Stop", systemImage: "stop.fill") { review.stop() }.disabled(review.playingCard == nil)
            Button("Export XML…", systemImage: "square.and.arrow.up") { review.export() }
                .disabled(review.project == nil || review.exporting)
        }
        .onOpenURL { review.open($0) }
    }
}

@main
struct StoryloomApp: App {
    @StateObject private var review = Review()

    init() {
        let args = CommandLine.arguments
        if args.count == 4, args[1] == "--export" {
            do {
                let project = try JSONDecoder().decode(CutProject.self, from: Data(contentsOf: URL(fileURLWithPath: args[2])))
                try XMLExport.data(project: project).write(to: URL(fileURLWithPath: args[3]), options: .atomic)
                exit(0)
            } catch {
                FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
                exit(1)
            }
        }
    }

    var body: some Scene {
        WindowGroup {
            ReviewView(review: review)
        }
        .defaultSize(width: 960, height: 700)
    }
}
