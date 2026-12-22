import AppKit
import CoreLocation
import CoreWLAN
import Foundation

func authorizationName(_ status: CLAuthorizationStatus) -> String {
    switch status {
    case .notDetermined: return "notDetermined"
    case .restricted: return "restricted"
    case .denied: return "denied"
    case .authorizedAlways: return "authorized"
    case .authorizedWhenInUse: return "authorized"
    @unknown default: return "unknown"
    }
}

// Read mode never requests permission and never starts a location service.
func readInterface(_ name: String) {
    guard name.range(of: "^[A-Za-z][A-Za-z0-9._-]{0,31}$", options: .regularExpression) != nil else {
        exit(2)
    }
    let manager = CLLocationManager()
    let interface = CWWiFiClient.shared().interface(withName: name)
    let ssid = interface?.ssid()
    let rssi = interface?.rssiValue() ?? 0
    let response: [String: Any] = [
        "interface": name,
        "ssid": ssid as Any? ?? NSNull(),
        "authorization": authorizationName(manager.authorizationStatus),
        "rssiDbm": rssi < 0 && rssi >= -127 ? rssi as Any : NSNull()
    ]
    if let data = try? JSONSerialization.data(withJSONObject: response, options: [.sortedKeys]) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
    } else {
        exit(1)
    }
}

// Only the explicitly invoked setup command opens this permission dialog.
final class PermissionDelegate: NSObject, NSApplicationDelegate, CLLocationManagerDelegate {
    private var manager: CLLocationManager?
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.activate(ignoringOtherApps: true)
        let locationManager = CLLocationManager()
        manager = locationManager
        locationManager.delegate = self
        if locationManager.authorizationStatus == .notDetermined {
            locationManager.requestWhenInUseAuthorization()
            DispatchQueue.main.asyncAfter(deadline: .now() + 120) { NSApp.terminate(nil) }
        } else {
            NSApp.terminate(nil)
        }
    }
    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        if manager.authorizationStatus != .notDetermined {
            NSApp.terminate(nil)
        }
    }
}

let arguments = Array(CommandLine.arguments.dropFirst())
if arguments.count == 2 && arguments[0] == "--read" {
    readInterface(arguments[1])
} else if arguments == ["--authorize"] {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = PermissionDelegate()
    app.delegate = delegate
    app.run()
    withExtendedLifetime(delegate) {}
} else {
    exit(2)
}
