// The installed-source initializer can't request downloads. No network fallback.
import Foundation
import NaturalLanguage
import Translation

struct Job: Decodable {
    let source: String
    let target: String
    let texts: [String]
}

func fail(_ detail: String) -> Never {
    FileHandle.standardError.write(Data(detail.utf8))
    exit(1)
}

@available(macOS 26, *)
func translate(_ texts: [String], _ source: String, _ target: String) async throws -> [String] {
    if texts.isEmpty { return [] }
    let session = TranslationSession(installedSource: Locale.Language(identifier: source),
                                     target: Locale.Language(identifier: target))
    let requests = texts.enumerated().map {
        TranslationSession.Request(sourceText: $0.element, clientIdentifier: String($0.offset))
    }
    var output = [String?](repeating: nil, count: texts.count)
    for response in try await session.translations(from: requests) {
        guard let id = response.clientIdentifier, let index = Int(id),
              output.indices.contains(index), output[index] == nil else { fail("unaligned") }
        output[index] = response.targetText
    }
    guard output.allSatisfy({ $0 != nil }) else { fail("unaligned") }
    return output.map { $0! }
}

@available(macOS 26, *)
func installed(_ source: String, _ target: String) async -> LanguageAvailability.Status {
    await LanguageAvailability().status(from: Locale.Language(identifier: source),
                                        to: Locale.Language(identifier: target))
}

// Japanese and Korean straight into Hindi sometimes changes the meaning. English is steadier, so it is the
// check: where the Hindi says something else, the line goes through English. Very short lines stay direct,
// because an exclamation or an offer loses more on the way through English than it gains.
@available(macOS 26, *)
func checked(_ job: Job) async throws -> [String] {
    let long = job.texts.indices.filter { job.texts[$0].filter(\.isLetter).count >= 6 }
    guard ["ja", "ko"].contains(job.source), job.target == "hi", !long.isEmpty,
          let sense = NLEmbedding.sentenceEmbedding(for: .english),
          await installed(job.source, "en") == .installed, await installed("en", "hi") == .installed,
          await installed("hi", "en") == .installed
    else { return try await translate(job.texts, job.source, job.target) }
    async let straight = translate(job.texts, job.source, "hi")
    async let english = translate(long.map { job.texts[$0] }, job.source, "en")
    var output = try await straight
    let meant = try await english
    let said = try await translate(long.map { output[$0] }, "hi", "en")
    let wrong = long.indices.filter { sense.distance(between: meant[$0].lowercased(), and: said[$0].lowercased()) > 0.55 }
    for (index, text) in zip(wrong, try await translate(wrong.map { meant[$0] }, "en", "hi")) {
        output[long[index]] = text
    }
    return output
}

if #available(macOS 26, *) {
    do {
        let job = try JSONDecoder().decode(Job.self, from: FileHandle.standardInput.readDataToEndOfFile())
        let state = await installed(job.source, job.target)
        guard state == .installed else {
            fail(state == .supported ? "missing" : "unsupported")
        }
        FileHandle.standardOutput.write(try JSONEncoder().encode(try await checked(job)))
    } catch {
        fail("failed")
    }
} else { fail("unsupported") }
