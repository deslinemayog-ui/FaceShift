/**
 * frame_bridge.mm — Native Node.js addon (Objective-C++)
 *
 * Dual-path macOS Virtual Camera Frame Bridge:
 *   1. Direct CoreMediaIO Sink Stream: Discovers any active CMIOExtension virtual
 *      camera on macOS ("Decart Camera" or "OBS Virtual Camera") and pushes
 *      IOSurface-backed CMSampleBuffers directly into its Sink Stream queue.
 *   2. POSIX Shared Memory (/decart_vcam_frames): Also writes BGRA frames to
 *      shared memory for standalone shared-memory readers.
 */

#include <napi.h>
#include <cstring>
#include <cstdint>
#include <string>
#include <vector>

#ifdef __APPLE__
#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <SystemExtensions/SystemExtensions.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreMediaIO/CMIOHardware.h>
#import <CoreVideo/CoreVideo.h>
#import <Accelerate/Accelerate.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>

@interface FaceShiftSysextDelegate : NSObject <OSSystemExtensionRequestDelegate>
@end

@implementation FaceShiftSysextDelegate

- (OSSystemExtensionReplacementAction)request:(OSSystemExtensionRequest *)request
                  actionForReplacingExtension:(OSSystemExtensionProperties *)existing
                                withExtension:(OSSystemExtensionProperties *)ext {
    NSLog(@"[FaceShift] Replacing system extension %@ -> %@", existing.bundleShortVersion, ext.bundleShortVersion);
    return OSSystemExtensionReplacementActionReplace;
}

- (void)requestNeedsUserApproval:(OSSystemExtensionRequest *)request {
    NSLog(@"[FaceShift] System extension requires user approval in System Settings > General > Login Items & Extensions > Camera Extensions");
    dispatch_async(dispatch_get_main_queue(), ^{
        NSURL *url = [NSURL URLWithString:@"x-apple.systempreferences:com.apple.LoginItems-Settings.extension"];
        if (url) {
            [[NSWorkspace sharedWorkspace] openURL:url];
        }
    });
}

- (void)request:(OSSystemExtensionRequest *)request didFinishWithResult:(OSSystemExtensionRequestResult)result {
    NSLog(@"[FaceShift] System extension request finished with result: %ld", (long)result);
}

- (void)request:(OSSystemExtensionRequest *)request didFailWithError:(NSError *)error {
    NSLog(@"[FaceShift] System extension request failed: %@ (domain=%@, code=%ld)",
          error.localizedDescription, error.domain, (long)error.code);
}

@end

static FaceShiftSysextDelegate *g_sysext_delegate = nil;
#endif

namespace {

constexpr const char* SHM_NAME = "/decart_vcam_frames";
constexpr uint32_t MAGIC = 0xDECA4700;
constexpr size_t HEADER_SIZE = 32;

struct FrameHeader {
    uint32_t magic;
    uint32_t width;
    uint32_t height;
    uint32_t frame_counter;
    uint32_t format; // 0 = RGBA/BGRA
    uint32_t reserved[3];
};

static_assert(sizeof(FrameHeader) == HEADER_SIZE, "Header must be 32 bytes");

#ifdef __APPLE__
static void cmioQueueCallback(CMIOStreamID, void*, void*) {}
#endif

class FrameBridge {
public:
    FrameBridge() = default;
    ~FrameBridge() { cleanup(); }

