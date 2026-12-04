import Foundation

struct Source: Codable, Identifiable {
    var id: String { key }
    var key: String
    var name: String
    var path: String?
    var duration: Double
    var frame_rate: String
    var timecode: String?
    var size: Int?

    var url: URL? {
        guard let path, path.hasPrefix("/") else { return nil }
        return URL(fileURLWithPath: path)
    }

    var online: Bool {
        guard let url, let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
              values.isRegularFile == true else { return false }
        return size == nil || size == values.fileSize
    }
}

struct Line: Decodable {
    let sourceKey: String?
    let text: String
    let start: Double
    let end: Double
}

struct Card: Decodable {
    let video: String
    let audio: String
    var sources: [Line]
    let seconds: Double?
    let unresolved: Bool?
    let media: LegacyMedia?
}

struct LegacyMedia: Decodable {
    let name: String
    let frameRate: String
    let timecode: String?
}

struct Step: Encodable {
    var clip_id: String?
    var start: Double?
    var end: Double?
    var seconds: Double = 0
    var cue = ""
    var card: Int
}

struct CutProject: Decodable {
    let version: Int
    var sources: [Source]
    let cards: [Card]

    private enum CodingKeys: String, CodingKey { case version, source, sources, cards }
    private struct LegacySource: Decodable {
        let name: String
        let duration: Double
        let frame_rate: String
        let timecode: String?
        let path: String?
        let size: Int?
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        version = try fields.decode(Int.self, forKey: .version)
        let decoded = try fields.decode([Card].self, forKey: .cards)
        switch version {
        case 1:
            let old = try fields.decode(LegacySource.self, forKey: .source)
            let source = Source(key: "legacy-source", name: old.name, path: old.path, duration: old.duration,
                                frame_rate: old.frame_rate, timecode: old.timecode, size: old.size)
            sources = [source]
            cards = decoded.map { card in
                var updated = card
                if card.media?.name == source.name && card.media?.frameRate == source.frame_rate &&
                    card.media?.timecode == source.timecode {
                    updated.sources = card.sources.map {
                        Line(sourceKey: source.key, text: $0.text, start: $0.start, end: $0.end)
                    }
                }
                return updated
            }
        case 2:
            sources = try fields.decode([Source].self, forKey: .sources)
            cards = decoded
        default:
            throw StoryloomError("This project version is unsupported.")
        }
        guard !sources.isEmpty, Set(sources.map(\.id)).count == sources.count else {
            throw StoryloomError("The project must contain uniquely identified sources.")
        }
    }

    func steps(includeUntimed: Bool) throws -> [Step] {
        var steps: [Step] = []
        for (index, card) in cards.enumerated() {
            if card.unresolved == true { throw StoryloomError("Card \(index + 1) has missing source lines.") }
            if card.sources.isEmpty {
                let seconds = card.seconds ?? 0
                guard seconds.isFinite, seconds >= 0 else { throw StoryloomError("Invalid cue duration.") }
                if seconds > 0 || includeUntimed {
                    let cue = [card.video, card.audio].first { !$0.isEmpty } ?? "Unrecorded cue"
                    steps.append(Step(seconds: seconds, cue: cue, card: index))
                }
                continue
            }
            for line in card.sources where line.end > line.start {
                guard line.start >= 0, let source = sources.first(where: { $0.key == line.sourceKey }), source.online else {
                    throw StoryloomError("Relink the source for card \(index + 1).")
                }
                if let last = steps.indices.last, steps[last].card == index, steps[last].clip_id == source.key,
                   let end = steps[last].end, abs(line.start - end) < 0.025 {
                    steps[last].end = line.end
                } else {
                    steps.append(Step(clip_id: source.key, start: line.start, end: line.end, card: index))
                }
            }
        }
        return steps
    }
}

struct StoryloomError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

enum XMLExport {
    private struct Request: Encodable {
        let sources: [Source]
        let steps: [Step]
    }

    static func data(project: CutProject) throws -> Data {
        let steps = try project.steps(includeUntimed: true)
        let keys = Set(steps.compactMap(\.clip_id))
        guard let resources = Bundle.main.resourceURL,
              let interpreter = Bundle.main.object(forInfoDictionaryKey: "StoryloomPython") as? String else {
            throw StoryloomError("The local XML exporter has not been configured.")
        }
        let input = try JSONEncoder().encode(Request(sources: project.sources.filter { keys.contains($0.key) }, steps: steps))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let inputURL = directory.appendingPathComponent("request.json")
        let errorURL = directory.appendingPathComponent("error.txt")
        try input.write(to: inputURL)
        try Data().write(to: errorURL)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: interpreter)
        process.arguments = ["-B", "-m", "backend.native_export"]
        process.currentDirectoryURL = resources
        process.standardInput = try FileHandle(forReadingFrom: inputURL)
        process.standardError = try FileHandle(forWritingTo: errorURL)
        let output = Pipe()
        process.standardOutput = output
        try process.run()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            let error = try? String(contentsOf: errorURL, encoding: .utf8)
            throw StoryloomError(error?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "XML export failed.")
        }
        return data
    }
}
