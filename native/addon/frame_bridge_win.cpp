/**
 * frame_bridge_win.cpp — Windows N-API Native Addon for FaceShift Virtual Camera
 *
 * 1. Exposes start(), pushFrame(), stop(), getStatus(), activateExtension(), deactivateExtension()
 *    to Electron's main process on Windows.
 * 2. Writes live 1280x720 RGBA/BGRA frames into Windows Shared Memory ("Local\\DecartVCamFrames")
 *    consumed by FaceShiftVirtualCam.dll (the Windows DirectShow Virtual Camera filter).
 * 3. Automatically loads FaceShiftVirtualCam.dll from the same directory and invokes
 *    DllRegisterServer() so "FaceShift Camera" is registered in Windows DirectShow
 *    (HKCU\Software\Classes & HKLM\Software\Classes) even without Administrator privileges.
 */

#ifdef _WIN32

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <cstdint>
#include <cstring>
#include <string>

// Minimal N-API C ABI declarations (dynamically resolved from host Electron executable
// so the addon works whether the host binary is named FaceShift.exe, electron.exe, or node.exe)
typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;

typedef enum {
    napi_ok,
    napi_invalid_arg,
    napi_object_expected,
    napi_string_expected,
    napi_name_expected,
    napi_function_expected,
    napi_number_expected,
    napi_boolean_expected,
    napi_array_expected,
    napi_generic_failure,
} napi_status;

typedef enum {
    napi_default = 0,
} napi_property_attributes;

typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);

typedef struct {
    const char* utf8name;
    napi_value name;
    napi_callback method;
    napi_callback getter;
    napi_callback setter;
    napi_value value;
    napi_property_attributes attributes;
    void* data;
} napi_property_descriptor;

typedef napi_value (*napi_addon_register_func)(napi_env env, napi_value exports);

typedef struct napi_module {
    int nm_version;
    unsigned int nm_flags;
    const char* nm_filename;
    napi_addon_register_func nm_register_func;
    const char* nm_modname;
    void* nm_priv;
    void* reserved[4];
} napi_module;

// Function pointer types for N-API
typedef void (*fn_napi_module_register)(napi_module* mod);
typedef napi_status (*fn_napi_get_cb_info)(napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**);
typedef napi_status (*fn_napi_get_value_uint32)(napi_env, napi_value, uint32_t*);
typedef napi_status (*fn_napi_get_boolean)(napi_env, bool, napi_value*);
typedef napi_status (*fn_napi_get_undefined)(napi_env, napi_value*);
typedef napi_status (*fn_napi_create_object)(napi_env, napi_value*);
typedef napi_status (*fn_napi_create_string_utf8)(napi_env, const char*, size_t, napi_value*);
typedef napi_status (*fn_napi_create_double)(napi_env, double, napi_value*);
typedef napi_status (*fn_napi_create_uint32)(napi_env, uint32_t, napi_value*);
typedef napi_status (*fn_napi_set_named_property)(napi_env, napi_value, const char*, napi_value);
typedef napi_status (*fn_napi_define_properties)(napi_env, napi_value, size_t, const napi_property_descriptor*);
typedef napi_status (*fn_napi_is_buffer)(napi_env, napi_value, bool*);
typedef napi_status (*fn_napi_get_buffer_info)(napi_env, napi_value, void**, size_t*);
typedef napi_status (*fn_napi_is_typedarray)(napi_env, napi_value, bool*);
typedef napi_status (*fn_napi_get_typedarray_info)(napi_env, napi_value, int*, size_t*, void**, napi_value*, size_t*);
typedef napi_status (*fn_napi_is_arraybuffer)(napi_env, napi_value, bool*);
typedef napi_status (*fn_napi_get_arraybuffer_info)(napi_env, napi_value, void**, size_t*);

static struct NapiApi {
    fn_napi_module_register module_register;
    fn_napi_get_cb_info get_cb_info;
    fn_napi_get_value_uint32 get_value_uint32;
    fn_napi_get_boolean get_boolean;
    fn_napi_get_undefined get_undefined;
    fn_napi_create_object create_object;
    fn_napi_create_string_utf8 create_string_utf8;
    fn_napi_create_double create_double;
    fn_napi_create_uint32 create_uint32;
    fn_napi_set_named_property set_named_property;
    fn_napi_define_properties define_properties;
    fn_napi_is_buffer is_buffer;
    fn_napi_get_buffer_info get_buffer_info;
    fn_napi_is_typedarray is_typedarray;
    fn_napi_get_typedarray_info get_typedarray_info;
    fn_napi_is_arraybuffer is_arraybuffer;
    fn_napi_get_arraybuffer_info get_arraybuffer_info;
} g_napi = {};

