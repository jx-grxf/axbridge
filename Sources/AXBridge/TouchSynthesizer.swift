#if canImport(UIKit) && DEBUG && targetEnvironment(simulator)
import Darwin
import UIKit

/// Delivers a real touch to the app, for controls that expose no accessibility activation
/// (custom gestures, `onTapGesture` on shapes, map annotations). Built the way KIF and EarlGrey
/// do it: a UITouch with private setters and an IOHIDEvent attached, so gesture recognizers and
/// SwiftUI treat it like a finger. Debug builds in the Simulator only, like the rest of the bridge.
@MainActor
enum TouchSynthesizer {
    enum Failure: Error, CustomStringConvertible {
        case unavailable(String)
        case noWindow(CGPoint)

        var description: String {
            switch self {
            case .unavailable(let what): return "touch synthesis unavailable on this iOS version (\(what))"
            case .noWindow(let p): return "no window at \(Int(p.x)) \(Int(p.y))"
            }
        }
    }

    private static let touchSelectors = [
        "setWindow:", "setView:", "setTapCount:", "setPhase:", "_setLocationInWindow:resetPrevious:", "setTimestamp:", "_setHidEvent:",
    ]
    private static let eventSelectors = ["_clearTouches", "_setHIDEvent:", "_addTouch:forDelayedDelivery:"]

    /// `point` is in screen coordinates, as the listing reports them.
    static func tap(at point: CGPoint, hold seconds: Double = 0) async throws {
        try HID.load()
        guard let window = window(at: point) else { throw Failure.noWindow(point) }
        let location = window.convert(point, from: screenSpace(of: window))
        // Everything is checked before the touch begins: a touch that begins and never ends
        // leaves buttons highlighted and gesture recognizers stuck.
        let touch = try makeTouch(at: location, in: window)
        _ = try touchesEvent(for: window)
        try send(touch, phase: .began, at: location, screen: point)
        let hold = max(seconds, 0.05)
        try? await Task.sleep(nanoseconds: UInt64(hold * 1_000_000_000))
        do {
            try send(touch, phase: .ended, at: location, screen: point)
        } catch {
            try? send(touch, phase: .cancelled, at: location, screen: point)
            throw error
        }
    }

    private static func screenSpace(of window: UIWindow) -> UICoordinateSpace {
        window.windowScene?.screen.coordinateSpace ?? window.screen.coordinateSpace
    }

    /// The topmost visible window that has a view under the point.
    private static func window(at point: CGPoint) -> UIWindow? {
        let windows = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .filter { !$0.isHidden && $0.alpha > 0.01 && $0.isUserInteractionEnabled }
            .sorted { $0.windowLevel.rawValue > $1.windowLevel.rawValue }
        return windows.first { window in
            let local = window.convert(point, from: screenSpace(of: window))
            return window.bounds.contains(local) && window.hitTest(local, with: nil) != nil
        }
    }

    private static func touchesEvent(for window: UIWindow) throws -> UIEvent {
        let app = UIApplication.shared
        let event: UIEvent?
        if app.responds(to: Selector(("_touchesEventForWindow:"))) {
            event = app.perform(Selector(("_touchesEventForWindow:")), with: window)?.takeUnretainedValue() as? UIEvent
        } else {
            event = app.perform(Selector(("_touchesEvent")))?.takeUnretainedValue() as? UIEvent
        }
        guard let event else { throw Failure.unavailable("_touchesEvent") }
        for name in eventSelectors where !event.responds(to: Selector((name))) {
            throw Failure.unavailable(name)
        }
        return event
    }

    private static func makeTouch(at location: CGPoint, in window: UIWindow) throws -> UITouch {
        let touch = UITouch()
        for name in touchSelectors where !touch.responds(to: Selector((name))) {
            throw Failure.unavailable(name)
        }
        let view = window.hitTest(location, with: nil)
        try call(touch, "setWindow:", object: window)
        try call(touch, "setView:", object: view)
        if touch.responds(to: Selector(("setGestureView:"))) {
            try call(touch, "setGestureView:", object: view)
        }
        try call(touch, "setTapCount:", int: 1)
        // Setters that come and go between iOS versions; the touch works without them.
        for name in ["setIsTap:", "_setIsFirstTouchForView:"] where touch.responds(to: Selector((name))) {
            try call(touch, name, bool: true)
        }
        if touch.responds(to: Selector(("_setIsTapToClick:"))) {
            try call(touch, "_setIsTapToClick:", bool: false)
        }
        if touch.responds(to: Selector(("setInitialTouchTimestamp:"))) {
            try call(touch, "setInitialTouchTimestamp:", double: ProcessInfo.processInfo.systemUptime)
        }
        return touch
    }

    private static func send(_ touch: UITouch, phase: UITouch.Phase, at location: CGPoint, screen: CGPoint) throws {
        let now = ProcessInfo.processInfo.systemUptime
        try call(touch, "setPhase:", int: phase.rawValue)
        try call(touch, "_setLocationInWindow:resetPrevious:", point: location, bool: phase == .began)
        try call(touch, "setTimestamp:", double: now)

        // The digitizer reports screen coordinates; the touch carries window coordinates.
        let hid = HID.event(at: screen, touching: phase == .began || phase == .moved || phase == .stationary)
        defer { HID.release(hid) }
        try call(touch, "_setHidEvent:", pointer: hid)

        guard let window = touch.window else { throw Failure.unavailable("UITouch.window") }
        let event = try touchesEvent(for: window)
        try call(event, "_clearTouches")
        try call(event, "_setHIDEvent:", pointer: hid)
        if event.responds(to: Selector(("_setTimestamp:"))) {
            try call(event, "_setTimestamp:", double: now)
        }
        try call(event, "_addTouch:forDelayedDelivery:", object: touch, bool: false)
        UIApplication.shared.sendEvent(event)
    }

