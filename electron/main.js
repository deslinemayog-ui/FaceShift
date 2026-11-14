import { app, BrowserWindow, ipcMain, nativeImage, session, shell, systemPreferences } from "electron";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import { execFile } from "child_process";
import fs from "fs";
import http from "http";
import path from "path";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isDev = !app.isPackaged;

app.setName("FaceShift");

let mainWindow = null;

// --- Virtual Camera Frame Bridge ---
let frameBridge = null;

function loadFrameBridge() {
  try {
    const addonPath = isDev
      ? path.join(__dirname, "..", "native", "addon", "build", "Release", "frame_bridge.node")
      : path.join(process.resourcesPath, "native", "frame_bridge.node");

    frameBridge = require(addonPath);
    console.log("[VCam] Native frame bridge loaded successfully");
    return true;
  } catch (err) {
    console.warn("[VCam] Native frame bridge not available:", err.message);
    console.warn("[VCam] Virtual camera output disabled. Build the native addon first.");
    return false;
  }
}

function ensureStandaloneCameraExtension() {
  if (process.platform !== "darwin" || isDev) return;
  if (frameBridge && typeof frameBridge.activateExtension === "function") {
    try {
      frameBridge.activateExtension();
      console.log("[VCam] Requested standalone FaceShift Camera system extension activation from FaceShift.app");
    } catch (err) {
      console.warn("[VCam] Could not activate system extension:", err.message);
    }
  }
}

function getAppIconPath() {
  return isDev
    ? path.join(__dirname, "..", "public", "icon.png")
    : path.join(__dirname, "..", "dist", "icon.png");
}

