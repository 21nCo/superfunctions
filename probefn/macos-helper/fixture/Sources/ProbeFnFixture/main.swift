import SwiftUI

// A window with a text field, a button and a label, each with an accessibility
// identifier. The helper's acceptance run drives it; nothing here is product code.
struct FixtureView: View {
    @State private var name = ""
    @State private var greeting = ""

    var body: some View {
        VStack(spacing: 12) {
            TextField("Name", text: $name)
                .accessibilityIdentifier("name-field")
            Button("Greet") { greeting = "Hello, \(name)!" }
                .accessibilityIdentifier("greet-button")
            Text(greeting)
                .accessibilityIdentifier("greeting-label")
        }
        .padding(24)
        .frame(width: 320)
    }
}

struct FixtureApp: App {
    var body: some Scene {
        WindowGroup("ProbeFn Fixture") { FixtureView() }
    }
}

FixtureApp.main()
