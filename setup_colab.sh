#!/bin/bash
set -e
cd /content

echo "=== 1. Installing dependencies ==="
pip install -q --no-warn-conflicts onnxruntime-gpu insightface opencv-python fastapi "uvicorn[standard]" python-multipart

echo "=== 2. Downloading models ==="
if [ ! -f "inswapper_128.onnx" ]; then
  curl -L -o inswapper_128.onnx "https://huggingface.co/ezioroj/inswapper_128.onnx/resolve/main/inswapper_128.onnx"
fi

if [ ! -f "inswapper_128_fp16.onnx" ]; then
  curl -L -o inswapper_128_fp16.onnx "https://huggingface.co/hacksider/deep-live-cam/resolve/main/inswapper_128_fp16.onnx"
fi

echo "=== 3. Downloading cloudflared ==="
if [ ! -f "/usr/local/bin/cloudflared" ]; then
  curl -s -L "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64" -o /usr/local/bin/cloudflared
  chmod +x /usr/local/bin/cloudflared
fi

echo "=== 4. Starting GPU server ==="
pkill -f "server.py" || true
nohup python3 -u /content/server.py > /content/server.log 2>&1 &
sleep 5

echo "=== 5. Starting Cloudflare tunnel ==="
pkill -f "cloudflared" || true
nohup /usr/local/bin/cloudflared tunnel --url http://127.0.0.1:8000 --protocol http2 > /content/cf.log 2>&1 &
sleep 6

echo "=== 6. Extracting tunnel URL and syncing to Firestore ==="
python3 -c "
import re, time, urllib.request, json

tunnel_url = None
for _ in range(25):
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

fs_url = 'https://firestore.googleapis.com/v1/projects/faceshift-42730/databases/(default)/documents/config/gpu'
payload = {
    'fields': {
        'url': {'stringValue': tunnel_url},
        'updatedAt': {'stringValue': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())},
        'status': {'stringValue': 'online'}
    }
}
req = urllib.request.Request(
    fs_url + '?updateMask.fieldPaths=url&updateMask.fieldPaths=updatedAt&updateMask.fieldPaths=status',
    data=json.dumps(payload).encode('utf-8'),
    headers={'Content-Type': 'application/json'},
    method='PATCH'
)
try:
    with urllib.request.urlopen(req) as resp:
        print('Firestore updated successfully! Code:', resp.status)
except Exception as e:
    print('Firestore update error:', e)
"
echo "=== Done! ==="

