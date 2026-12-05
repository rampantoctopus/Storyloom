import Foundation
import JavaScriptCore

struct Source: Codable, Identifiable {
    var id: String { key }
    var key: String
    var name: String
    var path: String?
    var duration: Double
    var frame_rate: String
    var timecode: String?
    var size: Int?
    var transcriptOnly: Bool? = nil

    var frameRateLabel: String {
        let parts = frame_rate.split(separator: "/")
        if parts.count == 2, let numerator = Double(parts[0]),
           let denominator = Double(parts[1]), denominator > 0 {
            return (numerator / denominator).formatted(.number.precision(.fractionLength(0...3))) + " fps"
        }
        return frame_rate + " fps"
    }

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

struct TimedWord: Codable {
    let text: String
    let start: Double
    let end: Double
}

struct TranscriptMark: Codable {
    let kind: String?
}

struct Line: Codable {
    var speaker: String? = nil
    let sourceKey: String?
    let text: String
    let start: Double
    let end: Double
    var words: [TimedWord]? = nil
    var untimed: Bool? = nil
    var id: Int? = nil
    var speaker_group: String? = nil
    var speaker_number: Int? = nil
    var ignored: Bool? = nil
    var marks: [TranscriptMark]? = nil
}

struct PaperStrike: Codable {
    let start: Int
    let end: Int
}

struct StruckText: Codable {
    let text: String
    let offset: Int?
}

struct WordCut: Codable {
    let text: String?
    let sourceKey: String
    let start: Double
    let end: Double
}

struct ScriptRun: Codable {
    let text: String
    var strike: Bool? = nil
    var splice: Bool? = nil
}

private struct WordScript: Encodable {
    struct Row: Encodable {
        let video: String
        let audio_runs: [[ScriptRun]]
    }
    let title: String
    let rows: [Row]
}

struct Card: Codable {
    var video: String
    let audio: String
    var sources: [Line]
    let seconds: Double?
    let unresolved: Bool?
    let media: LegacyMedia?
    let cuts: [WordCut]?
    let paperStrikes: [PaperStrike]?
    let struckText: [StruckText]?
    var requiredText: Bool? = nil

    private var validPaperStrikes: [PaperStrike] {
        let length = audio.utf16.count
        return (paperStrikes ?? []).filter { $0.start >= 0 && $0.end > $0.start && $0.end <= length }
            .sorted { $0.start < $1.start }
    }

    private var paperEditNote: String {
        let text = audio as NSString
        let quotes = validPaperStrikes.map {
            "“" + text.substring(with: NSRange(location: $0.start, length: $0.end - $0.start)) + "”"
        }
        return quotes.isEmpty ? "" : "Proposed cut. Review this card and remove the struck wording: " + quotes.joined(separator: ", ")
    }

    func steps(at index: Int, includeUntimed: Bool) throws -> [Step] {
        if unresolved == true { throw StoryloomError("Card \(index + 1) has missing source lines.") }
        if sources.isEmpty {
            let duration = seconds ?? 0
            guard duration.isFinite, duration >= 0 else { throw StoryloomError("Invalid cue duration.") }
            guard duration > 0 || includeUntimed else { return [] }
            let cue = [video, audio].first { !$0.isEmpty } ?? "Unrecorded cue"
            return [Step(seconds: duration, cue: cue, card: index, paper_edit: paperEditNote)]
        }

        var steps: [Step] = []
        for line in sources where line.untimed != true && line.end > line.start {
            guard line.start >= 0, let key = line.sourceKey else {
                throw StoryloomError("Relink the source for card \(index + 1).")
            }
            var ranges = [(line.start, line.end)]
            let sourceCuts = (cuts ?? []).filter { $0.sourceKey == key }
            for cut in sourceCuts {
                guard cut.start.isFinite, cut.end.isFinite, cut.start >= 0, cut.end > cut.start else {
                    throw StoryloomError("Card \(index + 1) has an invalid word cut.")
                }
                ranges = ranges.flatMap { start, end -> [(Double, Double)] in
                    if cut.end <= start || cut.start >= end { return [(start, end)] }
                    return [(start, min(end, cut.start)), (max(start, cut.end), end)].filter { $0.1 > $0.0 }
                }
            }
            for (start, end) in ranges {
                let cutIn = sourceCuts.contains { abs($0.end - start) < 0.000001 }
                let cutOut = sourceCuts.contains { abs($0.start - end) < 0.000001 }
                if let last = steps.indices.last, steps[last].clip_id == key,
                   let previousEnd = steps[last].end, !steps[last].cut_out, !cutIn, abs(start - previousEnd) < 0.000001 {
                    steps[last].end = end
                    steps[last].cut_out = cutOut
                } else {
                    steps.append(Step(clip_id: key, start: start, end: end, card: index, cut_in: cutIn, cut_out: cutOut))
                }
            }
        }
        if !steps.isEmpty { steps[0].paper_edit = paperEditNote }
        return steps
    }
}

struct LegacyMedia: Codable {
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
    var cut_in = false
    var cut_out = false
    var paper_edit = ""

