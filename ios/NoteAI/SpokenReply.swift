import Foundation

enum SpokenReply {
    static func plainText(_ markdown: String) -> String? {
        let body = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .replacingOccurrences(
                of: #"(?ms)^[ \t]*(\x60{3,}|~{3,})[^\n]*(?:\n.*?(?:^[ \t]*\1[ \t]*$|\z)|\z)"#,
                with: "", options: .regularExpression
            )
            .replacingOccurrences(of: #"(?m)^[ \t]*(?:>[ \t]*)+"#, with: "", options: .regularExpression)
            .replacingOccurrences(
                of: #"(?m)^[ \t]{0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$"#,
                with: "$1", options: .regularExpression
            )
            .replacingOccurrences(
                of: #"(?m)^[ \t]*(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|=+)[ \t]*$"#,
                with: "", options: .regularExpression
            )
            .replacingOccurrences(
                of: #"(?m)^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?"#,
                with: "", options: .regularExpression
            )
            .replacingOccurrences(of: #"!?\[\[([^\]\n]+)\]\]"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"!\[([^\]\n]*)\]\([^\n)]*\)"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: #"~~[^~\n]+~~"#, with: "", options: .regularExpression)

        let lines = body.split(separator: "\n").map { line in
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard trimmed.hasPrefix("|"), trimmed.hasSuffix("|") else { return trimmed }
            if trimmed.range(of: #"^[|:\-\s]+$"#, options: .regularExpression) != nil { return "" }
            return trimmed.split(separator: "|").map { $0.trimmingCharacters(in: .whitespaces) }
                .joined(separator: ", ")
        }.joined(separator: "\n")
        let parsed = try? AttributedString(
            markdown: lines,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )
        let plain = parsed.map { String($0.characters) } ?? lines
        let text = plain.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !text.isEmpty else { return nil }
        guard text.count > 220 else { return text }

        let prefix = text.prefix(219)
        let boundary = prefix.lastIndex(where: \.isWhitespace) ?? prefix.endIndex
        return String(prefix[..<boundary]) + "…"
    }
}
