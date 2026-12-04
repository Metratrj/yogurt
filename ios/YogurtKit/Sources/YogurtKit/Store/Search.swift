import Foundation

public struct SearchHit: Sendable, Identifiable, Hashable {
    public enum Field: String, Sendable, Codable { case title, attendees, mine, summary, transcript }
    public var meetingId: String
    public var title: String
    /// where the words were found, preferring the field that put the meeting in its tier
    public var field: Field
    /// a few words around the match, from that field
    public var snippet: String
    /// the matched words within `snippet`, to show in bold
    public var highlights: [Range<String.Index>]
    public var id: String { meetingId }
}

// Private-use characters mark matches, so nothing a person types can be taken for a marker.
private let open = "\u{E000}", close = "\u{E001}"
private let fields: [SearchHit.Field] = [.title, .attendees, .mine, .summary, .transcript]

extension Store {
    /// The same ranking used by the search screen and local Ask.
    public func search(_ text: String, limit: Int) -> [SearchHit] {
        guard ftsQuery(text) != nil else { return [] }
        return (try? searchResults(MeetingSearch(text: text), limit: limit).rows.compactMap(\.hit)) ?? []
    }

    func reindex(_ ids: Set<String>) throws {
        for id in ids {
            try db.run("DELETE FROM search_attendees WHERE meeting_id = ?", [.text(id)])
            guard let meeting = try db.query("SELECT title, attendees FROM meetings WHERE id = ?", [.text(id)]).first else {
                try db.run("DELETE FROM search WHERE rowid = (SELECT rowid FROM search_documents WHERE meeting_id = ?)", [.text(id)])
                try db.run("DELETE FROM search_documents WHERE meeting_id = ?", [.text(id)])
                continue
            }
            let title = searchText(meeting[0].string ?? "")
            let document = try db.query("""
                INSERT INTO search_documents (meeting_id, title_key) VALUES (?, ?)
                ON CONFLICT (meeting_id) DO UPDATE SET title_key = excluded.title_key RETURNING rowid
                """, [.text(id), .text(title.searchKey)])[0][0]
            let attendees = try JSONDecoder().decode([Attendee].self, from: Data((meeting[1].string ?? "[]").utf8))
            let names = try indexAttendees(attendees, meetingID: id)
            try db.run("INSERT OR REPLACE INTO search (rowid, meeting_id, title, attendees, mine, summary, transcript) VALUES (?, ?, ?, ?, ?, ?, ?)",
                       [document, .text(id), .text(title), .text(searchText(names))] + indexedBody(id))
        }
    }

    private func indexedBody(_ id: String) throws -> [SQLValue] {
        let notes = try db.query("SELECT mine, summary FROM notes WHERE meeting_id = ?", [.text(id)]).first
        let transcript = try db.query("SELECT text FROM segments WHERE meeting_id = ? ORDER BY idx", [.text(id)])
            .compactMap { $0[0].string }.joined(separator: "\n")
        return [notes?[0].string ?? "", notes?[1].string ?? "", transcript].map { .text(searchText($0, lineSeparator: "\n")) }
    }

    /// Version 4 stored only spaces between headings and body lines in its FTS copy.
    func refreshSnippetLines() throws {
        for row in try db.query("SELECT rowid, meeting_id FROM search_documents") {
            try db.run("UPDATE search SET mine = ?, summary = ?, transcript = ? WHERE rowid = ?", indexedBody(row[1].string!) + [row[0]])
        }
    }

    private func indexAttendees(_ attendees: [Attendee], meetingID: String) throws -> String {
        var words: [String] = []
        for attendee in attendees where !attendee.isRoom {
            let email = attendee.email?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            let name = attendee.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let key = email.isEmpty ? name.lowercased() : email
            guard !key.isEmpty else { continue }
            let address = email.split(separator: "@", omittingEmptySubsequences: false)
            let domain = address.count == 2 && address.allSatisfy { !$0.isEmpty } ? String(address[1]) : nil
            let contact = email.isEmpty ? nil : try db.query("""
                SELECT nullif(trim(display_name), '') FROM people WHERE lower(trim(email)) = ?
                ORDER BY email LIMIT 1
                """, [.text(email)]).first?[0].string
            let label = contact ?? (name.isEmpty ? nil : name)
            try db.run("""
                INSERT INTO search_attendees (meeting_id, person_key, name, domain) VALUES (?, ?, ?, ?)
                ON CONFLICT (meeting_id, person_key) DO UPDATE SET name = coalesce(name, excluded.name)
                """, [.text(meetingID), .text(key), .of(label), .of(domain)])
            if let contact, contact != name { words.append(contact) }
            words.append(contentsOf: [name, email])
        }
        return words.joined(separator: " ")
    }
}

