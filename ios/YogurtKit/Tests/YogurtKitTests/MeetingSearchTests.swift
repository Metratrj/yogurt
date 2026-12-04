import Foundation
import Testing
@testable import YogurtKit

@Suite struct MeetingSearchTests {
    private let today = Date(timeIntervalSince1970: 1_800_000_000)

    private func library() throws -> Store {
        let store = try Store(url: tempStoreURL())
        let stamp = Int(today.timeIntervalSince1970 * 1000)
        let day = 86_400_000
        try store.apply(changes("""
        [
          {"entity":"meeting","id":"old","record":{"id":"old","title":"Vale pricing","startedAt":\(stamp - 20 * day),"attendees":[{"name":"Vale Ash","email":"VALE@example.test"}]}},
          {"entity":"meeting","id":"new","record":{"id":"new","title":"Plan review","startedAt":\(stamp - day),"attendees":[{"name":"Vale","email":"vale@example.test"},{"name":"Vale","email":"vale@example.test"}]}},
          {"entity":"meeting","id":"body","record":{"id":"body","title":"Notes","startedAt":\(stamp),"attendees":[{"name":"Other Vale","email":"other@elm.example.test"}]}},
          {"entity":"meeting","id":"trash","record":{"id":"trash","title":"Vale pricing","startedAt":\(stamp),"trashedAt":\(stamp),"attendees":[{"name":"Vale Ash","email":"vale@example.test"}]}},
          {"entity":"notes","id":"old","record":{"meetingId":"old","mine":"pricing","summary":"### **Pricing** &amp; [renewal](https://example.test)\\n- Confirm &#36;8."}},
          {"entity":"notes","id":"new","record":{"meetingId":"new","mine":"review pricing"}},
          {"entity":"notes","id":"body","record":{"meetingId":"body","summary":"Ask Ash about pricing."}},
          {"entity":"segments","id":"old","record":{"meetingId":"old","segments":[{"startMs":0,"endMs":10,"text":"Final pricing."}]}},
          {"entity":"people","id":"vale@example.test","record":{"email":"vale@example.test","displayName":"Vale Ash"}},
          {"entity":"folder","id":"f","record":{"id":"f","name":"Renewals","createdAt":1}},
          {"entity":"folderMembers","id":"f","record":{"folderId":"f","meetingIds":["old","new","trash"]}}
        ]
        """), cursor: 1)
        return store
    }