    // MARK: Calling private setters

    private static func imp(_ target: NSObject, _ name: String) throws -> IMP {
        let selector = Selector((name))
        guard target.responds(to: selector), let imp = target.method(for: selector) else {
            throw Failure.unavailable(name)
        }
        return imp
    }

    private static func call(_ t: NSObject, _ name: String) throws {
        typealias F = @convention(c) (NSObject, Selector) -> Void
        unsafeBitCast(try imp(t, name), to: F.self)(t, Selector((name)))
    }

    private static func call(_ t: NSObject, _ name: String, object: AnyObject?) throws {
        typealias F = @convention(c) (NSObject, Selector, AnyObject?) -> Void
        unsafeBitCast(try imp(t, name), to: F.self)(t, Selector((name)), object)
    }

    private static func call(_ t: NSObject, _ name: String, object: AnyObject?, bool: Bool) throws {
        typealias F = @convention(c) (NSObject, Selector, AnyObject?, Bool) -> Void
        unsafeBitCast(try imp(t, name), to: F.self)(t, Selector((name)), object, bool)
    }

    private static func call(_ t: NSObject, _ name: String, int: Int) throws {
        typealias F = @convention(c) (NSObject, Selector, Int) -> Void
        unsafeBitCast(try imp(t, name), to: F.self)(t, Selector((name)), int)
    }

    private static func call(_ t: NSObject, _ name: String, bool: Bool) throws {
        typealias F = @convention(c) (NSObject, Selector, Bool) -> Void
        unsafeBitCast(try imp(t, name), to: F.self)(t, Selector((name)), bool)
    }

    private static func call(_ t: NSObject, _ name: String, double: Double) throws {
        typealias F = @convention(c) (NSObject, Selector, Double) -> Void
        unsafeBitCast(try imp(t, name), to: F.self)(t, Selector((name)), double)
    }

    private static func call(_ t: NSObject, _ name: String, point: CGPoint, bool: Bool) throws {
        typealias F = @convention(c) (NSObject, Selector, CGPoint, Bool) -> Void
        unsafeBitCast(try imp(t, name), to: F.self)(t, Selector((name)), point, bool)
    }

    private static func call(_ t: NSObject, _ name: String, pointer: UnsafeMutableRawPointer) throws {
        typealias F = @convention(c) (NSObject, Selector, UnsafeMutableRawPointer) -> Void
        unsafeBitCast(try imp(t, name), to: F.self)(t, Selector((name)), pointer)
    }
}

/// IOKit's digitizer event functions, looked up at runtime because they are not in the SDK.
@MainActor
private enum HID {
    typealias CreateHand = @convention(c) (
        CFAllocator?, UInt64, UInt32, UInt32, UInt32, UInt32, UInt32,
        Double, Double, Double, Double, Double, Bool, Bool, UInt32
    ) -> UnsafeMutableRawPointer?
    typealias CreateFinger = @convention(c) (
        CFAllocator?, UInt64, UInt32, UInt32, UInt32,
        Double, Double, Double, Double, Double, Double, Double, Double, Double, Double,
        Bool, Bool, UInt32
    ) -> UnsafeMutableRawPointer?
    typealias SetInteger = @convention(c) (UnsafeMutableRawPointer, UInt32, Int) -> Void
    typealias Append = @convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer, UInt32) -> Void

    private static var createHand: CreateHand?
    private static var createFinger: CreateFinger?
    private static var setInteger: SetInteger?
    private static var append: Append?

    private static let transducerHand: UInt32 = 3
    private static let eventRange: UInt32 = 1 << 0
    private static let eventTouch: UInt32 = 1 << 1
    private static let fieldIsDisplayIntegrated: UInt32 = (11 << 16) | 25

    static func load() throws {
        if createHand != nil { return }
        func symbol<T>(_ name: String, as: T.Type) throws -> T {
            guard let pointer = dlsym(UnsafeMutableRawPointer(bitPattern: -2), name) else {
                throw TouchSynthesizer.Failure.unavailable(name)
            }
            return unsafeBitCast(pointer, to: T.self)
        }
        createHand = try symbol("IOHIDEventCreateDigitizerEvent", as: CreateHand.self)
        createFinger = try symbol("IOHIDEventCreateDigitizerFingerEventWithQuality", as: CreateFinger.self)
        setInteger = try symbol("IOHIDEventSetIntegerValue", as: SetInteger.self)
        append = try symbol("IOHIDEventAppendEvent", as: Append.self)
    }

    /// A hand event with one finger, which is what the digitizer reports for a single touch.
    static func event(at p: CGPoint, touching: Bool) -> UnsafeMutableRawPointer {
        let time = mach_absolute_time()
        let hand = createHand!(kCFAllocatorDefault, time, transducerHand, 0, 0, eventTouch, 0, 0, 0, 0, 0, 0, false, false, 0)!
        setInteger!(hand, fieldIsDisplayIntegrated, 1)
        let finger = createFinger!(kCFAllocatorDefault, time, 1, 2, eventRange | eventTouch,
                                   Double(p.x), Double(p.y), 0, 0, 0, 0, 0, 0, 0, 0, touching, touching, 0)!
        setInteger!(finger, fieldIsDisplayIntegrated, 1)
        append!(hand, finger, 0)
        release(finger)
        return hand
    }

    static func release(_ event: UnsafeMutableRawPointer) {
        Unmanaged<AnyObject>.fromOpaque(event).release()
    }
}
#endif