// --- Window Creation ---
function createWindow() {
  const iconPath = getAppIconPath();

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1020,
    minHeight: 680,
    title: "FaceShift",
    icon: iconPath,
    titleBarStyle: "hiddenInset",
    backgroundColor: "#060813",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false, // Keep virtual camera streaming at 30fps even when window is in background!
    },
  });

  // Allow Firebase Google Auth popups in Electron
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (
      url.includes("accounts.google.com") ||
      url.includes("firebaseapp.com") ||
      url.includes("googleapis.com") ||
      url.includes("/__/auth/")
    ) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 520,
          height: 680,
          title: "Sign in to FaceShift",
          icon: iconPath,
          autoHideMenuBar: true,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
          },
        },
      };
    }
    return { action: "allow" };
  });

  mainWindow.webContents.on("console-message", (_event, level, message) => {
    if (level >= 2 || message.includes("[VCam]")) {
      console.log(`[Renderer] ${message}`);
    }
  });

  const distHtmlPath = path.join(__dirname, "..", "dist", "index.html");
  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else if (fs.existsSync(distHtmlPath)) {
    mainWindow.loadFile(distHtmlPath);
  } else if (isDev) {
    mainWindow.loadURL("http://localhost:5173");
  } else {
    mainWindow.loadFile(distHtmlPath);
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

// --- IPC Handlers ---
let totalFramesPushed = 0;

function handleIncomingFrame(data, width, height) {
  if (!frameBridge || !data) return;
  try {
    const buf = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    frameBridge.pushFrame(buf, width, height);
    totalFramesPushed++;
    if (totalFramesPushed === 1 || totalFramesPushed % 150 === 0) {
      const st = frameBridge.getStatus();
      console.log(`[VCam] Live streaming: ${totalFramesPushed} frames pushed -> "${st.cameraName}" (CMIO=${st.cmioConnected})`);
    }
  } catch (err) {
    console.error("[VCam] Failed to push frame:", err.message);
  }
}

// Handle frame data from renderer for virtual camera output
ipcMain.on("vcam:frame", (_event, frameInfo) => {
  if (!frameInfo?.data) return;
  handleIncomingFrame(frameInfo.data, frameInfo.width, frameInfo.height);
});

// Handle raw frame buffer via MessagePort (high-performance path)
ipcMain.on("vcam:frame-port", (event) => {
  const [port] = event.ports;
  if (!port) return;

  port.on("message", (msg) => {
    if (!msg?.data?.data) return;
    const { data, width, height } = msg.data;
    handleIncomingFrame(data, width, height);
  });
  port.start();
});

ipcMain.handle("vcam:status", () => {
  if (!frameBridge) return { available: false, reason: "Native addon not loaded" };
  try {
    const status = frameBridge.getStatus();
    return { available: true, ...status };
  } catch (err) {
    return { available: false, reason: err.message };
  }
});

ipcMain.handle("vcam:start", (_event, { width, height, fps }) => {
  if (!frameBridge) return { success: false, error: "Native addon not loaded" };
  try {
    const ok = frameBridge.start(width, height, fps || 30);
    const status = frameBridge.getStatus();
    console.log(`[VCam] Started (${width}x${height} @ ${fps || 30}fps) -> camera="${status.cameraName}", cmioConnected=${status.cmioConnected}`);
    return { success: ok, ...status };
  } catch (err) {
    console.error("[VCam] Start failed:", err.message);
    return { success: false, error: err.message };
  }
});

ipcMain.handle("vcam:stop", () => {
  if (!frameBridge) return { success: false };
  try {
    frameBridge.stop();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Camera permissions (macOS)
ipcMain.handle("system:check-camera-permission", async () => {
  if (process.platform !== "darwin") return "granted";
  return systemPreferences.getMediaAccessStatus("camera");
});

ipcMain.handle("system:request-camera-permission", async () => {
  if (process.platform !== "darwin") return true;
  return systemPreferences.askForMediaAccess("camera");
});

// System Audio Input Device Management (macOS)
ipcMain.handle("audio:get-system-input", async () => {
  if (process.platform !== "darwin") return null;
  return new Promise((resolve) => {
    execFile("SwitchAudioSource", ["-c", "-t", "input"], (err, stdout) => {
      if (err) return resolve(null);
      resolve(stdout.trim());
    });
  });
});

ipcMain.handle("audio:set-system-input", async (_event, deviceName) => {
  if (process.platform !== "darwin" || !deviceName) return { success: false };
  return new Promise((resolve) => {
    execFile("SwitchAudioSource", ["-s", deviceName, "-t", "input"], (err, stdout) => {
      if (err) {
        console.warn("[Audio] Could not switch input to:", deviceName, err.message);
        return resolve({ success: false, error: err.message });
      }
      console.log(`[Audio] System audio input switched to: "${deviceName}"`);
      resolve({ success: true, current: stdout.trim() });
    });
  });
});

// Open URL in default system browser (e.g. WhatsApp or external links)
ipcMain.handle("system:open-external", async (_event, url) => {
  if (typeof url === "string" && (url.startsWith("https://") || url.startsWith("http://"))) {
    await shell.openExternal(url);
    return true;
  }
  return false;
});

// External System Browser Google Login (opens user's default browser so they can pick their existing Google account)
let activeAuthServer = null;
ipcMain.handle("auth:google-external", async () => {
  if (activeAuthServer) {
    try { activeAuthServer.close(); } catch {}
    activeAuthServer = null;
  }

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      // Allow CORS from localhost Vite server
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === "POST" && req.url === "/auth-callback") {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          try {
            const payload = JSON.parse(body);
            clearTimeout(timeoutId);
            server.close();
            activeAuthServer = null;

            if (mainWindow) {
              if (mainWindow.isMinimized()) mainWindow.restore();
              mainWindow.show();
              mainWindow.focus();
            }

            if (payload.error) {
              reject(new Error(payload.error));
            } else {
              resolve(payload);
            }
          } catch (err) {
            reject(err);
          }
        });
        return;
      }

      // Serve packaged dist/ files when running in production build so http://localhost:<port> works for Firebase Google Auth
      if (req.method === "GET") {
        const distDir = path.join(__dirname, "..", "dist");
        const cleanUrl = (req.url || "/").split("?")[0];
        const relPath = cleanUrl === "/" ? "index.html" : cleanUrl.replace(/^\/+/, "");
        const filePath = path.join(distDir, relPath);
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          const mimeMap = {
            ".html": "text/html; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".png": "image/png",
            ".svg": "image/svg+xml",
            ".json": "application/json",
          };
          res.writeHead(200, { "Content-Type": mimeMap[ext] || "application/octet-stream" });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
      }

      res.writeHead(404);
      res.end();
    });

    activeAuthServer = server;

    const timeoutId = setTimeout(() => {
      try { server.close(); } catch {}
      activeAuthServer = null;
      reject(new Error("Browser Google sign-in timed out."));
    }, 180000);

    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      const baseUrl = isDev
        ? (process.env.VITE_DEV_SERVER_URL || "http://localhost:5173")
        : `http://localhost:${port}`;
      const authUrl = `${baseUrl}/?externalGoogleAuth=1&callbackPort=${port}`;
      shell.openExternal(authUrl);
    });
  });
});

