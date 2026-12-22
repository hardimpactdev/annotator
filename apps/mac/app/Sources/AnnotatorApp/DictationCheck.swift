#if DEBUG
import AppKit
import AnnotatorCore

/// Exercises the production panel and text view with fixture events. No real recording or user data.
@MainActor enum DictationCheck {
    private static func editor(in view: NSView?) -> NSTextView? {
        if let field = view as? NSTextView { return field }
        for child in view?.subviews ?? [] { if let field = editor(in: child) { return field } }
        return nil
    }
    static func reply(_ model: AppModel, _ phase: String, attempt: Int = 1, transcript: String = "", error: String? = nil) {
        model.event("dictation", .object(["id": .string("fixture"), "phase": .string(phase),
            "attempt": .number(Double(attempt)), "transcript": .string(transcript), "error": error.map(JSON.string) ?? .null]))
    }

    static func run(_ model: AppModel, directory: String) async {
        do {
            guard model.demo, let panels = model.panels else { throw BridgeError("Run with ANNOTATOR_UI_DEMO=1") }
            try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
            model.event("comment-opened", .object(["id": .string("fixture"), "dictation": .object([:])]))
            let panel = panels.makeComment()
            panel.center(); panels.focusComment()
            try await Task.sleep(for: .milliseconds(200))
            panel.contentView?.layoutSubtreeIfNeeded(); panels.focusComment()
            let unfocused = ProcessInfo.processInfo.environment["ANNOTATOR_DICTATION_CHECK_UNFOCUSED"] == "1"
            guard !panel.styleMask.contains(.nonactivatingPanel), let field = unfocused ? editor(in: panel.contentView) : panel.firstResponder as? NSTextView else {
                throw BridgeError("Comment is not an activating text panel")
            }
            reply(model, "idle", error: "Could not reach Operator.")
            guard panel.isVisible, field.isEditable, model.voice.error != nil else {
                throw BridgeError("Failure did not preserve an editable draft")
            }
            field.insertText("Typed", replacementRange: NSRange(location: NSNotFound, length: 0))
            reply(model, "recording", attempt: 2)
            reply(model, "idle", attempt: 2, transcript: "and spoken")
            guard model.comment == "Typed and spoken" else { throw BridgeError("Transcript did not reach the draft") }
            _ = field.delegate?.textView?(field, doCommandBy: #selector(NSResponder.cancelOperation(_:)))
            guard !panel.isVisible, model.voice.phase == "idle" else { throw BridgeError("Escape left the panel open") }
            try await DictationFrames.capture(model, directory: directory)
            let report = "PASS: editable panel, error recovery, typing, transcript and Escape. Unfocused fixture: \(unfocused).\n"
            try report.write(toFile: directory + "/dictation-panel-check.txt", atomically: true, encoding: .utf8)
            print(report)
            NSApp.terminate(nil)
        } catch {
            try? "FAIL: \(error)\n".write(toFile: directory + "/dictation-panel-check.txt", atomically: true, encoding: .utf8)
            fputs("Dictation panel check failed: \(error)\n", stderr)
            exit(1)
        }
    }
}
#endif
