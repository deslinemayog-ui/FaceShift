const { contextBridge, ipcRenderer } = require("electron");

/**
 * Keep the MessagePort inside the preload isolated context because
 * Electron's contextBridge cannot proxy MessagePort objects to the main world.
 */
let framePort = null;

function getOrCreateFramePort() {
  if (!framePort) {
    const channel = new MessageChannel();
    ipcRenderer.postMessage("vcam:frame-port", null, [channel.port2]);
    framePort = channel.port1;
    framePort.start();
  }
  return framePort;
}

contextBridge.exposeInMainWorld("electronAPI", {
  // --- Virtual Camera Control ---

  /** Check if the virtual camera native addon is available */
  getVCamStatus: () => ipcRenderer.invoke("vcam:status"),

  /** Start the virtual camera output */
  startVCam: (config) => {
    getOrCreateFramePort();
    return ipcRenderer.invoke("vcam:start", config);
  },

  /** Stop the virtual camera output */
  stopVCam: () => ipcRenderer.invoke("vcam:stop"),

  /**
   * Send a single RGBA frame to the virtual camera.
   *
   * @param {Uint8ClampedArray|Uint8Array} rgbaData - Raw RGBA pixel data
   * @param {number} width
   * @param {number} height
   */
  sendFrame: (rgbaData, width, height) => {
    const bytes =
      rgbaData instanceof Uint8Array
        ? rgbaData
        : new Uint8Array(rgbaData.buffer, rgbaData.byteOffset, rgbaData.byteLength);
    try {
      const port = getOrCreateFramePort();
      port.postMessage({ data: bytes, width, height });
    } catch {
      ipcRenderer.send("vcam:frame", { data: bytes, width, height });
    }
  },

  // --- System Permissions ---
  checkCameraPermission: () => ipcRenderer.invoke("system:check-camera-permission"),
  requestCameraPermission: () => ipcRenderer.invoke("system:request-camera-permission"),

  // --- Live Pricing API ---
  fetchPricing: () => ipcRenderer.invoke("pricing:fetch"),

  // --- External Browser & Google OAuth ---
  openExternal: (url) => ipcRenderer.invoke("system:open-external", url),
  loginWithGoogleExternal: () => ipcRenderer.invoke("auth:google-external"),

  // --- Google Flow / Gemini Veo Video Generation ---
  generateGoogleVideo: (payload) => ipcRenderer.invoke("gemini:generate-video", payload),
  onGoogleVideoProgress: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on("gemini:video-progress", handler);
    return () => ipcRenderer.removeListener("gemini:video-progress", handler);
  },

  // --- Audio System Device Management ---
  getSystemAudioInput: () => ipcRenderer.invoke("audio:get-system-input"),
  setSystemAudioInput: (deviceName) => ipcRenderer.invoke("audio:set-system-input", deviceName),

  // --- Platform Info ---
  platform: process.platform,
  isElectron: true,
});
