import Foundation

public struct SearchEntity: Hashable, Identifiable, Sendable {
    public enum Kind: String, CaseIterable, Sendable { case person, company, folder }
    public let kind: Kind
    public let key: String
    public let name: String
    public let count: Int
    public var id: String { "\(kind.rawValue):\(key)" }

    /// its newest meeting's start, in ms since 1970; 0 for a folder with none
    fileprivate let latest: Int
    fileprivate let nameKey: String
    private let addressKey: String

    fileprivate init(kind: Kind, key: String, name: String, count: Int, latest: Int) {
        self.kind = kind
        self.key = key
        self.name = name
        self.count = count
        self.latest = latest
        nameKey = name.searchKey
        addressKey = kind == .folder ? "" : key.searchKey
    }

    fileprivate func matches(_ needle: String) -> Bool {
        if needle.isEmpty { return true }
        if (kind != .person || name != key || !key.contains("@")), nameKey.contains(needle) { return true }
        if kind == .person && !needle.contains("@") { return addressKey.prefix { $0 != "@" }.contains(needle) }
        return addressKey.contains(needle)
    }
}

public struct MeetingSearch: Hashable, Sendable {
    public enum Scope: CaseIterable, Sendable {
        case all, titles, mine, summaries, transcripts
        var column: String? {
            switch self {
            case .all: nil
            case .titles: "title"
            case .mine: "mine"
            case .summaries: "summary"
            case .transcripts: "transcript"
            }
        }
    }
    public enum Period: CaseIterable, Sendable {
        case any, week, month
        func interval(at now: Date) -> DateInterval? {
            guard self != .any else { return nil }
            let calendar = Calendar.current
            let today = calendar.startOfDay(for: now)
            guard let start = calendar.date(byAdding: .day, value: self == .week ? -6 : -29, to: today),
                  let end = calendar.date(byAdding: .day, value: 1, to: today) else { return nil }
            return DateInterval(start: start, end: end)
        }
    }
    public enum Sort: CaseIterable, Sendable { case best, newest }
    public var text: String
    public var tokens: [SearchEntity] = []
    public var scope = Scope.all
    public var period = Period.any
    public var sort = Sort.best
    public init(text: String = "") { self.text = text }

    public var words: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    public var isQuestion: Bool {
        words.last.map { "?？؟".contains($0) } == true ||
            words.firstMatch(of: /^(who|what|when|where|why|how|did|do|does|is|are|can|could|would|should|was|were|will|have|has)\b/.ignoresCase()) != nil
    }

    public mutating func toggle(_ entity: SearchEntity) {
        if let index = tokens.firstIndex(where: { $0.id == entity.id }) { tokens.remove(at: index) }
        else { tokens.append(entity) }
    }

    func conditions(at now: Date) -> (sql: String, values: [SQLValue]) {
        var clauses = ["m.trashed_at IS NULL"], values: [SQLValue] = []
        for kind in SearchEntity.Kind.allCases {
            let keys = tokens.filter { $0.kind == kind }.map(\.key)
            guard !keys.isEmpty else { continue }
            let source = switch kind {
            case .person: "search_attendees WHERE person_key"
            case .company: "search_attendees WHERE domain"
            case .folder: "folder_members WHERE folder_id"
            }
            clauses.append("m.id IN (SELECT meeting_id FROM \(source) IN (SELECT value FROM json_each(?)))")
            values.append(.text(json(keys)))
        }
        if let interval = period.interval(at: now) {
            clauses.append("m.started_at >= ? AND m.started_at < ?")
            values += [.int(ms(interval.start)), .int(ms(interval.end))]
        }
        return (clauses.joined(separator: " AND "), values)
    }
}

public struct SearchCatalog: Sendable {
    /// Nothing typed: the latest met first, the most met among equals. Typed: the most met first, the latest among equals.
    private let recent: [SearchEntity.Kind: [SearchEntity]]
    private let frequent: [SearchEntity.Kind: [SearchEntity]]
    private let repeatedNames: Set<String>
    public let hasMeetings: Bool
    public var isEmpty: Bool { recent.isEmpty }

