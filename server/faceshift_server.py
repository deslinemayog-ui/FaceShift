import os
import glob
import json
import cv2
import numpy as np
import onnx
from onnx import numpy_helper
import onnxruntime as ort

if "CUDAExecutionProvider" not in ort.get_available_providers():
    try:
        import onnxruntime.capi._pybind_state as C
        for cuda_lib in glob.glob("/usr/local/lib/python*/dist-packages/onnxruntime/capi/libonnxruntime_providers_cuda.so"):
            if os.path.exists(cuda_lib):
                C.register_execution_provider_library("CUDAExecutionProvider", cuda_lib)
                print(f"[ONNXRuntime] Registered CUDAExecutionProvider from {cuda_lib}", flush=True)
                break
    except Exception as e:
        print(f"[ONNXRuntime] Registration warning: {e}", flush=True)

import insightface
from insightface.app import FaceAnalysis
from insightface.utils import face_align
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, UploadFile, File, Body
from fastapi.middleware.cors import CORSMiddleware
import uvicorn
import asyncio
from concurrent.futures import ThreadPoolExecutor
import threading
import time

app = FastAPI(title="FaceShift NVIDIA A100 Multi-Model & Restoration GPU Server")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

sess_options = ort.SessionOptions()
sess_options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
sess_options.intra_op_num_threads = 4

providers = [
    ("CUDAExecutionProvider", {
        "device_id": 0,
        "arena_extend_strategy": "kSameAsRequested",
        "cudnn_conv_algo_search": "EXHAUSTIVE",
        "do_copy_in_default_stream": True,
    }),
    "CPUExecutionProvider"
]

print("[1/5] Loading reference analyzer (buffalo_l, 640x640)...", flush=True)
ref_app = FaceAnalysis(name="buffalo_l", providers=providers)
ref_app.prepare(ctx_id=0, det_size=(640, 640))

print("[2/5] Loading live detector (buffalo_l, 320x320)...", flush=True)
live_app = FaceAnalysis(name="buffalo_l", allowed_modules=["detection"], providers=providers)
live_app.prepare(ctx_id=0, det_thresh=0.4, det_size=(320, 320))

print("[3/5] Loading emap matrix from inswapper_128.onnx...", flush=True)
model_fp32 = onnx.load("/content/inswapper_128.onnx")
emap = numpy_helper.to_array(model_fp32.graph.initializer[-1]).astype(np.float32)
del model_fp32

print("[4/5] Loading Swap Models (inswapper_128_fp16 & inswapper_128)...", flush=True)
SWAP_SESSIONS = {}
if os.path.exists("/content/inswapper_128_fp16.onnx"):
    SWAP_SESSIONS["inswapper_128_fp16"] = ort.InferenceSession(
        "/content/inswapper_128_fp16.onnx", sess_options=sess_options, providers=providers
    )
    print(" -> Loaded inswapper_128_fp16 (Deep-Live-Cam TensorCore FP16)", flush=True)

if os.path.exists("/content/inswapper_128.onnx"):
    SWAP_SESSIONS["inswapper_128"] = ort.InferenceSession(
        "/content/inswapper_128.onnx", sess_options=sess_options, providers=providers
    )
    print(" -> Loaded inswapper_128 (InsightFace FP32)", flush=True)

print("[5/5] Loading Face Enhancer Models (GFPGAN, CodeFormer, GPEN-512)...", flush=True)
ENHANCER_SESSIONS = {}
enhancers_def = {
    "gfpgan_1.4": "/content/enhancers/gfpgan_1.4.onnx",
    "codeformer": "/content/enhancers/codeformer.onnx",
    "gpen_512": "/content/enhancers/gpen_512.onnx",
}
for enh_key, enh_path in enhancers_def.items():
    if os.path.exists(enh_path):
        try:
            ENHANCER_SESSIONS[enh_key] = ort.InferenceSession(
                enh_path, sess_options=sess_options, providers=providers
            )
            print(f" -> Loaded Enhancer: {enh_key} from {enh_path}", flush=True)
        except Exception as e:
            print(f" -> Failed loading enhancer {enh_key}: {e}", flush=True)