extension String {
    var searchKey: String {
        folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: Locale(identifier: "en_US_POSIX"))
    }
}

/// Clean before indexing so SQLite's snippets and highlights refer to the same visible characters.
private func searchText(_ text: String, lineSeparator: String = " ") -> String {
    var result = ""
    var previousListFragment = false
    for block in markdownBlocks(text) {
        let inline: String, listItem: Bool
        switch block {
        case .heading(_, let text), .paragraph(let text): (inline, listItem) = (text, false)
        case .bullet(_, let text), .numbered(_, _, let text), .task(_, _, let text): (inline, listItem) = (text, true)
        case .rule: previousListFragment = false; continue
        }
        let parsed = try? AttributedString(markdown: inline, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
        let clean = (parsed.map { String($0.characters) } ?? inline)
            .split(whereSeparator: \.isNewline)
            .map { $0.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
            .filter { !$0.isEmpty }.joined(separator: lineSeparator)
        guard !clean.isEmpty else { continue }
        if !result.isEmpty {
            // Consecutive lowercase list fragments can continue the same unfinished sentence.
            let continued = previousListFragment && listItem && clean.first?.isLowercase == true
            result += continued ? " " : lineSeparator
        }
        result += clean
        previousListFragment = listItem && clean.last?.isPunctuation == false
    }
    return result.replacingOccurrences(of: open, with: "").replacingOccurrences(of: close, with: "")
}

/// Each word as an FTS5 string ("" escapes a quote), so nothing in it is read as syntax; the last is a prefix.
/// Words with no letters or digits match nothing in the index and are dropped.
func ftsQuery(_ query: String) -> String? {
    let words = query.split(whereSeparator: \.isWhitespace).filter { $0.contains { $0.isLetter || $0.isNumber } }
    guard !words.isEmpty else { return nil }
    return words.enumerated().map { i, w in
        "\"" + w.replacingOccurrences(of: "\"", with: "\"\"") + "\"" + (i == words.count - 1 ? "*" : "")
    }.joined(separator: " ")
}

/// Keep the first marked word visible even when a long word precedes it on the result's single line.
private func excerpt(_ marked: String) -> (String, [Range<String.Index>]) {
    guard let match = marked.range(of: open) else { return ("", []) }
    let leadingLimit = 20
    let prefix = marked[..<match.lowerBound].suffix(leadingLimit + 1)
    let lineStart = prefix.lastIndex(where: \.isNewline).map { marked.index(after: $0) } ?? prefix.startIndex
    var begin = match.lowerBound
    for word in marked[lineStart..<begin].split(whereSeparator: \.isWhitespace).suffix(3).reversed() {
        guard marked.distance(from: word.startIndex, to: match.lowerBound) <= leadingLimit else { break }
        begin = word.startIndex
    }
    var spaces = 0
    let end = marked[match.lowerBound...].firstIndex { ch in
        if ch == " " { spaces += 1 }
        return ch.isNewline || spaces == 9
    } ?? marked.endIndex
    var plain = begin > marked.startIndex ? "…" : ""
    var start: Int?, spans: [(Int, Int)] = []
    for ch in marked[begin..<end] {
        if String(ch) == open { start = plain.utf16.count }
        else if String(ch) == close, let s = start { spans.append((s, plain.utf16.count)); start = nil }
        else { plain.append(ch) }
    }
    // A quoted FTS phrase can span the line break at which the excerpt ends.
    if let start { spans.append((start, plain.utf16.count)) }
    if end < marked.endIndex && marked[end] == " " { plain.append("…") }
    // offsets while building, indices only into the finished string
    return (plain, spans.map { String.Index(utf16Offset: $0.0, in: plain)..<String.Index(utf16Offset: $0.1, in: plain) })
}

public struct SearchResult: Identifiable, Sendable {
    public let meeting: Meeting
    public let hit: SearchHit?
    public var id: String { meeting.id }
}

public struct SearchPage: Sendable {
    public let rows: [SearchResult]
    public let total: Int
}

extension Store {
    public func searchResults(_ query: MeetingSearch, limit: Int, offset: Int = 0, now: Date = .now) throws -> SearchPage {
        let expression = ftsQuery(query.words)
        guard limit > 0, offset >= 0, expression != nil || query.words.isEmpty else { return SearchPage(rows: [], total: 0) }
        let column = query.scope.column
        let match = expression.map { words in column.map { "\($0) : (\(words))" } ?? words }
        var filters = query.conditions(at: now)
        let tables: String
        if match != nil {
            // Resolve each FTS hit by rowid before checking memberships, avoiding a join per selected meeting per hit.
            tables = "search CROSS JOIN search_documents d ON d.rowid = search.rowid CROSS JOIN meetings m ON m.id = d.meeting_id"
        } else if column != nil {
            tables = "meetings m JOIN search_documents d ON d.meeting_id = m.id JOIN search ON search.rowid = d.rowid"
        } else { tables = "meetings m" }
        var tier = "2", tierValues: [SQLValue] = []
        if let match {
            filters.sql += " AND search MATCH ?"
            filters.values.append(.text(match))
            if column == nil {
                tier = """
                    CASE WHEN search.rowid IN (SELECT rowid FROM search WHERE search MATCH ?) THEN 0
                         WHEN search.rowid IN (SELECT rowid FROM search WHERE search MATCH ?) THEN 1 ELSE 2 END
                    """
                tierValues = [.text("title : (\(match))"), .text("attendees : (\(match))")]
            }
        } else if let column {
            filters.sql += " AND length(search.\(column)) > 0"
        }
        let order = (query.sort == .best ? "tier, " : "") + "m.started_at DESC, m.id"
        let doc = match == nil ? "NULL" : "search.rowid"
        // When terms span fields, show the matching body text before a partial title or attendee.
        let bodyFirst = [2, 3, 4, 1].map {
            "WHEN instr(snippet(search, \($0 + 1), '\(open)', '', '', 1), '\(open)') > 0 THEN \($0)"
        }.joined(separator: " ")
        let field = fields.firstIndex { $0.rawValue == column }.map(String.init)
            ?? "CASE WHEN page.tier < 2 THEN page.tier \(bodyFirst) ELSE 0 END"
        // highlight() includes the first occurrence even when a later passage contains more query words.
        let hitColumns = match == nil ? "" : "\(field), highlight(search, (\(field)) + 1, '\(open)', '\(close)'),"
        let source = "FROM \(tables) WHERE \(filters.sql)"
        // Count and read the page from the same snapshot, even if sync commits between the two reads.
        return try db.transaction {
            let total = Int(try db.query("SELECT count(*) \(source)", filters.values)[0][0].int!)
            guard offset < total else { return SearchPage(rows: [], total: total) }
            let rows = try db.query("""
                WITH page AS MATERIALIZED (
                  SELECT m.id, \(doc) AS doc, \(tier) AS tier \(source)
                  ORDER BY \(order) LIMIT ? OFFSET ?
                )
                SELECT \(hitColumns) \(Self.meetingColumns)
                FROM page JOIN meetings m ON page.id = m.id
                \(match == nil ? "" : "CROSS JOIN search ON search.rowid = page.doc AND search MATCH ?")
                ORDER BY \(order)
                """, tierValues + filters.values + [.of(limit), .of(offset)] + (match.map { [.text($0)] } ?? []))
            let results = rows.map { row in
                let meeting = meeting(row: Array(row.dropFirst(match == nil ? 0 : 2)))
                guard match != nil else { return SearchResult(meeting: meeting, hit: nil) }
                let (snippet, ranges) = excerpt(row[1].string ?? "")
                let hit = SearchHit(meetingId: meeting.id, title: meeting.title, field: fields[Int(row[0].int!)], snippet: snippet, highlights: ranges)
                return SearchResult(meeting: meeting, hit: hit)
            }
            return SearchPage(rows: results, total: total)
        }
    }
}