    fileprivate init(_ entities: [SearchEntity], hasMeetings: Bool) {
        self.hasMeetings = hasMeetings
        let groups = Dictionary(grouping: entities, by: \.kind)
        func sorted(_ first: KeyPath<SearchEntity, Int>, _ second: KeyPath<SearchEntity, Int>) -> [SearchEntity.Kind: [SearchEntity]] {
            groups.mapValues { group in
                group.sorted {
                    if $0[keyPath: first] != $1[keyPath: first] { return $0[keyPath: first] > $1[keyPath: first] }
                    if $0[keyPath: second] != $1[keyPath: second] { return $0[keyPath: second] > $1[keyPath: second] }
                    let order = $0.name.localizedStandardCompare($1.name)
                    return order == .orderedSame ? $0.key < $1.key : order == .orderedAscending
                }
            }
        }
        recent = sorted(\.latest, \.count)
        frequent = sorted(\.count, \.latest)
        let byName = Dictionary(grouping: groups[.person] ?? []) { $0.nameKey }
        repeatedNames = Set(byName.compactMap { $1.count > 1 ? $0 : nil })
    }

    public func showsAddress(_ person: SearchEntity) -> Bool { repeatedNames.contains(person.nameKey) }

    // Filtering 1,000 cached labels took 3.3 ms at p95 on the benchmark host and avoids repeating SQL counts per keystroke.
    public func choices(_ kind: SearchEntity.Kind, matching text: String = "", excluding tokens: [SearchEntity] = [],
                        limit: Int = .max) -> [SearchEntity] {
        guard limit > 0 else { return [] }
        let group = (text.isEmpty ? recent : frequent)[kind] ?? []
        if text.isEmpty && tokens.isEmpty { return Array(group.prefix(limit)) }
        let needle = text.searchKey
        return Array(group.lazy.filter { entity in
            !tokens.contains { $0.id == entity.id } && entity.matches(needle)
        }.prefix(limit))
    }
}

extension Store {
    public func searchCatalog(ownCompanyDomain: String? = nil) throws -> SearchCatalog {
        try db.transaction {
            let active = "FROM search_attendees a JOIN meetings m ON m.id = a.meeting_id WHERE m.trashed_at IS NULL"
            let people = try db.query("""
                SELECT person_key, coalesce(min(name), person_key), count(*), max(m.started_at) \(active) GROUP BY person_key
                """).map { SearchEntity(kind: .person, key: $0[0].string!, name: $0[1].string!, count: Int($0[2].int!), latest: Int($0[3].int!)) }
            let companies = try db.query("""
                SELECT domain, count(DISTINCT meeting_id) AS n, max(m.started_at) \(active) AND domain IS NOT NULL AND domain IS NOT ?
                GROUP BY domain HAVING n < (SELECT count(DISTINCT meeting_id) \(active) AND domain IS NOT NULL)
                """, [.of(ownCompanyDomain)]).map { row in
                    let domain = row[0].string!
                    let label = String(domain.prefix { $0 != "." }).replacing(/[-_]+/, with: " ").capitalized
                    return SearchEntity(kind: .company, key: domain, name: label.isEmpty ? domain : label, count: Int(row[1].int!),
                                        latest: Int(row[2].int!))
                }
            let folders = try db.query("""
                SELECT f.id, f.name, count(m.id), coalesce(max(m.started_at), 0) FROM folders f LEFT JOIN folder_members fm ON fm.folder_id = f.id
                LEFT JOIN meetings m ON m.id = fm.meeting_id AND m.trashed_at IS NULL GROUP BY f.id
                """).map { SearchEntity(kind: .folder, key: $0[0].string!, name: $0[1].string!, count: Int($0[2].int!), latest: Int($0[3].int!)) }
            let hasMeetings = try !db.query("SELECT 1 FROM meetings WHERE trashed_at IS NULL LIMIT 1").isEmpty
            return SearchCatalog(people + companies + folders, hasMeetings: hasMeetings)
        }
    }

    public func searchTitles(_ query: MeetingSearch, now: Date = .now) throws -> [Meeting] {
        guard !query.words.isEmpty else { return [] }
        let filters = query.conditions(at: now)
        return try db.query("""
            SELECT \(Self.meetingColumns) FROM meetings m JOIN search_documents d ON d.meeting_id = m.id
            WHERE \(filters.sql) AND instr(d.title_key, ?) > 0 ORDER BY m.started_at DESC, m.id LIMIT 3
            """, filters.values + [.text(query.words.searchKey)]).map(meeting(row:))
    }
}
