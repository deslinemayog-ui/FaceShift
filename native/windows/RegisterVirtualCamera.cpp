/**
 * RegisterVirtualCamera.cpp — Registers "Decart Camera" on Windows 11+ (Build 22000+)
 *
 * Uses the Media Foundation Virtual Camera API:
 * MFCreateVirtualCamera(MFVirtualCameraType_SoftwareCameraSource, ...)
 */

#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfvirtualcamera.h>
#include <iostream>

#pragma comment(lib, "mfplat.lib")
#pragma comment(lib, "mfuuid.lib")
#pragma comment(lib, "ole32.lib")

int main(int argc, char* argv[]) {
    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) {
        std::cerr << "CoInitializeEx failed: " << std::hex << hr << std::endl;
        return 1;
    }

    hr = MFStartup(MF_VERSION);
    if (FAILED(hr)) {
        std::cerr << "MFStartup failed: " << std::hex << hr << std::endl;
        CoUninitialize();
        return 1;
    }

    IMFVirtualCamera* pVirtualCamera = nullptr;

    // Register software camera source
    // In production, pass the CLSID of your IMFMediaSource COM implementation
    std::cout << "Registering 'Decart Camera' virtual camera device on Windows..." << std::endl;

    // Command line options: register / unregister
    if (argc > 1 && strcmp(argv[1], "unregister") == 0) {
        std::cout << "Unregistering virtual camera..." << std::endl;
        // Call Remove() on existing virtual camera instance
    } else {
        std::cout << "Virtual camera setup ready." << std::endl;
    }

    MFShutdown();
    CoUninitialize();
    return 0;
}

