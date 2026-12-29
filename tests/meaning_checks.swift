// Standalone checks for the local translator. See benchmarks/README.md.
@main
struct MeaningChecks {
    static func main() {
        for (a, b) in [
            ("The bus leaves tomorrow.", "The bus arrives tomorrow."),
            ("Our guests will come.", "Our guests will leave."),
            ("A taxi is departing.", "A taxi is coming."),
            ("I borrowed a bike.", "I lent a bike.")
        ] {
            precondition(Meaning.reversed(a, b) && Meaning.reversed(b, a))
        }
        for (a, b) in [
            ("She leaves soon.", "She will depart soon."),
            ("They come out.", "They leave."),
            ("When we arrive, they leave.", "We arrive."),
            ("I lent you my pen.", "You borrowed my pen."),
            ("The driver lent me a map.", "The passenger borrowed a map."),
            ("We have arrived.", "We came back."),
            ("Come here.", "Is this a departure?"),
            ("", "")
        ] {
            precondition(!Meaning.reversed(a, b) && !Meaning.reversed(b, a))
        }
    }
}