    var duration: Double {
        if let start, let end { return end - start }
        return seconds
    }
}

struct CutProject: Decodable {
    let version: Int
    var sources: [Source]
    let cards: [Card]
    let lines: [Line]
    let excludedSpeakerKeys: [String]

    private enum CodingKeys: String, CodingKey { case version, source, sources, cards, lines, excludedSpeakerKeys }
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
        let decoded = try fields.decode([Card].self, forKey: .cards).map { card in
            guard card.sources.isEmpty else { return card }
            var updated = card
            updated.video = card.video.replacingOccurrences(
                of: #"\bunrecorded\s+(?:VO\b|voice[ -]?over\b)"#, with: "Proposed VO",
                options: [.regularExpression, .caseInsensitive])
            return updated
        }
        let transcript = try fields.decodeIfPresent([Line].self, forKey: .lines) ?? []
        excludedSpeakerKeys = try fields.decodeIfPresent([String].self, forKey: .excludedSpeakerKeys) ?? []
        switch version {
        case 1:
            let old = try fields.decode(LegacySource.self, forKey: .source)
            let source = Source(key: "legacy-source", name: old.name, path: old.path, duration: old.duration,
                                frame_rate: old.frame_rate, timecode: old.timecode, size: old.size)
            sources = [source]
            lines = transcript.map {
                Line(speaker: $0.speaker, sourceKey: source.key, text: $0.text, start: $0.start, end: $0.end, words: $0.words)
            }
            cards = decoded.map { card in
                var updated = card
                if card.media?.name == source.name && card.media?.frameRate == source.frame_rate &&
                    card.media?.timecode == source.timecode {
                    updated.sources = card.sources.map {
                        Line(speaker: $0.speaker, sourceKey: source.key, text: $0.text, start: $0.start, end: $0.end, words: $0.words)
                    }
                }
                return updated
            }
        case 2:
            sources = try fields.decode([Source].self, forKey: .sources)
            cards = decoded
            lines = transcript
        default:
            throw StoryloomError("This project version is unsupported.")
        }
        guard Set(sources.map(\.id)).count == sources.count else {
            throw StoryloomError("The project must contain uniquely identified sources.")
        }
    }

    func steps(includeUntimed: Bool, from firstCard: Int = 0) throws -> [Step] {
        var steps: [Step] = []
        let sourcesByKey = Dictionary(uniqueKeysWithValues: sources.map { ($0.key, $0) })
        var checked = Set<String>()
        for (index, card) in cards.enumerated().dropFirst(max(0, firstCard)) {
            var playable = card
            playable.sources = card.sources.filter { line in
                line.untimed != true && sourcesByKey[line.sourceKey ?? ""]?.transcriptOnly != true
            }
            let cardSteps = try playable.steps(at: index, includeUntimed: includeUntimed)
            for key in cardSteps.compactMap(\.clip_id) where checked.insert(key).inserted {
                guard sourcesByKey[key]?.online == true else {
                    throw StoryloomError("Relink the source for card \(index + 1).")
                }
            }
            steps.append(contentsOf: cardSteps)
        }
        return steps
    }
}

struct StoryloomError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

enum ProjectExport {
    private struct Request: Encodable {
        struct Draft: Encodable {
            let cards: [Card]
            let lines: [Line]
            let transcript_only_keys: [String]
        }
        let sources: [Source]
        let draft: Draft
    }