    @Test func entityJumpsCountDistinctActiveMeetingsAndIntersectWithTextAndDates() throws {
        let store = try library(), catalog = try store.searchCatalog()
        let person = try #require(catalog.choices(.person).first { $0.key == "vale@example.test" })
        let company = try #require(catalog.choices(.company).first { $0.key == "example.test" })
        let folder = try #require(catalog.choices(.folder).first)
        #expect(person.name == "Vale Ash")
        #expect(person.count == 2 && company.count == 2 && folder.count == 2)
        var q = MeetingSearch()
        for token in [person, company, folder] {
            q.tokens = [token]
            #expect(try store.searchResults(q, limit: 50).rows.map(\.id) == ["new", "old"])
        }
        q.text = "pricing"
        #expect(try store.searchResults(q, limit: 50).rows.map(\.id) == ["old", "new"])
        q.period = .week
        #expect(try store.searchResults(q, limit: 50, now: today).rows.map(\.id) == ["new"])
        q.tokens = [person, folder, try #require(catalog.choices(.company).first { $0.key == "elm.example.test" })]
        #expect(try store.searchResults(q, limit: 50, now: today).rows.isEmpty)
        #expect(q.tokens.count == 3)
    }

    @Test func companyNamesKeepTheirDomainsAndOmitUnhelpfulSuggestions() throws {
        let store = try library()
        let companies = try store.searchCatalog(ownCompanyDomain: "example.test").choices(.company)
        #expect(companies.map(\.name) == ["Elm"])
        #expect(try store.searchCatalog().choices(.company, matching: "elm.example.test").count == 1)
        // A solo note has no company information. A domain on every addressed meeting cannot narrow this list.
        try store.apply(changes("""
        [
          {"entity":"meeting","id":"body","record":{"id":"body","title":"Notes","startedAt":1,"attendees":[{"email":"other@example.test"},{"email":"other@blue-elm.example.test"}]}},
          {"entity":"meeting","id":"solo","record":{"id":"solo","title":"Draft","startedAt":1,"attendees":[]}}
        ]
        """), cursor: 2)
        let remaining = try store.searchCatalog().choices(.company)
        #expect(remaining.map(\.name) == ["Blue Elm"])
        #expect(remaining.map(\.key) == ["blue-elm.example.test"])
        #expect(try store.searchCatalog().choices(.company, matching: "Blue Elm").count == 1)
    }

    @Test func choicesLeadWithTheLatestMetUntilTypedThenTheMostMetAndNeverWithARoom() throws {
        let store = try Store(url: tempStoreURL())
        let day = 86_400_000
        func person(_ name: String, _ email: String) -> String { #"{"name":"\#(name)","email":"\#(email)"}"# }
        let ash = person("Ash Lane", "ash@example.test"), bay = person("Bay Lane", "bay@example.test"), cy = person("Cy Lane", "cy@example.test")
        try store.apply(changes("""
        [
          {"entity":"meeting","id":"a","record":{"id":"a","title":"One","startedAt":\(day),"attendees":[\(ash),\(person("Oak Room (4) [Display]", "c_0a1b2c3d@resource.calendar.google.com"))]}},
          {"entity":"meeting","id":"b","record":{"id":"b","title":"Two","startedAt":\(2 * day),"attendees":[\(ash),\(bay)]}},
          {"entity":"meeting","id":"c","record":{"id":"c","title":"Three","startedAt":\(3 * day),"attendees":[\(cy)]}},
          {"entity":"folder","id":"alder","record":{"id":"alder","name":"Alder team","createdAt":1}},
          {"entity":"folder","id":"birch","record":{"id":"birch","name":"Birch team","createdAt":1}},
          {"entity":"folder","id":"cypress","record":{"id":"cypress","name":"Cypress team","createdAt":1}},
          {"entity":"folderMembers","id":"alder","record":{"folderId":"alder","meetingIds":["a"]}},
          {"entity":"folderMembers","id":"birch","record":{"folderId":"birch","meetingIds":["c"]}},
          {"entity":"folderMembers","id":"cypress","record":{"folderId":"cypress","meetingIds":["a","b"]}}
        ]
        """), cursor: 1)
        let catalog = try store.searchCatalog()
        // Nothing typed: the latest met first, the most met among equals. Typed: the most met first, the latest among equals.
        #expect(catalog.choices(.person).map(\.name) == ["Cy Lane", "Ash Lane", "Bay Lane"])
        #expect(catalog.choices(.person, matching: "lane").map(\.name) == ["Ash Lane", "Cy Lane", "Bay Lane"])
        #expect(catalog.choices(.folder).map(\.name) == ["Birch team", "Cypress team", "Alder team"])
        #expect(catalog.choices(.folder, matching: "team").map(\.name) == ["Cypress team", "Birch team", "Alder team"])
        // A room the desktop sent before it left rooms out is no person, company or attendee match.
        #expect(catalog.choices(.company).isEmpty)
        #expect(store.search("Oak", limit: 5).isEmpty)
    }

    @Test func draftEntityChoicesCombineWithinAFilterAndIntersectAcrossFilters() throws {
        let store = try library(), catalog = try store.searchCatalog()
        let people = catalog.choices(.person)
        #expect(people.count == 2)
        let folder = try #require(catalog.choices(.folder).first)
        let first = try #require(people.first { $0.key == "vale@example.test" })
        var q = MeetingSearch()
        for person in people { q.toggle(person) }
        #expect(try store.searchResults(q, limit: 50).rows.map(\.id) == ["body", "new", "old"])
        q.toggle(folder)
        #expect(try store.searchResults(q, limit: 50).rows.map(\.id) == ["new", "old"])
        q.toggle(first)
        #expect(try store.searchResults(q, limit: 50).rows.isEmpty)
        q.toggle(folder)
        #expect(try store.searchResults(q, limit: 50).rows.map(\.id) == ["body"])
    }

    @Test func scopesSearchInsideTheFieldEvenWhenTheTitleAlsoMatches() throws {
        let store = try library()
        var q = MeetingSearch()
        q.text = "pric"
        for (scope, field) in [(MeetingSearch.Scope.titles, SearchHit.Field.title), (.mine, .mine),
                               (.summaries, .summary), (.transcripts, .transcript)] {
            q.scope = scope
            let hit = try #require(store.searchResults(q, limit: 50).rows.first { $0.id == "old" }?.hit)
            #expect(hit.field == field)
            if field == .summary {
                #expect(hit.snippet == "Pricing & renewal")
                #expect(hit.highlights.map { String(hit.snippet[$0]) } == ["Pricing"])
            }
        }
        q.scope = .transcripts
        #expect(try store.searchResults(q, limit: 50).rows.map(\.id) == ["old"])
        q.text = ""
        #expect(try store.searchResults(q, limit: 50).rows.map(\.id) == ["old"])
        q.scope = .mine
        #expect(try store.searchResults(q, limit: 50).rows.map(\.id) == ["new", "old"])
        q.scope = .summaries
        q.text = "Confirm"
        #expect(try store.searchResults(q, limit: 50).rows.first?.hit?.snippet == "…Confirm $8.")
    }

    @Test func tiersNewestAndQuestionIntent() throws {
        let store = try library()
        var q = MeetingSearch()
        q.text = "Ash"
        #expect(try store.searchResults(q, limit: 50).rows.map(\.id) == ["new", "old", "body"])
        q.text = "pricing"
        #expect(try store.searchResults(q, limit: 50).rows.map(\.id) == ["old", "body", "new"])
        #expect(try store.searchTitles(q).map(\.id) == ["old"])
        q.sort = .newest
        #expect(try store.searchResults(q, limit: 50).rows.map(\.id) == ["body", "new", "old"])
        q.text = "Who reviewed pricing"
        #expect(q.isQuestion)
        q.text = "Pricing？"
        #expect(q.isQuestion)
        q.text = "Islands"
        #expect(!q.isQuestion)
        q.text = "unfindable"
        #expect(try store.searchResults(q, limit: 50).rows.isEmpty)
    }
    @Test func distinctPagesKeepTheCountAndTheLastPageDoesNotRepeat() throws {
        let store = try library()
        for text in ["", "pricing"] {
            let q = MeetingSearch(text: text)
            let first = try store.searchResults(q, limit: 2)
            let last = try store.searchResults(q, limit: 2, offset: 2)
            let end = try store.searchResults(q, limit: 2, offset: 3)
            #expect(first.total == 3 && last.total == 3 && end.total == 3)
            #expect(first.rows.count == 2 && last.rows.count == 1 && end.rows.isEmpty)
            #expect((first.rows + last.rows).map(\.id) == (try store.searchResults(q, limit: 10).rows.map(\.id)))
        }
    }

    @Test func datePresetsIncludeTheFirstDayAndExcludeTomorrow() throws {
        let store = try Store(url: tempStoreURL())
        let calendar = Calendar.current
        let midnight = calendar.startOfDay(for: today)
        for days in [-30, -29, -7, -6, 0, 1] {
            let start = try #require(calendar.date(byAdding: .day, value: days, to: midnight))
            let id = String(days)
            try store.apply(changes("""
                [{"entity":"meeting","id":"\(id)","record":{"id":"\(id)","title":"Meeting","startedAt":\(ms(start))}}]
                """), cursor: 1)
        }
        var query = MeetingSearch()
        query.period = .week
        #expect(try store.searchResults(query, limit: 10, now: today).rows.map(\.id) == ["0", "-6"])
        query.period = .month
        #expect(try store.searchResults(query, limit: 10, now: today).rows.map(\.id) == ["0", "-6", "-7", "-29"])
    }

    @Test func contactRenamesAndDeletesRefreshSearchAndPreserveSelectedIdentity() throws {
        let store = try library()
        let selected = try #require(store.searchCatalog().choices(.person, matching: "Vale Ash").first)
        try store.apply(changes("""
            [{"entity":"people","id":"vale@example.test","record":{"email":"vale@example.test","displayName":"Aster 桜"}}]
            """), cursor: 2)
        let catalog = try store.searchCatalog()
        #expect(catalog.choices(.person, matching: "桜").first?.id == selected.id)
        #expect(catalog.choices(.person, matching: "桜", excluding: [selected]).isEmpty)
        #expect(store.search("桜", limit: 10).map(\.id) == ["new", "old"])
        var q = MeetingSearch()
        q.toggle(selected)
        #expect(try store.searchResults(q, limit: 10).total == 2)
        try store.apply(changes(#"[{"entity":"people","id":"vale@example.test","deleted":true}]"#), cursor: 3)
        #expect(store.search("桜", limit: 10).isEmpty)
        try store.resetForNewEpoch()
        #expect(try !store.searchCatalog().hasMeetings)
        #expect(try store.searchResults(q, limit: 10).total == 0)
    }

    @Test func emptyAndMultilingualLibrariesKeepFullEntityNamesAndCleanHighlights() throws {
        let store = try Store(url: tempStoreURL())
        #expect(try !store.searchCatalog().hasMeetings)
        #expect(try store.searchResults(MeetingSearch(), limit: 10).rows.isEmpty)
        let longName = String(repeating: "星野", count: 40)
        let domain = "very-long-fictional-company-with-several-divisions.example.test"
        try store.apply(changes("""
            [{"entity":"meeting","id":"a","record":{"id":"a","title":"桜の打ち合わせ","startedAt":1,
              "attendees":[{"name":"\(longName)","email":"a@\(domain)"}]}},
             {"entity":"meeting","id":"b","record":{"id":"b","title":"مناقشة","startedAt":2,
              "attendees":[{"name":"\(longName)","email":"b@example.test"}]}},
             {"entity":"notes","id":"a","record":{"meetingId":"a","summary":"### **التسعير** &amp; 桜"}}]
            """), cursor: 1)
        let catalog = try store.searchCatalog()
        let people = catalog.choices(.person, matching: "星野")
        #expect(people.count == 2 && people.allSatisfy { $0.name == longName && catalog.showsAddress($0) })
        #expect(catalog.choices(.company, matching: "several divisions").first?.key == domain)
        #expect(try store.searchTitles(MeetingSearch(text: "打ち合わせ")).map(\.id) == ["a"])
        let hit = try #require(store.search("التسعير", limit: 5).first)
        #expect(hit.snippet == "التسعير & 桜" && hit.highlights.map { String(hit.snippet[$0]) } == ["التسعير"])
        #expect(try store.searchResults(MeetingSearch(text: "不存在"), limit: 10).total == 0)
    }
}
