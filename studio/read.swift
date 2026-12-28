// Finds words in one picture with macOS's own text recognition. Nothing leaves the Mac.
import Foundation
import Vision

func fail(_ detail: String) -> Never {
    FileHandle.standardError.write(Data(detail.utf8))
    exit(1)
}

struct Word: Encodable {
    let text: String, x: Double, y: Double, w: Double, h: Double
    init(_ text: String, _ box: CGRect) {
        (self.text, x, y, w, h) = (text, box.minX, 1 - box.maxY, box.width, box.height)
    }
}

let input = FileHandle.standardInput.readDataToEndOfFile()
let wanted = CommandLine.arguments.dropFirst().first ?? "en"
let name = ["ja": "ja-JP", "ko": "ko-KR", "zh": "zh-Hans", "en": "en-US"][wanted] ?? wanted

// Reads upright Japanese, which the older request mostly misses.
@available(macOS 26, *)
func documents() async throws -> [Word] {
    var request = RecognizeDocumentsRequest()
    let language = Locale.Language(identifier: name)
    guard request.supportedRecognitionLanguages.contains(where: { $0.languageCode == language.languageCode }) else { return [] }
    request.textRecognitionOptions.recognitionLanguages = [language]
    return try await request.perform(on: input).flatMap { found in
        found.document.text.lines.map { Word($0.transcript, $0.boundingRegion.boundingBox.cgRect) }
    }
}

func lines() throws -> [Word] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    guard let known = try request.supportedRecognitionLanguages().first(where: { $0.hasPrefix(name) }) else { fail("language") }
    request.recognitionLanguages = [known]
    try VNImageRequestHandler(data: input).perform([request])
    return (request.results ?? []).compactMap { found in found.topCandidates(1).first.map { Word($0.string, found.boundingBox) } }
}

do {
    var words: [Word] = []
    if #available(macOS 26, *) { words = (try? await documents()) ?? [] }
    if words.isEmpty { words = try lines() }
    FileHandle.standardOutput.write(try JSONEncoder().encode(words))
} catch { fail("failed") }
