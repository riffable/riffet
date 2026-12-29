import AppKit
import SwiftUI

/// A date, a time, or both, in the app's field (Web: `<input type="date">` in `Input`): the parts are
/// typed or stepped with ↑ ↓ as in the system's field, and a calendar beside them opens in the drawn
/// popover. In place of `DatePicker`'s `.field`, `.compact` and `.graphical` styles.
struct RiffetDateField: View {
    @Binding var selection: Date
    var minimum: Date? = nil
    var maximum: Date? = nil
    var components: DatePickerComponents = .date
    @Environment(\.isEnabled) private var enabled
    @State private var calendarOpen = false
    @FocusState private var focused: Bool
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: Space.xs) {
            DateText(selection: $selection, minimum: minimum, maximum: maximum, components: components)
                .focused($focused)
                .fixedSize()
            if components.contains(.date) {
                Button { calendarOpen.toggle() } label: {
                    Image(icon: "calendar").font(RiffetFont.text(RiffetTextSize.xs)).foregroundStyle(palette.fg3)
                }
                .buttonStyle(IconButtonStyle(size: 20))
                .accessibilityLabel("日历")
                .tip("日历")
                .stylePopover(isPresented: $calendarOpen) {
                    CalendarGrid(selection: $selection, minimum: minimum, maximum: maximum)
                        .padding(Space.sm)
                }
            }
        }
        .padding(.leading, Space.sm)
        .padding(.trailing, components.contains(.date) ? Space.xxs : Space.sm)
        .frame(minHeight: Space.xl + Space.xs)
        .fieldBezel(focused: focused)
        .onChange(of: enabled) { _, enabled in if !enabled { calendarOpen = false } }
    }
}

/// The system's date field without its bezel or fill, in the app's text face.
private struct DateText: NSViewRepresentable {
    @Binding var selection: Date
    let minimum: Date?
    let maximum: Date?
    let components: DatePickerComponents

    func makeCoordinator() -> Coordinator { Coordinator(selection: $selection) }

    func makeNSView(context: Context) -> NSDatePicker {
        let picker = NSDatePicker()
        picker.datePickerStyle = .textField
        picker.isBezeled = false
        picker.isBordered = false
        picker.drawsBackground = false
        picker.focusRingType = .none
        picker.target = context.coordinator
        picker.action = #selector(Coordinator.changed(_:))
        return picker
    }

    func updateNSView(_ picker: NSDatePicker, context: Context) {
        context.coordinator.selection = $selection
        picker.isEnabled = context.environment.isEnabled
        var elements: NSDatePicker.ElementFlags = []
        if components.contains(.date) { elements.insert(.yearMonthDay) }
        if components.contains(.hourAndMinute) { elements.insert(.hourMinute) }
        if picker.datePickerElements != elements { picker.datePickerElements = elements }
        picker.minDate = minimum
        picker.maxDate = maximum
        let size = S(RiffetTextSize.sm.size)
        let style = DisplayPreferences.shared.style.fonts
        let font = RiffetFace.nsFont(size: size, mono: false, plugin: AppearanceFonts.current, style: style) ?? .systemFont(ofSize: size)
        if picker.font != font { picker.font = font }
        if picker.dateValue != selection { picker.dateValue = selection }
    }

    final class Coordinator: NSObject {
        var selection: Binding<Date>
        init(selection: Binding<Date>) { self.selection = selection }

        @MainActor @objc func changed(_ picker: NSDatePicker) {
            if picker.isEnabled, selection.wrappedValue != picker.dateValue { selection.wrappedValue = picker.dateValue }
        }
    }
}

/// The month grid of the calendar popover; choosing a day keeps the time of day.
private struct CalendarGrid: NSViewRepresentable {
    @Binding var selection: Date
    let minimum: Date?
    let maximum: Date?

    func makeCoordinator() -> DateText.Coordinator { DateText.Coordinator(selection: $selection) }

    func makeNSView(context: Context) -> NSDatePicker {
        let picker = NSDatePicker()
        picker.datePickerStyle = .clockAndCalendar
        picker.datePickerElements = .yearMonthDay
        picker.isBezeled = false
        picker.isBordered = false
        picker.drawsBackground = false
        picker.target = context.coordinator
        picker.action = #selector(DateText.Coordinator.changed(_:))
        return picker
    }

    func updateNSView(_ picker: NSDatePicker, context: Context) {
        context.coordinator.selection = $selection
        picker.isEnabled = context.environment.isEnabled
        picker.minDate = minimum
        picker.maxDate = maximum
        if picker.dateValue != selection { picker.dateValue = selection }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSDatePicker, context: Context) -> CGSize? {
        nsView.fittingSize
    }
}