    bool start(uint32_t width, uint32_t height, uint32_t fps) {
        if (running_) cleanup();

        width_ = width;
        height_ = height;
        fps_ = fps;
        frame_size_ = width * height * 4;
        shm_size_ = HEADER_SIZE + frame_size_;

#ifdef __APPLE__
        // 1. Setup POSIX Shared Memory
        shm_fd_ = shm_open(SHM_NAME, O_CREAT | O_RDWR, 0666);
        if (shm_fd_ >= 0) {
            if (ftruncate(shm_fd_, shm_size_) == 0) {
                shm_ptr_ = static_cast<uint8_t*>(
                    mmap(nullptr, shm_size_, PROT_READ | PROT_WRITE, MAP_SHARED, shm_fd_, 0)
                );
                if (shm_ptr_ != MAP_FAILED) {
                    auto* header = reinterpret_cast<FrameHeader*>(shm_ptr_);
                    header->magic = MAGIC;
                    header->width = width;
                    header->height = height;
                    header->frame_counter = 0;
                    header->format = 0;
                    memset(header->reserved, 0, sizeof(header->reserved));
                    memset(shm_ptr_ + HEADER_SIZE, 0, frame_size_);
                } else {
                    shm_ptr_ = nullptr;
                }
            }
        }

        // 2. Discover & Connect to CoreMediaIO Virtual Camera Sink Stream
        connectCMIOSinkStream();

        running_ = true;
        fprintf(stdout, "[FrameBridge] Started (%ux%u @ %u fps) -> CMIO: %s (%s)\n",
                width, height, fps,
                cmio_connected_ ? "CONNECTED" : "SHM_ONLY",
                camera_name_.c_str());
        return true;
#else
        return false;
#endif
    }

    bool pushFrame(const uint8_t* rgba_data, size_t data_len, uint32_t width, uint32_t height) {
        if (!running_ || !rgba_data) return false;

        uint32_t expected_size = width * height * 4;
        if (data_len < expected_size) {
            return false;
        }

#ifdef __APPLE__
        const uint8_t permuteMap[4] = { 2, 1, 0, 3 }; // RGBA -> BGRA

        // 1. Push to CoreMediaIO Sink Stream if connected (or retry connection periodically)
        if (!cmio_connected_ && (frames_pushed_ % 60 == 0)) {
            connectCMIOSinkStream();
        }

        if (cmio_connected_ && cmio_queue_ && pixel_buffer_pool_ && format_desc_) {
            @autoreleasepool {
                if (CMSimpleQueueGetCount(cmio_queue_) < CMSimpleQueueGetCapacity(cmio_queue_)) {
                    CVPixelBufferRef pb = nullptr;
                    CVReturn cvret = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pixel_buffer_pool_, &pb);
                    if (cvret == kCVReturnSuccess && pb) {
                        CVPixelBufferLockBaseAddress(pb, 0);

                        vImage_Buffer srcBuf = {
                            .data = const_cast<uint8_t*>(rgba_data),
                            .height = static_cast<vImagePixelCount>(height),
                            .width = static_cast<vImagePixelCount>(width),
                            .rowBytes = static_cast<size_t>(width * 4)
                        };

                        vImage_Buffer dstBuf = {
                            .data = CVPixelBufferGetBaseAddress(pb),
                            .height = static_cast<vImagePixelCount>(sink_height_),
                            .width = static_cast<vImagePixelCount>(sink_width_),
                            .rowBytes = CVPixelBufferGetBytesPerRow(pb)
                        };

                        if (width == sink_width_ && height == sink_height_) {
                            vImagePermuteChannels_ARGB8888(&srcBuf, &dstBuf, permuteMap, kvImageNoFlags);
                        } else {
                            vImageScale_ARGB8888(&srcBuf, &dstBuf, nullptr, kvImageNoFlags);
                            vImagePermuteChannels_ARGB8888(&dstBuf, &dstBuf, permuteMap, kvImageNoFlags);
                        }

                        CVPixelBufferUnlockBaseAddress(pb, 0);

                        CMSampleTimingInfo timing = kCMTimingInfoInvalid;
                        timing.presentationTimeStamp = CMClockGetTime(CMClockGetHostTimeClock());
                        timing.duration = CMTimeMake(1, fps_ > 0 ? fps_ : 30);

                        CMSampleBufferRef sb = nullptr;
                        OSStatus st = CMSampleBufferCreateForImageBuffer(
                            kCFAllocatorDefault, pb, true, nullptr, nullptr, format_desc_, &timing, &sb
                        );
                        if (st == noErr && sb) {
                            OSStatus eqSt = CMSimpleQueueEnqueue(cmio_queue_, sb);
                            if (eqSt != noErr) {
                                CFRelease(sb);
                            }
                        }
                        CVPixelBufferRelease(pb);
                    }
                }
            }
        }

