import AnnotatorCore
import DesignKit
import SwiftUI

struct BatchControls: View {
    let model: AppModel
    let batch: JSON
    private var paused: Bool { batch["paused"].bool }

    var body: some View {
        KitGroup(batch["name"].string) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("\(batch["pending"].int) pending")
                    Spacer()
                    if paused {
                        Text("Paused")
                    } else if batch["ready"].int > 0 {
                        Countdown(milliseconds: batch["deadline"].double, prefix: "Send")
                    } else if batch["retryAt"].double > 0 {
                        Countdown(milliseconds: batch["retryAt"].double, prefix: "Retry")
                    } else if batch["uploading"].bool {
                        Text("Sending…")
                    } else if batch["attention"].int > 0 {
                        Text("Needs attention")
                    } else {
                        Text("Resolving…")
                    }
                }.font(.kitDetail).foregroundStyle(.secondary)
                HStack {
                    Button("Send now") { model.batchControl("sendNow", projectID: batch["projectId"]) }
                        .buttonStyle(.kitPrimary).disabled(paused || batch["ready"].int == 0)
                    Button(paused ? "Resume" : "Pause") {
                        model.batchControl("pause", projectID: batch["projectId"], paused: !paused)
                    }.buttonStyle(.kit)
                }
            }.padding(Kit.rowInset)
            if !batch["error"].string.isEmpty {
                KitNotice(batch["error"].string, tone: .warning)
            }
        }
    }
}

private struct Countdown: View {
    let milliseconds: Double
    let prefix: String
    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let seconds = max(0, Int(ceil(milliseconds / 1000 - context.date.timeIntervalSince1970)))
            Text("\(prefix) in \(seconds / 60):\(String(format: "%02d", seconds % 60))")
                .monospacedDigit()
        }
    }
}

struct DeliveryDetails: View {
    let pin: JSON
    var body: some View {
        let remote = pin["remote"]
        let receipt = remote["receipt"]
        KitGroup("Delivery") {
            KitFieldRow("Processor", value: AnnotationCollection.deliveryTitle(pin), lines: 1)
            if pin["excludeScreenshot"].bool {
                KitFieldRow("Screenshot", value: "Excluded", lines: 1)
            }
            let links = Self.links(receipt)
            if let summary = links.summary {
                KitFieldRow("Summary", value: summary, lines: 6)
            }
            if let commander = links.commander {
                KitRow("Commander") {
                    Link("Open in Commander", destination: commander).buttonStyle(.kit)
                }
            }
            if let pullRequest = links.pullRequest {
                KitRow("Pull request") {
                    Link(pullRequest.absoluteString, destination: pullRequest).lineLimit(1).truncationMode(.middle)
                }
            }
            ForEach(["taskId", "instanceId", "instanceUrl", "environmentId", "threadId"], id: \.self) { key in
                if !receipt[key].string.isEmpty {
                    KitFieldRow(labels[key] ?? key, value: receipt[key].string, lines: 3)
                }
            }
        }
    }
    /// The receipt's summary and the links that are safe to open. Others are not shown.
    static func links(_ receipt: JSON) -> (summary: String?, commander: URL?, pullRequest: URL?) {
        let summary = receipt["summary"].string.trimmingCharacters(in: .whitespacesAndNewlines)
        return (summary.isEmpty ? nil : summary, DeliveryLinks.threadURL(receipt["threadLink"].string),
                DeliveryLinks.httpsURL(receipt["prUrl"].string))
    }
    private let labels = ["taskId": "Task", "instanceId": "Instance", "instanceUrl": "Instance URL",
                          "environmentId": "Environment", "threadId": "Thread"]
}

struct ProjectDelivery: View {
    let model: AppModel
    let projectID: JSON
    @State private var draft: JSON = .null

    private var policy: JSON { model.state["delivery"]["policies"][projectID.string] }
    private var timing: JSON { policy["timing"] == .null ? model.state["delivery"]["defaults"] : policy["timing"] }

    var body: some View {
        KitGroup("Delivery", footer: "The maximum age limits how long repeated captures can delay a batch.") {
            KitRow("Pause delivery") {
                KitSwitch("Pause delivery", isOn: Binding(get: { policy["paused"].bool }, set: {
                    model.batchControl("pause", projectID: projectID, paused: $0)
                }))
            }
            seconds("Initial delay", "initialSeconds")
            seconds("Active task delay", "followUpSeconds")
            seconds("Maximum age", "maxAgeSeconds")
            if draft != .null {
                KitRow("Delivery times") {
                    Button("Save") {
                        model.batchControl("configure", projectID: projectID, timing: draft)
                        draft = .null
                    }.buttonStyle(.kit)
                }
            }
        }
    }

    private func seconds(_ label: String, _ key: String) -> some View {
        KitRow(label) {
            Stepper("\((draft == .null ? timing : draft)[key].int) s", value: Binding(
                get: { (draft == .null ? timing : draft)[key].int },
                set: { value in
                    if draft == .null { draft = timing }
                    draft[key] = .number(Double(value))
                }), in: 1...86400, step: 5)
                .monospacedDigit()
        }
    }
}
