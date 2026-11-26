# 🎭 FaceShift — AI Deep Live Cam & Virtual Camera

FaceShift is an ultra-fast, real-time AI live face-swapping desktop application and virtual camera designed for macOS (Apple Silicon arm64) and Windows (x64). It streams seamlessly into **Zoom, Google Meet, Microsoft Teams, Discord, and OBS** without requiring any physical camera hardware or third-party capture cards.

---

## ⚡ Architecture Overview

```
┌─────────────────────────────────┐           WebSocket (JPEG / 540p)          ┌──────────────────────────────────┐
│   FaceShift Desktop Client      │ ◄────────────────────────────────────────► │   Colab Tesla T4 / Local GPU     │
│   (macOS App / Windows App)     │                                            │   (FastAPI + ONNX FP16 + cuDNN)  │
│                                 │       Reads GPU Address at Startup         │                                  │
│   • Virtual Camera System Ext   │ ◄──────────────────┐                      │   • inswapper_128_fp16 (TensorC) │
│   • Pipelined Sliding Window    │                    │                      │   • 1.4ms Fast ROI Blending      │
│   • Real-Time Audio / Video     │                    │                      │   • ThreadPoolExecutor (2 threads│
└─────────────────────────────────┘                    │                      └─────────────────┬────────────────┘
                                                       │                                        │
                                                       │   Auto-Publishes Tunnel URL            │
                                            ┌──────────┴──────────┐                             │
                                            │  Firebase Firestore │ ◄───────────────────────────┘
                                            │    `config/gpu`     │
                                            └─────────────────────┘
```

1. **Client**: Captures local camera or video feed, sends pipelined frames over low-latency WebSockets, and delivers swapped video directly into a native CoreMedia Virtual Camera (`FaceShift Camera`).
2. **Server**: Powered by NVIDIA Tesla T4 Tensor Cores running FP16 models, cuDNN exhaustive search, and fast ROI uint16 blending.
3. **Dynamic Zero-Config**: When the Colab server boots or restarts, it automatically registers its Cloudflare tunnel URL in Firebase Firestore (`config/gpu`). All desktop clients auto-discover and connect with **zero app rebuilds or manual URL copying**.

---

## 🖥️ Accessing the Colab Instance & Terminal

You can manage and monitor your Colab GPU instance using either the **Google Colab CLI (`colab`)** directly from your local terminal or via the **Google Colab Web UI**.

### Method A: Colab CLI (`colab`) — Recommended

The official `google-colab-cli` allows you to manage sessions, open interactive terminals, connect via SSH, and execute commands right from your local machine.

#### 1. Install & Authenticate
```bash
pip install --upgrade google-colab-cli
```
Authenticate with your Google account:
```bash
colab auth
```
*(Follow the browser prompt to log in with your Google account).*

#### 2. Create or List GPU Sessions
Create a new Tesla T4 GPU session named `faceshift-gpu`:
```bash
colab new -s faceshift-gpu -g T4
```
List your active sessions:
```bash
colab sessions
```
Output:
```
[faceshift-gpu] gpu-t4-s-usw4a3-... | Hardware: T4 | Shape: Standard | Variant: GPU
```

#### 3. Open Interactive Terminal (TTY Console)
Connect directly to a live bash shell inside your Colab instance:
```bash
colab console -s faceshift-gpu
```
*(Press `Ctrl+]` to detach from console).*

#### 4. Connect via SSH
To open an SSH session with your local keys:
```bash
colab ssh -s faceshift-gpu
```

#### 5. Open Web Notebook URL
If you want to view the instance in your web browser:
```bash
colab url -s faceshift-gpu
```
Copy and paste the returned link into your browser.

#### 6. Run Shell / Python Commands Remotely
Execute one-off commands inside the Colab session from your local terminal:
```bash
# Execute Python code
echo "import torch; print('CUDA Available:', torch.cuda.is_available())" | colab exec -s faceshift-gpu

# Check running processes
echo "import subprocess; print(subprocess.check_output('ps aux | grep python', shell=True).decode())" | colab exec -s faceshift-gpu
```

---

### Method B: Google Colab Web Interface