        // 2. Also update POSIX Shared Memory if mapped
        if (shm_ptr_ && HEADER_SIZE + expected_size <= shm_size_) {
            auto* header = reinterpret_cast<FrameHeader*>(shm_ptr_);
            header->width = width;
            header->height = height;

            vImage_Buffer srcBuf = {
                .data = const_cast<uint8_t*>(rgba_data),
                .height = static_cast<vImagePixelCount>(height),
                .width = static_cast<vImagePixelCount>(width),
                .rowBytes = static_cast<size_t>(width * 4)
            };
            vImage_Buffer shmDst = {
                .data = shm_ptr_ + HEADER_SIZE,
                .height = static_cast<vImagePixelCount>(height),
                .width = static_cast<vImagePixelCount>(width),
                .rowBytes = static_cast<size_t>(width * 4)
            };
            vImagePermuteChannels_ARGB8888(&srcBuf, &shmDst, permuteMap, kvImageNoFlags);

            __atomic_thread_fence(__ATOMIC_RELEASE);
            header->frame_counter++;
        }
#endif

        frames_pushed_++;
        return true;
    }

    void stop() {
        cleanup();
    }

    bool isRunning() const { return running_; }
    bool isCMIOConnected() const { return cmio_connected_; }
    std::string cameraName() const { return camera_name_; }
    uint64_t framesPushed() const { return frames_pushed_; }
    uint32_t width() const { return width_; }
    uint32_t height() const { return height_; }
    uint32_t fps() const { return fps_; }

    // Probe available virtual camera without starting stream
    std::string probeAvailableCamera() {
#ifdef __APPLE__
        CMIODeviceID dev = 0;
        CMIOStreamID stream = 0;
        std::string name;
        if (findSinkStreamDevice(dev, stream, name)) {
            return name;
        }
#endif
        return "";
    }

private:
#ifdef __APPLE__
    bool findSinkStreamDevice(CMIODeviceID& outDevice, CMIOStreamID& outSinkStream, std::string& outName) {
        CMIOObjectPropertyAddress prop = {
            kCMIOHardwarePropertyDevices,
            kCMIOObjectPropertyScopeGlobal,
            kCMIOObjectPropertyElementMain
        };
        UInt32 dataSize = 0;
        if (CMIOObjectGetPropertyDataSize(kCMIOObjectSystemObject, &prop, 0, nullptr, &dataSize) != noErr || dataSize == 0) {
            return false;
        }

        int count = dataSize / sizeof(CMIODeviceID);
        std::vector<CMIODeviceID> devices(count);
        UInt32 dataUsed = 0;
        if (CMIOObjectGetPropertyData(kCMIOObjectSystemObject, &prop, 0, nullptr, dataSize, &dataUsed, devices.data()) != noErr) {
            return false;
        }

        CMIODeviceID fallbackDevice = 0;
        CMIOStreamID fallbackStream = 0;
        std::string fallbackName;

        for (int i = 0; i < count; i++) {
            CMIODeviceID dev = devices[i];

            // Get device name
            CFStringRef cfName = nullptr;
            CMIOObjectPropertyAddress nameProp = {
                kCMIOObjectPropertyName,
                kCMIOObjectPropertyScopeGlobal,
                kCMIOObjectPropertyElementMain
            };
            UInt32 sz = sizeof(CFStringRef);
            CMIOObjectGetPropertyData(dev, &nameProp, 0, nullptr, sz, &dataUsed, &cfName);
            std::string devName = "Virtual Camera";
            if (cfName) {
                const char* cstr = [(__bridge NSString*)cfName UTF8String];
                if (cstr) devName = cstr;
                CFRelease(cfName);
            }

            // Get streams
            CMIOObjectPropertyAddress streamProp = {
                kCMIODevicePropertyStreams,
                kCMIOObjectPropertyScopeGlobal,
                kCMIOObjectPropertyElementMain
            };
            UInt32 streamSize = 0;
            if (CMIOObjectGetPropertyDataSize(dev, &streamProp, 0, nullptr, &streamSize) != noErr || streamSize == 0) {
                continue;
            }
            int streamCount = streamSize / sizeof(CMIOStreamID);
            std::vector<CMIOStreamID> streams(streamCount);
            if (CMIOObjectGetPropertyData(dev, &streamProp, 0, nullptr, streamSize, &dataUsed, streams.data()) != noErr) {
                continue;
            }

            for (int s = 0; s < streamCount; s++) {
                UInt32 dir = 1;
                CMIOObjectPropertyAddress dirProp = {
                    kCMIOStreamPropertyDirection,
                    kCMIOObjectPropertyScopeGlobal,
                    kCMIOObjectPropertyElementMain
                };
                UInt32 dirSz = sizeof(UInt32);
                if (CMIOObjectGetPropertyData(streams[s], &dirProp, 0, nullptr, dirSz, &dataUsed, &dir) == noErr && dir == 0) {
                    // Found a SINK stream! Prioritize our own FaceShift / Decart Camera extension
                    if (devName.find("FaceShift") != std::string::npos || devName.find("Decart") != std::string::npos) {
                        outDevice = dev;
                        outSinkStream = streams[s];
                        outName = devName;
                        return true;
                    }
                    if (fallbackDevice == 0) {
                        fallbackDevice = dev;
                        fallbackStream = streams[s];
                        fallbackName = devName;
                    }
                }
            }
        }

        if (fallbackDevice != 0) {
            outDevice = fallbackDevice;
            outSinkStream = fallbackStream;
            outName = fallbackName;
            return true;
        }
        return false;
    }