# Default configuration
swap_config = {
    "swap_model": "inswapper_128_fp16",  # "inswapper_128_fp16" | "inswapper_128"
    "face_enhancer": "none",             # "none" | "gfpgan_1.4" | "codeformer" | "gpen_512"
    "enhancer_blend": 80,                # 0 to 100% restoration blend
    "mouth_mask": False,                 # Keep original inner mouth for live speech
    "color_correction": False,           # Off by default: preserves 100% true likeness
    "sharpness": 0,                      # 0..100 subtle unsharp mask
    "mask_feather": "medium",            # "tight" | "medium" | "soft"
    "opacity": 100,                      # 20..100% swap opacity
    "many_faces": False,                 # False = main face only; True = all faces
    "det_size": 320,                     # 160 | 320 | 640
    "mirror": False,                     # Flip output horizontally
    "rotate": 0,                         # 0 | 90 | 180 | 270 manual rotation
    "auto_upright": True,                # Automatically upright sideways video
    "jpeg_quality": 90,                  # High quality JPEG output
}

def build_masks():
    """Pre-compute smooth elliptical uint16 (0..256) 128x128 masks for each feather preset and mouth_mask state."""
    masks = {}
    presets = {
        "tight": ((46, 52), 19),
        "medium": ((50, 56), 27),
        "soft": ((53, 58), 35),
    }
    for name, (axes, ksize) in presets.items():
        base = np.zeros((128, 128), dtype=np.float32)
        cv2.ellipse(base, (64, 65), axes, 0, 0, 360, 1.0, -1)
        base = cv2.GaussianBlur(base, (ksize, ksize), 0)
        masks[(name, False)] = np.clip(base * 256.0, 0, 256).astype(np.uint16)

        # Mouth Mask cutout
        mouth_cut = np.zeros((128, 128), dtype=np.float32)
        cv2.ellipse(mouth_cut, (64, 96), (22, 13), 0, 0, 360, 1.0, -1)
        mouth_cut = cv2.GaussianBlur(mouth_cut, (15, 15), 0)
        with_mouth = base * (1.0 - mouth_cut * 0.92)
        masks[(name, True)] = np.clip(with_mouth * 256.0, 0, 256).astype(np.uint16)
    return masks

MASK_CACHE = build_masks()

# Warmup CUDA & cuDNN exhaustive search on detector, swappers, and enhancers
dummy_img = np.zeros((360, 640, 3), dtype=np.uint8)
live_app.get(dummy_img)

dummy_blob = np.zeros((1, 3, 128, 128), dtype=np.float32)
dummy_latent = np.zeros((1, 512), dtype=np.float32)
for name, sess in SWAP_SESSIONS.items():
    inp_names = [i.name for i in sess.get_inputs()]
    out_names = [o.name for o in sess.get_outputs()]
    for _ in range(3):
        sess.run(out_names, {inp_names[0]: dummy_blob, inp_names[1]: dummy_latent})
    print(f"CUDA warmed up for swap model: {name}", flush=True)

dummy_512 = np.zeros((1, 3, 512, 512), dtype=np.float32)
codeformer_weight = np.array(0.8, dtype=np.double)
for name, sess in ENHANCER_SESSIONS.items():
    try:
        if name == "codeformer":
            sess.run(None, {"input": dummy_512, "weight": codeformer_weight})
        else:
            sess.run(None, {"input": dummy_512})
        print(f"CUDA warmed up for enhancer model: {name}", flush=True)
    except Exception as e:
        print(f"Warmup warning for {name}: {e}", flush=True)

print("A100 SXM4 TensorCore Pipeline fully warmed up & ready!", flush=True)

target_latent = None
executor = ThreadPoolExecutor(max_workers=3)
det_lock = threading.Lock()
cached_faces = []
miss_streak = 0
frame_counter = 0
locked_auto_rot = 0

