import { useState, useRef, useEffect, useCallback } from "react";
import { createDecartClient, models } from "@decartai/sdk";
import { useFrameCapture } from "./hooks/useFrameCapture";
import AuthScreen from "./components/AuthScreen";
import TopUpModal from "./components/TopUpModal";
import {
  auth,
  onAuthStateChanged,
  ensureUserProfile,
  subscribeToUserProfile,
  updateUserWallet,
  hasActiveSubscription,
  MONTHLY_SUBSCRIPTION_ZAR,
  logoutUser,
  fetchRemoteGpuUrl,
  subscribeToRemoteGpuUrl,
} from "./services/firebase";
import {
  DECART_MODELS,
  DEFAULT_MODEL_ID,
  DEFAULT_PRICING_STATE,
  getModelById,
  fetchLivePricing,
  getModelPricing,
} from "./services/models";

function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

// Convert AudioBuffer to 16-bit PCM WAV Blob
function audioBufferToWavBlob(buffer) {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const bitDepth = 16;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const numSamples = buffer.length;
  const dataSize = numSamples * blockAlign;
  const headerSize = 44;
  const totalSize = headerSize + dataSize;

  const arrayBuffer = new ArrayBuffer(totalSize);
  const view = new DataView(arrayBuffer);

  function writeString(offset, string) {
    for (let i = 0; i < string.length; i++) {
      view.setUint8(offset + i, string.charCodeAt(i));
    }
  }

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // Linear PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    for (let channel = 0; channel < numChannels; channel++) {
      let sample = buffer.getChannelData(channel)[i];
      sample = Math.max(-1, Math.min(1, sample));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([arrayBuffer], { type: "audio/wav" });
}

// Automatically trim reference audio to maxDurationSeconds (default: 20s) if longer than 28s
async function autoTrimAudioFile(file, maxDurationSeconds = 20) {
  try {
    const arrayBuffer = await file.arrayBuffer();
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return file;
    const ctx = new AudioContextClass();
    const decoded = await ctx.decodeAudioData(arrayBuffer);
    if (decoded.duration <= 28) {
      ctx.close().catch(() => {});
      return file;
    }

    const sampleRate = decoded.sampleRate;
    const channels = decoded.numberOfChannels;
    const targetSamples = Math.min(decoded.length, Math.floor(sampleRate * maxDurationSeconds));

    const trimmedBuffer = ctx.createBuffer(channels, targetSamples, sampleRate);
    for (let c = 0; c < channels; c++) {
      const channelData = decoded.getChannelData(c).subarray(0, targetSamples);
      trimmedBuffer.copyToChannel(channelData, c);
    }
    ctx.close().catch(() => {});

    const wavBlob = audioBufferToWavBlob(trimmedBuffer);
    return new File([wavBlob], `${file.name.replace(/\.[^/.]+$/, "")}_trimmed.wav`, {
      type: "audio/wav",
    });
  } catch (e) {
    console.warn("Client-side audio trimming skipped, using original file:", e);
    return file;
  }
}