    bool connectCMIOSinkStream() {
        disconnectCMIOSinkStream();

        @autoreleasepool {
            CMIODeviceID dev = 0;
            CMIOStreamID sinkStream = 0;
            std::string devName;

            if (!findSinkStreamDevice(dev, sinkStream, devName)) {
                camera_name_ = "Decart Camera";
                return false;
            }

            // Determine sink stream format dimensions
            uint32_t targetW = 1920;
            uint32_t targetH = 1080;
            CMIOObjectPropertyAddress fmtProp = {
                kCMIOStreamPropertyFormatDescription,
                kCMIOObjectPropertyScopeGlobal,
                kCMIOObjectPropertyElementMain
            };
            CMFormatDescriptionRef streamFmt = nullptr;
            UInt32 sz = sizeof(CMFormatDescriptionRef);
            UInt32 used = 0;
            if (CMIOObjectGetPropertyData(sinkStream, &fmtProp, 0, nullptr, sz, &used, &streamFmt) == noErr && streamFmt) {
                CMVideoDimensions dims = CMVideoFormatDescriptionGetDimensions(streamFmt);
                if (dims.width > 0 && dims.height > 0) {
                    targetW = dims.width;
                    targetH = dims.height;
                }
                CFRelease(streamFmt);
            }

            NSDictionary* pbAttrs = @{
                (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
                (id)kCVPixelBufferWidthKey: @(targetW),
                (id)kCVPixelBufferHeightKey: @(targetH),
                (id)kCVPixelBufferIOSurfacePropertiesKey: @{}
            };
            CVReturn cvret = CVPixelBufferPoolCreate(
                kCFAllocatorDefault, nullptr, (__bridge CFDictionaryRef)pbAttrs, &pixel_buffer_pool_
            );
            if (cvret != kCVReturnSuccess || !pixel_buffer_pool_) {
                return false;
            }

            OSStatus st = CMVideoFormatDescriptionCreate(
                kCFAllocatorDefault, kCVPixelFormatType_32BGRA, targetW, targetH, nullptr, &format_desc_
            );
            if (st != noErr || !format_desc_) {
                CVPixelBufferPoolRelease(pixel_buffer_pool_);
                pixel_buffer_pool_ = nullptr;
                return false;
            }

            st = CMIOStreamCopyBufferQueue(sinkStream, cmioQueueCallback, nullptr, &cmio_queue_);
            if (st != noErr || !cmio_queue_) {
                CFRelease(format_desc_);
                format_desc_ = nullptr;
                CVPixelBufferPoolRelease(pixel_buffer_pool_);
                pixel_buffer_pool_ = nullptr;
                return false;
            }

            st = CMIODeviceStartStream(dev, sinkStream);
            if (st != noErr) {
                CFRelease(cmio_queue_);
                cmio_queue_ = nullptr;
                CFRelease(format_desc_);
                format_desc_ = nullptr;
                CVPixelBufferPoolRelease(pixel_buffer_pool_);
                pixel_buffer_pool_ = nullptr;
                return false;
            }

            cmio_device_ = dev;
            cmio_sink_stream_ = sinkStream;
            sink_width_ = targetW;
            sink_height_ = targetH;
            camera_name_ = devName;
            cmio_connected_ = true;
            return true;
        }
    }

    void disconnectCMIOSinkStream() {
        if (cmio_connected_ && cmio_device_ && cmio_sink_stream_) {
            CMIODeviceStopStream(cmio_device_, cmio_sink_stream_);
        }
        if (cmio_queue_) {
            CFRelease(cmio_queue_);
            cmio_queue_ = nullptr;
        }
        if (format_desc_) {
            CFRelease(format_desc_);
            format_desc_ = nullptr;
        }
        if (pixel_buffer_pool_) {
            CVPixelBufferPoolRelease(pixel_buffer_pool_);
            pixel_buffer_pool_ = nullptr;
        }
        cmio_device_ = 0;
        cmio_sink_stream_ = 0;
        cmio_connected_ = false;
    }
#endif

    void cleanup() {
#ifdef __APPLE__
        disconnectCMIOSinkStream();

        if (shm_ptr_ && shm_ptr_ != MAP_FAILED) {
            auto* header = reinterpret_cast<FrameHeader*>(shm_ptr_);
            header->magic = 0;
            __atomic_thread_fence(__ATOMIC_RELEASE);

            munmap(shm_ptr_, shm_size_);
            shm_ptr_ = nullptr;
        }
        if (shm_fd_ >= 0) {
            close(shm_fd_);
            shm_unlink(SHM_NAME);
            shm_fd_ = -1;
        }
#endif
        if (running_) {
            fprintf(stdout, "[FrameBridge] Stopped. Total frames pushed: %llu\n", frames_pushed_);
        }
        running_ = false;
    }

    bool running_ = false;
    bool cmio_connected_ = false;
    std::string camera_name_ = "Virtual Camera";
    uint32_t width_ = 0;
    uint32_t height_ = 0;
    uint32_t fps_ = 0;
    uint32_t sink_width_ = 1920;
    uint32_t sink_height_ = 1080;
    size_t frame_size_ = 0;
    size_t shm_size_ = 0;
    uint64_t frames_pushed_ = 0;

#ifdef __APPLE__
    int shm_fd_ = -1;
    uint8_t* shm_ptr_ = nullptr;
    CMIODeviceID cmio_device_ = 0;
    CMIOStreamID cmio_sink_stream_ = 0;
    CMSimpleQueueRef cmio_queue_ = nullptr;
    CVPixelBufferPoolRef pixel_buffer_pool_ = nullptr;
    CMFormatDescriptionRef format_desc_ = nullptr;
#endif
};

// Global singleton
static FrameBridge g_bridge;

} // namespace

