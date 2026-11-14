# FaceShift GPU Server — Deep-Live-Cam FP16 TensorCore

This directory contains the production-grade, ultra-low-latency backend server for FaceShift. It powers real-time 30+ FPS face swapping over WebSockets using NVIDIA Tensor Cores and custom ROI feather blending.

---

## ⚡ Files
- `faceshift_server.py`: Complete FastAPI + WebSocket server with:
  - FP16 ONNX TensorCore execution (`inswapper_128_fp16.onnx`)
  - Explicit CUDAExecutionProvider pybind auto-discovery
  - Pre-feathered elliptical uint16 ROI warp & blend (1.4ms)
  - 2-thread ThreadPoolExecutor for pipelined inference
  - WebSocket ordered sliding-window transmission
  - Real-time client configuration adjustment (lip sync mouth mask, color correction, sharpness, rotation)

---

## 🚀 1-Minute Colab Quickstart

To run this server on Google Colab or any cloud GPU:

```bash
# 1. Install Dependencies
pip install -q --no-warn-conflicts onnxruntime-gpu insightface opencv-python fastapi uvicorn python-multipart

# 2. Download Models
curl -L -o /content/inswapper_128.onnx "https://huggingface.co/ezioroj/inswapper_128.onnx/resolve/main/inswapper_128.onnx"
curl -L -o /content/inswapper_128_fp16.onnx "https://huggingface.co/hacksider/deep-live-cam/resolve/main/inswapper_128_fp16.onnx"

# 3. Install Cloudflared
curl -s -L "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64" -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared

# 4. Start Server
nohup python3 -u /content/faceshift_server.py > /content/server.log 2>&1 &

# 5. Start Tunnel
nohup /usr/local/bin/cloudflared tunnel --url http://127.0.0.1:8000 --protocol http2 > /content/cf.log 2>&1 &

# 6. Auto-Publish URL to Firebase config/gpu
python3 -c "
import re, time, urllib.request, json
time.sleep(3)
with open('/content/cf.log', 'r') as f:
    m = re.search(r'https://[a-zA-Z0-9-]+\.trycloudflare\.com', f.read())
if m:
    url = m.group(0)
    print('Tunnel URL:', url)
    fs_url = 'https://firestore.googleapis.com/v1/projects/faceshift-42730/databases/(default)/documents/config/gpu'
    payload = {'fields': {'url': {'stringValue': url}, 'updatedAt': {'stringValue': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}}}
    req = urllib.request.Request(fs_url, data=json.dumps(payload).encode('utf-8'), headers={'Content-Type': 'application/json'}, method='PATCH')
    urllib.request.urlopen(req)
    print('Published to config/gpu successfully!')
"
```

---

## 🛠️ Accessing Colab Instance
See the root [README.md](../README.md) for full details on using `google-colab-cli`:
- `colab new -s faceshift-gpu -g T4`
- `colab console -s faceshift-gpu` (interactive shell)
- `colab ssh -s faceshift-gpu` (SSH connection)
- `colab url -s faceshift-gpu` (web notebook URL)