export default function App() {
  const urlParams = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
  const externalCallbackPort =
    urlParams?.get("externalGoogleAuth") === "1" ? urlParams.get("callbackPort") : null;

  // --- Auth & Wallet State ---
  const [authChecking, setAuthChecking] = useState(true);
  const [user, setUser] = useState(null);
  const [wallet, setWallet] = useState(null);
  const [topUpOpen, setTopUpOpen] = useState(false);

  // --- Engine Mode: "deep_live_cam" (Default Cloud T4 GPU) | "decart" (BYOK Realtime WebRTC) ---
  const [engineMode, setEngineMode] = useState("deep_live_cam");
  const [sidebarPanelTab, setSidebarPanelTab] = useState("video"); // "video" | "voice"

  // --- Deep-Live-Cam Remote GPU & Fine-Tuning State ---
  // Default URL loaded dynamically from Firestore config/gpu so client builds never bake ephemeral URLs
  const [deepCamUrl, setDeepCamUrl] = useState(() => {
    return localStorage.getItem("faceshift_gpu_url") || "https://issued-close-teachers-coast.trycloudflare.com";
  });
  const [deepCamHealth, setDeepCamHealth] = useState(null);
  const [deepCamResolution, setDeepCamResolution] = useState("540p");
  const [deepCamTargetSynced, setDeepCamTargetSynced] = useState(false);
  const [deepCamMetrics, setDeepCamMetrics] = useState({ fps: 0, rtt: 0, gpu: 0 });
  const [deepCamConfig, setDeepCamConfig] = useState({
    swap_model: "inswapper_128_fp16",
    face_enhancer: "none",
    enhancer_blend: 80,
    mouth_mask: false,
    color_correction: false,
    sharpness: 0,
    mask_feather: "medium",
    opacity: 100,
    many_faces: false,
    det_size: 320,
    mirror: true,
    rotate: 0,
    auto_upright: true,
    jpeg_quality: 90,
  });

  // --- Scenes & Overlays System ---
  const [scenes, setScenes] = useState([
    {
      id: "camera",
      type: "camera",
      name: "Live Camera",
      icon: "📹",
      fit: "contain",
      zoom: 1.0,
      pan: { x: 0, y: 0 },
      crop: { top: 0, bottom: 0, left: 0, right: 0 },
    },
  ]);
  const [activeSceneId, setActiveSceneId] = useState("camera");
  const [addSceneDropdownOpen, setAddSceneDropdownOpen] = useState(false);
  const [sceneConfigOpen, setSceneConfigOpen] = useState(false); // OBS-Style Scene Transform & Crop Modal
  const [showCallSafeZones, setShowCallSafeZones] = useState(true); // WhatsApp & Video Call Safe Framing Overlay
  const [overlayHidden, setOverlayHidden] = useState(false); // Hide / toggle corner PiP overlay
  const [outputZoom, setOutputZoom] = useState(1.0); // 0.2x to 3.0x, default normal (1.0x)
  const [scenePan, setScenePan] = useState({ x: 0, y: 0 }); // Pan offset {x, y} for dragging photo / centering
  const [mirrorMode, setMirrorMode] = useState(true); // Default mirrored so head turns match screen
  const [isDragging, setIsDragging] = useState(false); // Mouse / touch dragging state for repositioning photo
  const dragStartRef = useRef({ x: 0, y: 0, panX: 0, panY: 0, moved: false });
  const activeSceneRef = useRef(null);

  // --- Stage View Layout State ---
  const [stageLayout, setStageLayout] = useState("pip"); // "pip" (Output BG + Input Overlay) | "split" (50/50)
  const [pipSwapped, setPipSwapped] = useState(false); // false = Output is BG, Input is PiP; true = Input is BG, Output is PiP
  const [videoFit, setVideoFit] = useState("contain"); // "contain" (default: entire 16:9 frame visible) | "cover"

  // --- Decart Model & Configuration State ---
  const [selectedModelId, setSelectedModelId] = useState(DEFAULT_MODEL_ID);
  const [modelConfig, setModelConfig] = useState({
    speed: "standard",
    resolution: "720p",
    mirror: "auto",
    enhance: true,
    codec: "auto",
  });

  // --- Pricing & API Keys (Decart is strictly Bring Your Own Key) ---
  const [pricingState, setPricingState] = useState(DEFAULT_PRICING_STATE);
  const [customApiKey, setCustomApiKey] = useState("");
  const [customPrompt, setCustomPrompt] = useState("");

  // --- Uploaded Video State ---
  const [uploadedVideo, setUploadedVideo] = useState(null); // { url, name, loop }
  const [activeFeed, setActiveFeed] = useState("camera"); // "camera" | "photo" | "video"
  const [videoLoop, setVideoLoop] = useState(true);

  // --- Camera & Stream Refs ---
  const videoRef = useRef(null);
  const outputRef = useRef(null);
  const fileInputRef = useRef(null);
  const videoInputRef = useRef(null);
  const photoInputRef = useRef(null);
  const photoCanvasRef = useRef(null);
  const photoLoopTimerRef = useRef(null);
  const outputZoomRef = useRef(1.0);
  const scenePanRef = useRef({ x: 0, y: 0 });
  const mirrorModeRef = useRef(true);
  outputZoomRef.current = outputZoom;
  scenePanRef.current = scenePan;
  mirrorModeRef.current = mirrorMode;
  const clientRef = useRef(null);
  const realtimeRef = useRef(null);
  const localStreamRef = useRef(null);
  const cameraStartingRef = useRef(false);
  const walletRef = useRef(null);

  // --- W-Okada Voice Changer + Auto .pth State ---
  const [voiceModels, setVoiceModels] = useState([]);
  const [selectedVoiceSlot, setSelectedVoiceSlot] = useState(0);
  const [trainVoiceName, setTrainVoiceName] = useState("");
  const [trainAudioFile, setTrainAudioFile] = useState(null);
  const [trainStatus, setTrainStatus] = useState(null); // { status, progress, step, error, slot }
  const [isLiveVoiceOn, setIsLiveVoiceOn] = useState(false);
  const [liveVoiceStatus, setLiveVoiceStatus] = useState("idle");
  const [liveVoiceLatency, setLiveVoiceLatency] = useState(0);
  const [liveVoiceMonitorLocal, setLiveVoiceMonitorLocal] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [outLevel, setOutLevel] = useState(0);
  const [voiceStatusMsg, setVoiceStatusMsg] = useState("");
  const [testVoiceText, setTestVoiceText] = useState("Hello! This is a test of my cloned voice on FaceShift.");
  const [isTestingVoice, setIsTestingVoice] = useState(false);
  const [testVoiceAudioUrl, setTestVoiceAudioUrl] = useState(null);
  const [noiseGateThreshold, setNoiseGateThreshold] = useState(0.015);
  const noiseGateRef = useRef(0.015);
  noiseGateRef.current = noiseGateThreshold;
  const gateHangoverRef = useRef(0);

  const originalSystemAudioInputRef = useRef(null);
  const liveVoiceWsRef = useRef(null);
  const liveAudioInCtxRef = useRef(null);
  const liveAudioOutCtxRef = useRef(null);
  const liveAudioMonitorCtxRef = useRef(null);
  const liveAudioProcRef = useRef(null);
  const liveAudioMicSourceRef = useRef(null);
  const liveAudioStreamRef = useRef(null);
  const liveAudioNextPlayTimeRef = useRef(0);
  const liveVoiceAccBufferRef = useRef([]);
  const isLiveVoiceOnRef = useRef(false);
  isLiveVoiceOnRef.current = isLiveVoiceOn;
  const trainFileInputRef = useRef(null);

  // --- Deep-Live-Cam Stream Refs ---
  const wsRef = useRef(null);
  const frameSendTimerRef = useRef(null);
  const swappedCanvasRef = useRef(null);

  // Keep walletRef, activeFeedRef, and activeSceneRef synchronously in sync on every render
  const activeFeedRef = useRef("camera");
  walletRef.current = wallet;
  activeFeedRef.current = activeFeed;
  activeSceneRef.current = scenes.find((s) => s.id === activeSceneId) || scenes[0];

  const updateActiveSceneTransform = useCallback((updates) => {
    setScenes((prev) =>
      prev.map((s) => {
        if (s.id !== activeSceneId) return s;
        const next = { ...s, ...updates };
        activeSceneRef.current = next;
        return next;
      })
    );
  }, [activeSceneId]);

  const isElectron = typeof window !== "undefined" && window.electronAPI?.isElectron;

  const [status, setStatus] = useState("passthrough"); // "passthrough" | "connecting" | "connected" | "video_stream" | "error"
  const [cameraReady, setCameraReady] = useState(false);
  const [referenceImage, setReferenceImage] = useState(null);
  const [referenceUrl, setReferenceUrl] = useState(null);
  const [error, setError] = useState("");
  const [fullscreen, setFullscreen] = useState(false);
  const [vcamEnabled] = useState(true);
  const [vcamStatus, setVcamStatus] = useState(null);

  // --- Active Session Telemetry ---
  const [sessionSeconds, setSessionSeconds] = useState(0);
  const [sessionCostZar, setSessionCostZar] = useState(0);

  const selectedModel = getModelById(selectedModelId);
  const currentPricing = getModelPricing(selectedModel.id, modelConfig.speed, pricingState);
  const availableCreditsZar = Number(wallet?.creditsZar ?? 0);
  const remainingSecondsTotal =
    currentPricing.userZarPerSec > 0 ? availableCreditsZar / currentPricing.userZarPerSec : 0;

  const isProActive = hasActiveSubscription(wallet);

  const activeCameraFit = scenes.find((s) => s.id === activeSceneId)?.fit || "contain";
  const vcamPreviewCanvasRef = useRef(null);

  // --- Virtual Camera Frame Capture (Strictly disabled when subscribed === false) ---
  const { stats: frameStats } = useFrameCapture(outputRef, {
    enabled:
      Boolean(user) &&
      isProActive &&
      !externalCallbackPort &&
      vcamEnabled &&
      (cameraReady || activeFeed !== "camera"),
    fps: 30,
    width: 1280,
    height: 720,
    zoom: activeFeed === "camera" ? outputZoom : 1.0,
    mirror: activeFeed === "camera" && status !== "connected" ? mirrorMode : false,
    pan: activeFeed === "camera" ? scenePan : { x: 0, y: 0 },
    fit: activeFeed === "camera" ? activeCameraFit : "contain",
    previewCanvasRef: vcamPreviewCanvasRef,
  });

  // --- Interactive Drag-to-Position for Photos / Scenes ---
  const handleDragStart = useCallback((clientX, clientY) => {
    dragStartRef.current = {
      x: clientX,
      y: clientY,
      panX: scenePanRef.current.x,
      panY: scenePanRef.current.y,
      moved: false,
    };
    setIsDragging(true);
  }, []);

  const handleDragMove = useCallback((clientX, clientY) => {
    const dx = clientX - dragStartRef.current.x;
    const dy = clientY - dragStartRef.current.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      dragStartRef.current.moved = true;
    }
    const newPan = {
      x: Math.round(dragStartRef.current.panX + dx),
      y: Math.round(dragStartRef.current.panY + dy),
    };
    setScenePan(newPan);
    scenePanRef.current = newPan;
    updateActiveSceneTransform({ pan: newPan });
  }, [updateActiveSceneTransform]);

  const handleDragEnd = useCallback(() => {
    setIsDragging(false);
  }, []);

  useEffect(() => {
    if (!isDragging) return;
    const onWindowMove = (e) => handleDragMove(e.clientX, e.clientY);
    const onWindowUp = () => handleDragEnd();
    window.addEventListener("mousemove", onWindowMove);
    window.addEventListener("mouseup", onWindowUp);
    return () => {
      window.removeEventListener("mousemove", onWindowMove);
      window.removeEventListener("mouseup", onWindowUp);
    };
  }, [isDragging, handleDragMove, handleDragEnd]);

  // --- Check Deep-Live-Cam Server Health ---
  const checkDeepCamHealth = useCallback(async (urlToCheck = deepCamUrl) => {
    try {
      const clean = urlToCheck.replace(/\/+$/, "");
      const res = await fetch(`${clean}/health`, { signal: AbortSignal.timeout(4000) });
      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        setDeepCamHealth({ status: "offline", error: "Tunnel not reachable" });
        return null;
      }
      setDeepCamHealth(data);
      return data;
    } catch {
      setDeepCamHealth({ status: "offline", error: "Cannot reach server" });
      return null;
    }
  }, [deepCamUrl]);

  useEffect(() => {
    // 1. Initial async fetch from config/gpu
    fetchRemoteGpuUrl().then((remoteUrl) => {
      if (remoteUrl && remoteUrl.startsWith("http")) {
        localStorage.setItem("faceshift_gpu_url", remoteUrl);
        setDeepCamUrl(remoteUrl);
        checkDeepCamHealth(remoteUrl);
      }
    });

    // 2. Real-time live subscription to config/gpu
    const unsubGpu = subscribeToRemoteGpuUrl((remoteUrl) => {
      if (remoteUrl && remoteUrl.startsWith("http")) {
        localStorage.setItem("faceshift_gpu_url", remoteUrl);
        setDeepCamUrl((prev) => {
          if (prev !== remoteUrl) {
            checkDeepCamHealth(remoteUrl);
            return remoteUrl;
          }
          return prev;
        });
      }
    });

    checkDeepCamHealth();
    const interval = setInterval(checkDeepCamHealth, 15000);
    return () => {
      unsubGpu();
      clearInterval(interval);
    };
  }, [checkDeepCamHealth]);

  // --- Sync Target Reference Face to Remote GPU ---
  const syncTargetFaceToRemote = useCallback(async (file, targetUrl = deepCamUrl) => {
    if (!file) return;
    try {
      const clean = targetUrl.replace(/\/+$/, "");
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`${clean}/set-target-face`, {
        method: "POST",
        body: fd,
      });
      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error("Server returned an invalid response (Cloudflare tunnel error)");
      }
      if (data.success) {
        setDeepCamTargetSynced(true);
      } else {
        setDeepCamTargetSynced(false);
        setError(data.error || "Failed to set reference face on remote GPU");
      }
    } catch (err) {
      console.warn("Could not sync reference face to remote GPU:", err);
      setError("Could not sync reference face to remote GPU: " + err.message);
    }
  }, [deepCamUrl]);

  // --- W-Okada Voice Changer & Auto .pth API Integration ---
  const fetchVoiceModels = useCallback(async (targetUrl = deepCamUrl) => {
    if (!targetUrl) return;
    try {
      const clean = targetUrl.replace(/\/+$/, "");
      const res = await fetch(`${clean}/api/voice/models`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.models) && data.models.length > 0) {
          setVoiceModels(data.models);
          if (typeof data.activeSlot === "number" && data.activeSlot >= 0) {
            setSelectedVoiceSlot(data.activeSlot);
          } else {
            const custom = data.models.find((m) => m.slotIndex >= 4) || data.models[0];
            if (custom) setSelectedVoiceSlot(custom.slotIndex);
          }
        }
      }
    } catch (e) {
      console.warn("Could not fetch W-Okada voice models:", e);
    }
  }, [deepCamUrl]);

  useEffect(() => {
    fetchVoiceModels();
  }, [fetchVoiceModels]);

  const handleUploadAndTrain = async () => {
    if (!trainAudioFile || !trainVoiceName.trim() || !deepCamUrl) return;
    const clean = deepCamUrl.replace(/\/+$/, "");
    setTrainStatus({ status: "running", progress: 5, step: "Uploading audio to T4 GPU..." });
    try {
      const fd = new FormData();
      fd.append("file", trainAudioFile);
      fd.append("name", trainVoiceName.trim());
      const res = await fetch(`${clean}/api/voice/upload-and-train`, { method: "POST", body: fd });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || err.error || "Upload failed");
      }
      // Poll training status every 2s
      const poll = setInterval(async () => {
        try {
          const stRes = await fetch(`${clean}/api/voice/train-status`);
          if (!stRes.ok) return;
          const st = await stRes.json();
          setTrainStatus(st);
          if (st.status === "done") {
            clearInterval(poll);
            setTrainVoiceName("");
            setTrainAudioFile(null);
            if (trainFileInputRef.current) trainFileInputRef.current.value = "";
            await fetchVoiceModels(clean);
            if (typeof st.slot === "number") setSelectedVoiceSlot(st.slot);
          } else if (st.status === "error") {
            clearInterval(poll);
          }
        } catch (_) {}
      }, 2000);
    } catch (err) {
      setTrainStatus({ status: "error", progress: 0, step: err.message, error: err.message });
    }
  };

  const handleTestVoiceText = async () => {
    if (!testVoiceText.trim() || isTestingVoice) return;
    setIsTestingVoice(true);
    setVoiceStatusMsg("Generating voice preview through W-Okada...");
    try {
      const cleanUrl = deepCamUrl.replace(/\/+$/, "");
      const res = await fetch(`${cleanUrl}/api/voice/test-tts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: testVoiceText.trim(), slot: selectedVoiceSlot }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || "Voice test failed");
      }
      const blob = await res.blob();
      if (testVoiceAudioUrl) URL.revokeObjectURL(testVoiceAudioUrl);
      const url = URL.createObjectURL(blob);
      setTestVoiceAudioUrl(url);
      setVoiceStatusMsg("✅ Preview ready! Playing morphed voice.");
      const audio = new Audio(url);
      audio.play().catch(() => {});
    } catch (err) {
      setVoiceStatusMsg("Test Error: " + err.message);
    } finally {
      setIsTestingVoice(false);
    }
  };

  const stopLiveVoiceChanger = useCallback(() => {
    setIsLiveVoiceOn(false);
    setLiveVoiceStatus("idle");
    setLiveVoiceLatency(0);
    setMicLevel(0);
    setOutLevel(0);
    setVoiceStatusMsg("");

    if (window.electronAPI?.setSystemAudioInput) {
      const orig = originalSystemAudioInputRef.current || "MacBook Air Microphone";
      window.electronAPI.setSystemAudioInput(orig).catch(() => {});
      originalSystemAudioInputRef.current = null;
    }

    if (liveVoiceWsRef.current) {
      try { liveVoiceWsRef.current.close(); } catch (_) {}
      liveVoiceWsRef.current = null;
    }
    if (liveAudioStreamRef.current) {
      try { liveAudioStreamRef.current.getTracks().forEach((t) => t.stop()); } catch (_) {}
      liveAudioStreamRef.current = null;
    }
    if (liveAudioProcRef.current) {
      try { liveAudioProcRef.current.disconnect(); } catch (_) {}
      liveAudioProcRef.current = null;
    }
    if (liveAudioMicSourceRef.current) {
      try { liveAudioMicSourceRef.current.disconnect(); } catch (_) {}
      liveAudioMicSourceRef.current = null;
    }
    if (liveAudioInCtxRef.current) {
      try { liveAudioInCtxRef.current.close(); } catch (_) {}
      liveAudioInCtxRef.current = null;
    }
    if (liveAudioOutCtxRef.current) {
      try { liveAudioOutCtxRef.current.close(); } catch (_) {}
      liveAudioOutCtxRef.current = null;
    }
    if (liveAudioMonitorCtxRef.current) {
      try { liveAudioMonitorCtxRef.current.close(); } catch (_) {}
      liveAudioMonitorCtxRef.current = null;
    }
    liveVoiceAccBufferRef.current = [];
    liveAudioNextPlayTimeRef.current = 0;
  }, []);

  const startLiveVoiceChanger = useCallback(async () => {
    setLiveVoiceStatus("connecting");
    setVoiceStatusMsg("Loading voice model into W-Okada GPU...");
    setIsLiveVoiceOn(true);

    try {
      const cleanUrl = deepCamUrl.replace(/\/+$/, "");

      // 1. Ensure W-Okada has the selected model slot loaded & GPU/RMVPE defaults applied
      const selRes = await fetch(`${cleanUrl}/api/voice/select`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slot: selectedVoiceSlot }),
      });
      if (!selRes.ok) {
        const err = await selRes.json().catch(() => ({}));
        throw new Error(err.detail || err.error || "Failed to load voice model in W-Okada");
      }

      // 2. Resolve physical microphone BEFORE switching macOS default input to BlackHole!
      let devs = await navigator.mediaDevices.enumerateDevices();
      let inputs = devs.filter((d) => d.kind === "audioinput");
      let physicalMic =
        inputs.find(
          (d) =>
            d.deviceId !== "default" &&
            d.deviceId !== "communications" &&
            d.label &&
            !d.label.toLowerCase().includes("blackhole")
        ) || inputs.find((d) => d.label && !d.label.toLowerCase().includes("blackhole"));

      const audioConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: false };
      if (physicalMic?.deviceId) {
        audioConstraints.deviceId = { exact: physicalMic.deviceId };
      }
      let stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      const capturedTrack = stream.getAudioTracks()[0];
      if (capturedTrack && capturedTrack.label.toLowerCase().includes("blackhole")) {
        // Labels may have been hidden prior to permission; re-enumerate now and re-open physical mic
        stream.getTracks().forEach((t) => t.stop());
        devs = await navigator.mediaDevices.enumerateDevices();
        inputs = devs.filter((d) => d.kind === "audioinput");
        physicalMic = inputs.find((d) => d.label && !d.label.toLowerCase().includes("blackhole"));
        if (!physicalMic?.deviceId) {
          throw new Error("No physical microphone found (only BlackHole 2ch detected).");
        }
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { ...audioConstraints, deviceId: { exact: physicalMic.deviceId } },
        });
      }
      liveAudioStreamRef.current = stream;

      // 3. Resolve BlackHole 2ch output device (strictly required so morphed voice never plays to speakers and echoes)
      const freshDevs = await navigator.mediaDevices.enumerateDevices();
      const bhOut = freshDevs.find((d) => d.kind === "audiooutput" && d.label.toLowerCase().includes("blackhole"));
      if (!bhOut?.deviceId) {
        throw new Error("BlackHole 2ch audio output device not found. Please ensure BlackHole 2ch is installed.");
      }

      // 4. Switch macOS system microphone to BlackHole 2ch for WhatsApp / Zoom / FaceTime
      if (window.electronAPI?.getSystemAudioInput && window.electronAPI?.setSystemAudioInput) {
        try {
          const cur = await window.electronAPI.getSystemAudioInput();
          if (cur && !cur.toLowerCase().includes("blackhole")) {
            originalSystemAudioInputRef.current = cur;
          } else if (!originalSystemAudioInputRef.current) {
            originalSystemAudioInputRef.current = "MacBook Air Microphone";
          }
          await window.electronAPI.setSystemAudioInput("BlackHole 2ch");
        } catch (_) {}
      }

      // 5. Setup Web Audio contexts (48kHz for W-Okada)
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const inCtx = new AudioCtx({ sampleRate: 48000 });
      await inCtx.resume();
      liveAudioInCtxRef.current = inCtx;

      const outCtx = new AudioCtx({ sampleRate: 48000 });
      await outCtx.resume();
      if (typeof outCtx.setSinkId !== "function") {
        throw new Error("Audio output routing (setSinkId) is unavailable in this runtime.");
      }
      await outCtx.setSinkId(bhOut.deviceId);
      liveAudioOutCtxRef.current = outCtx;

      let monitorCtx = null;
      if (liveVoiceMonitorLocal && bhOut?.deviceId) {
        monitorCtx = new AudioCtx({ sampleRate: 48000 });
        await monitorCtx.resume();
        liveAudioMonitorCtxRef.current = monitorCtx;
      }

      // 6. Connect WebSocket proxy to W-Okada on port 8000
      const wsProto = cleanUrl.startsWith("https") ? "wss:" : "ws:";
      const wsHost = cleanUrl.replace(/^https?:\/\//, "");
      const ws = new WebSocket(`${wsProto}//${wsHost}/ws/wokada-voice`);
      liveVoiceWsRef.current = ws;

      const micSource = inCtx.createMediaStreamSource(stream);
      liveAudioMicSourceRef.current = micSource;
      const proc = inCtx.createScriptProcessor(1024, 1, 1);
      liveAudioProcRef.current = proc;

      const chunkSamples = 6144; // ~128ms at 48kHz (well under W-Okada ~82ms GPU time -> zero queue buildup)
      liveVoiceAccBufferRef.current = [];
      gateHangoverRef.current = 0;
      let lastSent = Date.now();

      proc.onaudioprocess = (e) => {
        for (let c = 0; c < e.outputBuffer.numberOfChannels; c++) {
          e.outputBuffer.getChannelData(c).fill(0);
        }
        const input = e.inputBuffer.getChannelData(0);
        let sqSum = 0;
        for (let i = 0; i < input.length; i += 4) {
          sqSum += input[i] * input[i];
        }
        const rms = Math.sqrt(sqSum / (input.length / 4));
        const gateOpen = rms >= noiseGateRef.current;
        if (gateOpen) {
          gateHangoverRef.current = Date.now() + 280;
        }
        const activeSpeech = Date.now() <= gateHangoverRef.current;
        setMicLevel(activeSpeech ? Math.min(1.0, rms * 8.0) : 0);

        if (!liveVoiceWsRef.current || liveVoiceWsRef.current.readyState !== 1) return;
        if (!activeSpeech) {
          liveVoiceAccBufferRef.current = [];
          return;
        }
        for (let i = 0; i < input.length; i++) liveVoiceAccBufferRef.current.push(input[i]);

        while (liveVoiceAccBufferRef.current.length >= chunkSamples) {
          const slice = liveVoiceAccBufferRef.current.splice(0, chunkSamples);
          const int16 = new Int16Array(chunkSamples);
          for (let i = 0; i < chunkSamples; i++) {
            int16[i] = Math.max(-32768, Math.min(32767, slice[i] * 32767));
          }
          lastSent = Date.now();
          try { liveVoiceWsRef.current.send(int16.buffer); } catch (_) {}
        }
      };

      const muteGain = inCtx.createGain();
      muteGain.gain.value = 0;
      micSource.connect(proc);
      proc.connect(muteGain);
      muteGain.connect(inCtx.destination);

      ws.onopen = () => {
        setLiveVoiceStatus("live");
        setVoiceStatusMsg("🟢 LIVE! W-Okada is morphing your voice into BlackHole 2ch for calls.");
      };

      ws.onmessage = async (evt) => {
        if (typeof evt.data === "string") return;
        const buf = await evt.data.arrayBuffer();
        const int16 = new Int16Array(buf);
        if (int16.length === 0) return;
        const float32 = new Float32Array(int16.length);
        let outSum = 0;
        for (let i = 0; i < int16.length; i++) {
          const v = int16[i] / 32767.0;
          float32[i] = v;
          if (i % 8 === 0) outSum += Math.abs(v);
        }
        setOutLevel(Math.min(1.0, (outSum / (int16.length / 8)) * 4.0));

        const ab = outCtx.createBuffer(1, float32.length, 48000);
        ab.copyToChannel(float32, 0);
        const src = outCtx.createBufferSource();
        src.buffer = ab;
        src.connect(outCtx.destination);

        const now = outCtx.currentTime;
        if (liveAudioNextPlayTimeRef.current < now) {
          liveAudioNextPlayTimeRef.current = now + 0.02;
        } else if (liveAudioNextPlayTimeRef.current > now + 0.65) {
          liveAudioNextPlayTimeRef.current = now + 0.05;
        }
        src.start(liveAudioNextPlayTimeRef.current);
        liveAudioNextPlayTimeRef.current += ab.duration;

        if (monitorCtx && monitorCtx.state === "running") {
          const mb = monitorCtx.createBuffer(1, float32.length, 48000);
          mb.copyToChannel(float32, 0);
          const ms = monitorCtx.createBufferSource();
          ms.buffer = mb;
          ms.connect(monitorCtx.destination);
          ms.start();
        }
        setLiveVoiceLatency(Date.now() - lastSent);
      };

      ws.onerror = () => {
        setVoiceStatusMsg("WebSocket error connecting to W-Okada.");
      };
      ws.onclose = () => {
        if (isLiveVoiceOnRef.current) stopLiveVoiceChanger();
      };
    } catch (err) {
      setVoiceStatusMsg("Error: " + err.message);
      stopLiveVoiceChanger();
    }
  }, [deepCamUrl, selectedVoiceSlot, liveVoiceMonitorLocal, stopLiveVoiceChanger]);

  useEffect(() => {
    return () => { stopLiveVoiceChanger(); };
  }, [stopLiveVoiceChanger]);

  // --- Sync Deep-Live-Cam Fine-Tuning Config to Remote GPU ---
  const syncDeepCamConfig = useCallback(
    async (nextCfg, targetUrl = deepCamUrl) => {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ type: "config", config: nextCfg }));
        } catch {}
      }
      try {
        const clean = targetUrl.replace(/\/+$/, "");
        await fetch(`${clean}/set-config`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(nextCfg),
        });
      } catch {}
    },
    [deepCamUrl]
  );

  const handleDeepCamConfigChange = useCallback(
    (key, value) => {
      setDeepCamConfig((prev) => {
        const next = { ...prev, [key]: value };
        syncDeepCamConfig(next);
        if (user?.uid) {
          updateUserWallet(user.uid, { deepCamConfig: next });
        }
        return next;
      });
    },
    [syncDeepCamConfig, user]
  );

  // --- 1. Fetch Live Pricing + FX Rate ---
  useEffect(() => {
    fetchLivePricing().then(setPricingState);
  }, []);

  // --- 2. Firebase Auth & Profile Subscription ---
  useEffect(() => {
    if (externalCallbackPort) {
      setAuthChecking(false);
      return;
    }

    let unsubProfile = null;
    const unsubAuth = onAuthStateChanged(auth, async (firebaseUser) => {
      if (unsubProfile) {
        unsubProfile();
        unsubProfile = null;
      }

      if (firebaseUser) {
        setUser(firebaseUser);
        const initialProfile = await ensureUserProfile(firebaseUser);
        if (initialProfile) {
          walletRef.current = initialProfile;
          setWallet(initialProfile);
          if (initialProfile.preferredModelId && DECART_MODELS.some((m) => m.id === initialProfile.preferredModelId)) {
            setSelectedModelId(initialProfile.preferredModelId);
          }
          if (initialProfile.modelConfig) {
            setModelConfig((prev) => ({ ...prev, ...initialProfile.modelConfig }));
          }
          if (initialProfile.deepCamConfig) {
            setDeepCamConfig((prev) => ({ ...prev, ...initialProfile.deepCamConfig }));
          }
          if (initialProfile.customApiKey !== undefined) {
            setCustomApiKey(initialProfile.customApiKey);
          }
        }
        unsubProfile = subscribeToUserProfile(firebaseUser.uid, (liveData) => {
          walletRef.current = liveData;
          setWallet(liveData);
          if (liveData?.customApiKey !== undefined) {
            setCustomApiKey(liveData.customApiKey);
          }
        });
      } else {
        setUser(null);
        setWallet(null);
      }
      setAuthChecking(false);
    });

    return () => {
      unsubAuth();
      if (unsubProfile) unsubProfile();
    };
  }, [externalCallbackPort]);

  // --- 3. Start Physical Webcam on Load (Only when subscribed === true) ---
  const startLocalCamera = useCallback(async () => {
    if (!hasActiveSubscription(walletRef.current)) {
      return null;
    }
    if (localStreamRef.current?.active) {
      if (
        videoRef.current &&
        activeFeedRef.current !== "video" &&
        videoRef.current.srcObject !== localStreamRef.current
      ) {
        videoRef.current.removeAttribute("src");
        videoRef.current.srcObject = localStreamRef.current;
        videoRef.current.play().catch(() => {});
      }
      if (
        outputRef.current &&
        !realtimeRef.current &&
        !wsRef.current &&
        activeFeedRef.current !== "video" &&
        outputRef.current.srcObject !== localStreamRef.current
      ) {
        outputRef.current.removeAttribute("src");
        outputRef.current.srcObject = localStreamRef.current;
        outputRef.current.play().catch(() => {});
      }
      return localStreamRef.current;
    }
    if (cameraStartingRef.current) return null;
    cameraStartingRef.current = true;
    try {
      if (isElectron && window.electronAPI?.checkCameraPermission) {
        const perm = await window.electronAPI.checkCameraPermission();
        if (perm !== "granted") {
          await window.electronAPI.requestCameraPermission();
        }
      }

      let videoConstraints = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videoInputs = devices.filter((d) => d.kind === "videoinput");
        const physicalCam = videoInputs.find(
          (d) =>
            d.label &&
            !d.label.toLowerCase().includes("virtual") &&
            !d.label.toLowerCase().includes("decart") &&
            !d.label.toLowerCase().includes("faceshift") &&
            !d.label.toLowerCase().includes("obs")
        );
        if (physicalCam?.deviceId) {
          videoConstraints.deviceId = { exact: physicalCam.deviceId };
        }
      } catch {}

      const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints });
      if (!hasActiveSubscription(walletRef.current)) {
        stream.getTracks().forEach((t) => t.stop());
        return null;
      }
      localStreamRef.current = stream;

      if (videoRef.current && activeFeedRef.current !== "video") {
        videoRef.current.removeAttribute("src");
        videoRef.current.srcObject = stream;
        videoRef.current.play().catch(() => {});
      }
      if (outputRef.current && activeFeedRef.current !== "video") {
        outputRef.current.removeAttribute("src");
        outputRef.current.srcObject = stream;
        outputRef.current.play().catch(() => {});
      }

      setCameraReady(true);
      if (activeFeedRef.current !== "video") {
        setStatus("passthrough");
      }
      return stream;
    } catch (e) {
      console.error("Failed to start local camera:", e);
      setError("Camera access error: " + (e?.message || String(e)));
      setStatus("error");
      return null;
    } finally {
      cameraStartingRef.current = false;
    }
  }, [isElectron]);

  useEffect(() => {
    if (!user || externalCallbackPort) return;
    if (isElectron) {
      window.electronAPI.getVCamStatus().then(setVcamStatus);
    }

    if (!isProActive) {
      // User has subscribed === false: immediately halt all video feeds, AI sessions, and camera tracks
      try { realtimeRef.current?.disconnect?.(); } catch {}
      realtimeRef.current = null;
      clientRef.current = null;
      if (frameSendTimerRef.current) {
        cancelAnimationFrame(frameSendTimerRef.current);
        clearInterval(frameSendTimerRef.current);
        frameSendTimerRef.current = null;
      }
      if (wsRef.current) {
        try { wsRef.current.close(); } catch {}
        wsRef.current = null;
      }
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
      }
      if (videoRef.current) {
        videoRef.current.pause();
        videoRef.current.removeAttribute("src");
        videoRef.current.srcObject = null;
      }
      if (outputRef.current) {
        outputRef.current.pause();
        outputRef.current.removeAttribute("src");
        outputRef.current.srcObject = null;
      }
      setCameraReady(false);
      setStatus("passthrough");
      return;
    }

    startLocalCamera();

    return () => {
      try { realtimeRef.current?.disconnect?.(); } catch {}
      if (wsRef.current) {
        try { wsRef.current.close(); } catch {}
      }
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
      }
    };
  }, [user, isProActive, externalCallbackPort, isElectron, startLocalCamera]);

  // --- 4. Scenes & Overlays System (Camera / Photo / Video) ---
  const createPhotoStream = useCallback((imgUrl) => {
    if (!photoCanvasRef.current) {
      photoCanvasRef.current = document.createElement("canvas");
    }
    const canvas = photoCanvasRef.current;
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext("2d", { alpha: false });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    const img = new Image();
    img.crossOrigin = "anonymous";

    const render = () => {
      if (!img.complete || img.naturalWidth === 0) return;
      const cw = canvas.width;
      const ch = canvas.height;
      const iw = img.naturalWidth;
      const ih = img.naturalHeight;

      // 1. Ambient Blurred Background Fill: Guarantees ZERO black borders on video calls!
      // Matches the exact colors and lighting of the photo across all 1280x720 pixels
      ctx.save();
      ctx.filter = "blur(30px) brightness(0.68)";
      const bgScale = Math.max(cw / iw, ch / ih) * 1.15;
      const bgW = Math.round(iw * bgScale);
      const bgH = Math.round(ih * bgScale);
      ctx.drawImage(img, Math.round((cw - bgW) / 2), Math.round((ch - bgH) / 2), bgW, bgH);
      ctx.filter = "none";
      ctx.restore();

      // 2. Active Scene Transform & OBS Crop Margins
      const curScene = activeSceneRef.current || {};
      const crop = curScene.crop || { top: 0, bottom: 0, left: 0, right: 0 };
      const cropLeft = Math.max(0, Math.min(48, Number(crop.left) || 0));
      const cropRight = Math.max(0, Math.min(48, Number(crop.right) || 0));
      const cropTop = Math.max(0, Math.min(48, Number(crop.top) || 0));
      const cropBottom = Math.max(0, Math.min(48, Number(crop.bottom) || 0));

      const sx = Math.round(iw * (cropLeft / 100));
      const sy = Math.round(ih * (cropTop / 100));
      const sw = Math.max(10, Math.round(iw * (1 - (cropLeft + cropRight) / 100)));
      const sh = Math.max(10, Math.round(ih * (1 - (cropTop + cropBottom) / 100)));

      // 3. Fit calculation: OBS Bounding Box Presets
      // Default is "contain" (Fit to Screen) so 100% of the photo is visible, never cut in half!
      const fitMode = curScene.fit || "contain";
      let baseScale;
      if (fitMode === "cover") {
        baseScale = Math.max(cw / sw, ch / sh);
      } else if (fitMode === "whatsapp_mobile") {
        // Fits within 9:16 mobile WhatsApp caller view (405x720)
        baseScale = Math.min(405 / sw, ch / sh);
      } else if (fitMode === "whatsapp_desktop") {
        // Fits within 1:1 square desktop WhatsApp view (720x720)
        baseScale = Math.min(ch / sw, ch / sh);
      } else {
        // "contain" - Standard OBS Fit to Screen (100% of photo visible)
        baseScale = Math.min(cw / sw, ch / sh);
      }

      const currentZoom = Math.max(0.2, Math.min(3.5, Number(outputZoomRef.current) || 1.0));
      const pan = scenePanRef.current || { x: 0, y: 0 };
      const scale = baseScale * currentZoom;
      const dw = Math.round(sw * scale);
      const dh = Math.round(sh * scale);
      const dx = Math.round((cw - dw) / 2 + pan.x);
      const dy = Math.round((ch - dh) / 2 + pan.y);

      ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
    };

    img.onload = render;
    img.src = imgUrl;

    if (photoLoopTimerRef.current) clearInterval(photoLoopTimerRef.current);
    photoLoopTimerRef.current = setInterval(render, 33); // 30 FPS smooth rendering

    return canvas.captureStream(30);
  }, []);

  const activateScene = useCallback((sceneId, targetSceneObj = null) => {
    if (!hasActiveSubscription(walletRef.current)) {
      setError("Subscription required (subscribed: false). Please activate your R 2,000/mo plan to switch feeds.");
      setTopUpOpen(true);
      return;
    }
    const scene = targetSceneObj || scenes.find((s) => s.id === sceneId);
    if (!scene) return;

    setActiveSceneId(scene.id);
    activeSceneRef.current = scene;
    setPipSwapped(false);

    // Restore this scene's custom zoom & pan
    const sz = scene.zoom ?? 1.0;
    const sp = scene.pan ?? { x: 0, y: 0 };
    setOutputZoom(sz);
    outputZoomRef.current = sz;
    setScenePan(sp);
    scenePanRef.current = sp;

    // Fast GPU reset on scene switch: clears temporal face buffer so new scene starts immediately
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      try {
        wsRef.current.send(JSON.stringify({ type: "config", config: { reset: true } }));
      } catch {}
    }

    if (scene.type === "camera") {
      setActiveFeed("camera");
      setUploadedVideo(null);
      if (videoRef.current && localStreamRef.current) {
        videoRef.current.pause();
        videoRef.current.removeAttribute("src");
        videoRef.current.srcObject = localStreamRef.current;
        videoRef.current.play().catch(() => {});
      }
      if (outputRef.current && !wsRef.current && !realtimeRef.current && localStreamRef.current) {
        outputRef.current.pause();
        outputRef.current.removeAttribute("src");
        outputRef.current.srcObject = localStreamRef.current;
        outputRef.current.play().catch(() => {});
        setStatus("passthrough");
      }
    } else if (scene.type === "photo") {
      setActiveFeed("photo");
      setUploadedVideo(null);
      const pStream = createPhotoStream(scene.url);
      if (videoRef.current) {
        videoRef.current.pause();
        videoRef.current.removeAttribute("src");
        videoRef.current.srcObject = pStream;
        videoRef.current.play().catch(() => {});
      }
      if (outputRef.current && !wsRef.current && !realtimeRef.current) {
        outputRef.current.pause();
        outputRef.current.removeAttribute("src");
        outputRef.current.srcObject = pStream;
        outputRef.current.play().catch(() => {});
        setStatus("video_stream");
      }
    } else if (scene.type === "video") {
      setActiveFeed("video");
      setUploadedVideo({ url: scene.url, name: scene.name, loop: scene.loop !== false });
      if (videoRef.current) {
        videoRef.current.pause();
        videoRef.current.srcObject = null;
        videoRef.current.src = scene.url;
        videoRef.current.loop = scene.loop !== false;
        videoRef.current.muted = true;
        videoRef.current.play().catch(() => {});
      }
      if (outputRef.current && !wsRef.current && !realtimeRef.current) {
        outputRef.current.srcObject = null;
        outputRef.current.src = scene.url;
        outputRef.current.loop = scene.loop !== false;
        outputRef.current.muted = true;
        outputRef.current.play().catch(() => {});
        setStatus("video_stream");
      }
    }
  }, [scenes, createPhotoStream]);

  const handlePhotoUpload = (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!hasActiveSubscription(walletRef.current)) {
      setError("Subscription required (subscribed: false). Please activate your R 2,000/mo plan to add scenes.");
      setTopUpOpen(true);
      return;
    }
    const url = URL.createObjectURL(file);
    const cleanName = file.name.replace(/\.[^/.]+$/, "");
    const newScene = {
      id: "photo-" + Date.now(),
      type: "photo",
      name: cleanName,
      fileName: file.name,
      url,
      fit: "contain", // Default: Fit to Screen (100% full photo visible without cropping)
      zoom: 1.0,
      pan: { x: 0, y: 0 },
      crop: { top: 0, bottom: 0, left: 0, right: 0 },
    };
    setScenes((prev) => {
      const cam = prev.find((s) => s.id === "camera") || { id: "camera", type: "camera", name: "Live Camera", icon: "📹" };
      const others = prev.filter((s) => s.id !== "camera");
      return [cam, newScene, ...others];
    });
    // Uploaded scene is queued in scenes deck — NOT automatically switched unless clicked by user
  };

  const handleVideoUpload = (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!hasActiveSubscription(walletRef.current)) {
      setError("Subscription required (subscribed: false). Please activate your R 2,000/mo plan to add scenes.");
      setTopUpOpen(true);
      return;
    }
    const url = URL.createObjectURL(file);
    const cleanName = file.name.replace(/\.[^/.]+$/, "");
    const newScene = {
      id: "video-" + Date.now(),
      type: "video",
      name: cleanName,
      fileName: file.name,
      url,
      sizeMb: (file.size / (1024 * 1024)).toFixed(1),
      loop: true,
    };
    setScenes((prev) => {
      const cam = prev.find((s) => s.id === "camera") || { id: "camera", type: "camera", name: "Live Camera", icon: "📹" };
      const others = prev.filter((s) => s.id !== "camera");
      return [cam, newScene, ...others];
    });
    // Uploaded scene is queued in scenes deck — NOT automatically switched unless clicked by user
  };

  const removeScene = (sceneId) => {
    setScenes((prev) => {
      const remaining = prev.filter((s) => s.id !== sceneId);
      if (activeSceneId === sceneId) {
        const nextActive = remaining[0]?.id || "camera";
        setTimeout(() => activateScene(nextActive), 20);
      }
      return remaining;
    });
  };

  const toggleMirrorMode = useCallback(() => {
    const nextMirror = !mirrorMode;
    setMirrorMode(nextMirror);
    handleDeepCamConfigChange("mirror", nextMirror);
  }, [mirrorMode, handleDeepCamConfigChange]);

  // --- 5. Stop AI Shift ---
  const stopAIShift = useCallback((reasonMsg = "") => {
    try { realtimeRef.current?.disconnect?.(); } catch {}
    realtimeRef.current = null;
    clientRef.current = null;

    if (frameSendTimerRef.current) {
      cancelAnimationFrame(frameSendTimerRef.current);
      clearInterval(frameSendTimerRef.current);
      frameSendTimerRef.current = null;
    }
    if (wsRef.current) {
      try { wsRef.current.close(); } catch {}
      wsRef.current = null;
    }

    const curScene = scenes.find((s) => s.id === activeSceneId);
    if (outputRef.current) {
      if (curScene?.type === "video" && curScene.url) {
        outputRef.current.srcObject = null;
        outputRef.current.src = curScene.url;
        outputRef.current.loop = curScene.loop !== false;
        outputRef.current.play().catch(() => {});
        setStatus("video_stream");
      } else if (curScene?.type === "photo" && curScene.url) {
        const pStream = createPhotoStream(curScene.url);
        outputRef.current.removeAttribute("src");
        outputRef.current.srcObject = pStream;
        outputRef.current.play().catch(() => {});
        setStatus("video_stream");
      } else if (localStreamRef.current) {
        outputRef.current.removeAttribute("src");
        outputRef.current.srcObject = localStreamRef.current;
        outputRef.current.play().catch(() => {});
        setStatus("passthrough");
      }
    } else {
      setStatus("passthrough");
    }
    if (reasonMsg) {
      setError(reasonMsg);
    }
  }, [scenes, activeSceneId, createPhotoStream]);

  // --- 6. Session Duration Counter ---
  useEffect(() => {
    if (status !== "connected") return;
    const interval = setInterval(() => {
      setSessionSeconds((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(interval);
  }, [status]);

  // --- 7. Start Deep-Live-Cam Remote GPU Session ---
  const startDeepLiveCam = useCallback(async () => {
    setError("");

    if (!hasActiveSubscription(walletRef.current)) {
      setError("Subscription required (subscribed: false). Please activate your R 2,000/mo plan to start live video swap.");
      setTopUpOpen(true);
      return;
    }

    if (!referenceImage) {
      setError("Upload a Reference Face photo or click '📸 Snap Cam' first.");
      return;
    }

    const cleanUrl = deepCamUrl.trim().replace(/\/+$/, "");
    if (!cleanUrl) {
      setError("Please enter your remote Deep-Live-Cam server URL.");
      return;
    }

    // Ensure Virtual Camera Output is the main centered full-stage view
    setPipSwapped(false);

    // Ensure input videoRef is actively playing the selected source (uploaded video or physical webcam)
    if (activeFeedRef.current === "video" && uploadedVideo?.url && videoRef.current) {
      if (videoRef.current.srcObject) {
        videoRef.current.srcObject = null;
      }
      if (videoRef.current.src !== uploadedVideo.url) {
        videoRef.current.src = uploadedVideo.url;
      }
      videoRef.current.loop = videoLoop;
      videoRef.current.muted = true;
      videoRef.current.play().catch(() => {});
    } else if (activeFeedRef.current === "camera") {
      const camStream = localStreamRef.current?.active ? localStreamRef.current : await startLocalCamera();
      if (camStream && videoRef.current && videoRef.current.srcObject !== camStream) {
        videoRef.current.removeAttribute("src");
        videoRef.current.srcObject = camStream;
        videoRef.current.play().catch(() => {});
      }
    }

    setStatus("connecting");
    setSessionSeconds(0);
    setSessionCostZar(0);

    // Sync reference face to GPU first
    try {
      const fd = new FormData();
      fd.append("file", referenceImage);
      const res = await fetch(`${cleanUrl}/set-target-face`, {
        method: "POST",
        body: fd,
      });
      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error("Server returned an invalid response (Cloudflare tunnel error). Check tunnel URL.");
      }
      if (!data.success) {
        setError(data.error || "Failed to set reference face on remote GPU");
        setStatus("passthrough");
        return;
      }
      setDeepCamTargetSynced(true);
    } catch (err) {
      setError("Could not reach Deep-Live-Cam GPU server: " + err.message);
      setStatus("passthrough");
      return;
    }

    // Sync current fine-tuning config
    syncDeepCamConfig(deepCamConfig, cleanUrl);

    // Offscreen output canvas always renders full 1280x720 centered to the virtual camera
    if (!swappedCanvasRef.current) {
      const c = document.createElement("canvas");
      c.width = 1280;
      c.height = 720;
      swappedCanvasRef.current = c;
    } else {
      swappedCanvasRef.current.width = 1280;
      swappedCanvasRef.current.height = 720;
    }

    const swappedCanvas = swappedCanvasRef.current;
    const swappedCtx = swappedCanvas.getContext("2d", { alpha: false });
    swappedCtx.imageSmoothingEnabled = true;
    swappedCtx.imageSmoothingQuality = "high";
    const swappedStream = swappedCanvas.captureStream(30);

    if (outputRef.current) {
      outputRef.current.removeAttribute("src");
      outputRef.current.srcObject = swappedStream;
      outputRef.current.play().catch(() => {});
    }

    // Capture canvas for local webcam / video: dynamically adapts to input aspect ratio so portrait or landscape videos are never stretched or pushed sideways
    const maxDim = deepCamResolution === "720p" ? 960 : deepCamResolution === "540p" ? 720 : 640;
    const captureCanvas = document.createElement("canvas");
    captureCanvas.width = maxDim;
    captureCanvas.height = Math.round((maxDim * 9) / 16);
    const captureCtx = captureCanvas.getContext("2d", { alpha: false });
    captureCtx.imageSmoothingEnabled = true;
    captureCtx.imageSmoothingQuality = "high";

    const drawStraightCentered = (src, srcW, srcH) => {
      const cw = swappedCanvas.width;
      const ch = swappedCanvas.height;
      if (!srcW || !srcH) return;
      // Preserve source aspect ratio centered inside 1280x720 so non-16:9 frames are never stretched/misaligned
      const scale = Math.min(cw / srcW, ch / srcH);
      const dw = Math.round(srcW * scale);
      const dh = Math.round(srcH * scale);
      const dx = Math.round((cw - dw) / 2);
      const dy = Math.round((ch - dh) / 2);
      if (dw < cw || dh < ch) {
        swappedCtx.fillStyle = "#02040a";
        swappedCtx.fillRect(0, 0, cw, ch);
      }
      swappedCtx.drawImage(src, dx, dy, dw, dh);
    };

    const wsUrl = cleanUrl.replace(/^http/, "ws") + "/ws/live-swap";
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;
    ws.binaryType = "arraybuffer";

    // High-throughput pipelined sliding window (6 frames in flight)
    // Eliminates stop-and-wait stalls across network latency while preventing buffer bloat
    let inFlightCount = 0;
    const maxInFlight = 6;
    let lastSentTime = 0;
    let encodingBlob = false;
    const sendTimestamps = [];
    let fpsFrameCount = 0;
    let lastFpsTick = performance.now();
    let sendSeq = 0;
    let drawnSeq = 0;

    ws.onopen = () => {
      setStatus("connected");
      try {
        ws.send(JSON.stringify({ type: "config", config: deepCamConfig }));
      } catch {}

      const sendTick = () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const now = performance.now();
        const v = videoRef.current;
        if (v && v.paused && (v.src || v.srcObject)) {
          v.play().catch(() => {});
        }

        // Auto-recover if packets stalled for >1.0s
        if (inFlightCount >= maxInFlight && now - lastSentTime > 1000) {
          inFlightCount = 0;
          sendTimestamps.length = 0;
        }

        if (
          !encodingBlob &&
          inFlightCount < maxInFlight &&
          ws.bufferedAmount < 64 * 1024 &&
          now - lastSentTime >= 30 &&
          v &&
          v.videoWidth > 0 &&
          v.videoHeight > 0
        ) {
          encodingBlob = true;
          inFlightCount++;
          lastSentTime = now;
          sendTimestamps.push(now);

          // Match captureCanvas aspect ratio to source video (prevents sideways distortion)
          const vRatio = v.videoWidth / v.videoHeight;
          let targetW, targetH;
          if (vRatio >= 1) {
            targetW = maxDim;
            targetH = Math.max(2, Math.round(maxDim / vRatio / 2) * 2);
          } else {
            targetH = maxDim;
            targetW = Math.max(2, Math.round((maxDim * vRatio) / 2) * 2);
          }
          if (captureCanvas.width !== targetW || captureCanvas.height !== targetH) {
            captureCanvas.width = targetW;
            captureCanvas.height = targetH;
          }

          captureCtx.drawImage(v, 0, 0, captureCanvas.width, captureCanvas.height);
          captureCanvas.toBlob(
            (blob) => {
              encodingBlob = false;
              if (blob && ws.readyState === WebSocket.OPEN) {
                blob.arrayBuffer().then((buf) => {
                  if (ws.readyState === WebSocket.OPEN) {
                    sendSeq = (sendSeq + 1) & 0x7fffffff;
                    const seqHeader = new Uint8Array(4);
                    new DataView(seqHeader.buffer).setUint32(0, sendSeq, false);
                    const combined = new Uint8Array(4 + buf.byteLength);
                    combined.set(seqHeader, 0);
                    combined.set(new Uint8Array(buf), 4);
                    ws.send(combined.buffer);
                  } else {
                    inFlightCount = Math.max(0, inFlightCount - 1);
                  }
                }).catch(() => {
                  inFlightCount = Math.max(0, inFlightCount - 1);
                });
              } else {
                inFlightCount = Math.max(0, inFlightCount - 1);
              }
            },
            "image/jpeg",
            0.75
          );
        }
      };

      frameSendTimerRef.current = setInterval(sendTick, 16);
    };

    ws.onmessage = async (event) => {
      if (typeof event.data === "string") return;
      inFlightCount = Math.max(0, inFlightCount - 1);
      const now = performance.now();
      const sentAt = sendTimestamps.shift();
      const rtt = sentAt ? Math.round(now - sentAt) : 0;

      fpsFrameCount++;
      if (now - lastFpsTick >= 1000) {
        const currentFps = Math.round((fpsFrameCount * 1000) / (now - lastFpsTick));
        fpsFrameCount = 0;
        lastFpsTick = now;
        setDeepCamMetrics({
          fps: currentFps,
          rtt: rtt || 220,
          gpu: 26,
        });
      }

      let frameBuffer = event.data;
      let frameSeq = 0;
      if (frameBuffer.byteLength > 4) {
        const u8 = new Uint8Array(frameBuffer);
        if (u8[0] !== 0xff || u8[1] !== 0xd8) {
          if (u8[4] === 0xff && u8[5] === 0xd8) {
            frameSeq = new DataView(frameBuffer).getUint32(0, false);
            frameBuffer = frameBuffer.slice(4);
          } else if (frameBuffer.byteLength > 16 && u8[16] === 0xff && u8[17] === 0xd8) {
            frameBuffer = frameBuffer.slice(16);
          }
        }
      }

      // Drop stale or out-of-order frames instantly
      if (frameSeq > 0) {
        if (frameSeq < drawnSeq) return;
        drawnSeq = frameSeq;
      }

      try {
        const blob = new Blob([frameBuffer], { type: "image/jpeg" });
        const bitmap = await createImageBitmap(blob);
        drawStraightCentered(bitmap, bitmap.width, bitmap.height);
        bitmap.close();
      } catch (e) {
        try {
          const blob = new Blob([frameBuffer], { type: "image/jpeg" });
          const imgUrl = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            drawStraightCentered(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
            URL.revokeObjectURL(imgUrl);
          };
          img.src = imgUrl;
        } catch {}
      }
    };

    ws.onerror = (err) => {
      console.error("Deep-Live-Cam WebSocket error:", err);
      setError("Remote GPU WebSocket error");
      stopAIShift("WebSocket connection error");
    };

    ws.onclose = () => {
      if (frameSendTimerRef.current) {
        cancelAnimationFrame(frameSendTimerRef.current);
        clearInterval(frameSendTimerRef.current);
        frameSendTimerRef.current = null;
      }
    };
  }, [deepCamUrl, referenceImage, deepCamResolution, deepCamConfig, syncDeepCamConfig, stopAIShift, startLocalCamera, activeSceneId, scenes]);

  // --- 8. Start Decart Realtime Session (BYOK Only) ---
  const startDecartSession = useCallback(async () => {
    setError("");
    if (!hasActiveSubscription(walletRef.current)) {
      setError("Subscription required (subscribed: false). Please activate your R 2,000/mo plan to start live video.");
      setTopUpOpen(true);
      return;
    }
    setPipSwapped(false);
    setActiveFeed("camera");

    const isRestyle = selectedModel.id.includes("restyle");
    if (!referenceImage && !isRestyle) {
      setError("Upload or snap a reference image first.");
      return;
    }

    const effectiveApiKey = customApiKey.trim();
    if (!effectiveApiKey) {
      setError("Please enter your Decart API key (dct_...) in the sidebar to use Decart models.");
      return;
    }

    setStatus("connecting");
    setSessionSeconds(0);
    setSessionCostZar(0);

    try {
      const model = models.realtime(selectedModel.sdkModelName);
      const stream = localStreamRef.current || (await startLocalCamera());
      if (!stream) {
        setError("Could not access webcam.");
        setStatus("error");
        return;
      }

      const promptText = customPrompt.trim() || selectedModel.defaultPrompt;

      const connectOptions = {
        model,
        onRemoteStream: (remoteStream) => {
          if (outputRef.current) {
            outputRef.current.removeAttribute("src");
            outputRef.current.srcObject = remoteStream;
          }
        },
        onError: (err) => {
          console.error("Decart connection error:", err);
          setError(err?.message || String(err));
          if (outputRef.current && localStreamRef.current) {
            outputRef.current.srcObject = localStreamRef.current;
          }
          setStatus("passthrough");
        },
        onDisconnect: () => {
          if (outputRef.current && localStreamRef.current) {
            outputRef.current.srcObject = localStreamRef.current;
          }
          setStatus("passthrough");
        },
        initialState: {
          prompt: { text: promptText, enhance: Boolean(modelConfig.enhance) },
          ...(referenceImage ? { image: referenceImage } : {}),
        },
        resolution: selectedModel.resolutions.includes(modelConfig.resolution)
          ? modelConfig.resolution
          : "720p",
        mirror:
          modelConfig.mirror === "true"
            ? true
            : modelConfig.mirror === "false"
            ? false
            : "auto",
      };

      if (selectedModel.supportsFast && modelConfig.speed === "fast") {
        connectOptions.speed = "fast";
      }
      if (modelConfig.codec && modelConfig.codec !== "auto") {
        connectOptions.preferredVideoCodec = modelConfig.codec;
      }

      const client = createDecartClient({ apiKey: effectiveApiKey });
      clientRef.current = client;

      const realtimeClient = await client.realtime.connect(stream, connectOptions);
      realtimeRef.current = realtimeClient;
      setStatus("connected");
    } catch (e) {
      console.error(e);
      setError(e?.message || String(e));
      if (outputRef.current && localStreamRef.current) {
        outputRef.current.srcObject = localStreamRef.current;
      }
      setStatus("passthrough");
    }
  }, [
    selectedModel,
    referenceImage,
    customApiKey,
    customPrompt,
    modelConfig,
    startLocalCamera,
  ]);

  const handleStartAIShift = () => {
    if (engineMode === "deep_live_cam") {
      startDeepLiveCam();
    } else {
      startDecartSession();
    }
  };

  // --- Snap Reference Image Directly from Live Webcam ---
  const handleSnapFromWebcam = useCallback(() => {
    if (!hasActiveSubscription(walletRef.current)) {
      setError("Subscription required (subscribed: false). Please activate your R 2,000/mo plan to use the camera.");
      setTopUpOpen(true);
      return;
    }
    const vid = videoRef.current;
    if (!vid || vid.videoWidth === 0) {
      setError("Webcam is not ready yet.");
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = vid.videoWidth;
    canvas.height = vid.videoHeight;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const file = new File([blob], `webcam_reference_${Date.now()}.jpg`, { type: "image/jpeg" });
        setReferenceImage(file);
        setReferenceUrl(URL.createObjectURL(file));
        setError("");
        if (engineMode === "deep_live_cam") {
          syncTargetFaceToRemote(file);
        }
      },
      "image/jpeg",
      0.92
    );
  }, [engineMode, syncTargetFaceToRemote]);

  // --- Configuration Handlers ---
  const handleSelectModel = (e) => {
    const modelId = e.target.value;
    setSelectedModelId(modelId);
    const nextModel = getModelById(modelId);
    const nextConfig = {
      ...modelConfig,
      speed: nextModel.supportsFast ? modelConfig.speed : "standard",
      resolution: nextModel.resolutions.includes(modelConfig.resolution) ? modelConfig.resolution : "720p",
    };
    setModelConfig(nextConfig);
    if (user?.uid) {
      updateUserWallet(user.uid, { preferredModelId: modelId, modelConfig: nextConfig });
    }
  };

  const handleConfigChange = (key, value) => {
    const next = { ...modelConfig, [key]: value };
    setModelConfig(next);
    if (user?.uid) {
      updateUserWallet(user.uid, { modelConfig: next });
    }
  };

  const handleCustomKeyChange = (val) => {
    setCustomApiKey(val);
    if (user?.uid) {
      updateUserWallet(user.uid, { customApiKey: val });
    }
  };

  const onFileChange = async (e) => {
    const file = e.target.files?.[0];
    if (file) {
      setReferenceImage(file);
      setReferenceUrl(URL.createObjectURL(file));
      setError("");
      if (engineMode === "deep_live_cam") {
        syncTargetFaceToRemote(file);
      } else if (status === "connected" && realtimeRef.current?.setImage) {
        try {
          await realtimeRef.current.setImage(file, {
            prompt: customPrompt.trim() || selectedModel.defaultPrompt,
            enhance: Boolean(modelConfig.enhance),
          });
        } catch {}
      }
    }
  };

  // If opened in system browser for Google OAuth account selection
  if (externalCallbackPort) {
    return <AuthScreen externalCallbackPort={externalCallbackPort} />;
  }

  if (authChecking) {
    return (
      <div className="fs-auth-shell">
        <div style={{ textAlign: "center" }}>
          <img src="./icon.png" alt="FaceShift" style={{ width: 60, height: 60, borderRadius: 14, marginBottom: 10 }} />
          <div style={{ fontWeight: 700, color: "#00e5ff" }}>Loading FaceShift…</div>
        </div>
      </div>
    );
  }

  if (!user) {
    return <AuthScreen />;
  }

  const detectedCamName = frameStats.cameraName || vcamStatus?.cameraName || "FaceShift Camera";
  const displayName = wallet?.displayName || user.displayName || user.email?.split("@")[0] || "Creator";

  // Determine which box is BG vs PiP when in PiP mode
  // Default (!pipSwapped): Output Camera is full background (.is-bg), Input Camera is corner overlay (.is-pip)
  // Swapped (pipSwapped): Input Camera is full background (.is-bg), Output Camera is corner overlay (.is-pip)
  const outputRoleClass = stageLayout === "pip" ? (pipSwapped ? "is-pip" : "is-bg") : "";
  const inputRoleClass = stageLayout === "pip" ? (pipSwapped ? "is-bg" : "is-pip") : "";

  return (
    <div className="fs-app">
      {/* Top Header Bar */}
      <header className="fs-topbar">
        <div className="fs-topbar-left">
          <div className="fs-logo-wrap">
            <img src="./icon.png" alt="FaceShift" className="fs-logo-img" />
            <span className="fs-logo-text">FaceShift</span>
          </div>

          {isElectron && (
            <div className="fs-status-pill">
              <span
                className="fs-dot"
                style={{
                  background:
                    isProActive && vcamEnabled && (cameraReady || activeFeed === "video")
                      ? "#10b981"
                      : !isProActive
                      ? "#f59e0b"
                      : "#64748b",
                  boxShadow:
                    isProActive && vcamEnabled && (cameraReady || activeFeed === "video")
                      ? "0 0 8px #10b981"
                      : "none",
                }}
              />
              <span>
                {!isProActive
                  ? "Video Locked (subscribed: false)"
                  : vcamEnabled && (cameraReady || activeFeed === "video")
                  ? `${detectedCamName} (${frameStats.fps || 30} fps)`
                  : "Cam Paused"}
              </span>
            </div>
          )}
        </div>

        <div className="fs-topbar-right">
          {/* Monthly Pro Subscription Pill (R 2,000 / month) */}
          <div className="fs-wallet-pill">
            <div className="fs-wallet-balance">
              <span className="fs-wallet-zar">
                {isProActive ? "PRO ACTIVE ✓" : `R ${MONTHLY_SUBSCRIPTION_ZAR.toLocaleString()} / mo`}
              </span>
              <span className="fs-wallet-mins">
                {engineMode === "deep_live_cam"
                  ? "Deep-Live-Cam T4 GPU"
                  : customApiKey.trim()
                  ? "Decart BYOK Active"
                  : "Decart (Own API Key)"}
              </span>
            </div>
            <button type="button" className="fs-topup-btn" onClick={() => setTopUpOpen(true)}>
              {isProActive ? "Manage Plan" : "Subscribe (R2k/mo)"}
            </button>
          </div>

          {/* User Profile & Sign Out */}
          <div className="fs-user-pill">
            <div className="fs-avatar">
              {user.photoURL ? (
                <img src={user.photoURL} alt={displayName} />
              ) : (
                displayName.charAt(0).toUpperCase()
              )}
            </div>
            <span style={{ fontWeight: 600 }}>{displayName}</span>
            <button
              type="button"
              className="fs-logout-btn"
              onClick={() => {
                stopAIShift();
                logoutUser();
              }}
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      {/* Main Full-Screen Workspace */}
      <main className="fs-workspace">
        {/* Left Sidebar: Engine Switcher + Config Cards */}
        <aside className="fs-sidebar">
          {/* Studio Engine Switcher Card */}
          <div className="fs-card" style={{ padding: "8px 10px" }}>
            <div className="fs-engine-tabs" style={{ marginBottom: 0 }}>
              <button
                type="button"
                className={`fs-engine-tab deepcam ${engineMode === "deep_live_cam" ? "active" : ""}`}
                onClick={() => {
                  if (status === "connected") stopAIShift();
                  setEngineMode("deep_live_cam");
                  setError("");
                }}
              >
                <div>🎭 Deep-Live-Cam</div>
                <span>Default · Cloud T4 GPU</span>
              </button>
              <button
                type="button"
                className={`fs-engine-tab decart ${engineMode === "decart" ? "active" : ""}`}
                onClick={() => {
                  if (status === "connected") stopAIShift();
                  setEngineMode("decart");
                  setError("");
                }}
              >
                <div>⚡ Decart Lucy AI</div>
                <span>Bring Your Own Key</span>
              </button>
            </div>
          </div>

          {/* Deep-Live-Cam Config Cards */}
          {engineMode === "deep_live_cam" ? (
            <>
              <div className="fs-card">
                  <div className="fs-card-title">
                    <span>Remote GPU</span>
                    <span
                      style={{
                        color: deepCamHealth?.status === "online" ? "#10b981" : "#ef4444",
                        fontSize: "10.5px",
                        fontWeight: 700,
                      }}
                    >
                      {deepCamHealth?.status === "online"
                        ? "● ONLINE"
                        : "● OFFLINE"}
                    </span>
                  </div>

                <div className="fs-byok-box" style={{ marginBottom: 8 }}>
                  {/* Quick Presets */}
                  <div style={{ display: "flex", gap: "6px", marginBottom: "6px" }}>
                    <button
                      type="button"
                      className="fs-switch-btn active"
                      style={{ flex: 1, padding: "5px 6px", fontSize: "10.5px" }}
                      onClick={async () => {
                        const url = (await fetchRemoteGpuUrl()) || localStorage.getItem("faceshift_gpu_url") || "https://issued-close-teachers-coast.trycloudflare.com";
                        setDeepCamUrl(url);
                        checkDeepCamHealth(url);
                      }}
                    >
                      ☁️ Cloud Tesla T4 GPU
                    </button>
                    <button
                      type="button"
                      className="fs-switch-btn"
                      style={{ flex: "0 0 auto", padding: "5px 10px", fontSize: "10.5px" }}
                      onClick={() => checkDeepCamHealth(deepCamUrl)}
                    >
                      🔄 Ping
                    </button>
                  </div>

                  <input
                    type="text"
                    placeholder="https://xxx.trycloudflare.com"
                    value={deepCamUrl}
                    onChange={(e) => {
                      setDeepCamUrl(e.target.value);
                      checkDeepCamHealth(e.target.value);
                    }}
                    disabled={status === "connected" || status === "connecting"}
                  />
                </div>

                {status === "connected" && (
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      marginTop: 6,
                      background: "rgba(0,0,0,0.45)",
                      padding: "6px 10px",
                      borderRadius: 8,
                      fontSize: 11,
                      border: "1px solid rgba(255,255,255,0.08)",
                    }}
                  >
                    <span style={{ color: "#00e5ff" }}>
                      ⚡ <strong>{deepCamMetrics.fps || "--"}</strong> FPS
                    </span>
                    <span style={{ color: "#10b981" }}>
                      📶 <strong>{deepCamMetrics.rtt ? `${deepCamMetrics.rtt}ms` : "--"}</strong> RTT
                    </span>
                    <span style={{ color: "#fbbf24" }}>
                      🎯 <strong>{deepCamMetrics.gpu ? `${deepCamMetrics.gpu}ms` : "--"}</strong> GPU
                    </span>
                  </div>
                )}
              </div>

              {/* Video | Voice Config Tab Switcher (Below Remote GPU) */}
              <div className="fs-card" style={{ padding: "8px 10px" }}>
                <div className="fs-engine-tabs" style={{ marginBottom: 0 }}>
                  <button
                    type="button"
                    className={`fs-engine-tab deepcam ${sidebarPanelTab === "video" ? "active" : ""}`}
                    onClick={() => setSidebarPanelTab("video")}
                  >
                    <div>🎬 Video &amp; Face</div>
                    <span>{status === "connected" ? "● Swap Live" : "Face Swap Tuning"}</span>
                  </button>
                  <button
                    type="button"
                    className={`fs-engine-tab decart ${sidebarPanelTab === "voice" ? "active" : ""}`}
                    onClick={() => setSidebarPanelTab("voice")}
                  >
                    <div>🎙️ Voice Config</div>
                    <span>{isLiveVoiceOn ? "● Live on Calls" : "W-Okada & .pth"}</span>
                  </button>
                </div>
              </div>

              {sidebarPanelTab === "video" && (
                <>
              {/* Deep-Live-Cam Fine-Tuning Config Card */}
              <div className="fs-card">
                <div className="fs-card-title">
                  <span>Deep-Live-Cam Tuning</span>
                  <span style={{ color: "#10b981", fontSize: "10px" }}>LIVE FP16</span>
                </div>

                <div className="fs-config-grid">
                  <div className="fs-config-field">
                    <label>Stream Res</label>
                    <select
                      value={deepCamResolution}
                      onChange={(e) => setDeepCamResolution(e.target.value)}
                      disabled={status === "connected" || status === "connecting"}
                    >
                      <option value="720p">🌟 720p HD (Crystal Clear)</option>
                      <option value="540p">⚡ 540p (Ultra Fast)</option>
                      <option value="360p">🚀 360p (Low Bandwidth)</option>
                    </select>
                  </div>

                  <div className="fs-config-field">
                    <label>Swap Model</label>
                    <select
                      value={deepCamConfig.swap_model || "inswapper_128_fp16"}
                      onChange={(e) => handleDeepCamConfigChange("swap_model", e.target.value)}
                    >
                      <option value="inswapper_128_fp16">⚡ InSwapper FP16 (TensorCore)</option>
                      <option value="inswapper_128">🎯 InSwapper FP32 (Full Precision)</option>
                    </select>
                  </div>

                  <div className="fs-config-field">
                    <label>Face Restoration</label>
                    <select
                      value={deepCamConfig.face_enhancer || "none"}
                      onChange={(e) => handleDeepCamConfigChange("face_enhancer", e.target.value)}
                    >
                      <option value="none">Off (Authentic AI)</option>
                      <option value="gfpgan_1.4">✨ GFPGAN v1.4 (Zero Showers)</option>
                      <option value="codeformer">💎 CodeFormer High-Fidelity</option>
                      <option value="gpen_512">🌟 GPEN-BFR-512 Ultra Clarity</option>
                    </select>
                  </div>

                  <div className="fs-config-field">
                    <label>Det Size</label>
                    <select
                      value={deepCamConfig.det_size}
                      onChange={(e) => handleDeepCamConfigChange("det_size", Number(e.target.value))}
                    >
                      <option value={160}>160px (Fastest)</option>
                      <option value={320}>320px (Balanced)</option>
                      <option value={640}>640px (Max Range)</option>
                    </select>
                  </div>

                  <div className="fs-config-field">
                    <label>Mask Feather</label>
                    <select
                      value={deepCamConfig.mask_feather}
                      onChange={(e) => handleDeepCamConfigChange("mask_feather", e.target.value)}
                    >
                      <option value="medium">Medium Blend</option>
                      <option value="soft">Soft Edge</option>
                      <option value="tight">Tight Cut</option>
                    </select>
                  </div>

                  <div className="fs-config-field">
                    <label>Mirror Output</label>
                    <select
                      value={deepCamConfig.mirror ? "true" : "false"}
                      onChange={(e) => handleDeepCamConfigChange("mirror", e.target.value === "true")}
                    >
                      <option value="false">Normal</option>
                      <option value="true">Mirrored</option>
                    </select>
                  </div>
                </div>

                {/* Face Restoration Blend Slider (Eliminates showers / crawling grain) */}
                {deepCamConfig.face_enhancer && deepCamConfig.face_enhancer !== "none" && (
                  <div className="fs-slider-row" style={{ background: "rgba(16, 185, 129, 0.08)", border: "1px solid rgba(16, 185, 129, 0.2)", borderRadius: 8, padding: "8px 12px" }}>
                    <div className="fs-slider-head">
                      <span style={{ color: "#34d399", fontWeight: 600 }}>✨ Restoration Strength (Removes Showers)</span>
                      <strong style={{ color: "#34d399" }}>{deepCamConfig.enhancer_blend ?? 80}%</strong>
                    </div>
                    <input
                      type="range"
                      min="10"
                      max="100"
                      step="5"
                      className="fs-range"
                      value={deepCamConfig.enhancer_blend ?? 80}
                      onChange={(e) => handleDeepCamConfigChange("enhancer_blend", Number(e.target.value))}
                      style={{ accentColor: "#10b981" }}
                    />
                  </div>
                )}

                {/* Sliders for Sharpness & Opacity */}
                <div className="fs-slider-row">
                  <div className="fs-slider-head">
                    <span>Face Sharpness Enhancer</span>
                    <strong>{deepCamConfig.sharpness}%</strong>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    step="5"
                    className="fs-range"
                    value={deepCamConfig.sharpness}
                    onChange={(e) => handleDeepCamConfigChange("sharpness", Number(e.target.value))}
                  />
                </div>

                <div className="fs-slider-row">
                  <div className="fs-slider-head">
                    <span>Swap Blend Opacity</span>
                    <strong>{deepCamConfig.opacity}%</strong>
                  </div>
                  <input
                    type="range"
                    min="40"
                    max="100"
                    step="5"
                    className="fs-range"
                    value={deepCamConfig.opacity}
                    onChange={(e) => handleDeepCamConfigChange("opacity", Number(e.target.value))}
                  />
                </div>

                {/* Checkboxes for Deep-Live-Cam processors */}
                <div className="fs-checkbox-row" style={{ marginTop: 8 }}>
                  <span>👄 Mouth Mask (Live Lip-Sync)</span>
                  <input
                    type="checkbox"
                    checked={Boolean(deepCamConfig.mouth_mask)}
                    onChange={(e) => handleDeepCamConfigChange("mouth_mask", e.target.checked)}
                    style={{ accentColor: "#10b981", width: 15, height: 15, cursor: "pointer" }}
                  />
                </div>

                <div className="fs-checkbox-row" style={{ marginTop: 6 }}>
                  <span>🎨 Skin Color & Lighting Match</span>
                  <input
                    type="checkbox"
                    checked={Boolean(deepCamConfig.color_correction)}
                    onChange={(e) => handleDeepCamConfigChange("color_correction", e.target.checked)}
                    style={{ accentColor: "#10b981", width: 15, height: 15, cursor: "pointer" }}
                  />
                </div>

                <div className="fs-checkbox-row" style={{ marginTop: 6 }}>
                  <span>👥 Many Faces (Swap All Faces)</span>
                  <input
                    type="checkbox"
                    checked={Boolean(deepCamConfig.many_faces)}
                    onChange={(e) => handleDeepCamConfigChange("many_faces", e.target.checked)}
                    style={{ accentColor: "#10b981", width: 15, height: 15, cursor: "pointer" }}
                  />
                </div>
              </div>
                </>
              )}

              {/* 🎙️ Voice Changer (W-Okada + Auto .pth) Card */}
              {sidebarPanelTab === "voice" && (
              <div className="fs-card">
                <div className="fs-card-title">
                  <span>🎙️ Voice Changer for Calls (W-Okada)</span>
                  <span style={{ color: isLiveVoiceOn ? "#10b981" : "#38bdf8", fontSize: "10px", fontWeight: 600 }}>
                    {isLiveVoiceOn ? "● LIVE ON CALLS" : "● GPU READY"}
                  </span>
                </div>

                {/* Step 1: Upload Audio -> Convert to .pth */}
                <div
                  style={{
                    padding: "10px",
                    borderRadius: 8,
                    background: "rgba(30, 41, 59, 0.55)",
                    border: "1px solid var(--fs-border, #334155)",
                    marginBottom: 12,
                  }}
                >
                  <div style={{ fontSize: "11px", fontWeight: 700, color: "#e2e8f0", marginBottom: 6 }}>
                    1. Upload Voice &amp; Title ➔ Train .pth Model
                  </div>
                  <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
                    <input
                      type="text"
                      placeholder="Enter Voice Title (e.g. Prophet Angel)"
                      value={trainVoiceName}
                      disabled={trainStatus?.status === "running"}
                      onChange={(e) => setTrainVoiceName(e.target.value)}
                      style={{
                        flex: 1,
                        padding: "7px 9px",
                        borderRadius: 6,
                        background: "var(--fs-bg-elevated, #1e293b)",
                        color: "var(--fs-text, #f8fafc)",
                        border: "1px solid var(--fs-border, #334155)",
                        fontSize: "12px",
                      }}
                    />
                  </div>
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <label
                      style={{
                        flex: 1,
                        padding: "6px 9px",
                        borderRadius: 6,
                        background: "#0f172a",
                        border: "1px dashed #475569",
                        color: trainAudioFile ? "#38bdf8" : "#94a3b8",
                        fontSize: "11px",
                        cursor: trainStatus?.status === "running" ? "not-allowed" : "pointer",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {trainAudioFile ? `🎵 ${trainAudioFile.name}` : "📁 Choose Audio (.wav / .mp3 / .m4a)"}
                      <input
                        type="file"
                        accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac"
                        ref={trainFileInputRef}
                        disabled={trainStatus?.status === "running"}
                        onChange={(e) => setTrainAudioFile(e.target.files?.[0] || null)}
                        style={{ display: "none" }}
                      />
                    </label>
                    <button
                      type="button"
                      disabled={trainStatus?.status === "running" || !trainAudioFile || !trainVoiceName.trim()}
                      onClick={handleUploadAndTrain}
                      style={{
                        padding: "7px 11px",
                        borderRadius: 6,
                        background: (trainStatus?.status === "running" || !trainAudioFile || !trainVoiceName.trim()) ? "#475569" : "#3b82f6",
                        color: "#fff",
                        border: "none",
                        fontSize: "11px",
                        fontWeight: 700,
                        cursor: (trainStatus?.status === "running" || !trainAudioFile || !trainVoiceName.trim()) ? "not-allowed" : "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {trainStatus?.status === "running" ? "⏳ Training..." : "⚡ Train & Load"}
                    </button>
                  </div>

                  {trainStatus && (
                    <div style={{ marginTop: 8 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: "10.5px", color: trainStatus.status === "error" ? "#f87171" : "#38bdf8", marginBottom: 3 }}>
                        <span>{trainStatus.step}</span>
                        <span>{trainStatus.progress || 0}%</span>
                      </div>
                      <div style={{ height: 5, background: "#0f172a", borderRadius: 3, overflow: "hidden" }}>
                        <div
                          style={{
                            width: `${trainStatus.progress || 0}%`,
                            height: "100%",
                            background: trainStatus.status === "error" ? "#ef4444" : "#10b981",
                            transition: "width 0.3s ease",
                          }}
                        />
                      </div>
                    </div>
                  )}
                </div>

                {/* Step 2: Select Voice & Test with Text */}
                <div
                  style={{
                    padding: "10px",
                    borderRadius: 8,
                    background: "rgba(30, 41, 59, 0.55)",
                    border: "1px solid var(--fs-border, #334155)",
                    marginBottom: 12,
                  }}
                >
                  <label style={{ fontSize: "11px", fontWeight: 700, color: "#e2e8f0", display: "block", marginBottom: 6 }}>
                    2. Select Voice &amp; Test with Text
                  </label>
                  <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
                    <select
                      value={selectedVoiceSlot}
                      disabled={isLiveVoiceOn}
                      onChange={(e) => setSelectedVoiceSlot(Number(e.target.value))}
                      style={{
                        flex: 1,
                        padding: "7px 10px",
                        borderRadius: 6,
                        background: "var(--fs-bg-elevated, #1e293b)",
                        color: "var(--fs-text, #f8fafc)",
                        border: "1px solid var(--fs-border, #334155)",
                        fontSize: "12.5px",
                        fontWeight: 600,
                      }}
                    >
                      {voiceModels.length === 0 && <option value={0}>Slot 0 (Default Voice)</option>}
                      {voiceModels.map((m) => (
                        <option key={m.slotIndex} value={m.slotIndex}>
                          {m.slotIndex >= 4 ? "👑 " : "🎙️ "}{m.name} (Slot {m.slotIndex})
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => fetchVoiceModels()}
                      disabled={isLiveVoiceOn}
                      style={{
                        padding: "6px 10px",
                        borderRadius: 6,
                        background: "#334155",
                        color: "#f8fafc",
                        border: "none",
                        fontSize: "11px",
                        cursor: isLiveVoiceOn ? "not-allowed" : "pointer",
                      }}
                      title="Refresh W-Okada models"
                    >
                      🔄
                    </button>
                  </div>

                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      type="text"
                      placeholder="Write a few words to test this voice..."
                      value={testVoiceText}
                      disabled={isTestingVoice || isLiveVoiceOn}
                      onChange={(e) => setTestVoiceText(e.target.value)}
                      style={{
                        flex: 1,
                        padding: "7px 9px",
                        borderRadius: 6,
                        background: "var(--fs-bg-elevated, #1e293b)",
                        color: "var(--fs-text, #f8fafc)",
                        border: "1px solid var(--fs-border, #334155)",
                        fontSize: "11.5px",
                      }}
                    />
                    <button
                      type="button"
                      disabled={isTestingVoice || isLiveVoiceOn || !testVoiceText.trim()}
                      onClick={handleTestVoiceText}
                      style={{
                        padding: "7px 11px",
                        borderRadius: 6,
                        background: (isTestingVoice || isLiveVoiceOn || !testVoiceText.trim()) ? "#475569" : "#8b5cf6",
                        color: "#fff",
                        border: "none",
                        fontSize: "11px",
                        fontWeight: 700,
                        cursor: (isTestingVoice || isLiveVoiceOn || !testVoiceText.trim()) ? "not-allowed" : "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {isTestingVoice ? "⏳ Testing..." : "🔊 Test Voice"}
                    </button>
                  </div>

                  {testVoiceAudioUrl && (
                    <audio
                      controls
                      src={testVoiceAudioUrl}
                      style={{ width: "100%", height: 30, marginTop: 8, borderRadius: 6 }}
                    />
                  )}
                </div>

                {/* Step 3: Noise Gate & Live Call Toggle */}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "11px", color: "#94a3b8", marginBottom: 8 }}>
                  <span>🔇 Noise Gate (Silences Background): <strong style={{ color: "#e2e8f0" }}>{Math.round(noiseGateThreshold * 1000)}</strong></span>
                  <input
                    type="range"
                    min="0.005"
                    max="0.05"
                    step="0.002"
                    value={noiseGateThreshold}
                    onChange={(e) => setNoiseGateThreshold(parseFloat(e.target.value))}
                    style={{ width: 110, accentColor: "#10b981", cursor: "pointer" }}
                  />
                </div>

                {/* Big Call Toggle Button */}
                {!isLiveVoiceOn ? (
                  <button
                    type="button"
                    onClick={startLiveVoiceChanger}
                    style={{
                      width: "100%",
                      padding: "13px 16px",
                      borderRadius: 8,
                      background: "linear-gradient(135deg, #10b981 0%, #059669 100%)",
                      color: "#fff",
                      border: "none",
                      fontSize: "13px",
                      fontWeight: 700,
                      cursor: "pointer",
                      boxShadow: "0 4px 12px rgba(16, 185, 129, 0.35)",
                      marginBottom: 10,
                    }}
                  >
                    🎙️ TURN ON VOICE CHANGER FOR CALLS
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={stopLiveVoiceChanger}
                    style={{
                      width: "100%",
                      padding: "13px 16px",
                      borderRadius: 8,
                      background: "linear-gradient(135deg, #ef4444 0%, #dc2626 100%)",
                      color: "#fff",
                      border: "none",
                      fontSize: "13px",
                      fontWeight: 700,
                      cursor: "pointer",
                      boxShadow: "0 4px 14px rgba(239, 68, 68, 0.5)",
                      marginBottom: 10,
                    }}
                  >
                    🛑 STOP VOICE CHANGER (ACTIVE)
                  </button>
                )}

                {isLiveVoiceOn && (
                  <div style={{ background: "#0f172a", padding: "8px 10px", borderRadius: 6, marginBottom: 8 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: "10px", color: "#94a3b8", marginBottom: 3 }}>
                      <span>🎤 Mic Input</span>
                      <span>{liveVoiceLatency ? `⚡ ${liveVoiceLatency}ms` : "Streaming..."}</span>
                    </div>
                    <div style={{ height: 4, background: "#334155", borderRadius: 2, overflow: "hidden", marginBottom: 6 }}>
                      <div style={{ width: `${Math.min(100, Math.round(micLevel * 100))}%`, height: "100%", background: "#10b981", transition: "width 0.08s" }} />
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: "10px", color: "#94a3b8", marginBottom: 3 }}>
                      <span>🗣️ W-Okada Output (BlackHole 2ch)</span>
                      <span>{Math.round(outLevel * 100)}%</span>
                    </div>
                    <div style={{ height: 4, background: "#334155", borderRadius: 2, overflow: "hidden" }}>
                      <div style={{ width: `${Math.min(100, Math.round(outLevel * 100))}%`, height: "100%", background: "#3b82f6", transition: "width 0.08s" }} />
                    </div>
                  </div>
                )}

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "11px", color: "#94a3b8" }}>
                  <span>🎧 Hear changed voice in my headphones (Monitor)</span>
                  <input
                    type="checkbox"
                    checked={liveVoiceMonitorLocal}
                    onChange={(e) => setLiveVoiceMonitorLocal(e.target.checked)}
                    style={{ accentColor: "#10b981", width: 14, height: 14, cursor: "pointer" }}
                  />
                </div>

                {voiceStatusMsg && (
                  <div style={{ fontSize: "11px", color: "#38bdf8", marginTop: 6 }}>{voiceStatusMsg}</div>
                )}
              </div>
              )}

            </>
          ) : (
            <>
              {/* Decart BYOK API Key Card */}
              <div className="fs-card">
                <div className="fs-card-title">
                  <span>🔑 Your Decart API Key</span>
                  <span style={{ color: customApiKey.trim() ? "#10b981" : "#f59e0b", fontSize: "10.5px" }}>
                    {customApiKey.trim() ? "● KEY SET" : "● REQUIRED"}
                  </span>
                </div>

                <div className="fs-byok-box">
                  <label>Bring Your Own Key (Decart SDK)</label>
                  <input
                    type="password"
                    placeholder="Enter your Decart API key (dct_...)"
                    value={customApiKey}
                    onChange={(e) => handleCustomKeyChange(e.target.value)}
                  />
                  <span className="fs-byok-note">
                    ✓ Decart runs directly on your own API key.
                  </span>
                </div>
              </div>

              {/* Decart AI Model Config Card */}
              <div className="fs-card">
                <div className="fs-card-title">
                  <span>Decart Model & Config</span>
                  <span style={{ color: "#00e5ff", fontSize: "10.5px" }}>{selectedModel.category}</span>
                </div>

                <select
                  className="fs-select"
                  value={selectedModel.id}
                  onChange={handleSelectModel}
                  disabled={status === "connected" || status === "connecting"}
                >
                  {DECART_MODELS.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>

                <div className="fs-config-grid">
                  <div className="fs-config-field">
                    <label>Speed Mode</label>
                    <select
                      value={selectedModel.supportsFast ? modelConfig.speed : "standard"}
                      onChange={(e) => handleConfigChange("speed", e.target.value)}
                      disabled={!selectedModel.supportsFast || status === "connected" || status === "connecting"}
                    >
                      <option value="standard">Standard</option>
                      {selectedModel.supportsFast && (
                        <option value="fast">Fast Low-Latency</option>
                      )}
                    </select>
                  </div>

                  <div className="fs-config-field">
                    <label>Resolution</label>
                    <select
                      value={modelConfig.resolution}
                      onChange={(e) => handleConfigChange("resolution", e.target.value)}
                      disabled={status === "connected" || status === "connecting"}
                    >
                      {selectedModel.resolutions.map((res) => (
                        <option key={res} value={res}>{res}</option>
                      ))}
                    </select>
                  </div>

                  <div className="fs-config-field">
                    <label>Mirror Video</label>
                    <select
                      value={modelConfig.mirror}
                      onChange={(e) => handleConfigChange("mirror", e.target.value)}
                      disabled={status === "connected" || status === "connecting"}
                    >
                      <option value="auto">Auto</option>
                      <option value="true">Mirrored</option>
                      <option value="false">Normal</option>
                    </select>
                  </div>

                  <div className="fs-config-field">
                    <label>Video Codec</label>
                    <select
                      value={modelConfig.codec}
                      onChange={(e) => handleConfigChange("codec", e.target.value)}
                      disabled={status === "connected" || status === "connecting"}
                    >
                      <option value="auto">Auto</option>
                      <option value="h264">H.264</option>
                      <option value="vp8">VP8</option>
                      <option value="vp9">VP9</option>
                    </select>
                  </div>
                </div>

                <div className="fs-checkbox-row">
                  <span>Enhance Prompt Automatically</span>
                  <input
                    type="checkbox"
                    checked={Boolean(modelConfig.enhance)}
                    onChange={(e) => handleConfigChange("enhance", e.target.checked)}
                    style={{ accentColor: "#00e5ff", width: 16, height: 16, cursor: "pointer" }}
                  />
                </div>
              </div>
            </>
          )}
        </aside>

        {/* Right Stage: Reference Face + Controls + Full-Space Camera Views */}
        <section className="fs-stage">
          {/* Top Stage Controls */}
          <div className="fs-stage-controls">
            {/* Reference Face Upload + Webcam Snapshot */}
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <div
                className="fs-ref-compact"
                onClick={() => fileInputRef.current?.click()}
                title="Click to upload reference image"
              >
                {referenceUrl ? (
                  <>
                    <img src={referenceUrl} alt="Reference" />
                    <div style={{ fontSize: 11.5, lineHeight: 1.3 }}>
                      <strong style={{ color: "#00e5ff", display: "block" }}>Reference Set</strong>
                      <span style={{ color: "#94a3b8" }}>
                        {engineMode === "deep_live_cam" && deepCamTargetSynced ? "GPU Synced ✓" : "Click to change"}
                      </span>
                    </div>
                  </>
                ) : (
                  <>
                    <span style={{ fontSize: 22 }}>📷</span>
                    <div style={{ fontSize: 12, lineHeight: 1.3 }}>
                      <strong style={{ color: "#f8fafc", display: "block" }}>Reference Face</strong>
                      <span style={{ color: "#94a3b8", fontSize: 11 }}>Upload photo</span>
                    </div>
                  </>
                )}
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  onChange={onFileChange}
                  hidden
                />
              </div>

              <button
                type="button"
                className="fs-snap-btn"
                onClick={handleSnapFromWebcam}
                title="Snap current frame from your live webcam as the Reference Face"
              >
                📸 Snap Cam
              </button>
            </div>

            {/* Prompt Input + Session Telemetry */}
            <div className="fs-stage-mid">
              <div className="fs-inline-metrics">
                <span>
                  Duration:{" "}
                  <strong style={{ color: "#fff" }}>
                    {status === "connected" ? formatDuration(sessionSeconds) : "0m 00s"}
                  </strong>
                </span>
                
                {uploadedVideo && (
                  <span style={{ color: "#10b981" }}>
                    Video: <strong>{uploadedVideo.name}</strong> ({uploadedVideo.sizeMb}MB)
                  </span>
                )}
                {error && <span style={{ color: "#fca5a5", fontWeight: 600 }}>{error}</span>}
              </div>
            </div>

            {/* Primary Action Buttons: Start/Stop + Add Scene (Photo / Video) */}
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {status !== "connected" ? (
                <button
                  type="button"
                  className="fs-action-btn start"
                  onClick={handleStartAIShift}
                  disabled={status === "connecting"}
                >
                  {status === "connecting"
                    ? "Connecting…"
                    : engineMode === "deep_live_cam"
                    ? "✨ Start"
                    : "✨ Start"}
                </button>
              ) : (
                <button type="button" className="fs-action-btn stop" onClick={() => stopAIShift()}>
                  ⏹ Stop
                </button>
              )}

              {/* Add Scene Dropdown: Photo or Video */}
              <div className="fs-scene-dropdown-wrapper">
                <button
                  type="button"
                  className="fs-add-scene-btn"
                  onClick={() => setAddSceneDropdownOpen((o) => !o)}
                  title="Add an Image or Video Scene to the camera input overlay & virtual camera"
                >
                  <span>🎬 Add Scene</span>
                  <span style={{ fontSize: 11, marginLeft: 2 }}>▾</span>
                </button>

                {addSceneDropdownOpen && (
                  <div className="fs-scene-dropdown-menu" style={{zIndex:10000}}>
                    <button
                      type="button"
                      className="fs-scene-dropdown-item"
                      onClick={() => {
                        setAddSceneDropdownOpen(false);
                        photoInputRef.current?.click();
                      }}
                    >
                      <span className="fs-dropdown-icon">📸</span>
                      <div className="fs-dropdown-text">
                        <strong>Photo Scene</strong>
                      </div>
                    </button>

                    <button
                      type="button"
                      className="fs-scene-dropdown-item"
                      onClick={() => {
                        setAddSceneDropdownOpen(false);
                        videoInputRef.current?.click();
                      }}
                    >
                      <span className="fs-dropdown-icon">🎥</span>
                      <div className="fs-dropdown-text">
                        <strong>Video Scene</strong>
                      </div>
                    </button>
                  </div>
                )}
              </div>

              <input
                ref={photoInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/jpg"
                onChange={handlePhotoUpload}
                hidden
              />
              <input
                ref={videoInputRef}
                type="file"
                accept="video/mp4,video/webm,video/quicktime,video/x-m4v"
                onChange={handleVideoUpload}
                hidden
              />
            </div>
          </div>

          {/* Scenes & Overlays Dock Bar: Click any scene into the virtual camera output */}
          <div className="fs-scenes-deck">
            <span className="fs-deck-title">
              <span>🎬</span>
              <span>Scenes & Overlays:</span>
            </span>

            <div className="fs-scenes-strip">
              {scenes.map((scene) => {
                const isActive = activeSceneId === scene.id;
                return (
                  <div
                    key={scene.id}
                    className={`fs-scene-card ${isActive ? "active" : ""}`}
                    onClick={() => activateScene(scene.id)}
                    title={`Click to broadcast ${scene.name} into Virtual Camera Output`}
                  >
                    <span className="fs-scene-icon">
                      {scene.type === "camera" ? "📹" : scene.type === "photo" ? "📸" : "🎬"}
                    </span>
                    <div className="fs-scene-info">
                      {/* <span className="fs-scene-name">{scene.name}</span> */}
                      <span className="fs-scene-sub">
                        {isActive ? "● LIVE" : scene.type === "camera" ? "WEBCAM" : `${scene.type.toUpperCase()} ${scene.name.toUpperCase()}`}
                      </span>
                    </div>
                    {scene.id !== "camera" && (
                      <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
                        <button
                          type="button"
                          className="fs-scene-delete-btn"
                          style={{ fontSize: 10, padding: "2px 4px" }}
                          onClick={(e) => {
                            e.stopPropagation();
                            activateScene(scene.id);
                            setSceneConfigOpen(true);
                          }}
                          title="Configure OBS Crop, Fit & Framing"
                        >
                          ⚙️
                        </button>
                        <button
                          type="button"
                          className="fs-scene-delete-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeScene(scene.id);
                          }}
                          title={`Remove ${scene.name}`}
                        >
                          ✕
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Redesigned Full-Height Camera Stage: Output Background + Click-to-Switch PiP Overlay (or 50/50 Split) */}
          <div className={`fs-video-stage mode-${stageLayout}`}>
            {/* Floating Stage HUD */}
            <div className="fs-stage-hud">
              <div className="fs-hud-group">
                {status === "connected" && (
                  <span
                    className="fs-badge-live"
                    style={
                      engineMode === "deep_live_cam"
                        ? { background: "linear-gradient(135deg, #10b981, #06b6d4)" }
                        : undefined
                    }
                  >
                    {engineMode === "deep_live_cam"
                      ? `● DEEP-LIVE-CAM (${deepCamMetrics.fps || 24} FPS)`
                      : "● LIVE AI SHIFT"}
                  </span>
                )}
                {status === "video_stream" && (
                  <span className="fs-badge-live" style={{ background: "linear-gradient(135deg, #10b981, #0ea5e9)" }}>
                    ● VIDEO STREAMING
                  </span>
                )}
                {status === "passthrough" && (
                  <span className="fs-badge-passthrough">● PASSTHROUGH READY</span>
                )}
              </div>

              <div className="fs-hud-group">
                {/* Mirror Mode: Natural selfie reflection where turning head right turns right */}
                <button
                  type="button"
                  className={`fs-mirror-btn ${mirrorMode ? "active" : ""}`}
                  onClick={toggleMirrorMode}
                  title={mirrorMode ? "Mirror Mode ON (Natural Selfie View: turning right turns right)" : "Mirror Mode OFF (Unmirrored)"}
                >
                  <span>🪞 Mirror: {mirrorMode ? "ON" : "OFF"}</span>
                </button>

                {/* OBS-Style Scene Configuration & 4-Side Cropping */}
                <button
                  type="button"
                  className={`fs-hud-btn ${sceneConfigOpen ? "active" : ""}`}
                  onClick={() => setSceneConfigOpen((o) => !o)}
                  title="OBS Transform, Fit Mode (Contain/Cover/WhatsApp) & 4-Side Cropping"
                  style={{ borderColor: "#00e5ff", color: "#00e5ff", fontWeight: 700 }}
                >
                  ⚙️ Crop & Fit
                </button>

                {/* Call Safe Zone Guides Overlay (WhatsApp Mobile 9:16 & WhatsApp Desktop 1:1) */}
                <button
                  type="button"
                  className={`fs-hud-btn ${showCallSafeZones ? "active" : ""}`}
                  onClick={() => setShowCallSafeZones((v) => !v)}
                  title="Show/Hide WhatsApp Mobile (9:16) & WhatsApp Desktop (1:1) Safe Zones"
                  style={showCallSafeZones ? { borderColor: "#10b981", color: "#10b981" } : undefined}
                >
                  📱 Guides: {showCallSafeZones ? "ON" : "OFF"}
                </button>

                {/* Camera Output Zoom Controls: 0.2x to 3.0x, default Normal 100% */}
                <div className="fs-zoom-controls">
                  <button
                    type="button"
                    className="fs-zoom-btn"
                    onClick={() => {
                      setOutputZoom((z) => {
                        const next = Math.max(0.2, Number((z - 0.1).toFixed(2)));
                        outputZoomRef.current = next;
                        updateActiveSceneTransform({ zoom: next });
                        return next;
                      });
                    }}
                    title="Zoom Out Camera Output"
                  >
                    −
                  </button>
                  <input
                    type="range"
                    min="0.2"
                    max="3.0"
                    step="0.05"
                    className="fs-zoom-slider"
                    value={outputZoom}
                    onChange={(e) => {
                      const z = parseFloat(e.target.value);
                      setOutputZoom(z);
                      outputZoomRef.current = z;
                      updateActiveSceneTransform({ zoom: z });
                    }}
                    title={`Camera Output Zoom: ${Math.round(outputZoom * 100)}%`}
                  />
                  <button
                    type="button"
                    className="fs-zoom-btn"
                    onClick={() => {
                      setOutputZoom((z) => {
                        const next = Math.min(3.0, Number((z + 0.1).toFixed(2)));
                        outputZoomRef.current = next;
                        updateActiveSceneTransform({ zoom: next });
                        return next;
                      });
                    }}
                    title="Zoom In Camera Output"
                  >
                    +
                  </button>
                  <span className="fs-zoom-badge">{Math.round(outputZoom * 100)}%</span>
                  {(outputZoom !== 1.0 || scenePan.x !== 0 || scenePan.y !== 0) && (
                    <button
                      type="button"
                      className="fs-zoom-reset"
                      onClick={() => {
                        setOutputZoom(1.0);
                        outputZoomRef.current = 1.0;
                        setScenePan({ x: 0, y: 0 });
                        scenePanRef.current = { x: 0, y: 0 };
                        updateActiveSceneTransform({ zoom: 1.0, pan: { x: 0, y: 0 } });
                      }}
                      title="Reset Zoom & Pan to Center (100%)"
                    >
                      ↺ Recenter
                    </button>
                  )}
                </div>

                {/* Hide / Show Corner Overlay */}
                <button
                  type="button"
                  className="fs-hud-btn"
                  onClick={() => setOverlayHidden((h) => !h)}
                  title={overlayHidden ? "Show Camera Input Overlay Preview" : "Hide Camera Input Overlay Preview"}
                >
                  {overlayHidden ? "👁️" : "👁️‍🗨️"}
                </button>

                {engineMode === "deep_live_cam" && (
                  <button
                    type="button"
                    className="fs-hud-btn"
                    onClick={() => {
                      const nextRot = ((Number(deepCamConfig.rotate) || 0) + 90) % 360;
                      handleDeepCamConfigChange("rotate", nextRot);
                    }}
                    title="Rotate video output straight (0° / 90° / 180° / 270°)"
                  >
                    ↻ ({deepCamConfig.rotate || 0}°)
                  </button>
                )}

                {stageLayout === "pip" && (
                  <button
                    type="button"
                    className="fs-hud-btn"
                    onClick={() => setPipSwapped((p) => !p)}
                    title="Swap Background and Corner Overlay cameras"
                  >
                    ⇄
                  </button>
                )}

                <button
                  type="button"
                  className={`fs-hud-btn ${stageLayout === "pip" ? "active" : ""}`}
                  onClick={() => setStageLayout((l) => (l === "pip" ? "split" : "pip"))}
                  title="Toggle between Split View and Picture in Picture"
                >
                  {stageLayout === "pip" ? "◫" : "❐"}
                </button>

                <button
                  type="button"
                  className="fs-hud-btn"
                  onClick={() => setVideoFit((f) => (f === "cover" ? "contain" : "cover"))}
                  title="Toggle between Fill Space (Cover) and Fit Whole Frame (Contain)"
                >
                  {videoFit === "cover" ? "⤢" : "⤡"}
                </button>

                <button
                  type="button"
                  className="fs-hud-btn"
                  onClick={() => setFullscreen(true)}
                  title="Fullscreen Output"
                >
                  ⛶
                </button>
              </div>
            </div>

            {/* Subscription Lock Overlay when user has subscribed === false */}
            {!isProActive && (
              <div className="fs-sub-lock-overlay">
                <div className="fs-sub-lock-card">
                  <div style={{ fontSize: 36, marginBottom: 8 }}>🔒</div>
                  <h3 style={{ margin: "0 0 8px", fontSize: 19, fontWeight: 800, color: "#fff" }}>
                    Subscription Required for Video
                  </h3>
                  <p style={{ margin: "0 0 14px", fontSize: 13, lineHeight: 1.5, color: "#cbd5e1" }}>
                    Account <strong>{user?.email}</strong> currently has{" "}
                    <code
                      style={{
                        background: "rgba(245, 158, 11, 0.16)",
                        color: "#fbbf24",
                        padding: "2px 6px",
                        borderRadius: 5,
                        fontWeight: 700,
                      }}
                    >
                      subscribed = false
                    </code>
                    . Camera preview, video streaming, and AI face swap are disabled until your{" "}
                    <strong>R {MONTHLY_SUBSCRIPTION_ZAR.toLocaleString()} / month</strong> subscription is active.
                  </p>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <button
                      type="button"
                      className="fs-action-btn start"
                      style={{ width: "100%", justifyContent: "center", padding: "11px 18px", fontSize: 13.5 }}
                      onClick={() => setTopUpOpen(true)}
                    >
                      ⚡ Activate Pro Subscription (R {MONTHLY_SUBSCRIPTION_ZAR.toLocaleString()}/mo)
                    </button>
                    <button
                      type="button"
                      className="fs-snap-btn"
                      style={{ width: "100%", justifyContent: "center", padding: "8px 14px", fontSize: 12 }}
                      onClick={async () => {
                        const fresh = await ensureUserProfile(user);
                        if (fresh) {
                          walletRef.current = fresh;
                          setWallet(fresh);
                        }
                      }}
                    >
                      🔄 Refresh Subscription Status from Firebase
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Virtual Camera Output Feed (Full-Stage Background by default in PiP mode) */}
            <div
              className={`fs-feed-box ${outputRoleClass} ${videoFit === "contain" ? "fit-contain" : ""} ${
                activeFeed === "photo" || outputZoom !== 1.0 ? "is-draggable" : ""
              } ${isDragging ? "is-dragging" : ""}`}
              onMouseDown={(e) => {
                if (e.button !== 0) return;
                handleDragStart(e.clientX, e.clientY);
              }}
              onWheel={(e) => {
                const delta = e.deltaY < 0 ? 0.05 : -0.05;
                setOutputZoom((z) => {
                  const next = Math.max(0.5, Math.min(2.5, Number((z + delta).toFixed(2))));
                  outputZoomRef.current = next;
                  return next;
                });
              }}
              onTouchStart={(e) => {
                if (e.touches.length === 1) {
                  handleDragStart(e.touches[0].clientX, e.touches[0].clientY);
                }
              }}
              onTouchMove={(e) => {
                if (isDragging && e.touches.length === 1) {
                  handleDragMove(e.touches[0].clientX, e.touches[0].clientY);
                }
              }}
              onTouchEnd={handleDragEnd}
              onClick={() => {
                if (dragStartRef.current.moved) return;
                if (stageLayout === "pip" && pipSwapped) {
                  setPipSwapped(false);
                }
              }}
              title={
                activeFeed === "photo" || outputZoom !== 1.0
                  ? "Click & Drag to reposition photo · Scroll wheel to zoom"
                  : stageLayout === "pip" && pipSwapped
                  ? "Click to make Virtual Camera Output the full background"
                  : undefined
              }
            >
              <div className="fs-vcam-frame">
                <video
                  ref={outputRef}
                  autoPlay
                  playsInline
                  muted={status !== "connected"}
                  loop={activeFeed === "video"}
                  style={
                    vcamEnabled && isProActive && frameStats?.framesSent > 0
                      ? { position: "absolute", inset: 0, opacity: 0, pointerEvents: "none" }
                      : undefined
                  }
                />
                {vcamEnabled && isProActive && (
                  <canvas
                    ref={vcamPreviewCanvasRef}
                    width={1280}
                    height={720}
                    className="fs-vcam-canvas"
                    style={{ display: frameStats?.framesSent > 0 ? "block" : "none" }}
                  />
                )}

                {/* Call Safe Zone Guides Overlay (WhatsApp Mobile 9:16 & WhatsApp Desktop 1:1) */}
                {showCallSafeZones && (
                  <div className="fs-safe-zones-overlay">
                    <div className="fs-safe-zone-box mobile-9-16">
                      <span className="fs-safe-zone-tag">📱 WhatsApp Mobile (9:16)</span>
                    </div>
                    <div className="fs-safe-zone-box desktop-1-1">
                      <span className="fs-safe-zone-tag">💬 WhatsApp Desktop (1:1)</span>
                    </div>
                    <div className="fs-safe-zone-box call-4-3">
                      <span className="fs-safe-zone-tag">💻 4:3 Call Safe</span>
                    </div>
                  </div>
                )}
              </div>

              {activeFeed === "photo" && (
                <div className="fs-drag-hint-pill">
                  ✋ Drag photo to position · Scroll to zoom
                </div>
              )}

              <div className="fs-feed-label-bar">
                <div className="fs-feed-tag">
                  <span className="dot" />
                  <span>
                    Virtual Camera Output
                    {activeSceneId !== "camera"
                      ? ` · ${scenes.find((s) => s.id === activeSceneId)?.name || "Scene"}`
                      : engineMode === "deep_live_cam" && status === "connected"
                      ? " · Deep-Live-Cam GPU"
                      : ""}
                  </span>
                </div>
                {stageLayout === "pip" && pipSwapped && (
                  <span className="fs-pip-swap-hint">⇄ Click to Expand</span>
                )}
              </div>
            </div>

            {/* Physical Input Camera / Scene Overlay Feed (Corner PiP Overlay by default in PiP mode) */}
            <div
              className={`fs-feed-box ${inputRoleClass} ${videoFit === "contain" ? "fit-contain" : ""}`}
              style={{
                display: overlayHidden ? "none" : undefined,
              }}
              onMouseDown={(e) => {
                if (e.button === 0 && (activeFeed === "photo" || outputZoom !== 1.0)) {
                  handleDragStart(e.clientX, e.clientY);
                }
              }}
              onClick={() => {
                if (dragStartRef.current.moved) return;
                if (stageLayout === "pip" && !pipSwapped) {
                  setPipSwapped(true);
                }
              }}
              title={
                stageLayout === "pip" && !pipSwapped
                  ? "Click to switch Input Camera to full background"
                  : undefined
              }
            >
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                style={{
                  transform: mirrorMode ? "scaleX(-1)" : "none",
                }}
              />
              <div className="fs-feed-label-bar">
                <div className="fs-feed-tag">
                  <span className="dot input-dot" />
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <button
                    type="button"
                    className="fs-overlay-mini-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      setOverlayHidden(true);
                    }}
                    title="Hide this overlay preview"
                  >
                    ✕ Hide
                  </button>
                  {stageLayout === "pip" && !pipSwapped && (
                    <span className="fs-pip-swap-hint">⇄ Expand</span>
                  )}
                </div>
              </div>
            </div>

            {/* Restore Overlay Pill (shown when overlay is hidden) */}
            {overlayHidden && (
              <button
                type="button"
                className="fs-restore-overlay-pill"
                onClick={() => setOverlayHidden(false)}
                title="Restore camera input overlay preview"
              >
                👁️ Show Overlay Camera
              </button>
            )}
          </div>
        </section>
      </main>

      {/* Fullscreen Modal */}
      {fullscreen && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "#000",
            zIndex: 120,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
          onClick={() => setFullscreen(false)}
        >
          <video
            ref={(el) => {
              if (!el || !outputRef.current) return;
              if (outputRef.current.srcObject) {
                el.srcObject = outputRef.current.srcObject;
              } else if (outputRef.current.src) {
                el.src = outputRef.current.src;
                el.loop = outputRef.current.loop;
                el.play().catch(() => {});
              }
            }}
            autoPlay
            playsInline
            muted
            style={{ width: "100%", height: "100%", objectFit: "contain" }}
          />
        </div>
      )}

      {/* OBS-Style Scene Configuration & 4-Side Cropping Modal */}
      {sceneConfigOpen && (
        <div className="fs-obs-modal-backdrop" onClick={() => setSceneConfigOpen(false)}>
          <div className="fs-obs-modal" onClick={(e) => e.stopPropagation()}>
            <div className="fs-obs-header">
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span style={{ fontSize: 20 }}>📐</span>
                <div>
                  <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: "#fff" }}>
                    Configure Scene · {activeSceneRef.current?.name || "Photo Scene"}
                  </h3>
                  <span style={{ fontSize: 11, color: "#94a3b8" }}>
                    OBS-Style Framing, Fit & 4-Side Cropping for WhatsApp & Video Calls
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="fs-overlay-mini-btn"
                onClick={() => setSceneConfigOpen(false)}
                title="Close Scene Configuration"
              >
                ✕ Close
              </button>
            </div>

            <div className="fs-obs-body">
              {/* Fit Presets (OBS Scale Modes) */}
              <div className="fs-obs-section">
                <label className="fs-obs-label">Bounding Box / Scale Fit Mode</label>
                <div className="fs-obs-pill-grid">
                  <button
                    type="button"
                    className={`fs-obs-pill ${(!activeSceneRef.current?.fit || activeSceneRef.current?.fit === "contain") ? "active" : ""}`}
                    onClick={() => {
                      updateActiveSceneTransform({ fit: "contain", zoom: 1.0, pan: { x: 0, y: 0 } });
                      setOutputZoom(1.0);
                      outputZoomRef.current = 1.0;
                      setScenePan({ x: 0, y: 0 });
                      scenePanRef.current = { x: 0, y: 0 };
                    }}
                    title="Scales to show 100% of the photo without cutting off any part (Recommended)"
                  >
                    📸 Fit to Screen (100% Visible)
                  </button>
                  <button
                    type="button"
                    className={`fs-obs-pill ${activeSceneRef.current?.fit === "cover" ? "active" : ""}`}
                    onClick={() => {
                      updateActiveSceneTransform({ fit: "cover", zoom: 1.0 });
                      setOutputZoom(1.0);
                      outputZoomRef.current = 1.0;
                    }}
                    title="Fills the entire 16:9 frame edge-to-edge"
                  >
                    🖼️ Fill Screen (Cover)
                  </button>
                  <button
                    type="button"
                    className={`fs-obs-pill ${activeSceneRef.current?.fit === "whatsapp_mobile" ? "active" : ""}`}
                    onClick={() => {
                      updateActiveSceneTransform({ fit: "whatsapp_mobile", zoom: 1.0, pan: { x: 0, y: 0 } });
                      setOutputZoom(1.0);
                      outputZoomRef.current = 1.0;
                      setScenePan({ x: 0, y: 0 });
                      scenePanRef.current = { x: 0, y: 0 };
                      setShowCallSafeZones(true);
                    }}
                    title="Optimizes framing so you fit perfectly on WhatsApp mobile phone call screens"
                  >
                    📱 WhatsApp Mobile (9:16)
                  </button>
                  <button
                    type="button"
                    className={`fs-obs-pill ${activeSceneRef.current?.fit === "whatsapp_desktop" ? "active" : ""}`}
                    onClick={() => {
                      updateActiveSceneTransform({ fit: "whatsapp_desktop", zoom: 1.0, pan: { x: 0, y: 0 } });
                      setOutputZoom(1.0);
                      outputZoomRef.current = 1.0;
                      setScenePan({ x: 0, y: 0 });
                      scenePanRef.current = { x: 0, y: 0 };
                      setShowCallSafeZones(true);
                    }}
                    title="Optimizes framing so you fit perfectly in square WhatsApp desktop call windows"
                  >
                    💬 WhatsApp Desktop (1:1)
                  </button>
                </div>
              </div>

              {/* OBS 4-Way Crop Controls */}
              <div className="fs-obs-section">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                  <label className="fs-obs-label" style={{ margin: 0 }}>✂️ OBS 4-Side Crop Margins</label>
                  <button
                    type="button"
                    className="fs-snap-btn"
                    style={{ fontSize: 10.5, padding: "3px 8px" }}
                    onClick={() => {
                      updateActiveSceneTransform({
                        crop: { top: 0, bottom: 0, left: 0, right: 0 }
                      });
                    }}
                  >
                    ↺ Reset Crops
                  </button>
                </div>

                <div className="fs-obs-crop-grid">
                  <div className="fs-obs-slider-item">
                    <span>Top Crop: {activeSceneRef.current?.crop?.top || 0}%</span>
                    <input
                      type="range"
                      min="0"
                      max="48"
                      step="1"
                      className="fs-range"
                      value={activeSceneRef.current?.crop?.top || 0}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        const prevCrop = activeSceneRef.current?.crop || { top: 0, bottom: 0, left: 0, right: 0 };
                        updateActiveSceneTransform({ crop: { ...prevCrop, top: val } });
                      }}
                    />
                  </div>
                  <div className="fs-obs-slider-item">
                    <span>Bottom Crop: {activeSceneRef.current?.crop?.bottom || 0}%</span>
                    <input
                      type="range"
                      min="0"
                      max="48"
                      step="1"
                      className="fs-range"
                      value={activeSceneRef.current?.crop?.bottom || 0}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        const prevCrop = activeSceneRef.current?.crop || { top: 0, bottom: 0, left: 0, right: 0 };
                        updateActiveSceneTransform({ crop: { ...prevCrop, bottom: val } });
                      }}
                    />
                  </div>
                  <div className="fs-obs-slider-item">
                    <span>Left Crop: {activeSceneRef.current?.crop?.left || 0}%</span>
                    <input
                      type="range"
                      min="0"
                      max="48"
                      step="1"
                      className="fs-range"
                      value={activeSceneRef.current?.crop?.left || 0}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        const prevCrop = activeSceneRef.current?.crop || { top: 0, bottom: 0, left: 0, right: 0 };
                        updateActiveSceneTransform({ crop: { ...prevCrop, left: val } });
                      }}
                    />
                  </div>
                  <div className="fs-obs-slider-item">
                    <span>Right Crop: {activeSceneRef.current?.crop?.right || 0}%</span>
                    <input
                      type="range"
                      min="0"
                      max="48"
                      step="1"
                      className="fs-range"
                      value={activeSceneRef.current?.crop?.right || 0}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        const prevCrop = activeSceneRef.current?.crop || { top: 0, bottom: 0, left: 0, right: 0 };
                        updateActiveSceneTransform({ crop: { ...prevCrop, right: val } });
                      }}
                    />
                  </div>
                </div>
              </div>

              {/* Position & Zoom Transform */}
              <div className="fs-obs-section">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                  <label className="fs-obs-label" style={{ margin: 0 }}>🔍 Transform & Alignment</label>
                  <button
                    type="button"
                    className="fs-snap-btn"
                    style={{ fontSize: 10.5, padding: "3px 8px" }}
                    onClick={() => {
                      setOutputZoom(1.0);
                      outputZoomRef.current = 1.0;
                      setScenePan({ x: 0, y: 0 });
                      scenePanRef.current = { x: 0, y: 0 };
                      updateActiveSceneTransform({ zoom: 1.0, pan: { x: 0, y: 0 } });
                    }}
                  >
                    ↺ Center Position
                  </button>
                </div>

                <div className="fs-obs-crop-grid">
                  <div className="fs-obs-slider-item">
                    <span>Zoom / Scale: {Math.round(outputZoom * 100)}%</span>
                    <input
                      type="range"
                      min="0.2"
                      max="3.0"
                      step="0.05"
                      className="fs-range"
                      value={outputZoom}
                      onChange={(e) => {
                        const z = parseFloat(e.target.value);
                        setOutputZoom(z);
                        outputZoomRef.current = z;
                        updateActiveSceneTransform({ zoom: z });
                      }}
                    />
                  </div>
                  <div className="fs-obs-slider-item">
                    <span>Horizontal Pan: {scenePan.x}px</span>
                    <input
                      type="range"
                      min="-640"
                      max="640"
                      step="5"
                      className="fs-range"
                      value={scenePan.x}
                      onChange={(e) => {
                        const nx = parseInt(e.target.value);
                        const nextPan = { ...scenePan, x: nx };
                        setScenePan(nextPan);
                        scenePanRef.current = nextPan;
                        updateActiveSceneTransform({ pan: nextPan });
                      }}
                    />
                  </div>
                  <div className="fs-obs-slider-item" style={{ gridColumn: "span 2" }}>
                    <span>Vertical Pan: {scenePan.y}px</span>
                    <input
                      type="range"
                      min="-360"
                      max="360"
                      step="5"
                      className="fs-range"
                      value={scenePan.y}
                      onChange={(e) => {
                        const ny = parseInt(e.target.value);
                        const nextPan = { ...scenePan, y: ny };
                        setScenePan(nextPan);
                        scenePanRef.current = nextPan;
                        updateActiveSceneTransform({ pan: nextPan });
                      }}
                    />
                  </div>
                </div>
              </div>

              {/* Call Safe Zone Guides Toggle */}
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingTop: 10, borderTop: "1px solid rgba(255,255,255,0.08)" }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 700, color: "#f8fafc" }}>
                    📱 Call Safe Framing Guides
                  </div>
                  <div style={{ fontSize: 11, color: "#94a3b8" }}>
                    Shows green WhatsApp mobile (9:16) & cyan WhatsApp desktop (1:1) safe crop boxes
                  </div>
                </div>
                <button
                  type="button"
                  className={`fs-obs-pill ${showCallSafeZones ? "active" : ""}`}
                  style={{ width: "auto", padding: "6px 14px" }}
                  onClick={() => setShowCallSafeZones((v) => !v)}
                >
                  {showCallSafeZones ? "🟢 Safe Guides ON" : "⚪ Safe Guides OFF"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Subscription Modal (R 2,000 / month) */}
      <TopUpModal
        isOpen={topUpOpen}
        onClose={() => setTopUpOpen(false)}
        user={user}
        wallet={wallet}
      />
    </div>
  );
}