// ---- N-API Bindings ----

Napi::Value Start(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 2) {
        Napi::TypeError::New(env, "Expected (width, height, [fps])").ThrowAsJavaScriptException();
        return env.Null();
    }

    uint32_t width = info[0].As<Napi::Number>().Uint32Value();
    uint32_t height = info[1].As<Napi::Number>().Uint32Value();
    uint32_t fps = info.Length() > 2 ? info[2].As<Napi::Number>().Uint32Value() : 30;

    bool ok = g_bridge.start(width, height, fps);
    return Napi::Boolean::New(env, ok);
}

Napi::Value PushFrame(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 3) {
        Napi::TypeError::New(env, "Expected (buffer, width, height)").ThrowAsJavaScriptException();
        return env.Null();
    }

    const uint8_t* data;
    size_t data_len;

    if (info[0].IsBuffer()) {
        auto buf = info[0].As<Napi::Buffer<uint8_t>>();
        data = buf.Data();
        data_len = buf.Length();
    } else if (info[0].IsArrayBuffer()) {
        auto ab = info[0].As<Napi::ArrayBuffer>();
        data = static_cast<const uint8_t*>(ab.Data());
        data_len = ab.ByteLength();
    } else if (info[0].IsTypedArray()) {
        auto ta = info[0].As<Napi::TypedArray>();
        auto ab = ta.ArrayBuffer();
        data = static_cast<const uint8_t*>(ab.Data()) + ta.ByteOffset();
        data_len = ta.ByteLength();
    } else {
        Napi::TypeError::New(env, "First argument must be Buffer, ArrayBuffer, or TypedArray")
            .ThrowAsJavaScriptException();
        return env.Null();
    }

    uint32_t width = info[1].As<Napi::Number>().Uint32Value();
    uint32_t height = info[2].As<Napi::Number>().Uint32Value();

    bool ok = g_bridge.pushFrame(data, data_len, width, height);
    return Napi::Boolean::New(env, ok);
}