static HMODULE g_selfModule = nullptr;

static bool ResolveNapiSymbols() {
    HMODULE host = GetModuleHandleW(nullptr);
    if (!host) return false;
    #define LOAD_SYM(field, name) \
        g_napi.field = reinterpret_cast<fn_##name>(GetProcAddress(host, #name)); \
        if (!g_napi.field) return false;

    LOAD_SYM(module_register, napi_module_register);
    LOAD_SYM(get_cb_info, napi_get_cb_info);
    LOAD_SYM(get_value_uint32, napi_get_value_uint32);
    LOAD_SYM(get_boolean, napi_get_boolean);
    LOAD_SYM(get_undefined, napi_get_undefined);
    LOAD_SYM(create_object, napi_create_object);
    LOAD_SYM(create_string_utf8, napi_create_string_utf8);
    LOAD_SYM(create_double, napi_create_double);
    LOAD_SYM(create_uint32, napi_create_uint32);
    LOAD_SYM(set_named_property, napi_set_named_property);
    LOAD_SYM(define_properties, napi_define_properties);
    LOAD_SYM(is_buffer, napi_is_buffer);
    LOAD_SYM(get_buffer_info, napi_get_buffer_info);
    LOAD_SYM(is_typedarray, napi_is_typedarray);
    LOAD_SYM(get_typedarray_info, napi_get_typedarray_info);
    LOAD_SYM(is_arraybuffer, napi_is_arraybuffer);
    LOAD_SYM(get_arraybuffer_info, napi_get_arraybuffer_info);
    #undef LOAD_SYM
    return true;
}

namespace {

constexpr const wchar_t* SHM_NAME = L"Local\\DecartVCamFrames";
constexpr const wchar_t* MUTEX_NAME = L"Local\\DecartVCamMutex";
constexpr uint32_t MAGIC = 0xDECA4700;
constexpr size_t HEADER_SIZE = 32;

#pragma pack(push, 1)
struct FrameHeader {
    uint32_t magic;
    uint32_t width;
    uint32_t height;
    uint32_t frame_counter;
    uint32_t format; // 0 = BGRA
    uint32_t reserved[3];
};
#pragma pack(pop)

// Ensure FaceShiftVirtualCam.dll in the same directory is registered in Windows DirectShow
static bool EnsureDirectShowFilterRegistered() {
    wchar_t modulePath[MAX_PATH] = {0};
    if (!GetModuleFileNameW(g_selfModule, modulePath, MAX_PATH)) {
        return false;
    }
    wchar_t* lastSlash = wcsrchr(modulePath, L'\\');
    if (!lastSlash) return false;
    *(lastSlash + 1) = L'\0';
    wcscat_s(modulePath, MAX_PATH, L"FaceShiftVirtualCam.dll");

    HMODULE hFilter = LoadLibraryW(modulePath);
    if (!hFilter) return false;

    typedef HRESULT (STDAPICALLTYPE *FnDllRegisterServer)();
    auto fnReg = reinterpret_cast<FnDllRegisterServer>(GetProcAddress(hFilter, "DllRegisterServer"));
    bool ok = false;
    if (fnReg) {
        HRESULT hr = fnReg();
        ok = SUCCEEDED(hr);
    }
    FreeLibrary(hFilter);
    return ok;
}

static bool IsDirectShowFilterRegistered() {
    const wchar_t* instanceKey =
        L"Software\\Classes\\CLSID\\{860BB310-5D01-11D0-BD3B-00A0C911CE86}\\Instance\\{8E14549A-DB61-4309-AFA1-3578E927E933}";
    HKEY hKey = nullptr;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, instanceKey, 0, KEY_READ, &hKey) == ERROR_SUCCESS) {
        RegCloseKey(hKey);
        return true;
    }
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, instanceKey, 0, KEY_READ, &hKey) == ERROR_SUCCESS) {
        RegCloseKey(hKey);
        return true;
    }
    return false;
}

class WindowsFrameBridge {
public:
    WindowsFrameBridge() = default;
    ~WindowsFrameBridge() { cleanup(); }

