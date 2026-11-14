import cv2
import numpy as np
import insightface
from insightface.app import FaceAnalysis
from fastapi import FastAPI, WebSocket, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
import uvicorn
import asyncio
import time
import os
import sys

app = FastAPI(title="FaceShift Local 16GB GPU Deep-Live-Cam Server")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]

print("==================================================")
print("  FaceShift Local 16GB GPU Deep-Live-Cam Engine   ")
print("==================================================")
print("1. Initializing Face Analysis models...")
ref_app = FaceAnalysis(name="buffalo_l", providers=providers)
ref_app.prepare(ctx_id=0, det_size=(640, 640))

live_app = FaceAnalysis(name="buffalo_l", allowed_modules=["detection"], providers=providers)
live_app.prepare(ctx_id=0, det_size=(320, 320))

model_path = os.path.expanduser("~/inswapper_128.onnx")
if not os.path.exists(model_path):
    model_path = "inswapper_128.onnx"

if not os.path.exists(model_path):
    print(f"Downloading inswapper_128.onnx to {model_path}...")
    import urllib.request
    url = "https://huggingface.co/ezioroj/inswapper_128.onnx/resolve/main/inswapper_128.onnx"
    urllib.request.urlretrieve(url, model_path)

print(f"2. Loading Inswapper ONNX model from {model_path}...")
swapper = insightface.model_zoo.get_model(model_path, providers=providers)

active_providers = swapper.session.get_providers()
print(f"-> Active Swapper Providers: {active_providers}")

target_face = None

@app.get("/health")
def health():
    gpu_name = "NVIDIA CUDA GPU (16GB Fast Local Mode)"
    try:
        import torch
        if torch.cuda.is_available():
            gpu_name = torch.cuda.get_device_name(0)
    except:
        pass

    return {
        "status": "online",
        "gpu": gpu_name,
        "cuda": "CUDAExecutionProvider" in active_providers,
        "target_face_ready": target_face is not None
    }

@app.post("/set-target-face")
async def set_target_face(file: UploadFile = File(...)):
    global target_face
    contents = await file.read()
    nparr = np.frombuffer(contents, np.uint8)
    img = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
    if img is None:
        return {"success": False, "error": "Invalid image format"}
    
    faces = ref_app.get(img)
    if not faces:
        return {"success": False, "error": "No face detected in reference photo"}
    
    target_face = sorted(faces, key=lambda x: (x.bbox[2]-x.bbox[0])*(x.bbox[3]-x.bbox[1]), reverse=True)[0]
    return {
        "success": True,
        "faces_detected": len(faces),
        "message": "Target reference face stored on GPU"
    }

def process_frame(frame_bytes):
    global target_face
    if target_face is None:
        return frame_bytes, 0.0
    
    t0 = time.time()
    nparr = np.frombuffer(frame_bytes, np.uint8)
    frame = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
    if frame is None:
        return frame_bytes, 0.0
    
    faces = live_app.get(frame)
    if faces:
        main_face = sorted(faces, key=lambda x: (x.bbox[2]-x.bbox[0])*(x.bbox[3]-x.bbox[1]), reverse=True)[0]
        frame = swapper.get(frame, main_face, target_face, paste_back=True)
    
    inference_ms = (time.time() - t0) * 1000
    _, encoded = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 75])
    return encoded.tobytes(), inference_ms

@app.websocket("/ws/live-swap")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    print("[WS] Client connected for fast local GPU face swap")
    
    frame_queue = asyncio.Queue(maxsize=1)
    running = True

    async def sender_worker():
        while running:
            try:
                frame_data, client_ts = await frame_queue.get()
                out_bytes, inference_ms = await asyncio.to_thread(process_frame, frame_data)
                
                header = np.array([client_ts, inference_ms], dtype=np.float64).tobytes()
                await websocket.send_bytes(header + out_bytes)
                frame_queue.task_done()
            except asyncio.CancelledError:
                break
            except Exception as e:
                print("[WS] Sender error:", e)
                break

    worker_task = asyncio.create_task(sender_worker())

    try:
        while True:
            data = await websocket.receive_bytes()
            if len(data) >= 8:
                client_ts = np.frombuffer(data[:8], dtype=np.float64)[0]
                frame_bytes = data[8:]
            else:
                client_ts = time.time()
                frame_bytes = data
            
            if frame_queue.full():
                try:
                    frame_queue.get_nowait()
                    frame_queue.task_done()
                except (asyncio.QueueEmpty, ValueError):
                    pass
            await frame_queue.put((frame_bytes, client_ts))
    except Exception as e:
        print("[WS] Client disconnected:", e)
    finally:
        running = False
        worker_task.cancel()

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8000))
    print(f"\n⚡ FaceShift Local GPU Server running on http://0.0.0.0:{port}")
    print("Point FaceShift Desktop App to:")
    print(f"  • http://localhost:{port} (if on this same PC)")
    print(f"  • http://<your-local-ip>:{port} (if on Mac over Wi-Fi/LAN)\n")
    uvicorn.run(app, host="0.0.0.0", port=port, log_level="warning")

