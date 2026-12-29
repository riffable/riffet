import Foundation

enum ToolSymbols {
    static func symbol(_ kind: String) -> String {
        switch kind {
        case "read": "doc.text"
        case "edit": "square.and.pencil"
        case "delete": "trash"
        case "move": "arrow.left.arrow.right"
        case "search": "magnifyingglass"
        case "execute": "apple.terminal"
        case "git": "arrow.triangle.branch"
        case "think": "brain"
        case "fetch": "globe"
        case "switch_mode": "repeat"
        case "image": "photo"
        case "skill": "sparkles"
        case "agent": "person.crop.circle"
        case "message": "paperplane"
        case "question": "questionmark.bubble"
        case "goal": "target"
        case "plan": "checklist"
        default: "wrench.and.screwdriver"
        }
    }
}
