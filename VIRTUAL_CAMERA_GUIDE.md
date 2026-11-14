# Decart Virtual Camera Guide

This application turns your real-time **Decart AI Face Swap** stream into a **system-level virtual camera** named **"Decart Camera"**. When active, external websites (Google Meet, Discord, Zoom, Omegle, WebRTC testing sites) and desktop apps can select **"Decart Camera"** directly from their webcam dropdown menu.

---

## Architecture Overview

```
┌────────────────────────────────────────────────────────┐
│  Electron App (Decart Face Swap)                       │
│                                                        │
│  1. WebRTC Face Swap Stream (via @decartai/sdk)        │
│  2. HTML5 <video> output element                       │
│  3. Frame Capture Hook (Canvas 2D -> RGBA buffer)     │
│  4. Zero-copy transfer via MessagePort to Main Process │
│  5. Native Addon (frame_bridge.node)                  │
└───────────────────────────┬────────────────────────────┘
                            │
               Shared Memory (/decart_vcam_frames)
                            │
┌───────────────────────────▼────────────────────────────┐
│  macOS CMIOExtension ("Decart Camera")                 │
│                                                        │
│  • System Extension (DecartCamExtension.systemextension)│
│  • Reads latest RGBA frames from POSIX shared memory   │
│  • Converts to 32BGRA CoreVideo pixel buffers          │
│  • Publishes as an AVFoundation / CoreMediaIO camera   │
└───────────────────────────┬────────────────────────────┘
                            │
            ┌───────────────┴───────────────┐
            ▼                               ▼
    Google Meet / Zoom              Web Browsers (Chrome/Safari)
  (Selects "Decart Camera")      (Selects "Decart Camera")
```

---

## How to Run & Test

### 1. Run the Electron App in Development

To start Vite and launch the Electron desktop window:

```bash
npm run dev:electron
```

Or run the web version in standard browser mode:
```bash
npm run dev
```

### 2. Activate the macOS Virtual Camera

On macOS (13+ Ventura, Sonoma, Sequoia), virtual cameras run as Apple **Camera Extensions** (`CMIOExtension`):

1. **Build the extension and host installer** (already compiled into `native/macos/build/Debug/DecartCamHost.app`):
   ```bash
   npm run build:camera:mac
   ```

2. **Open the installer**:
   ```bash
   open native/macos/build/Debug/DecartCamHost.app
   ```

3. **Approve the extension**:
   - macOS will display a prompt: *"System Extension Blocked"* or a notification.
   - Go to **System Settings** > **Privacy & Security**.
   - Scroll down to the **Security** section and click **Allow** next to *"System extension from developer Decart AI"*.
   - Restart the target application (Chrome, Safari, Zoom, etc.) so it re-scans the system camera list.

4. **Verify in any browser**:
   - Open [webcamtests.com](https://webcamtests.com) or Google Meet.
   - Check the camera selection dropdown — you will see **"Decart Camera"**!

---

## Development & Build Commands

| Command | Description |
|---|---|
| `npm run dev:electron` | Starts Vite dev server + Electron desktop app |
| `npm run build` | Compiles the React + Vite frontend |
| `npm run build:native` | Rebuilds the N-API C++/Obj-C bridge (`native/addon`) |
| `npm run build:camera:mac` | Generates Xcode project and builds macOS Camera Extension |
| `npm run build:electron` | Packages the desktop application for distribution |

---

## macOS Code Signing & Notarization Note

For distribution to end-users without developer mode:
- macOS requires CMIOExtensions to be code-signed with a valid **Apple Developer ID Application** certificate and the `com.apple.developer.system-extension.install` entitlement granted by Apple.
- The `build/entitlements.mac.plist` and `electron-builder` configuration are already pre-configured to bundle the extension into your production `.dmg`.

