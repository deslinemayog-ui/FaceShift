@echo off
title FaceShift Local 16GB GPU Server
echo ========================================================
echo   Starting FaceShift Local 16GB GPU Deep-Live-Cam Server
echo ========================================================
pip install --upgrade onnxruntime-gpu insightface opencv-python fastapi uvicorn python-multipart
python local_gpu_server.py
pause

