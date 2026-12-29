// The installed-source initializer can't request downloads. No network fallback.
import Foundation
import NaturalLanguage
import Translation

enum TranslationFailure: Error { case unaligned }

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
              output.indices.contains(index), output[index] == nil else { throw TranslationFailure.unaligned }
        output[index] = response.targetText
    }
    guard output.allSatisfy({ $0 != nil }) else { throw TranslationFailure.unaligned }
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
    async let english = try? translate(long.map { job.texts[$0] }, job.source, "en")
    var output = try await straight
    // A missing or interrupted optional check must not discard a valid direct translation.
    guard let meant = await english,
          let said = try? await translate(long.map { output[$0] }, "hi", "en") else { return output }
    let wrong = long.indices.filter {
        Meaning.reversed(meant[$0], said[$0]) ||
            sense.distance(between: meant[$0].lowercased(), and: said[$0].lowercased()) > 0.55
    }
    guard let revised = try? await translate(wrong.map { meant[$0] }, "en", "hi") else { return output }
    for (index, text) in zip(wrong, revised) {
        let replacement = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !replacement.isEmpty && replacement.unicodeScalars.count <= 1000 {
            output[long[index]] = replacement
        }
    }
    return output
}

@main
struct Translator {
    static func main() async {
        guard #available(macOS 26, *) else { fail("unsupported") }
        do {
            let job = try JSONDecoder().decode(Job.self, from: FileHandle.standardInput.readDataToEndOfFile())
            let state = await installed(job.source, job.target)
            guard state == .installed else {
                fail(state == .supported ? "missing" : "unsupported")
            }
            FileHandle.standardOutput.write(try JSONEncoder().encode(try await checked(job)))
        } catch TranslationFailure.unaligned {
            fail("unaligned")
        } catch {
            fail("failed")
        }
    }
}
