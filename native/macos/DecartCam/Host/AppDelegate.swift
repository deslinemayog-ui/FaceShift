import Cocoa
import SystemExtensions
import os.log

private let logger = Logger(subsystem: "com.decart.camera.host", category: "AppDelegate")

private func writeHostLog(_ msg: String) {
    let line = "[\(ISO8601DateFormatter().string(from: Date()))] \(msg)\n"
    print(line, terminator: "")
    fflush(stdout)
    let path = "/tmp/decart_cam_host.log"
    if let data = line.data(using: .utf8) {
        if FileManager.default.fileExists(atPath: path),
           let fh = FileHandle(forWritingAtPath: path) {
            fh.seekToEndOfFile()
            fh.write(data)
            fh.closeFile()
        } else {
            try? data.write(to: URL(fileURLWithPath: path))
        }
    }
}

@main
class AppDelegate: NSObject, NSApplicationDelegate, OSSystemExtensionRequestDelegate {

    private var _window: NSWindow?
    private var _currentRequest: OSSystemExtensionRequest?

    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }

    // MARK: - NSApplicationDelegate

    func applicationDidFinishLaunching(_ notification: Notification) {
        writeHostLog("Decart Camera Host launched from \(Bundle.main.bundlePath)")
        logger.info("Decart Camera Host launching")
        setupWindow()
        activateExtension()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return false
    }

    // MARK: - System Extension Activation

    private func activateExtension() {
        let extensionIdentifier = "com.decart.camera.extension"
        let request = OSSystemExtensionRequest.activationRequest(
            forExtensionWithIdentifier: extensionIdentifier,
            queue: .main
        )
        request.delegate = self
        _currentRequest = request
        OSSystemExtensionManager.shared.submitRequest(request)
        writeHostLog("Submitted activation request for \(extensionIdentifier)")
        updateStatus("Submitting activation request...")
    }

    // MARK: - UI

    private func setupWindow() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 420, height: 220),
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.title = "FaceShift Camera Setup"
        window.center()

        let contentView = NSView(frame: window.contentView!.bounds)
        contentView.autoresizingMask = [.width, .height]

        let label = NSTextField(labelWithString: "FaceShift Virtual Camera Extension\nRegisters 'FaceShift Camera' in macOS camera list (No OBS required).")
        label.alignment = .center
        label.font = NSFont.boldSystemFont(ofSize: 14)
        label.maximumNumberOfLines = 0
        label.translatesAutoresizingMaskIntoConstraints = false

        let statusLabel = NSTextField(labelWithString: "Status: Activating extension...")
        statusLabel.alignment = .center
        statusLabel.font = NSFont.systemFont(ofSize: 12)
        statusLabel.textColor = .secondaryLabelColor
        statusLabel.maximumNumberOfLines = 0
        statusLabel.tag = 100
        statusLabel.translatesAutoresizingMaskIntoConstraints = false

        let settingsBtn = NSButton(title: "Open System Settings", target: self, action: #selector(openSystemSettings))
        settingsBtn.bezelStyle = .rounded
        settingsBtn.translatesAutoresizingMaskIntoConstraints = false

        contentView.addSubview(label)
        contentView.addSubview(statusLabel)
        contentView.addSubview(settingsBtn)

        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: contentView.centerYAnchor, constant: -36),
            label.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor, constant: 20),
            label.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor, constant: -20),

            statusLabel.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
            statusLabel.topAnchor.constraint(equalTo: label.bottomAnchor, constant: 14),
            statusLabel.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor, constant: 20),
            statusLabel.trailingAnchor.constraint(lessThanOrEqualTo: contentView.trailingAnchor, constant: -20),

            settingsBtn.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
            settingsBtn.topAnchor.constraint(equalTo: statusLabel.bottomAnchor, constant: 16),
        ])

        window.contentView = contentView
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        _window = window
    }

    @objc private func openSystemSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension") {
            NSWorkspace.shared.open(url)
        }
    }

    private func updateStatus(_ text: String) {
        DispatchQueue.main.async { [weak self] in
            if let statusLabel = self?._window?.contentView?.viewWithTag(100) as? NSTextField {
                statusLabel.stringValue = "Status: \(text)"
            }
        }
    }

    // MARK: - OSSystemExtensionRequestDelegate

    func request(_ request: OSSystemExtensionRequest, actionForReplacingExtension existing: OSSystemExtensionProperties, withExtension ext: OSSystemExtensionProperties) -> OSSystemExtensionRequest.ReplacementAction {
        writeHostLog("Replacing existing extension v\(existing.bundleShortVersion) with v\(ext.bundleShortVersion)")
        return .replace
    }

    func requestNeedsUserApproval(_ request: OSSystemExtensionRequest) {
        writeHostLog("Extension activation needs user approval in System Settings > General > Login Items & Extensions > Camera Extensions")
        updateStatus("Approve 'FaceShift Camera' in System Settings > General > Login Items & Extensions > Camera Extensions")
        openSystemSettings()
    }

    func request(_ request: OSSystemExtensionRequest, didFinishWithResult result: OSSystemExtensionRequest.Result) {
        _currentRequest = nil
        switch result {
        case .completed:
            writeHostLog("Extension activated successfully (.completed)")
            updateStatus("FaceShift Camera active ✅")
            if CommandLine.arguments.contains("--auto-quit") {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                    NSApp.terminate(nil)
                }
            }
        case .willCompleteAfterReboot:
            writeHostLog("Extension will be active after reboot")
            updateStatus("Reboot required to complete activation")
        @unknown default:
            writeHostLog("Unknown extension activation result: \(result.rawValue)")
            updateStatus("Unknown result")
        }
    }

    func request(_ request: OSSystemExtensionRequest, didFailWithError error: Error) {
        _currentRequest = nil
        let nsErr = error as NSError
        writeHostLog("Extension activation failed: \(error.localizedDescription) (domain=\(nsErr.domain), code=\(nsErr.code))")
        updateStatus("Error (\(nsErr.code)): \(error.localizedDescription)")
    }
}
