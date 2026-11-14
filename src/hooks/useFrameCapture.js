import { useState, useRef, useCallback, useEffect } from "react";

/**
 * Hook that captures frames from a <video> element and sends them
 * to the Electron main process for virtual camera output.
 *
 * Uses canvas.drawImage() + getImageData() and sends frames via
 * preload's MessagePort bridge. Uses a timer loop (with backgroundThrottling: false)
 * so the virtual camera keeps streaming at 30fps even when the app window is in the background.
 *
 * @param {React.RefObject<HTMLVideoElement>} videoRef - Ref to the output video element
 * @param {object} options
 * @param {boolean} options.enabled - Whether frame capture is active
 * @param {number} [options.fps=30] - Target frames per second
 * @param {number} [options.width=1280] - Output width
 * @param {number} [options.height=720] - Output height
 */
export function useFrameCapture(videoRef, { enabled = false, fps = 30, width = 1280, height = 720, zoom = 1.0, mirror = false, pan = { x: 0, y: 0 }, fit = "contain", previewCanvasRef = null } = {}) {
  const canvasRef = useRef(null);
  const ctxRef = useRef(null);
  const timerIdRef = useRef(null);
  const statsRef = useRef({ framesSent: 0, fps: 0, lastFpsUpdate: performance.now(), frameCount: 0 });
  const zoomRef = useRef(zoom);
  const mirrorRef = useRef(mirror);
  const panRef = useRef(pan);
  const fitRef = useRef(fit);
  const previewRef = useRef(previewCanvasRef);
  zoomRef.current = zoom;
  mirrorRef.current = mirror;
  panRef.current = pan;
  fitRef.current = fit;
  previewRef.current = previewCanvasRef;

  const [liveStats, setLiveStats] = useState({
    framesSent: 0,
    fps: 0,
    cameraName: "",
    cmioConnected: false,
  });

  const isElectron = typeof window !== "undefined" && window.electronAPI?.isElectron;

  const initialize = useCallback(() => {
    if (!isElectron) return false;

    if (!canvasRef.current) {
      canvasRef.current = document.createElement("canvas");
      canvasRef.current.width = width;
      canvasRef.current.height = height;
      ctxRef.current = canvasRef.current.getContext("2d", {
        willReadFrequently: true,
        alpha: false,
      });
    } else if (canvasRef.current.width !== width || canvasRef.current.height !== height) {
      canvasRef.current.width = width;
      canvasRef.current.height = height;
    }

    return true;
  }, [isElectron, width, height]);

  const captureFrame = useCallback(() => {
    const video = videoRef.current;
    const ctx = ctxRef.current;
    const canvas = canvasRef.current;

    if (!video || !ctx || !canvas || !window.electronAPI) return;
    if (video.readyState < 2) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (vw === 0 || vh === 0) return;

    const cw = canvas.width;
    const ch = canvas.height;
    const currentZoom = Math.max(0.2, Math.min(3.5, Number(zoomRef.current) || 1.0));
    const currentMirror = Boolean(mirrorRef.current);
    const currentPan = panRef.current || { x: 0, y: 0 };
    const currentFit = fitRef.current || "contain";

    const blitPreview = () => {
      const pCanvas = previewRef.current?.current;
      if (pCanvas) {
        if (pCanvas.width !== cw || pCanvas.height !== ch) {
          pCanvas.width = cw;
          pCanvas.height = ch;
        }
        const pCtx = pCanvas.getContext("2d", { alpha: false });
        if (pCtx) pCtx.drawImage(canvas, 0, 0, cw, ch);
      }
    };

    // 1:1 Direct WYSIWYG pass-through when canvas is already 1280x720 composed
    // Guarantees 100% pixel-perfect parity between FaceShift output and WhatsApp / Zoom / Teams!
    if ((currentFit === "contain" || currentFit === "cover") && currentZoom === 1.0 && currentPan.x === 0 && currentPan.y === 0 && !currentMirror && vw === cw && vh === ch) {
      ctx.drawImage(video, 0, 0, cw, ch);
      blitPreview();
      const imageData = ctx.getImageData(0, 0, cw, ch);
      window.electronAPI.sendFrame(imageData.data, cw, ch);

      const s = statsRef.current;
      s.framesSent++;
      s.frameCount++;
      const now = performance.now();
      if (now - s.lastFpsUpdate >= 1000) {
        s.fps = Math.round((s.frameCount * 1000) / (now - s.lastFpsUpdate));
        s.frameCount = 0;
        s.lastFpsUpdate = now;
        setLiveStats((prev) => ({
          ...prev,
          framesSent: s.framesSent,
          fps: s.fps,
        }));
      }
      return;
    }

    // 1. Calculate foreground frame dimensions (preserving aspect ratio & optional WhatsApp safe-zone fit)
    let baseScale;
    if (currentFit === "whatsapp_mobile") {
      baseScale = Math.min(405 / vw, ch / vh);
    } else if (currentFit === "whatsapp_desktop") {
      baseScale = Math.min(ch / vw, ch / vh);
    } else if (currentFit === "cover") {
      baseScale = Math.max(cw / vw, ch / vh);
    } else {
      baseScale = Math.min(cw / vw, ch / vh);
    }
    const scale = baseScale * currentZoom;
    const dw = Math.round(vw * scale);
    const dh = Math.round(vh * scale);
    const dx = Math.round((cw - dw) / 2 + (currentMirror ? -currentPan.x : currentPan.x));
    const dy = Math.round((ch - dh) / 2 + currentPan.y);

    // 2. Ambient Blurred Background Fill: If frame is panned or zoomed out exposing borders,
    // fill edges with soft ambient blur of the video itself — ZERO BLACK EDGES GUARANTEED!
    if (dw < cw || dh < ch || dx > 0 || dy > 0 || dx + dw < cw || dy + dh < ch) {
      ctx.save();
      if (currentMirror) {
        ctx.translate(cw, 0);
        ctx.scale(-1, 1);
      }
      ctx.filter = "blur(24px) brightness(0.65)";
      const bgScale = Math.max(cw / vw, ch / vh) * 1.15;
      const bgW = Math.round(vw * bgScale);
      const bgH = Math.round(vh * bgScale);
      ctx.drawImage(video, Math.round((cw - bgW) / 2), Math.round((ch - bgH) / 2), bgW, bgH);
      ctx.filter = "none";
      ctx.restore();
    } else {
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, cw, ch);
    }

    // 3. Foreground Video Frame
    ctx.save();
    if (currentMirror) {
      ctx.translate(cw, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(video, dx, dy, dw, dh);
    ctx.restore();

    blitPreview();
    const imageData = ctx.getImageData(0, 0, cw, ch);

    window.electronAPI.sendFrame(imageData.data, cw, ch);

    const s = statsRef.current;
    s.framesSent++;
    s.frameCount++;
    const now = performance.now();
    if (now - s.lastFpsUpdate >= 1000) {
      s.fps = Math.round((s.frameCount * 1000) / (now - s.lastFpsUpdate));
      s.frameCount = 0;
      s.lastFpsUpdate = now;
      setLiveStats((prev) => ({
        ...prev,
        framesSent: s.framesSent,
        fps: s.fps,
      }));
    }
  }, [videoRef]);

  const startLoop = useCallback(() => {
    if (timerIdRef.current) {
      clearInterval(timerIdRef.current);
    }
    const intervalMs = Math.max(16, Math.round(1000 / fps));
    timerIdRef.current = setInterval(captureFrame, intervalMs);
  }, [fps, captureFrame]);

  const stopLoop = useCallback(() => {
    if (timerIdRef.current) {
      clearInterval(timerIdRef.current);
      timerIdRef.current = null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    if (enabled && isElectron) {
      const ready = initialize();
      if (ready) {
        window.electronAPI.startVCam({ width, height, fps }).then((result) => {
          if (cancelled) return;
          setLiveStats((prev) => ({
            ...prev,
            cameraName: result.cameraName || "Virtual Camera",
            cmioConnected: !!result.cmioConnected,
          }));
          startLoop();
        });
      }
    } else {
      stopLoop();
      if (isElectron && window.electronAPI) {
        window.electronAPI.stopVCam();
      }
    }

    return () => {
      cancelled = true;
      stopLoop();
    };
  }, [enabled, isElectron, initialize, startLoop, stopLoop, width, height, fps]);

  return {
    isAvailable: isElectron,
    stats: liveStats,
  };
}