    static func xml(project: CutProject) throws -> Data {
        try render(Request(sources: project.sources, draft: Request.Draft(cards: project.cards, lines: project.lines,
                              transcript_only_keys: project.sources.filter { $0.transcriptOnly == true }.map(\.key))))
    }

    static func annotationRuns(project: CutProject) throws -> [[ScriptRun]] {
        struct Inputs: Encodable {
            let cards: [Card]
            let lines: [Line]
            let sources: [Source]
            let excludedSpeakerKeys: [String]
        }
        guard let resources = Bundle.main.resourceURL, let context = JSContext() else {
            throw StoryloomError("The script annotation engine is unavailable.")
        }
        let script = try String(contentsOf: resources.appendingPathComponent("backend/editor-model.js"), encoding: .utf8)
        context.evaluateScript(script)
        let input = try JSONEncoder().encode(Inputs(cards: project.cards, lines: project.lines, sources: project.sources,
                                                    excludedSpeakerKeys: project.excludedSpeakerKeys))
        let annotate = context.evaluateScript("""
            (value => {
                const input = JSON.parse(value)
                return JSON.stringify(StoryloomModel.scriptAnnotations(
                    input.cards, input.lines, input.sources, new Set(input.excludedSpeakerKeys)))
            })
            """)
        guard let result = annotate?.call(withArguments: [String(decoding: input, as: UTF8.self)]),
              context.exception == nil, !result.isUndefined, let json = result.toString() else {
            throw StoryloomError("Storyloom could not annotate the script.")
        }
        return try JSONDecoder().decode([[ScriptRun]].self, from: Data(json.utf8))
    }

    static func word(project: CutProject) throws -> Data {
        let names = Dictionary(uniqueKeysWithValues: project.sources.map { ($0.key, $0.name) })
        let annotations = try annotationRuns(project: project)
        let rows = project.cards.enumerated().map { index, card in
            let speakers = card.sources.reduce(into: [String]()) { labels, line in
                let value = line.speaker?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let speaker = value.isEmpty ? "Unknown speaker" : value
                if labels.last != speaker { labels.append(speaker) }
            }
            var audio: [[ScriptRun]] = speakers.isEmpty ? [] : [[.init(text: speakers.joined(separator: " → "))]]
            let spoken = annotations[index]
            if !spoken.isEmpty { audio.append(spoken) }
            if let timing = try? card.steps(at: index, includeUntimed: false) {
                for step in timing {
                    if let key = step.clip_id, let start = step.start, let end = step.end {
                        let range = String(format: "%.3f–%.3f s from clip start", start, end)
                        audio.append([.init(text: "\(names[key] ?? "Missing source") · \(range)")])
                    } else {
                        audio.append([.init(text: "Cue · \(step.seconds.formatted()) s")])
                    }
                }
            } else {
                audio.append([.init(text: "Timing unavailable")])
            }
            return WordScript.Row(video: card.video, audio_runs: audio)
        }
        return try render(WordScript(title: "Storyloom — Two-column script", rows: rows), arguments: ["docx"])
    }

    private static func render(_ request: some Encodable, arguments: [String] = []) throws -> Data {
        guard let resources = Bundle.main.resourceURL,
              let interpreter = Bundle.main.object(forInfoDictionaryKey: "StoryloomPython") as? String else {
            throw StoryloomError("The local exporter has not been configured.")
        }
        let input = try JSONEncoder().encode(request)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let inputURL = directory.appendingPathComponent("request.json")
        let outputURL = directory.appendingPathComponent("export")
        let errorURL = directory.appendingPathComponent("error.txt")
        try input.write(to: inputURL)
        try Data().write(to: outputURL)
        try Data().write(to: errorURL)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: interpreter)
        process.arguments = ["-B", "-m", "backend.native_export"] + arguments
        process.currentDirectoryURL = resources
        process.standardInput = try FileHandle(forReadingFrom: inputURL)
        process.standardOutput = try FileHandle(forWritingTo: outputURL)
        process.standardError = try FileHandle(forWritingTo: errorURL)
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else {
            let error = try? String(contentsOf: errorURL, encoding: .utf8)
            let message = error?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            throw StoryloomError(message.isEmpty ? "Export failed." : message)
        }
        return try Data(contentsOf: outputURL)
    }
}