    bool start(uint32_t width, uint32_t height, uint32_t fps) {
        EnsureDirectShowFilterRegistered();
        dshow_registered_ = IsDirectShowFilterRegistered();

        if (running_ && width_ == width && height_ == height) {
            fps_ = fps;
            return true;
        }
        if (running_) cleanup();

        width_ = width ? width : 1280;
        height_ = height ? height : 720;
        fps_ = fps ? fps : 30;
        frame_size_ = static_cast<size_t>(width_) * static_cast<size_t>(height_) * 4;
        shm_size_ = HEADER_SIZE + frame_size_;

        mapping_ = CreateFileMappingW(
            INVALID_HANDLE_VALUE,
            nullptr,
            PAGE_READWRITE,
            0,
            static_cast<DWORD>(shm_size_),
            SHM_NAME
        );

        if (!mapping_) return false;

        view_ = MapViewOfFile(mapping_, FILE_MAP_ALL_ACCESS, 0, 0, shm_size_);
        if (!view_) {
            CloseHandle(mapping_);
            mapping_ = nullptr;
            return false;
        }

        mutex_ = CreateMutexW(nullptr, FALSE, MUTEX_NAME);

        auto* header = reinterpret_cast<FrameHeader*>(view_);
        header->magic = MAGIC;
        header->width = width_;
        header->height = height_;
        header->frame_counter = 0;
        header->format = 0;
        memset(header->reserved, 0, sizeof(header->reserved));
        memset(static_cast<uint8_t*>(view_) + HEADER_SIZE, 0, frame_size_);

        running_ = true;
        return true;
    }

    bool pushFrame(const uint8_t* rgba_data, size_t data_len, uint32_t width, uint32_t height) {
        if (!running_ || !view_) return false;

        size_t expected_size = static_cast<size_t>(width) * static_cast<size_t>(height) * 4;
        if (data_len < expected_size || expected_size > frame_size_) return false;

        if (mutex_) WaitForSingleObject(mutex_, 8);

        auto* header = reinterpret_cast<FrameHeader*>(view_);
        header->width = width;
        header->height = height;

        uint8_t* dst = static_cast<uint8_t*>(view_) + HEADER_SIZE;
        // Convert RGBA -> BGRA for Windows DirectShow / Media Foundation
        for (size_t i = 0; i < expected_size; i += 4) {
            dst[i + 0] = rgba_data[i + 2]; // B
            dst[i + 1] = rgba_data[i + 1]; // G
            dst[i + 2] = rgba_data[i + 0]; // R
            dst[i + 3] = rgba_data[i + 3]; // A
        }

        header->frame_counter++;
        frames_pushed_++;

        if (mutex_) ReleaseMutex(mutex_);
        return true;
    }

    void stop() { cleanup(); }

    bool isRunning() const { return running_; }
    bool isConnected() {
        if (!dshow_registered_) {
            EnsureDirectShowFilterRegistered();
            dshow_registered_ = IsDirectShowFilterRegistered();
        }
        return dshow_registered_;
    }
    uint64_t framesPushed() const { return frames_pushed_; }
    uint32_t width() const { return width_; }
    uint32_t height() const { return height_; }
    uint32_t fps() const { return fps_; }

private:
    void cleanup() {
        if (view_) {
            auto* header = reinterpret_cast<FrameHeader*>(view_);
            header->magic = 0;
            UnmapViewOfFile(view_);
            view_ = nullptr;
        }
        if (mapping_) {
            CloseHandle(mapping_);
            mapping_ = nullptr;
        }
        if (mutex_) {
            CloseHandle(mutex_);
            mutex_ = nullptr;
        }
        running_ = false;
    }

    bool running_ = false;
    bool dshow_registered_ = false;
    uint32_t width_ = 1280;
    uint32_t height_ = 720;
    uint32_t fps_ = 30;
    size_t frame_size_ = 0;
    size_t shm_size_ = 0;
    uint64_t frames_pushed_ = 0;

    HANDLE mapping_ = nullptr;
    HANDLE mutex_ = nullptr;
    void* view_ = nullptr;
};

static WindowsFrameBridge g_winBridge;

static napi_value Start(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {nullptr};
    g_napi.get_cb_info(env, info, &argc, argv, nullptr, nullptr);

    uint32_t width = 1280, height = 720, fps = 30;
    if (argc >= 1) g_napi.get_value_uint32(env, argv[0], &width);
    if (argc >= 2) g_napi.get_value_uint32(env, argv[1], &height);
    if (argc >= 3) g_napi.get_value_uint32(env, argv[2], &fps);

    bool ok = g_winBridge.start(width, height, fps);
    napi_value result = nullptr;
    g_napi.get_boolean(env, ok, &result);
    return result;
}

