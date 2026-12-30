import ApplicationServices
import CoreGraphics
import Foundation

func emit(_ message: String) {
    print(message)
    fflush(stdout)
}

func windows(_ pid: Int32) -> [CGRect] {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let entries = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    return entries.compactMap { info in
        guard info[kCGWindowOwnerPID as String] as? Int32 == pid,
              info[kCGWindowLayer as String] as? Int == 0,
              (info[kCGWindowAlpha as String] as? Double ?? 0) > 0,
              let bounds = info[kCGWindowBounds as String] as? [String: Any] else { return nil }
        return CGRect(dictionaryRepresentation: bounds as CFDictionary)
    }
}

func resizeWindow(_ pid: Int32, _ target: CGSize, _ bounds: CGRect) -> Bool {
    var value: CFTypeRef?
    let app = AXUIElementCreateApplication(pid)
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value) == .success,
          let candidates = value as? [AXUIElement] else { return false }
    for window in candidates {
        var positionValue: CFTypeRef?
        var sizeValue: CFTypeRef?
        guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &positionValue) == .success,
              AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &sizeValue) == .success,
              let positionValue = positionValue, CFGetTypeID(positionValue) == AXValueGetTypeID(),
              let sizeValue = sizeValue, CFGetTypeID(sizeValue) == AXValueGetTypeID() else { continue }
        var position = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(positionValue as! AXValue, .cgPoint, &position),
              AXValueGetValue(sizeValue as! AXValue, .cgSize, &size),
              abs(position.x - bounds.minX) <= 2, abs(position.y - bounds.minY) <= 2,
              abs(size.width - bounds.width) <= 2, abs(size.height - bounds.height) <= 2 else { continue }
        var desired = CGSize(width: size.width + target.width - bounds.width,
                             height: size.height + target.height - bounds.height)
        guard let requested = AXValueCreate(.cgSize, &desired) else { return false }
        return AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, requested) == .success
    }
    return false
}

func observe(_ pid: Int32, _ width: Int, _ height: Int, _ timeout: Int) {
    let desired = CGSize(width: width, height: height)
    let deadline = ProcessInfo.processInfo.systemUptime + Double(timeout) / 1000
    var lastResize = -1.0
    var lastObserved = "none"
    while ProcessInfo.processInfo.systemUptime < deadline {
        let visible = windows(pid)
        if visible.contains(where: { $0.size == desired }) {
            emit("VISIBLE")
            return
        }
        if let largest = visible.max(by: { $0.width * $0.height < $1.width * $1.height }) {
            lastObserved = "\(Int(largest.width))x\(Int(largest.height))"
            if largest.width >= desired.width * 0.75 && largest.height >= desired.height * 0.75 {
                if !AXIsProcessTrusted() {
                    emit("ERROR Window is \(lastObserved), not \(width)x\(height). Grant the invoking terminal Accessibility access to normalize its size.")
                    return
                }
                let now = ProcessInfo.processInfo.systemUptime
                if now - lastResize >= 0.15 {
                    _ = resizeWindow(pid, desired, largest)
                    lastResize = now
                }
            }
        }
        Thread.sleep(forTimeInterval: 0.010)
    }
    emit("ERROR Timed out waiting for an on-screen \(width)x\(height) window (last visible size: \(lastObserved)). Check display and Accessibility settings.")
}

_ = windows(ProcessInfo.processInfo.processIdentifier)
emit("READY")
while let input = readLine() {
    let fields = input.split(separator: " ").compactMap { Int($0) }
    guard fields.count == 4, let pid = Int32(exactly: fields[0]) else {
        emit("ERROR Invalid window probe request")
        continue
    }
    observe(pid, fields[1], fields[2], fields[3])
}
