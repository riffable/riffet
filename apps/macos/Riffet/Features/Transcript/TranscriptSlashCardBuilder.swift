import Foundation
import RiffetKit

/// Builds `SlashCardSpec` from contract `NativeActivity` (`local_command`) or live workbench data.
enum SlashCardBuilder {
    static let structuredNames: Set<String> = ["context", "cost", "usage", "status", "mcp", "skills", "help", "goal"]

    /// Converts a contract-backed `local_command` `NativeActivity` into a `SlashCardSpec` when it carries
    /// structured command output (`/context`, `/cost`) or a recognized slash summary.
    static func fromActivity(_ activity: NativeActivity, key: String) -> SlashCardSpec? {
        guard activity.kind == .localCommand else { return nil }
        let name = activity.command?.name?.lowercased()
        if let context = activity.command?.result?.context {
            return fromContextReport(id: "activity:\(key)", command: name ?? "context", report: context, dismissible: false)
        }
        if let cost = activity.command?.result?.cost {
            return fromCostReport(id: "activity:\(key)", command: name ?? "cost", report: cost, dismissible: false)
        }
        guard let name, structuredNames.contains(name),
              let detail = activity.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty else {
            return nil
        }
        let kind = SlashCardSpec.Kind(rawValue: name) ?? .status
        let lines = detail.split(separator: "\n", omittingEmptySubsequences: true).map(String.init)
        let rows: [SlashCardSpec.MetricRow] = lines.prefix(12).map { line in
            if let colon = line.firstIndex(where: { $0 == ":" || $0 == "：" }) { // i18n-ignore 解析中英文冒号
                let left = line[..<colon].trimmingCharacters(in: .whitespaces)
                let right = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                if !left.isEmpty, !right.isEmpty, left.count <= 24 {
                    return .init(label: left, value: right)
                }
            }
            return .init(label: line, value: "")
        }
        return SlashCardSpec(
            id: "activity:\(key)",
            kind: kind,
            command: name,
            title: kind.defaultTitle,
            dismissible: false,
            rows: rows,
            note: lines.count > 12 ? String(localized: "共 \(lines.count) 行") : nil
        )
    }

    static func fromContextReport(
        id: String,
        command: String,
        report: NativeContextCommandResult,
        dismissible: Bool,
        actionTitle: String? = nil,
        actionCommand: String? = nil
    ) -> SlashCardSpec {
        let size = max(Int64(1), report.size)
        let pct = report.percent?.doubleValue ?? (Double(report.used) / Double(size) * 100.0)
        var colorIdx = 0
        let grid: [SlashCardSpec.GridCategory] = report.categories.map { cat in
            let role = cat.role ?? "used"
            let idx = role == "used" ? colorIdx : -1
            if role == "used" { colorIdx += 1 }
            let sharePct = cat.percent?.doubleValue ?? (Double(cat.tokens) / Double(size) * 100.0)
            let share = cat.tokens > 0 && sharePct < 0.1 ? "<0.1%" : String(format: "%.1f%%", sharePct)
            return SlashCardSpec.GridCategory(
                id: cat.id,
                label: localizedCategoryLabel(cat.id, fallback: cat.label),
                tokens: cat.tokens,
                share: share,
                role: role,
                colorIndex: idx
            )
        }
        var notes: [String] = []
        if let auto = report.autoCompact {
            if let tokens = auto.tokens?.int64Value {
                notes.append(String(localized: "自动压缩阈值：\(compactTokens(tokens)) tokens"))
            }
            if let note = auto.note, !note.isEmpty { notes.append(note) }
        }
        if report.estimated?.boolValue == true {
            notes.append(String(localized: "分类估算用量"))
        }
        var rows: [SlashCardSpec.MetricRow] = []
        if let suggestions = report.suggestions {
            for s in suggestions.prefix(4) {
                rows.append(.init(
                    label: s.title,
                    value: s.savings ?? "",
                    secondary: s.detail,
                    tone: s.tone == "warning" ? .warning : .neutral
                ))
            }
        }
        return SlashCardSpec(
            id: id,
            kind: .context,
            command: command,
            title: SlashCardSpec.Kind.context.defaultTitle,
            summary: "\(compactTokens(report.used)) / \(compactTokens(report.size)) (\(String(format: "%.1f%%", pct)))",
            subtitle: report.model,
            dismissible: dismissible,
            actionTitle: actionTitle,
            actionCommand: actionCommand,
            contextGrid: grid,
            contextUsed: report.used,
            contextSize: report.size,
            rows: rows,
            note: notes.isEmpty ? nil : notes.joined(separator: " · ")
        )
    }