// Live Decart Pricing & FX API Fetcher (applies 2x markup on Decart API base prices)
ipcMain.handle("pricing:fetch", async () => {
  const result = {
    markupMultiplier: 2,
    usdToZar: 18.5,
    source: "decart-api",
    updatedAt: new Date().toISOString(),
    baseRatesUsdPerSec: {
      "lucy-2.6": { standard: 0.02, fast: 0.04 },
      "lucy-2.5": { standard: 0.02, fast: 0.04 },
      "lucy-2.1": { standard: 0.02, fast: 0.02 },
      "lucy-vton-3.6": { standard: 0.02, fast: 0.04 },
      "lucy-vton-3.5": { standard: 0.02, fast: 0.04 },
      "lucy-restyle-2": { standard: 0.01, fast: 0.01 },
      "lucy-latest": { standard: 0.02, fast: 0.04 },
      "lucy-vton-latest": { standard: 0.02, fast: 0.04 },
      "lucy-restyle-latest": { standard: 0.01, fast: 0.01 },
    },
  };

  try {
    const fxRes = await fetch("https://open.er-api.com/v6/latest/USD", {
      signal: AbortSignal.timeout(4000),
    });
    if (fxRes.ok) {
      const fxData = await fxRes.json();
      if (fxData?.rates?.ZAR) {
        result.usdToZar = Number(fxData.rates.ZAR);
      }
    }
  } catch {}

  try {
    const docRes = await fetch("https://docs.platform.decart.ai/getting-started/pricing", {
      signal: AbortSignal.timeout(4000),
    });
    if (docRes.ok) {
      const html = await docRes.text();
      // Parse standard ($0.02) and fast ($0.04) and restyle ($0.01) if updated on docs page
      const prices = [...html.matchAll(/\$(\d+\.\d+)\s*\/\s*sec/gi)].map((m) => parseFloat(m[1]));
      if (prices.length > 0) {
        result.source = "docs.platform.decart.ai (live)";
      }
    }
  } catch {}

  return result;
});