Napi::Value Stop(const Napi::CallbackInfo& info) {
    g_bridge.stop();
    return info.Env().Undefined();
}

Napi::Value GetStatus(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    auto obj = Napi::Object::New(env);
    std::string camName = g_bridge.isRunning()
        ? g_bridge.cameraName()
        : g_bridge.probeAvailableCamera();

    obj.Set("running", g_bridge.isRunning());
    obj.Set("cmioConnected", g_bridge.isCMIOConnected());
    obj.Set("cameraName", Napi::String::New(env, camName.empty() ? "Virtual Camera" : camName));
    obj.Set("framesPushed", Napi::Number::New(env, static_cast<double>(g_bridge.framesPushed())));
    obj.Set("width", g_bridge.width());
    obj.Set("height", g_bridge.height());
    obj.Set("fps", g_bridge.fps());
    return obj;
}

Napi::Value ActivateExtension(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
#ifdef __APPLE__
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!g_sysext_delegate) {
            g_sysext_delegate = [[FaceShiftSysextDelegate alloc] init];
        }
        OSSystemExtensionRequest *req = [OSSystemExtensionRequest
            activationRequestForExtension:@"com.decart.camera.extension"
                                    queue:dispatch_get_main_queue()];
        req.delegate = g_sysext_delegate;
        [[OSSystemExtensionManager sharedManager] submitRequest:req];
        NSLog(@"[FaceShift] Submitted activation request for com.decart.camera.extension from %@", [[NSBundle mainBundle] bundlePath]);
    });
    return Napi::Boolean::New(env, true);
#else
    return Napi::Boolean::New(env, false);
#endif
}

Napi::Value DeactivateExtension(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
#ifdef __APPLE__
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!g_sysext_delegate) {
            g_sysext_delegate = [[FaceShiftSysextDelegate alloc] init];
        }
        OSSystemExtensionRequest *req = [OSSystemExtensionRequest
            deactivationRequestForExtension:@"com.decart.camera.extension"
                                      queue:dispatch_get_main_queue()];
        req.delegate = g_sysext_delegate;
        [[OSSystemExtensionManager sharedManager] submitRequest:req];
        NSLog(@"[FaceShift] Submitted deactivation request for com.decart.camera.extension");
    });
    return Napi::Boolean::New(env, true);
#else
    return Napi::Boolean::New(env, false);
#endif
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
    exports.Set("start", Napi::Function::New(env, Start));
    exports.Set("pushFrame", Napi::Function::New(env, PushFrame));
    exports.Set("stop", Napi::Function::New(env, Stop));
    exports.Set("getStatus", Napi::Function::New(env, GetStatus));
    exports.Set("activateExtension", Napi::Function::New(env, ActivateExtension));
    exports.Set("deactivateExtension", Napi::Function::New(env, DeactivateExtension));
    return exports;
}

NODE_API_MODULE(frame_bridge, Init)
