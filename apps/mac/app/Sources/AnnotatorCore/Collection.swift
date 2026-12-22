import Foundation

public enum AnnotationCollection {
    public static func items(_ items: [JSON], page: String, projects: [JSON], search: String) -> [JSON] {
        let project = projects.first { "project:" + $0["id"].string == page }?["name"].string
        return items.filter { item in
            let open = isOpen(item)
            let matchesPage = page == "all" || (page == "open" && open) || (page == "done" && !open)
                || (project != nil && item["native"]["project"].string == project)
            return matchesPage && (search.isEmpty || (item["comment"].string + " " + item["element"].string).localizedCaseInsensitiveContains(search))
        }.sorted { $0["number"].int > $1["number"].int }
    }
    /// To do and in progress are open. Every other status, `cancelled` included, is finished.
    public static func isOpen(_ item: JSON) -> Bool { ["todo", "in_progress"].contains(item["status"].string) }
    public static func statusTitle(_ value: String) -> String {
        switch value { case "todo": "To do"; case "in_progress": "In progress"; case "done": "Done"; default: value.replacingOccurrences(of: "_", with: " ").capitalized }
    }
}

extension AnnotationCollection {
    /// Delivery is keyed by capture id outside the queue. It never replaces local status.
    public static func deliveryTitle(_ pin: JSON) -> String {
        if pin["phase"].string == "sent_to_thread" { return "Sent to thread" }
        return switch pin["remote"]["state"].string {
        case "handedOff": "Handed off"
        case "inProgress": "In progress"
        case "needsInput": "Needs input"
        case "done": "Done"
        case "needsAttention": "Needs attention"
        default: statusTitle(pin["phase"].string)
        }
    }
}
