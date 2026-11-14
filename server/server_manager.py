import os
import sys
import re
import time
import subprocess
import urllib.request
import json

print("[Manager] Initializing FaceShift A100 Server Manager...", flush=True)

# 1. Clean up old processes
subprocess.run("pkill -9 -f server.py || true", shell=True)
subprocess.run("pkill -9 -f cloudflared || true", shell=True)
time.sleep(1)

# Ensure cloudflared is present
if not os.path.exists("/usr/local/bin/cloudflared"):
    print("[Manager] Installing cloudflared...", flush=True)
    subprocess.run("curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared", shell=True, check=True)

# 2. Start server.py
os.system("rm -f /content/server.log /content/tunnel.log")
print("[Manager] Starting FaceShift server on A100...", flush=True)
server_proc = subprocess.Popen(["python3", "-u", "/content/server.py"], stdout=open("/content/server.log", "w"), stderr=subprocess.STDOUT)

# Wait for server /health to respond
server_ready = False
for _ in range(40):
    time.sleep(1)
    try:
        req = urllib.request.Request("http://127.0.0.1:8000/health")
        with urllib.request.urlopen(req, timeout=2) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode())
                print(f"[Manager] Server is HEALTHY: {data}", flush=True)
                server_ready = True
                break
    except Exception:
        pass

if not server_ready:
    print("[Manager] Server failed to start! Last logs:", flush=True)
    if os.path.exists("/content/server.log"):
        with open("/content/server.log") as f:
            print(f.read())
    sys.exit(1)

# 3. Start cloudflared tunnel
print("[Manager] Starting cloudflared tunnel...", flush=True)
tunnel_proc = subprocess.Popen(
    ["cloudflared", "tunnel", "--url", "http://127.0.0.1:8000", "--protocol", "http2", "--logfile", "/content/tunnel.log"],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL
)

tunnel_url = None
for _ in range(30):
    time.sleep(1)
    if os.path.exists("/content/tunnel.log"):
        with open("/content/tunnel.log") as f:
            content = f.read()
            m = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", content)
            if m:
                tunnel_url = m.group(0)
                break

def sync_to_firestore(url: str):
    try:
        ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        api_url = "https://firestore.googleapis.com/v1/projects/faceshift-42730/databases/(default)/documents/config/gpu?key=AIzaSyDxxXEy04PkdOAZkTrX9iH4noMGgUZQLCo"
        payload = json.dumps({
            "fields": {
                "url": {"stringValue": url},
                "gpu": {"stringValue": "NVIDIA A100-SXM4-40GB"},
                "updatedAt": {"stringValue": ts}
            }
        }).encode("utf-8")
        req = urllib.request.Request(api_url, data=payload, method="PATCH", headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            if resp.status == 200:
                print(f"[Firestore] Successfully published tunnel URL to Firestore config/gpu!", flush=True)
    except Exception as e:
        print(f"[Firestore] Sync warning: {e}", flush=True)

if tunnel_url:
    print(f"\n=======================================================", flush=True)
    print(f"🎉 FACESHIFT A100 SERVER READY: {tunnel_url}", flush=True)
    print(f"=======================================================\n", flush=True)
    with open("/content/tunnel_url.txt", "w") as f:
        f.write(tunnel_url.strip())
    sync_to_firestore(tunnel_url.strip())
else:
    print("[Manager] Failed to extract Cloudflare tunnel URL! Check /content/tunnel.log", flush=True)
    if os.path.exists("/content/tunnel.log"):
        with open("/content/tunnel.log") as f:
            print(f.read())
    sys.exit(1)

# 4. Stay alive to keep processes running
print("[Manager] Running keepalive supervisor loop...", flush=True)
while True:
    time.sleep(10)
    if server_proc.poll() is not None:
        print("[Manager] Server died! Restarting...", flush=True)
        server_proc = subprocess.Popen(["python3", "-u", "/content/server.py"], stdout=open("/content/server.log", "a"), stderr=subprocess.STDOUT)
    if tunnel_proc.poll() is not None:
        print("[Manager] Tunnel died! Restarting...", flush=True)
        tunnel_proc = subprocess.Popen(
            ["cloudflared", "tunnel", "--url", "http://127.0.0.1:8000", "--protocol", "http2", "--logfile", "/content/tunnel.log"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL
        )