    static func fromNativeContext(id: String, context: NativeContext?, model: String?, compactCommand: String?) -> SlashCardSpec {
        guard let context, context.size > 0 else {
            return SlashCardSpec(
                id: id,
                kind: .context,
                command: "context",
                title: SlashCardSpec.Kind.context.defaultTitle,
                emptyMessage: String(localized: "暂无上下文用量")
            )
        }
        let usedParts = context.breakdown.filter { $0.tokens > 0 }
        let freeTokens = max(Int64(0), context.size - context.used)
        let pct = Double(context.used) / Double(max(Int64(1), context.size)) * 100.0
        var categories: [NativeContextCommandCategory] = usedParts.map {
            NativeContextCommandCategory(id: $0.id, label: $0.label, tokens: $0.tokens, percent: nil, role: "used")
        }
        if freeTokens > 0 {
            categories.append(NativeContextCommandCategory(id: "free_space", label: String(localized: "剩余空间"), tokens: freeTokens, percent: nil, role: "free"))
        }
        let autoCompact = context.limitKind == "compaction" ? NativeContextCommandAutoCompact(tokens: KotlinLong(value: context.size), note: nil) : nil
        let report = NativeContextCommandResult(
            model: model,
            used: context.used,
            size: context.size,
            percent: KotlinDouble(double: pct),
            estimated: context.breakdownEstimated ? KotlinBoolean(bool: true) : nil,
            autoCompact: autoCompact,
            categories: categories,
            sections: nil,
            suggestions: nil
        )
        let canCompact = compactCommand != nil && context.used > 0
        return fromContextReport(
            id: id,
            command: "context",
            report: report,
            dismissible: true,
            actionTitle: canCompact ? String(localized: "压缩上下文") : nil,
            actionCommand: canCompact ? "/\(compactCommand!)" : nil
        )
    }

    static func fromCostReport(id: String, command: String, report: NativeCostCommandResult, dismissible: Bool) -> SlashCardSpec {
        var rows: [SlashCardSpec.MetricRow] = []
        if let api = report.apiDuration { rows.append(.init(label: String(localized: "API 耗时"), value: api)) }
        if let wall = report.wallDuration { rows.append(.init(label: String(localized: "总耗时"), value: wall)) }
        if let diff = report.codeChanges {
            rows.append(.init(label: String(localized: "代码变更"), value: "+\(diff.added) −\(diff.removed)", mono: true))
        }
        for m in report.models {
            var parts = ["\(compactTokens(m.inputTokens)) in", "\(compactTokens(m.outputTokens)) out"]
            if let read = m.cacheReadTokens?.int64Value, read > 0 { parts.append("\(compactTokens(read)) cache") }
            rows.append(.init(label: m.model, value: m.costText ?? "", secondary: parts.joined(separator: " · ")))
        }
        let noteParts = [report.note, report.promptCache, report.spendLimit].compactMap { $0?.isEmpty == false ? $0 : nil }
        return SlashCardSpec(
            id: id,
            kind: .cost,
            command: command,
            title: SlashCardSpec.Kind.cost.defaultTitle,
            summary: report.totalCostText,
            dismissible: dismissible,
            rows: rows,
            note: noteParts.isEmpty ? nil : noteParts.joined(separator: " · ")
        )
    }

    static func fromUsage(id: String, usage: NativeBackendUsage?, loading: Bool = false, error: String? = nil) -> SlashCardSpec {
        if loading {
            return SlashCardSpec(id: id, kind: .usage, command: "usage", title: SlashCardSpec.Kind.usage.defaultTitle, loading: true)
        }
        if let error {
            return SlashCardSpec(id: id, kind: .usage, command: "usage", title: SlashCardSpec.Kind.usage.defaultTitle, error: error, canRetry: true)
        }
        guard let account = usage?.account else {
            return SlashCardSpec(id: id, kind: .usage, command: "usage", title: SlashCardSpec.Kind.usage.defaultTitle, emptyMessage: String(localized: "暂无账号额度数据"))
        }
        let bars: [SlashCardSpec.ProgressBarItem] = account.windows.enumerated().map { index, w in
            let pct = Int(w.usedPercent)
            let ratio = min(1.0, max(0.0, Double(pct) / 100.0))
            let windowLabel: String = if let mins = w.windowMinutes?.intValue {
                if mins >= 1440 { String(localized: "\(mins / 1440) 天窗口") }
                else if mins >= 60 { String(localized: "\(mins / 60) 小时窗口") }
                else { String(localized: "\(mins) 分钟窗口") }
            } else {
                String(localized: "窗口 \(index + 1)")
            }
            let resetDetail = w.resetsAt.flatMap { formatDateTime(value: $0) }.map { String(localized: "重置：\($0)") }
            let tone: SlashCardSpec.Tone = pct >= 90 ? .danger : pct >= 75 ? .warning : .neutral
            return .init(label: windowLabel, ratio: ratio, valueText: "\(pct)%", detail: resetDetail, tone: tone)
        }
        var rows: [SlashCardSpec.MetricRow] = []
        if let credits = account.credits {
            if credits.unlimited {
                rows.append(.init(label: String(localized: "余额"), value: String(localized: "无限制")))
            } else if let balance = credits.balance?.doubleValue {
                rows.append(.init(label: String(localized: "余额"), value: String(format: "$%.2f", balance)))
            }
        }
        if account.limitReached {
            rows.append(.init(label: String(localized: "额度状态"), value: String(localized: "已达上限"), tone: .danger))
        }
        return SlashCardSpec(
            id: id,
            kind: .usage,
            command: "usage",
            title: SlashCardSpec.Kind.usage.defaultTitle,
            summary: account.plan,
            bars: bars,
            rows: rows,
            emptyMessage: bars.isEmpty && rows.isEmpty ? String(localized: "暂无账号额度数据") : nil
        )
    }

