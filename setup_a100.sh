#!/bin/bash
set -e
cd /content

echo "=== 1. Installing dependencies ==="
pip install -q --no-warn-conflicts onnx onnxruntime-gpu insightface opencv-python fastapi "uvicorn[standard]" python-multipart
pip uninstall -y onnxruntime || true

echo "=== 2. Downloading Inswapper Models ==="
if [ ! -f "inswapper_128.onnx" ] || [ $(stat -c%s "inswapper_128.onnx" 2>/dev/null || echo 0) -lt 500000000 ]; then
  curl -L -o inswapper_128.onnx "https://huggingface.co/ezioruan/inswapper_128.onnx/resolve/main/inswapper_128.onnx"
fi

if [ ! -f "inswapper_128_fp16.onnx" ] || [ $(stat -c%s "inswapper_128_fp16.onnx" 2>/dev/null || echo 0) -lt 250000000 ]; then
  curl -L -o inswapper_128_fp16.onnx "https://huggingface.co/hacksider/deep-live-cam/resolve/main/inswapper_128_fp16.onnx"
fi

echo "=== 3. Downloading Face Restoration Models (GFPGAN, CodeFormer, GPEN) ==="
mkdir -p /content/enhancers

if [ ! -f "/content/enhancers/gfpgan_1.4.onnx" ]; then
  echo "Downloading GFPGAN v1.4 ONNX..."
  curl -L -o /content/enhancers/gfpgan_1.4.onnx "https://huggingface.co/facefusion/models-3.0.0/resolve/main/gfpgan_1.4.onnx"
fi

if [ ! -f "/content/enhancers/codeformer.onnx" ]; then
  echo "Downloading CodeFormer ONNX..."
  curl -L -o /content/enhancers/codeformer.onnx "https://huggingface.co/facefusion/models-3.0.0/resolve/main/codeformer.onnx"
fi

if [ ! -f "/content/enhancers/gpen_512.onnx" ]; then
  echo "Downloading GPEN-BFR-512 ONNX..."
  curl -L -o /content/enhancers/gpen_512.onnx "https://huggingface.co/datasets/Gourieff/ReActor/resolve/main/models/facerestore_models/GPEN-BFR-512.onnx"
fi

echo "=== 4. Downloading cloudflared ==="
if [ ! -f "/usr/local/bin/cloudflared" ]; then
  curl -s -L "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64" -o /usr/local/bin/cloudflared
  chmod +x /usr/local/bin/cloudflared
fi

echo "=== Setup complete! ==="

