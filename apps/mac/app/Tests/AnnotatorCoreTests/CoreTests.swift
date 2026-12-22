import Foundation
import Testing
@testable import AnnotatorCore

@Test func pipeFramesSplitUnicodeAndMultipleReplies() throws {
    var frames = Lines()
    let data = Data("{\"event\":\"state\",\"payload\":\"⌃⌥A\"}\n{\"id\":\"2\",\"result\":null}\n".utf8)
    var replies: [JSON] = []
    for byte in data { replies += try frames.append(Data([byte])) }
    #expect(replies.count == 2)
    #expect(replies[0]["payload"].string == "⌃⌥A")
    #expect(replies[1]["result"] == .null)
}
@Test func malformedReplyIsNotSilentlyIgnored() {
    var frames = Lines()
    #expect(throws: (any Error).self) { _ = try frames.append(Data("not JSON\n".utf8)) }
}
@Test func transcriptMergesOnceAndRejectsLateAttempts() {
    var voice = Dictation(id: "new")
    var text = "Typed"
    var event = JSON.object(["id": .string("new"), "attempt": .number(2), "phase": .string("recording")])
    #expect(voice.receive(event, text: &text))
    event["phase"] = .string("idle")
    event["transcript"] = .string("spoken")
    event["attempt"] = .number(1)
    #expect(!voice.receive(event, text: &text))
    event["attempt"] = .number(2)
    event["id"] = .string("old")
    #expect(!voice.receive(event, text: &text))
    #expect(voice.phase == "recording")
    event["id"] = .string("new")
    #expect(voice.receive(event, text: &text))
    #expect(!voice.receive(event, text: &text))
    #expect(text == "Typed spoken")
    #expect(voice.includedAttempt == 2)
}

@Test func projectNamesCannotCollideWithNavigation() {
    let project: JSON = .object(["id": .string("p1"), "name": .string("settings")])
    let item: JSON = .object(["number": .number(1), "comment": .string("Fix the BUTTON"), "status": .string("todo"), "native": .object(["project": .string("settings")])])
    #expect(AnnotationCollection.items([item], page: "settings", projects: [project], search: "").isEmpty)
    #expect(AnnotationCollection.items([item], page: "project:p1", projects: [project], search: "button") == [item])
    #expect(AnnotationCollection.items([item], page: "done", projects: [project], search: "").isEmpty)
}

@MainActor @Test func deadlineDoesNotWaitForAnUncooperativeTransport() async throws {
    var reply: CheckedContinuation<JSON, Error>?
    let deadline = Deadline()
    do {
        _ = try await deadline.run(after: .milliseconds(20)) {
            try await withCheckedThrowingContinuation { reply = $0 }
        }
        Issue.record("Silent API succeeded")
    } catch { #expect(error.localizedDescription.contains("in time")) }
    // A reply after timeout must neither resume twice nor revive the recording.
    reply?.resume(returning: .null)
}

@Test func cancelledAnnotationsAreFinished() {
    let items: [JSON] = ["todo", "in_progress", "done", "cancelled"].enumerated().map { .object(["number": .number(Double($0.offset)), "status": .string($0.element)]) }
    #expect(items.filter(AnnotationCollection.isOpen).map { $0["status"].string } == ["todo", "in_progress"])
    #expect(AnnotationCollection.items(items, page: "done", projects: [], search: "").map { $0["status"].string } == ["cancelled", "done"])
    #expect(AnnotationCollection.items(items, page: "open", projects: [], search: "").map { $0["status"].string } == ["in_progress", "todo"])
    #expect(AnnotationCollection.statusTitle("cancelled") == "Cancelled")
}

@Test func threadDeliveryHasItsOwnTitle() {
    let pin: JSON = .object(["phase": .string("sent_to_thread")])
    #expect(AnnotationCollection.deliveryTitle(pin) == "Sent to thread")
}

@Test func remoteDeliveryNeverChangesLocalClassification() {
    for (state, title) in ["handedOff": "Handed off", "inProgress": "In progress", "needsInput": "Needs input",
                            "done": "Done", "needsAttention": "Needs attention"] {
        let pin: JSON = .object(["remote": .object(["state": .string(state)])])
        #expect(AnnotationCollection.deliveryTitle(pin) == title)
        for status in ["todo", "in_progress", "done", "cancelled"] {
            let item: JSON = .object(["status": .string(status), "delivery": pin])
            let open = status == "todo" || status == "in_progress"
            #expect(AnnotationCollection.isOpen(item) == open)
            #expect(AnnotationCollection.items([item], page: open ? "open" : "done", projects: [], search: "") == [item])
        }
    }
}

@Test func threadLinksAcceptLaunchIDsAndLegacyConnLinks() {
    let launch = "mcp:launch:cae4f0a2-91b7-4c1e-8d55-3f0e7a9c1b20"
    let canonical = "orbit://thread/env-1/\(launch)"
    #expect(DeliveryLinks.threadParts(canonical)?.environment == "env-1")
    #expect(DeliveryLinks.threadParts(canonical)?.thread == launch)
    #expect(DeliveryLinks.threadLink(canonical) == canonical)
    #expect(DeliveryLinks.threadLink("conn://thread/env-1/\(launch)") == canonical)
    #expect(DeliveryLinks.threadURL("conn://thread/env-1/\(launch)")?.absoluteString == canonical)
    let long = String(repeating: "a", count: 256)
    #expect(DeliveryLinks.threadLink("orbit://thread/\(long)/\(long)") != nil)
    #expect(DeliveryLinks.threadLink("orbit://thread/env/\(long)a") == nil)
}

@Test func threadLinksRejectOtherSchemesAndMalformedIDs() {
    for bad in ["https://thread/env/t", "javascript:alert(1)", "file:///etc/passwd", "ORBIT://thread/env/t",
                "orbit://task/env/t", "orbit://thread/env", "orbit://thread//t", "orbit://thread/env/",
                "orbit://thread/env/t/extra", "orbit://thread/env/t x", "orbit://thread/env/t\n",
                "orbit://thread/env/t\u{7}", "orbit://thread/env/t?x=1", "orbit://thread/env/t#x",
                " orbit://thread/env/t", ""] {
        #expect(DeliveryLinks.threadLink(bad) == nil, "\(bad)")
        #expect(DeliveryLinks.threadURL(bad) == nil, "\(bad)")
    }
}

@Test func pullRequestLinksMustBeSafeHTTPS() {
    #expect(DeliveryLinks.httpsURL("https://github.com/o/r/pull/1")?.absoluteString == "https://github.com/o/r/pull/1")
    for bad in ["http://github.com/o/r/pull/1", "javascript:alert(1)", "https://u:p@github.com/",
                "https://127.0.0.1/", "https://[::1]/", "orbit://thread/e/t", "", "github.com/o/r"] {
        #expect(DeliveryLinks.httpsURL(bad) == nil, "\(bad)")
    }
}