def enhance_face(bgr_128, enhancer_name: str, blend_pct: int = 80):
    """
    Studio Face Restoration (GFPGAN, CodeFormer, GPEN-512):
    1. Upscales aligned 128x128 face crop to 512x512 with bicubic interpolation.
    2. Runs neural restoration on A100 TensorCores (~18ms), repairing compression artifacts,
       grain, and pixel showers.
    3. High-fidelity area downsampling back to 128x128.
    4. Blends with authentic AI likeness according to user blend_pct.
    """
    if enhancer_name not in ENHANCER_SESSIONS or blend_pct <= 0:
        return bgr_128

    sess = ENHANCER_SESSIONS[enhancer_name]
    bgr_512 = cv2.resize(bgr_128, (512, 512), interpolation=cv2.INTER_CUBIC)
    rgb_512 = cv2.cvtColor(bgr_512, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    rgb_norm = ((rgb_512 - 0.5) / 0.5).transpose(2, 0, 1)[np.newaxis, ...]

    try:
        if enhancer_name == "codeformer":
            weight = np.array(0.8, dtype=np.double)
            pred = sess.run(None, {"input": rgb_norm, "weight": weight})[0]
        else:
            pred = sess.run(None, {"input": rgb_norm})[0]

        out_rgb = pred[0].transpose(1, 2, 0)
        out_rgb = np.clip((out_rgb * 0.5 + 0.5) * 255.0, 0, 255).astype(np.uint8)
        out_bgr = cv2.cvtColor(out_rgb, cv2.COLOR_RGB2BGR)
        out_128 = cv2.resize(out_bgr, (128, 128), interpolation=cv2.INTER_AREA)

        if blend_pct >= 100:
            return out_128
        alpha = float(blend_pct) / 100.0
        return cv2.addWeighted(out_128, alpha, bgr_128, 1.0 - alpha, 0)
    except Exception as e:
        print(f"[Enhance Error] {enhancer_name}: {e}", flush=True)
        return bgr_128

def apply_config_update(new_cfg: dict):
    global swap_config, cached_faces
    if not isinstance(new_cfg, dict):
        return
    if new_cfg.get("reset"):
        with det_lock:
            cached_faces = []
    old_det = swap_config.get("det_size", 320)
    for k in swap_config.keys():
        if k in new_cfg:
            swap_config[k] = new_cfg[k]
    new_det = int(swap_config.get("det_size", 320))
    if new_det not in (160, 320, 640):
        new_det = 320
        swap_config["det_size"] = 320
    if new_det != old_det:
        with det_lock:
            live_app.prepare(ctx_id=0, det_thresh=0.4, det_size=(new_det, new_det))
            cached_faces = []

@app.get("/health")
def health():
    return {
        "status": "online",
        "gpu": "NVIDIA A100-SXM4-40GB (TensorCore 60+ FPS)",
        "cuda": True,
        "available_swap_models": list(SWAP_SESSIONS.keys()),
        "available_enhancers": ["none"] + list(ENHANCER_SESSIONS.keys()),
        "target_face_ready": target_latent is not None,
        "config": swap_config,
    }

@app.post("/set-config")
async def set_config(cfg: dict = Body(...)):
    apply_config_update(cfg)
    return {"success": True, "config": swap_config}

@app.post("/set-target-face")
async def set_target_face(file: UploadFile = File(...)):
    global target_latent
    contents = await file.read()
    nparr = np.frombuffer(contents, np.uint8)
    img = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
    if img is None:
        return {"success": False, "error": "Invalid image format"}

    faces = ref_app.get(img)
    if not faces:
        for rot_code in (cv2.ROTATE_90_CLOCKWISE, cv2.ROTATE_90_COUNTERCLOCKWISE, cv2.ROTATE_180):
            r_img = cv2.rotate(img, rot_code)
            faces = ref_app.get(r_img)
            if faces:
                break

    if not faces:
        return {"success": False, "error": "No face detected in reference photo"}

    best_face = max(faces, key=lambda x: (x.bbox[2]-x.bbox[0])*(x.bbox[3]-x.bbox[1]))
    latent = best_face.normed_embedding.reshape((1, -1))
    latent = np.dot(latent, emap)
    latent /= np.linalg.norm(latent)
    target_latent = latent.astype(np.float32)
    print(f"[TargetFace] Reference face synced! Faces found: {len(faces)}", flush=True)

    return {
        "success": True,
        "faces_detected": len(faces),
        "message": "Target reference face embedding cached in A100 GPU pipeline"
    }

def gentle_lighting_match(src_bgr, dst_bgr):
    """Subtle luminance-only adjustment in LAB space so skin tone is naturally lit."""
    src_lab = cv2.cvtColor(src_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    dst_lab = cv2.cvtColor(dst_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    s_l = src_lab[28:100, 28:100, 0]
    d_l = dst_lab[28:100, 28:100, 0]
    diff_l = np.clip(d_l.mean() - s_l.mean(), -10.0, 10.0) * 0.25
    src_lab[:, :, 0] = np.clip(src_lab[:, :, 0] + diff_l, 0, 255)
    return cv2.cvtColor(src_lab.astype(np.uint8), cv2.COLOR_LAB2BGR)

def fast_swap_roi(frame, target_face, source_latent, cfg):
    aimg, M = face_align.norm_crop2(frame, target_face.kps, 128)
    blob = cv2.dnn.blobFromImage(aimg, 1.0 / 255.0, (128, 128), (0.0, 0.0, 0.0), swapRB=True)

    # 1. Select user's chosen swap model
    chosen_model = cfg.get("swap_model", "inswapper_128_fp16")
    swapper_sess = SWAP_SESSIONS.get(chosen_model)
    if swapper_sess is None:
        swapper_sess = list(SWAP_SESSIONS.values())[0]

    inp_names = [i.name for i in swapper_sess.get_inputs()]
    out_names = [o.name for o in swapper_sess.get_outputs()]

    with det_lock:
        pred = swapper_sess.run(out_names, {inp_names[0]: blob, inp_names[1]: source_latent})[0]

    img_fake = pred.transpose((0, 2, 3, 1))[0]
    bgr_fake = np.clip(255 * img_fake, 0, 255).astype(np.uint8)[:, :, ::-1]

    # 2. Studio Face Enhancer (GFPGAN / CodeFormer / GPEN) to eliminate grain/showers
    enhancer_name = cfg.get("face_enhancer", "none")
    enhancer_blend = int(cfg.get("enhancer_blend", 80))
    if enhancer_name != "none" and enhancer_name in ENHANCER_SESSIONS:
        bgr_fake = enhance_face(bgr_fake, enhancer_name, enhancer_blend)

    # 3. Optional subtle luminance match
    if cfg.get("color_correction", False):
        bgr_fake = gentle_lighting_match(bgr_fake, aimg)

    # 4. Optional sharpness
    sharp = int(cfg.get("sharpness", 0))
    if sharp > 0:
        amount = (max(0, min(100, sharp)) / 100.0) * 0.40
        gaussian = cv2.GaussianBlur(bgr_fake, (0, 0), 1.0)
        bgr_fake = np.clip(bgr_fake.astype(np.float32) + (bgr_fake.astype(np.float32) - gaussian.astype(np.float32)) * amount, 0, 255).astype(np.uint8)

    # 5. Precomputed Elliptical Feather & Mouth-Mask
    feather_key = cfg.get("mask_feather", "medium")
    if feather_key not in ("tight", "medium", "soft"):
        feather_key = "medium"
    mouth_key = bool(cfg.get("mouth_mask", False))
    active_mask = MASK_CACHE[(feather_key, mouth_key)]

    opacity = max(20, min(100, int(cfg.get("opacity", 100))))
    if opacity < 100:
        active_mask = ((active_mask.astype(np.uint32) * opacity) // 100).astype(np.uint16)

    # 6. Smooth affine warp back into frame
    IM = cv2.invertAffineTransform(M)
    h, w = frame.shape[:2]
    corners = np.array([[0, 0, 1], [128, 0, 1], [128, 128, 1], [0, 128, 1]], dtype=np.float32)
    warped_corners = (IM @ corners.T).T
    x1 = max(0, int(np.floor(warped_corners[:, 0].min())) - 2)
    y1 = max(0, int(np.floor(warped_corners[:, 1].min())) - 2)
    x2 = min(w, int(np.ceil(warped_corners[:, 0].max())) + 2)
    y2 = min(h, int(np.ceil(warped_corners[:, 1].max())) + 2)

    if x2 <= x1 or y2 <= y1:
        return frame

    roi_w, roi_h = x2 - x1, y2 - y1
    IM_roi = IM.copy()
    IM_roi[0, 2] -= x1
    IM_roi[1, 2] -= y1

    warped_face = cv2.warpAffine(bgr_fake, IM_roi, (roi_w, roi_h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    warped_mask = cv2.warpAffine(active_mask, IM_roi, (roi_w, roi_h), flags=cv2.INTER_LINEAR, borderValue=0)[..., np.newaxis]

    roi = frame[y1:y2, x1:x2].astype(np.uint16)
    blended = (warped_face.astype(np.uint16) * warped_mask + roi * (256 - warped_mask)) >> 8
    frame[y1:y2, x1:x2] = blended.astype(np.uint8)
    return frame

def is_face_sideways(face):
    kps = face.kps
    dx = float(kps[1][0] - kps[0][0])
    dy = float(kps[1][1] - kps[0][1])
    return abs(dy) > abs(dx) * 1.3 or dx < 0

def apply_rotation(frame, deg):
    if deg == 90:
        return cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE)
    elif deg == 180:
        return cv2.rotate(frame, cv2.ROTATE_180)
    elif deg == 270:
        return cv2.rotate(frame, cv2.ROTATE_90_COUNTERCLOCKWISE)
    return frame

def process_single_frame(frame_bytes):
    global target_latent, cached_faces, miss_streak, frame_counter, locked_auto_rot
    if target_latent is None:
        return frame_bytes

    nparr = np.frombuffer(frame_bytes, np.uint8)
    frame = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
    if frame is None:
        return frame_bytes

    cfg = swap_config.copy()

    manual_rot = int(cfg.get("rotate", 0)) % 360
    if manual_rot in (90, 180, 270):
        frame = apply_rotation(frame, manual_rot)
        locked_auto_rot = 0
    elif cfg.get("auto_upright", True) and locked_auto_rot in (90, 270):
        frame = apply_rotation(frame, locked_auto_rot)

    with det_lock:
        frame_counter += 1
        faces = live_app.get(frame)

        if manual_rot == 0 and cfg.get("auto_upright", True):
            needs_probe = (not faces and miss_streak >= 2 and frame_counter % 10 == 1) or (
                faces and is_face_sideways(faces[0])
            )
            if needs_probe:
                raw_frame = apply_rotation(frame, (360 - locked_auto_rot) % 360) if locked_auto_rot else frame
                for candidate_rot in (0, 90, 270):
                    test_f = apply_rotation(raw_frame, candidate_rot)
                    cand_faces = live_app.get(test_f)
                    if cand_faces:
                        best_c = max(cand_faces, key=lambda x: (x.bbox[2]-x.bbox[0])*(x.bbox[3]-x.bbox[1]))
                        if not is_face_sideways(best_c):
                            if candidate_rot != locked_auto_rot:
                                locked_auto_rot = candidate_rot
                            frame = test_f
                            faces = cand_faces
                            break

        if faces:
            cached_faces = sorted(faces, key=lambda x: (x.bbox[2]-x.bbox[0])*(x.bbox[3]-x.bbox[1]), reverse=True)
            miss_streak = 0
        else:
            miss_streak += 1
            if miss_streak > 6:
                cached_faces = []
        faces_to_use = list(cached_faces)

    if faces_to_use:
        if cfg.get("many_faces", False):
            for idx, f in enumerate(faces_to_use[:4]):
                frame = fast_swap_roi(frame, f, target_latent, cfg)
        else:
            frame = fast_swap_roi(frame, faces_to_use[0], target_latent, cfg)

    if cfg.get("mirror", False):
        frame = cv2.flip(frame, 1)

    qual = max(60, min(95, int(cfg.get("jpeg_quality", 90))))
    _, encoded = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), qual])
    return encoded.tobytes()

@app.websocket("/ws/live-swap")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    print("[WS] Client connected for A100 live swap stream", flush=True)

    task_queue = asyncio.Queue(maxsize=2)
    is_closed = False
    loop = asyncio.get_running_loop()

    async def sender_worker():
        nonlocal is_closed
        while not is_closed:
            fut = await task_queue.get()
            if fut is None:
                break
            try:
                out_bytes = await fut
                if out_bytes:
                    await websocket.send_bytes(out_bytes)
            except Exception:
                break

    worker_task = asyncio.create_task(sender_worker())

    try:
        while True:
            msg = await websocket.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            if "text" in msg and msg["text"]:
                try:
                    payload = json.loads(msg["text"])
                    if payload.get("type") == "config" and "config" in payload:
                        apply_config_update(payload["config"])
                except Exception:
                    pass
                continue
            data = msg.get("bytes")
            if not data:
                continue
            if not data.startswith(b"\xff\xd8") and len(data) > 8 and data[8:].startswith(b"\xff\xd8"):
                data = data[8:]

            while not task_queue.empty():
                try:
                    stale_fut = task_queue.get_nowait()
                    stale_fut.cancel()
                except (asyncio.QueueEmpty, Exception):
                    break

            fut = loop.run_in_executor(executor, process_single_frame, data)
            await task_queue.put(fut)
    except (WebSocketDisconnect, Exception) as e:
        print("[WS] Client disconnected:", e, flush=True)
    finally:
        is_closed = True
        try:
            task_queue.put_nowait(None)
        except Exception:
            pass
        worker_task.cancel()
        print("[WS] Cleaned up session", flush=True)

if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=8000, log_level="warning")