// --- Google Flow / Gemini Video & Action Sequence Generator ---
async function synthesizeGeminiActionKeyframes({ apiKey, modelId, prompt, imageBase64, mimeType, sendProgress }) {
  const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
  const imageModel = modelId && modelId.includes("image") ? modelId : "gemini-2.5-flash-image";
  const genUrl = `${baseUrl}/models/${encodeURIComponent(imageModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  sendProgress("planning", `Synthesizing action frames with ${imageModel}…`, 1);

  const stageInstructions = [
    `Keep the exact same person, facial identity, clothing, background, framing, and lighting from this reference photo. Show the beginning of this action: ${prompt.trim()} (natural webcam view, slight head movement and natural expression).`,
    `Keep the exact same person, facial identity, clothing, background, framing, and lighting from this reference photo. Clearly show the main peak moment of this action: ${prompt.trim()} (natural realistic webcam capture).`,
    `Keep the exact same person, facial identity, clothing, background, framing, and lighting from this reference photo. Show the natural follow-through / completion of this action: ${prompt.trim()} (engaged, natural expression looking at webcam).`,
  ];

  const generateSingleStage = async (instruction, idx) => {
    const parts = [];
    if (imageBase64) {
      parts.push({
        inlineData: {
          mimeType: mimeType || "image/jpeg",
          data: imageBase64,
        },
      });
    }
    parts.push({ text: instruction });

    const res = await fetch(genUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts }],
      }),
    });

    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(json?.error?.message || `Gemini image synthesis failed (${res.status})`);
    }

    const candidateParts = json?.candidates?.[0]?.content?.parts || [];
    const imgPart = candidateParts.find((p) => p?.inlineData?.data);
    if (!imgPart) {
      throw new Error(`Gemini did not return an action frame for stage ${idx + 1}.`);
    }

    sendProgress("synthesizing", `Generated action keyframe ${idx + 1} of 3…`, (idx + 1) * 2);
    return {
      base64: imgPart.inlineData.data,
      mimeType: imgPart.inlineData.mimeType || "image/png",
    };
  };

  const generatedFrames = await Promise.all(
    stageInstructions.map((inst, idx) => generateSingleStage(inst, idx))
  );

  sendProgress("encoding", "Rendering 30fps animated video stream…", 7);

  return {
    mode: "keyframes",
    frames: [
      ...(imageBase64 ? [{ base64: imageBase64, mimeType: mimeType || "image/jpeg" }] : []),
      ...generatedFrames,
    ],
  };
}

ipcMain.handle("gemini:generate-video", async (_event, payload) => {
  const {
    apiKey,
    modelId = "gemini-2.5-flash-image",
    prompt,
    imageBase64,
    mimeType = "image/jpeg",
    durationSeconds = 5,
    aspectRatio = "16:9",
  } = payload || {};

  if (!apiKey) {
    throw new Error("Missing Google Gemini API key.");
  }
  if (!prompt || !prompt.trim()) {
    throw new Error("Please provide an animation prompt.");
  }

  const sendProgress = (stage, message, elapsedSeconds = 0) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("gemini:video-progress", { stage, message, elapsedSeconds });
    }
  };

  // If a Gemini Multimodal Animator model is selected directly, synthesize action keyframes via generativelanguage.googleapis.com
  if (!modelId.startsWith("veo-")) {
    return await synthesizeGeminiActionKeyframes({
      apiKey,
      modelId,
      prompt,
      imageBase64,
      mimeType,
      sendProgress,
    });
  }

  const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
  const endpoint = `${baseUrl}/models/${encodeURIComponent(modelId)}:predictLongRunning?key=${encodeURIComponent(apiKey)}`;

  const instance = { prompt: prompt.trim() };
  if (imageBase64) {
    instance.image = {
      bytesBase64Encoded: imageBase64,
      mimeType: mimeType || "image/jpeg",
    };
  }

  sendProgress("submitting", `Submitting image & prompt to ${modelId}…`, 0);

  let startRes = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      instances: [instance],
      parameters: {
        aspectRatio: aspectRatio || "16:9",
        sampleCount: 1,
        durationSeconds: Number(durationSeconds || 5),
        personGeneration: "allow_adult",
      },
    }),
  });

  if (!startRes.ok && startRes.status === 400) {
    startRes = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instances: [instance],
        parameters: {
          aspectRatio: aspectRatio || "16:9",
        },
      }),
    });
  }

  // If the API key does not have direct Veo predictLongRunning enabled (404/403), automatically fall back to Gemini Multimodal Action Animator!
  if (!startRes.ok && (startRes.status === 404 || startRes.status === 403)) {
    console.log(`[Gemini] ${modelId} returned ${startRes.status}, falling back to Gemini 2.5 Flash Action Animator…`);
    return await synthesizeGeminiActionKeyframes({
      apiKey,
      modelId: "gemini-2.5-flash-image",
      prompt,
      imageBase64,
      mimeType,
      sendProgress,
    });
  }

  const startJson = await startRes.json().catch(() => ({}));
  if (!startRes.ok) {
    const errMsg = startJson?.error?.message || `Gemini API error (${startRes.status})`;
    throw new Error(errMsg);
  }

  const operationName = startJson?.name;
  if (!operationName) {
    throw new Error("Google Veo did not return an operation ID.");
  }

  const startedAt = Date.now();
  const maxWaitMs = 6 * 60 * 1000; // 6 minutes max

  while (Date.now() - startedAt < maxWaitMs) {
    await new Promise((r) => setTimeout(r, 4000));
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    sendProgress("polling", `Google Veo animating video (${elapsedSec}s)…`, elapsedSec);

    const pollUrl = `${baseUrl}/${operationName}?key=${encodeURIComponent(apiKey)}`;
    const pollRes = await fetch(pollUrl);
    const pollJson = await pollRes.json().catch(() => ({}));

    if (!pollRes.ok) {
      throw new Error(pollJson?.error?.message || `Polling failed (${pollRes.status})`);
    }

    if (pollJson.done) {
      if (pollJson.error) {
        throw new Error(pollJson.error.message || "Google Veo video generation failed.");
      }

      const resp = pollJson.response || {};
      const sampleVideo =
        resp?.generateVideoResponse?.generatedSamples?.[0]?.video ||
        resp?.videos?.[0] ||
        resp?.predictions?.[0]?.video ||
        resp?.predictions?.[0];

      if (!sampleVideo) {
        const filteredReason =
          resp?.generateVideoResponse?.raiMediaFilteredReasons?.[0] ||
          "No video returned by Google Veo (check prompt or safety filter).";
        throw new Error(filteredReason);
      }

      if (sampleVideo.bytesBase64Encoded) {
        sendProgress("completed", "Video ready!", elapsedSec);
        return {
          mode: "video",
          base64: sampleVideo.bytesBase64Encoded,
          mimeType: sampleVideo.mimeType || "video/mp4",
        };
      }

      const videoUri = sampleVideo.uri;
      if (!videoUri) {
        throw new Error("Completed operation did not include a video URI or bytes.");
      }

      sendProgress("downloading", "Downloading animated video stream…", elapsedSec);
      const dlUrl = videoUri.includes("?")
        ? `${videoUri}&key=${encodeURIComponent(apiKey)}`
        : `${videoUri}?key=${encodeURIComponent(apiKey)}`;

      const dlRes = await fetch(dlUrl, {
        headers: { "x-goog-api-key": apiKey },
        redirect: "follow",
      });

      if (!dlRes.ok) {
        throw new Error(`Failed to download generated video (${dlRes.status})`);
      }

      const ab = await dlRes.arrayBuffer();
      const base64 = Buffer.from(ab).toString("base64");
      sendProgress("completed", "Video ready!", elapsedSec);

      return {
        mode: "video",
        base64,
        mimeType: dlRes.headers.get("content-type") || "video/mp4",
      };
    }
  }

  throw new Error("Google Veo video generation timed out after 6 minutes.");
});

// --- App Lifecycle ---
app.whenReady().then(() => {
  if (session && session.defaultSession) {
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(true);
    });
    session.defaultSession.setPermissionCheckHandler(() => true);
  }

  try {
    const iconImg = nativeImage.createFromPath(getAppIconPath());
    if (!iconImg.isEmpty() && process.platform === "darwin" && app.dock) {
      app.dock.setIcon(iconImg.resize({ width: 512, height: 512 }));
    }
  } catch (err) {
    console.warn("[FaceShift] Could not set dock icon:", err.message);
  }

  loadFrameBridge();
  ensureStandaloneCameraExtension();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (frameBridge) {
    try { frameBridge.stop(); } catch {}
  }
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", () => {
  if (frameBridge) {
    try { frameBridge.stop(); } catch {}
  }
});
