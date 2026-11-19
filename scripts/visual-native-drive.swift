import AppKit
import ApplicationServices
import Foundation

func option(_ name: String) -> String {
    CommandLine.arguments.first(where: { $0.hasPrefix("--\(name)=") })?.dropFirst(name.count + 3).description ?? ""
}
guard AXIsProcessTrusted(), CGPreflightPostEventAccess() else {
    fputs("The invoking app needs existing Accessibility and input access; no permission request was made.\n", stderr)
    exit(2)
}
guard let pid = Int32(option("pid")) else { fatalError("Pass the dedicated native reference PID") }
var candidate: NSRunningApplication?
for _ in 0..<100 {
    candidate = NSRunningApplication(processIdentifier: pid)
    if candidate?.bundleIdentifier != nil { break }
    Thread.sleep(forTimeInterval: 0.05)
}
guard let application = candidate,
      application.executableURL?.resolvingSymlinksInPath().path == URL(fileURLWithPath: option("executable")).resolvingSymlinksInPath().path,
      application.bundleIdentifier?.hasPrefix("com.openai.gpui-chat-clone.capture.") == true else {
    fatalError("Refusing to drive a process other than the dedicated native reference bundle")
}
let capture = URL(fileURLWithPath: option("capture"))
let output = URL(fileURLWithPath: option("output"))
let plan = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: option("plan")))) as! [[String: String]]
let root = AXUIElementCreateApplication(pid)
func value(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var result: CFTypeRef?
    AXUIElementCopyAttributeValue(element, attribute as CFString, &result)
    return result
}
func descendants(_ element: AXUIElement, depth: Int = 0) -> [AXUIElement] {
    if depth > 35 { return [] }
    return (value(element, kAXChildrenAttribute) as? [AXUIElement] ?? []).flatMap { [$0] + descendants($0, depth: depth + 1) }
}
func elements() -> [AXUIElement] {
    (value(root, kAXWindowsAttribute) as? [AXUIElement] ?? []).flatMap { [$0] + descendants($0) }
}
func title(_ element: AXUIElement) -> String {
    value(element, kAXTitleAttribute) as? String ?? value(element, kAXDescriptionAttribute) as? String ?? ""
}
func frame(_ element: AXUIElement) -> CGRect {
    var point = CGPoint.zero
    var size = CGSize.zero
    if let raw = value(element, kAXPositionAttribute) { AXValueGetValue(raw as! AXValue, .cgPoint, &point) }
    if let raw = value(element, kAXSizeAttribute) { AXValueGetValue(raw as! AXValue, .cgSize, &size) }
    return CGRect(origin: point, size: size)
}
func find(_ label: String, role: String?) -> AXUIElement {
    for _ in 0..<120 {
        if let found = elements().first(where: {
            (title($0) == label || value($0, kAXValueAttribute) as? String == label || value($0, kAXIdentifierAttribute) as? String == label)
                && (role == nil || value($0, kAXRoleAttribute) as? String == role)
        }) { return found }
        Thread.sleep(forTimeInterval: 0.05)
    }
    fatalError("Missing dedicated native reference control: \(label)")
}
func key(_ code: CGKeyCode, flags: CGEventFlags) {
    application.activate(options: [.activateAllWindows])
    Thread.sleep(forTimeInterval: 0.15)
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)!
        event.flags = flags
        event.postToPid(pid)
        Thread.sleep(forTimeInterval: 0.08)
    }
}
func click(_ element: AXUIElement) {
    application.activate(options: [.activateAllWindows])
    Thread.sleep(forTimeInterval: 0.1)
    let bounds = frame(element)
    let point = CGPoint(x: bounds.midX, y: bounds.midY)
    for kind in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
        let event = CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: point, mouseButton: .left)!
        event.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.08)
    }
    // Keep the pointer off the captured controls; both renderers use the same resting point.
    let window = (value(root, kAXWindowsAttribute) as! [AXUIElement])[0]
    let windowFrame = frame(window)
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved,
            mouseCursorPosition: CGPoint(x: windowFrame.maxX - 4, y: windowFrame.minY + 300), mouseButton: .left)!.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.5)
}
try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
application.activate(options: [.activateAllWindows])
for action in plan {
    if let label = action["waitFor"] { _ = find(label, role: action["role"]) }
    if let raw = action["waitMilliseconds"], let milliseconds = Double(raw), milliseconds > 0, milliseconds <= 5000 {
        Thread.sleep(forTimeInterval: milliseconds / 1000)
    }
    if let label = action["click"] { click(find(label, role: action["role"])) }
    if let name = action["capture"] {
        try? FileManager.default.removeItem(at: capture)
        let metadata = URL(fileURLWithPath: capture.path + ".render.json")
        try? FileManager.default.removeItem(at: metadata)
        key(111, flags: [.maskCommand, .maskShift])
        for _ in 0..<400 {
            if FileManager.default.fileExists(atPath: capture.path) && FileManager.default.fileExists(atPath: metadata.path) { break }
            Thread.sleep(forTimeInterval: 0.05)
        }
        try Data(contentsOf: capture).write(to: output.appendingPathComponent(name + ".png"))
        try Data(contentsOf: metadata).write(to: output.appendingPathComponent(name + ".png.render.json"))
        let controls = elements().map { element -> [String: Any] in
            let bounds = frame(element)
            return ["title": title(element), "role": value(element, kAXRoleAttribute) as? String ?? "", "rect": [bounds.minX, bounds.minY, bounds.width, bounds.height]]
        }
        try JSONSerialization.data(withJSONObject: controls, options: [.prettyPrinted, .sortedKeys])
            .write(to: output.appendingPathComponent(name + ".accessibility.json"))
        print(name)
    }
}