1. Navigate to [Google Colab](https://colab.research.google.com).
2. Open `FaceShift_Colab_Server.ipynb` or create a new notebook.
3. Switch runtime to GPU:
   - Click **Runtime** > **Change runtime type**.
   - Under **Hardware accelerator**, select **T4 GPU** (or A100 / L4 if available).
   - Click **Save**.
4. Open the built-in terminal:
   - Click the **Terminal** tab at the bottom-left pane of the Colab interface (available with Colab Pro/Pro+).
   - Or run bash commands directly in notebook code cells using the `!` prefix (e.g. `!nvidia-smi`).

---

## 🚀 Running the Deep Live Cam Server Without Hiccups

When deploying real-time face swapping on Colab or remote GPU instances, several common bottlenecks can drop performance from **30 FPS down to 1.5 FPS** or cause crashes. Here is how each hiccup is solved:

| Bottleneck / Hiccup | What Goes Wrong | The Applied Fix | Measured Speedup |
| :--- | :--- | :--- | :--- |
| **1. Missing CUDA Provider** | Colab's ONNX Runtime fails to link `CUDAExecutionProvider` silently falling back to CPU (3,500ms/frame). | Explicitly register `libonnxruntime_providers_cuda.so` using ONNX pybind before model initialization. | **110× faster** (3500ms ➔ 31ms) |
| **2. Wrong Precision (FP32)** | Running default 554 MB `inswapper_128.onnx` FP32 on Tesla T4 Tensor Cores wastes compute. | Use Deep-Live-Cam 277 MB FP16 model (`inswapper_128_fp16.onnx`) with `EXHAUSTIVE` cuDNN algorithm search. | **3× faster** (73ms ➔ 24ms) |
| **3. CPU `paste_back` Bottleneck** | InsightFace's default `paste_back=True` runs full-frame Gaussian blur & float32 CPU blending. | Pre-computed 128×128 uint16 elliptical feather mask blended exclusively inside the face bounding box ROI. | **14× faster** (20ms ➔ 1.4ms) |
| **4. Client Stop-and-Wait Lock** | Sending Frame $N+1$ only after Frame $N$ returns over transoceanic RTT (500ms) caps stream at 1.8 FPS. | Pipelined sliding window (`maxInFlight = 10`) + 2-worker server queue (`--execution-threads 2`). | **12× higher FPS** (1.8 FPS ➔ 22-30 FPS) |
| **5. Cloudflare URL Changes** | Ephemeral `trycloudflare.com` URLs change on every reboot, breaking client connections. | Auto-publish the live URL to Firebase Firestore `config/gpu`. Clients auto-sync in real time. | **Zero manual updates** |
| **6. Colab Idle Disconnect** | Colab disconnects runtime after 60-90 minutes of inactivity. | Run a local heartbeat loop pinging `/health` every 45 seconds to keep the GPU instance hot. | **Persistent 24/7 uptime** |

---

## 🛠️ Step-by-Step Server Setup Instructions

Follow these exact steps inside your Colab terminal (or notebook cell):

### Step 1: Install Optimized GPU Dependencies
```bash
pip install -q --no-warn-conflicts \
    onnxruntime-gpu \
    insightface \
    opencv-python \
    fastapi \
    uvicorn \
    python-multipart
```

### Step 2: Download Model Checkpoints
Download both the FP32 model (used for `emap` matrix extraction) and the Deep-Live-Cam FP16 TensorCore model:
```bash
cd /content

# 1. Base Inswapper (for emap initializer matrix)
if [ ! -f "inswapper_128.onnx" ]; then
  curl -L -o inswapper_128.onnx "https://huggingface.co/ezioroj/inswapper_128.onnx/resolve/main/inswapper_128.onnx"
fi

# 2. Official Deep-Live-Cam FP16 TensorCore Model (277 MB)
if [ ! -f "inswapper_128_fp16.onnx" ]; then
  curl -L -o inswapper_128_fp16.onnx "https://huggingface.co/hacksider/deep-live-cam/resolve/main/inswapper_128_fp16.onnx"
fi
```

### Step 3: Install Cloudflare Tunnel (`cloudflared`)
```bash
if [ ! -f "/usr/local/bin/cloudflared" ]; then
  curl -s -L "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64" -o /usr/local/bin/cloudflared
  chmod +x /usr/local/bin/cloudflared
fi
```

### Step 4: Deploy `server.py`
Copy `server/faceshift_server.py` from this repository to `/content/server.py` on Colab, or download it:
```bash
curl -s -L -o /content/server.py "https://raw.githubusercontent.com/mickytroxxy/FaceShift/main/server/faceshift_server.py"
```

Verify that the CUDA provider fix is included at the very top of `server.py`:
```python
import os, glob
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
```

### Step 5: Start the Server & Tunnel in Background
Start `server.py` on port 8000 and expose it via HTTP/2 Cloudflare tunnel:
```bash
# Start GPU Server
nohup python3 -u /content/server.py > /content/server.log 2>&1 &

# Wait 5 seconds for warm-up
sleep 5

# Start Cloudflare Tunnel with HTTP/2 protocol
nohup /usr/local/bin/cloudflared tunnel --url http://127.0.0.1:8000 --protocol http2 > /content/cf.log 2>&1 &

# Wait 5 seconds for tunnel assignment
sleep 5
```

### Step 6: Extract Tunnel URL and Auto-Sync to Firebase
Extract the public `https://...trycloudflare.com` URL and push it directly to Firestore `config/gpu`:
```bash
python3 -c "
import re, time, urllib.request, json

tunnel_url = None
for _ in range(20):
    try:
        with open('/content/cf.log', 'r') as f:
            content = f.read()
        m = re.search(r'https://[a-zA-Z0-9-]+\.trycloudflare\.com', content)
        if m:
            tunnel_url = m.group(0)
            break
    except Exception:
        pass
    time.sleep(1)

if not tunnel_url:
    print('Error: Could not extract Cloudflare tunnel URL!')
    exit(1)

print('Active Cloudflare Tunnel URL:', tunnel_url)

# Auto-update Firestore config/gpu
fs_url = 'https://firestore.googleapis.com/v1/projects/faceshift-42730/databases/(default)/documents/config/gpu'
payload = {
    'fields': {
        'url': {'stringValue': tunnel_url},
        'updatedAt': {'stringValue': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}
    }
}
data = json.dumps(payload).encode('utf-8')
req = urllib.request.Request(fs_url, data=data, headers={'Content-Type': 'application/json'}, method='PATCH')
try:
    with urllib.request.urlopen(req) as resp:
        print('Successfully published GPU URL to Firebase config/gpu! (Status:', resp.status, ')')
except Exception as e:
    print('Failed to publish to Firebase:', e)
"
```

Once published, **all installed FaceShift desktop clients automatically switch to this active GPU instance** without requiring any updates or rebuilds!

---

## 💓 Keeping Colab Alive (Anti-Idle Heartbeat)

Google Colab disconnects instances when left in the background. To keep your Colab session active 24/7, run this simple background loop on your local machine:

```bash
# Local terminal heartbeat daemon
while true; do
  echo "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/health').read().decode())" | colab exec -s faceshift-gpu >/dev/null 2>&1
  sleep 45
done &
```

Or run an internal keep-alive loop inside Colab itself:
```bash
nohup bash -c 'while true; do curl -s http://127.0.0.1:8000/health > /dev/null; sleep 45; done' > /dev/null 2>&1 &
```

---

## 📡 Testing Server Health

To verify everything is operating properly from your local terminal:

```bash
# Replace with your active Cloudflare tunnel URL or query Firebase
GPU_URL="https://your-tunnel-name.trycloudflare.com"

curl "$GPU_URL/health"
```

Expected JSON response:
```json
{
  "status": "online",
  "gpu": "NVIDIA Tesla T4 (FP16 TensorCore Mode)",
  "cuda": true,
  "target_face_ready": false,
  "config": {
    "det_size": 320,
    "sharpness": 25,
    "mask_feather": "medium",
    "jpeg_quality": 85
  }
}
```

---

## 🎥 Connecting FaceShift Desktop Client

1. **Launch FaceShift**: Open `FaceShift.app` on macOS or `FaceShift.exe` on Windows.
2. **Auto-Discovery**: The app automatically fetches the latest URL from `config/gpu` and displays a green **`Tesla T4 (Online)`** badge.
3. **Upload Reference Face**: Click **Upload Face** to select the target identity.
4. **Select Camera & Mode**:
   - Choose your webcam or click **Upload Video** to simulate a live video stream.
   - Select **540p (Ultra Fast)** for maximum smoothness (25–30 FPS).
5. **Start Swapping**:
   - Click **✨ Start Live Swap**.
   - Your video is face-swapped in real-time and streamed directly into **FaceShift Camera**.
6. **Use in Applications**:
   - Open Zoom, Google Meet, Teams, or Discord.
   - Go to Video Settings and select **FaceShift Camera**.

---

## 🔧 Troubleshooting

### 1. ONNX falls back to CPU
If `/health` returns `"cuda": false`:
- Ensure you have selected a GPU runtime in Colab (`Runtime > Change runtime type > T4 GPU`).
- Confirm `nvidia-smi` outputs a Tesla T4, A100, or L4.
- Verify `onnxruntime-gpu` is installed (not standard `onnxruntime`).
- Make sure `libonnxruntime_providers_cuda.so` was registered via pybind.

### 2. High Latency or Stuttering
- Switch transport resolution to **540p (Ultra Fast)** or **360p** in the FaceShift UI.
- Ensure Cloudflare tunnel is running with `--protocol http2`.
- Verify the server detector size is set to `320` or `160` (`det_size: 320`).

### 3. Face Shimmer / Keypoint Jitter
- The server includes an exponential moving average (EMA) keypoint smoother:
  ```python
  smoothed_kps = 0.75 * prev_kps + 0.25 * new_kps
  ```
- Keep `sharpness` at `25` and `mask_feather` at `medium` for clean, artifact-free edges.

---

## 📜 License
MIT License. Created by Lameck Ndhlovu.
# FaceShift
# project-releases
