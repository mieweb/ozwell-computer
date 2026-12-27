// Run from an unlocked Mac desktop against the app on a mounted DMG.
// mac-launch <mounted.app> <isolated-home> <expected-origin> [loopback-registry-status-file]
// With three arguments the test only clicks Cancel. The connection mode requires a
// loopback-only fixture that writes {"count":1,"online":true,"assets":[]} after enrollment.
import AppKit
import ApplicationServices

enum SmokeFailure: Error { case failed(String) }
func check(_ condition: Bool, _ message: String) throws {
    if !condition { throw SmokeFailure.failed(message) }
}
func wait(_ seconds: TimeInterval, for message: String, until predicate: () -> Bool) throws {
    let end = Date().addingTimeInterval(seconds)
    while !predicate() {
        try check(Date() < end, message)
        RunLoop.current.run(until: Date().addingTimeInterval(0.15))
    }
}
func attr(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(item, key as CFString, &value) == .success ? value : nil
}
func allControls(_ app: AXUIElement) -> [AXUIElement] {
    var pending = (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    var visited: [AXUIElement] = []
    while let next = pending.popLast(), visited.count < 150 {
        if visited.contains(where: { CFEqual($0, next) }) { continue }
        visited.append(next)
        pending += (attr(next, kAXChildrenAttribute) as? [AXUIElement]) ?? []
    }
    return visited
}
func label(_ item: AXUIElement) -> String {
    return (attr(item, kAXTitleAttribute) as? String) ?? (attr(item, kAXDescriptionAttribute) as? String) ?? ""
}
func button(_ app: AXUIElement, _ title: String) -> AXUIElement? {
    return allControls(app).first { (attr($0, kAXRoleAttribute) as? String) == kAXButtonRole && label($0) == title }
}
func press(_ item: AXUIElement?) throws {
    guard let item, AXUIElementPerformAction(item, kAXPressAction as CFString) == .success else {
        throw SmokeFailure.failed("Could not press the specified control")
    }
}
func run() throws {
    let args = Array(CommandLine.arguments.dropFirst())
    try check(args.count == 3 || args.count == 4, "Expected mounted.app, isolated-home, expected-origin, and optionally the loopback status file")
    let console = CGSessionCopyCurrentDictionary() as? [String: Any]
    try check(console?[kCGSessionOnConsoleKey as String] as? Bool == true &&
        console?["CGSSessionScreenIsLocked"] as? Bool != true,
        "An unlocked interactive console session is required for the LaunchServices window check")
    try check(AXIsProcessTrusted(), "The test runner requires existing Accessibility access to inspect its own app window")
    let volumeApp = URL(fileURLWithPath: args[0]).standardizedFileURL
    try check(volumeApp.lastPathComponent == "Connect Neb.app", "Expected the mounted Connect Neb app")
    let home = URL(fileURLWithPath: args[1]).standardizedFileURL
    let fm = FileManager.default
    try check(try fm.contentsOfDirectory(atPath: home.path).isEmpty, "The test requires an empty temporary home")
    let origin = args[2]
    if args.count == 4 {
        let url = URL(string: origin)
        try check(url?.scheme == "http" && url?.host == "127.0.0.1" && url?.port != nil, "Connection testing requires an isolated 127.0.0.1 Orchestrator")
    }
    try check(!fm.fileExists(atPath: volumeApp.appendingPathComponent("Contents/Resources/Connect.command").path), "Unexpected second launchable command document")
    try check(fm.isExecutableFile(atPath: volumeApp.appendingPathComponent("Contents/Helpers/node").path) &&
        fm.isReadableFile(atPath: volumeApp.appendingPathComponent("Contents/Resources/neb/dist/neb/cli.js").path),
        "Expected the bundled Neb runtime and CLI")
    let config = NSWorkspace.OpenConfiguration()
    config.createsNewApplicationInstance = true
    config.activates = true
    let port = ProcessInfo.processInfo.environment["NEB_TEST_PORT"] ?? "0"
    config.environment = [
        "HOME": home.path, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "NEB_SHARING_FILE": home.appendingPathComponent("sharing.json").path,
        "NEB_CONNECTOR_STATE_FILE": home.appendingPathComponent("connector.json").path,
        "NEB_TOKEN_FILE": home.appendingPathComponent("token").path,
        "NEB_PORT": port, "NEB_HOST": "127.0.0.1", "NEB_DEVICE_NAME": "Isolated LaunchServices test",
    ]
    var opened: NSRunningApplication?, launchError: Error?
    NSWorkspace.shared.openApplication(at: volumeApp, configuration: config) { opened = $0; launchError = $1 }
    try wait(75, for: "Timed out waiting for LaunchServices to open Connect Neb") { opened != nil || launchError != nil }
    if let launchError { throw launchError }
    guard let app = opened else { throw SmokeFailure.failed("No launched app") }
    defer { if !app.isTerminated { app.terminate() } }
    let ui = AXUIElementCreateApplication(app.processIdentifier)
    try wait(20, for: "No native pairing window appeared") { button(ui, "Connect") != nil }
    let items = allControls(ui)
    try check(items.contains { ((attr($0, kAXValueAttribute) as? String) ?? "").contains(origin) }, "Window did not display the expected origin")
    let boxes = items.filter { (attr($0, kAXRoleAttribute) as? String) == kAXCheckBoxRole }
    try check(Set(boxes.map { String(label($0).prefix { $0 != " " }) }) == Set(["Desktop", "Shell", "Files"]), "Window must show the three resource choices")
    print("LaunchServices opened the native window with the expected origin and resource choices")
    if args.count == 3 {
        try press(button(ui, "Cancel"))
        try wait(10, for: "Cancel did not close the app") { app.isTerminated }
        print("Cancel closed Connect Neb before enrollment")
        return
    }
    let folder = "Shared folder: " + home.path
    try check(items.contains { (attr($0, kAXValueAttribute) as? String) == folder }, "The app did not resolve the isolated HOME")
    for box in boxes {
        if (attr(box, kAXValueAttribute) as? NSNumber)?.boolValue == true { try press(box) }
        try check((attr(box, kAXValueAttribute) as? NSNumber)?.intValue == 0, "Failed to turn off sharing for the synthetic device")
    }
    func registry() -> [String: Any]? {
        guard let data = fm.contents(atPath: args[3]) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
    try check((registry()?["count"] as? Int) == 0, "Expected an empty synthetic device registry")
    try press(button(ui, "Connect"))
    try wait(180, for: "Synthetic device did not come online with zero shares") {
        guard let state = registry() else { return false }
        return state["count"] as? Int == 1 && state["online"] as? Bool == true && (state["assets"] as? [String]) == []
    }
    try wait(10, for: "Native window did not report the connection") {
        allControls(ui).contains { ((attr($0, kAXValueAttribute) as? String) ?? "").contains("Connected") }
    }
    try press(button(ui, "Stop"))
    try wait(20, for: "Stop did not disconnect the isolated device") { (registry()?["online"] as? Bool) == false }
    try wait(10, for: "Window did not report that Neb stopped") {
        button(ui, "Cancel") != nil && allControls(ui).contains { (attr($0, kAXValueAttribute) as? String) == "Neb stopped." }
    }
    try press(button(ui, "Cancel"))
    try wait(10, for: "Cancel did not close the idle window") { app.isTerminated }
    print("Real Neb enrolled with zero shared resources; Stop disconnected it")
}
do { try run() }
catch { FileHandle.standardError.write(Data("Mac launch smoke failed: \(error)\n".utf8)); exit(1) }
