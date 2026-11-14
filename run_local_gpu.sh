#!/bin/bash
# FaceShift Local GPU Server Launcher (Linux / Mac)
echo "Starting FaceShift Local 16GB GPU Server..."
pip install --upgrade onnxruntime-gpu insightface opencv-python fastapi uvicorn python-multipart
python local_gpu_server.py