    @MainActor
    static func fromStatus(id: String, session: Session, project: Project?, context: NativeContext?) -> SlashCardSpec {
        var rows: [SlashCardSpec.MetricRow] = []
        if let agent = session.agent, !agent.isEmpty { rows.append(.init(label: "Agent", value: backendLabel(agent))) }
        if let model = session.model, !model.isEmpty { rows.append(.init(label: String(localized: "模型"), value: model)) }
        if !session.mode.isEmpty { rows.append(.init(label: String(localized: "模式"), value: session.mode)) }
        if let approval = session.approval, !approval.isEmpty { rows.append(.init(label: String(localized: "权限"), value: approval)) }
        if let cwd = project?.cwd, !cwd.isEmpty { rows.append(.init(label: String(localized: "工作目录"), value: cwd, mono: true)) }
        rows.append(.init(label: String(localized: "会话 ID"), value: session.nativeSessionId ?? session.id, mono: true))

        var bars: [SlashCardSpec.ProgressBarItem] = []
        if let context, context.size > 0 {
            let ratio = min(1.0, max(0.0, Double(context.used) / Double(context.size)))
            let pct = Int((ratio * 100).rounded())
            let tone: SlashCardSpec.Tone = ratio >= 0.9 ? .danger : ratio >= 0.75 ? .warning : .neutral
            bars.append(.init(label: String(localized: "上下文"), ratio: ratio, valueText: "\(compactTokens(context.used)) / \(compactTokens(context.size)) (\(pct)%)", tone: tone))
        }
        return SlashCardSpec(id: id, kind: .status, command: "status", title: SlashCardSpec.Kind.status.defaultTitle, bars: bars, rows: rows)
    }

    static func fromMcp(id: String, extensions: LoadedExtensions?, extensionsOff: [String], loading: Bool = false, error: String? = nil) -> SlashCardSpec {
        if loading { return SlashCardSpec(id: id, kind: .mcp, command: "mcp", title: SlashCardSpec.Kind.mcp.defaultTitle, loading: true) }
        if let error { return SlashCardSpec(id: id, kind: .mcp, command: "mcp", title: SlashCardSpec.Kind.mcp.defaultTitle, error: error, canRetry: true) }
        let rows: [SlashCardSpec.MetricRow]
        if let runtime = extensions?.runtimeMcp {
            rows = runtime.map { item in
                let disabled = item.enabled?.boolValue == false
                let (stateLabel, tone): (String, SlashCardSpec.Tone) = if disabled {
                    (String(localized: "已停用"), .neutral)
                } else {
                    switch item.state {
                    case "loaded": (String(localized: "已连接"), .success)
                    case "error": (String(localized: "连接异常"), .danger)
                    case "pending": (String(localized: "待连接"), .warning)
                    default: (String(localized: "状态未知"), .neutral)
                    }
                }
                let toolsText = item.tools.map { String(localized: "\($0.intValue) 个工具") }
                return .init(label: item.name, value: toolsText ?? stateLabel, secondary: toolsText != nil ? stateLabel : nil, mono: true, tone: tone, dot: tone)
            }
        } else {
            rows = (extensions?.mcp ?? []).map { item in
                let off = extensionsOff.contains("mcp:\(item.name)")
                let toolsText = item.tools.map { String(localized: "\($0.intValue) 个工具") } ?? ""
                return .init(label: item.name, value: off ? String(localized: "已停用") : toolsText, mono: true, dot: off ? .neutral : .success)
            }
        }
        let scopeText = extensions?.runtimeMcp != nil ? String(localized: "当前会话") : String(localized: "启动配置")
        let timeText = extensions.flatMap { formatDateTime(value: $0.checkedAt) }
        let note = extensions != nil ? [scopeText, timeText].compactMap { $0 }.joined(separator: " · ") : nil
        return SlashCardSpec(
            id: id,
            kind: .mcp,
            command: "mcp",
            title: SlashCardSpec.Kind.mcp.defaultTitle,
            summary: rows.isEmpty ? nil : String(localized: "\(rows.count) 项"),
            rows: rows,
            note: note,
            emptyMessage: rows.isEmpty ? String(localized: "没有 MCP 服务") : nil
        )
    }

