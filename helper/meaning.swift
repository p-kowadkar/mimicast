import Foundation

// Two sentences can be very close in the embedding even when the action is reversed.
// Compare the English readings only. Never splice translated words into a dub.
enum Meaning {
    private static let departures: Set<String> = ["leave", "leaves", "leaving", "depart", "departs", "departed", "departing"]
    private static let arrivals: Set<String> = ["come", "comes", "came", "coming", "arrive", "arrives", "arrived", "arriving"]
    private static let lending: Set<String> = ["lend", "lends", "lent", "lending"]
    private static let borrowing: Set<String> = ["borrow", "borrows", "borrowed", "borrowing"]

    static func reversed(_ intended: String, _ heard: String) -> Bool {
        func words(_ sentence: String) -> [String] {
            sentence.lowercased().split { !$0.isLetter && $0 != "'" }.map(String.init)
        }
        let a = words(intended), b = words(heard)
        func opposite(_ first: Set<String>, _ second: Set<String>) -> Bool {
            func side(_ tokens: [String]) -> Int {
                let left = !first.isDisjoint(with: tokens), right = !second.isDisjoint(with: tokens)
                return left == right ? 0 : (left ? 1 : -1)
            }
            return side(a) * side(b) == -1
        }
        // "Come out" and "come back" are ambiguous. A change of subject can reverse the verb legitimately.
        if !a.contains("out"), !b.contains("out"), !a.contains("back"), !b.contains("back"),
           opposite(departures, arrivals) { return true }
        guard let subject = a.first, subject == b.first, ["i", "you", "he", "she", "we", "they"].contains(subject)
        else { return false }
        return opposite(lending, borrowing)
    }
}
