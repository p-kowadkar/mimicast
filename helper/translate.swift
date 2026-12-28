// The installed-source initializer can't request downloads. No network fallback.
import Foundation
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

if #available(macOS 26, *) {
    do {
        let job = try JSONDecoder().decode(Job.self, from: FileHandle.standardInput.readDataToEndOfFile())
        let source = Locale.Language(identifier: job.source)
        let target = Locale.Language(identifier: job.target)
        let state = await LanguageAvailability().status(from: source, to: target)
        guard state == .installed else {
            fail(state == .supported ? "missing" : "unsupported")
        }
        let session = TranslationSession(installedSource: source, target: target)
        let requests = job.texts.enumerated().map {
            TranslationSession.Request(sourceText: $0.element, clientIdentifier: String($0.offset))
        }
        var output = [String?](repeating: nil, count: requests.count)
        for response in try await session.translations(from: requests) {
            guard let id = response.clientIdentifier, let index = Int(id),
                  output.indices.contains(index), output[index] == nil else { fail("unaligned") }
            output[index] = response.targetText
        }
        FileHandle.standardOutput.write(try JSONEncoder().encode(output))
    } catch {
        fail("failed")
    }
} else { fail("unsupported") }