static napi_value PushFrame(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {nullptr};
    g_napi.get_cb_info(env, info, &argc, argv, nullptr, nullptr);
    if (argc < 3) {
        napi_value res = nullptr;
        g_napi.get_boolean(env, false, &res);
        return res;
    }

    const uint8_t* data = nullptr;
    size_t data_len = 0;
    bool is_buf = false, is_ta = false, is_ab = false;

    g_napi.is_buffer(env, argv[0], &is_buf);
    if (is_buf) {
        void* raw = nullptr;
        g_napi.get_buffer_info(env, argv[0], &raw, &data_len);
        data = static_cast<const uint8_t*>(raw);
    } else {
        g_napi.is_typedarray(env, argv[0], &is_ta);
        if (is_ta) {
            int type = 0;
            size_t len = 0, byte_offset = 0;
            void* raw = nullptr;
            napi_value ab = nullptr;
            g_napi.get_typedarray_info(env, argv[0], &type, &len, &raw, &ab, &byte_offset);
            data = static_cast<const uint8_t*>(raw);
            data_len = len;
        } else {
            g_napi.is_arraybuffer(env, argv[0], &is_ab);
            if (is_ab) {
                void* raw = nullptr;
                g_napi.get_arraybuffer_info(env, argv[0], &raw, &data_len);
                data = static_cast<const uint8_t*>(raw);
            }
        }
    }

    uint32_t width = 1280, height = 720;
    g_napi.get_value_uint32(env, argv[1], &width);
    g_napi.get_value_uint32(env, argv[2], &height);

    bool ok = data ? g_winBridge.pushFrame(data, data_len, width, height) : false;
    napi_value result = nullptr;
    g_napi.get_boolean(env, ok, &result);
    return result;
}

static napi_value Stop(napi_env env, napi_callback_info /*info*/) {
    g_winBridge.stop();
    napi_value undef = nullptr;
    g_napi.get_undefined(env, &undef);
    return undef;
}

static napi_value GetStatus(napi_env env, napi_callback_info /*info*/) {
    napi_value obj = nullptr;
    g_napi.create_object(env, &obj);

    napi_value val_running = nullptr, val_connected = nullptr, val_name = nullptr;
    napi_value val_frames = nullptr, val_w = nullptr, val_h = nullptr, val_fps = nullptr;

    g_napi.get_boolean(env, g_winBridge.isRunning(), &val_running);
    g_napi.get_boolean(env, g_winBridge.isConnected(), &val_connected);
    const char* camName = "FaceShift Camera";
    g_napi.create_string_utf8(env, camName, strlen(camName), &val_name);
    g_napi.create_double(env, static_cast<double>(g_winBridge.framesPushed()), &val_frames);
    g_napi.create_uint32(env, g_winBridge.width(), &val_w);
    g_napi.create_uint32(env, g_winBridge.height(), &val_h);
    g_napi.create_uint32(env, g_winBridge.fps(), &val_fps);

    g_napi.set_named_property(env, obj, "running", val_running);
    g_napi.set_named_property(env, obj, "cmioConnected", val_connected);
    g_napi.set_named_property(env, obj, "cameraName", val_name);
    g_napi.set_named_property(env, obj, "framesPushed", val_frames);
    g_napi.set_named_property(env, obj, "width", val_w);
    g_napi.set_named_property(env, obj, "height", val_h);
    g_napi.set_named_property(env, obj, "fps", val_fps);
    return obj;
}

static napi_value ActivateExtension(napi_env env, napi_callback_info /*info*/) {
    bool ok = EnsureDirectShowFilterRegistered();
    napi_value res = nullptr;
    g_napi.get_boolean(env, ok, &res);
    return res;
}

static napi_value DeactivateExtension(napi_env env, napi_callback_info /*info*/) {
    napi_value res = nullptr;
    g_napi.get_boolean(env, true, &res);
    return res;
}

static napi_value Init(napi_env env, napi_value exports) {
    EnsureDirectShowFilterRegistered();
    napi_property_descriptor desc[] = {
        {"start", nullptr, Start, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"pushFrame", nullptr, PushFrame, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stop", nullptr, Stop, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"getStatus", nullptr, GetStatus, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"activateExtension", nullptr, ActivateExtension, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"deactivateExtension", nullptr, DeactivateExtension, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    g_napi.define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
    return exports;
}

static napi_module g_module = {
    1,
    0,
    __FILE__,
    Init,
    "frame_bridge",
    nullptr,
    {nullptr, nullptr, nullptr, nullptr},
};

} // namespace

extern "C" __declspec(dllexport) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    if (!g_napi.define_properties && !ResolveNapiSymbols()) {
        return exports;
    }
    return Init(env, exports);
}

BOOL WINAPI DllMain(HINSTANCE hinstDLL, DWORD fdwReason, LPVOID /*lpvReserved*/) {
    if (fdwReason == DLL_PROCESS_ATTACH) {
        g_selfModule = hinstDLL;
        DisableThreadLibraryCalls(hinstDLL);
        if (ResolveNapiSymbols() && g_napi.module_register) {
            g_napi.module_register(&g_module);
        }
    }
    return TRUE;
}

#endif