    static func fromSlashDirectory(id: String, skills: Bool, items: [NativeSlashItem], extensionsOff: [String]) -> SlashCardSpec {
        let filtered = items.filter { $0.isSkill == skills }
        let rows: [SlashCardSpec.MetricRow] = filtered.prefix(24).map { item in
            let off = skills && extensionsOff.contains("skill:\(item.name)")
            return .init(label: "/\(item.name)", value: off ? String(localized: "已停用") : (item.hint ?? ""), secondary: item.description_, mono: true, tone: .neutral)
        }
        let kind: SlashCardSpec.Kind = skills ? .skills : .help
        let note = filtered.count > 24 ? String(localized: "已显示前 24 / \(filtered.count) 项") : nil
        return SlashCardSpec(
            id: id,
            kind: kind,
            command: skills ? "skills" : "help",
            title: kind.defaultTitle,
            summary: filtered.isEmpty ? nil : String(localized: "\(filtered.count) 项"),
            rows: rows,
            note: note,
            emptyMessage: filtered.isEmpty ? (skills ? String(localized: "当前会话没有可用技能") : String(localized: "没有可用命令")) : nil
        )
    }

    static func fromGoal(id: String, goal: SessionGoal?) -> SlashCardSpec {
        guard let goal else {
            return SlashCardSpec(
                id: id,
                kind: .goal,
                command: "goal",
                title: SlashCardSpec.Kind.goal.defaultTitle,
                emptyMessage: String(localized: "尚未设置目标，输入 /goal <内容> 开始")
            )
        }
        let statusText: String = switch goal.status {
        case "active", "running": String(localized: "进行中")
        case "paused": String(localized: "已暂停")
        case "completed": String(localized: "已完成")
        case "failed": String(localized: "已失败")
        default: goal.status
        }
        var rows: [SlashCardSpec.MetricRow] = [.init(label: String(localized: "目标"), value: goal.objective)]
        if let reason = goal.reason, !reason.isEmpty { rows.append(.init(label: String(localized: "说明"), value: reason)) }
        var bars: [SlashCardSpec.ProgressBarItem] = []
        if let used = goal.tokensUsed?.int64Value, let budget = goal.tokenBudget?.int64Value, budget > 0 {
            let ratio = min(1.0, max(0.0, Double(used) / Double(budget)))
            bars.append(.init(label: String(localized: "Token 预算"), ratio: ratio, valueText: "\(compactTokens(used)) / \(compactTokens(budget))", tone: ratio >= 0.9 ? .danger : ratio >= 0.75 ? .warning : .neutral))
        }
        return SlashCardSpec(id: id, kind: .goal, command: "goal", title: SlashCardSpec.Kind.goal.defaultTitle, summary: statusText, bars: bars, rows: rows, note: formatDateTime(value: goal.updatedAt))
    }

    static func compactTokens(_ value: Int64) -> String {
        if value >= 10_000 { return "\((value + 500) / 1000)k" }
        if value >= 1_000 { return String(format: "%.1fk", Double(value) / 1000.0) }
        return "\(value)"
    }

    private static func localizedCategoryLabel(_ id: String, fallback: String) -> String {
        let map: [String: String] = [
            "system_prompt": String(localized: "系统提示词"),
            "system_tools": String(localized: "系统工具"),
            "tools": String(localized: "工具定义"),
            "mcp_tools": String(localized: "MCP 工具"),
            "mcp": String(localized: "MCP 工具"),
            "memory_files": String(localized: "记忆文件"),
            "rules": String(localized: "规则"),
            "skills": "Skills",
            "subagents": String(localized: "子 Agent"),
            "messages": String(localized: "对话消息"),
            "conversation": String(localized: "对话消息"),
            "cacheRead": String(localized: "缓存读取"),
            "cacheWrite": String(localized: "缓存写入"),
            "cached_input": String(localized: "缓存输入"),
            "input": String(localized: "未缓存输入"),
            "free_space": String(localized: "剩余空间"),
            "autocompact_buffer": String(localized: "自动压缩缓冲"),
        ]
        return map[id] ?? (fallback.isEmpty ? id : fallback)
    }
}
