#pragma once

#include <windows.h>
#include <cstdint>
#include <string>

/**
 * Shared memory layout for Windows virtual camera frame transport.
 * Compatible with the macOS layout:
 *
 * Offset 0-3:   uint32 magic (0xDECA4700)
 * Offset 4-7:   uint32 width
 * Offset 8-11:  uint32 height
 * Offset 12-15: uint32 frame_counter
 * Offset 16-19: uint32 format (0 = RGBA)
 * Offset 20-31: reserved
 * Offset 32+:   RGBA pixel data (width * height * 4 bytes)
 */

namespace Decart {

constexpr const wchar_t* SHM_MAPPING_NAME = L"Local\\DecartVCamFrames";
constexpr const wchar_t* MUTEX_NAME = L"Local\\DecartVCamMutex";
constexpr uint32_t MAGIC = 0xDECA4700;
constexpr size_t HEADER_SIZE = 32;

#pragma pack(push, 1)
struct FrameHeader {
    uint32_t magic;
    uint32_t width;
    uint32_t height;
    uint32_t frame_counter;
    uint32_t format;
    uint32_t reserved[3];
};
#pragma pack(pop)

static_assert(sizeof(FrameHeader) == HEADER_SIZE, "Header must be 32 bytes");

class SharedMemoryWriter {
public:
    SharedMemoryWriter() = default;
    ~SharedMemoryWriter() { close(); }

    bool open(uint32_t width, uint32_t height) {
        close();

        width_ = width;
        height_ = height;
        frame_size_ = width * height * 4;
        total_size_ = HEADER_SIZE + frame_size_;

        mapping_ = CreateFileMappingW(
            INVALID_HANDLE_VALUE,
            nullptr,
            PAGE_READWRITE,
            0,
            static_cast<DWORD>(total_size_),
            SHM_MAPPING_NAME
        );

        if (!mapping_) return false;

        view_ = MapViewOfFile(mapping_, FILE_MAP_ALL_ACCESS, 0, 0, total_size_);
        if (!view_) {
            CloseHandle(mapping_);
            mapping_ = nullptr;
            return false;
        }

        mutex_ = CreateMutexW(nullptr, FALSE, MUTEX_NAME);

        // Initialize header
        auto* header = reinterpret_cast<FrameHeader*>(view_);
        header->magic = MAGIC;
        header->width = width;
        header->height = height;
        header->frame_counter = 0;
        header->format = 0;
        memset(header->reserved, 0, sizeof(header->reserved));

        // Clear to black
        memset(static_cast<uint8_t*>(view_) + HEADER_SIZE, 0, frame_size_);

        return true;
    }

    bool writeFrame(const uint8_t* rgba_data, size_t len) {
        if (!view_ || len < frame_size_) return false;

        if (mutex_) WaitForSingleObject(mutex_, INFINITE);

        auto* header = reinterpret_cast<FrameHeader*>(view_);
        uint8_t* dst = static_cast<uint8_t*>(view_) + HEADER_SIZE;

        // Copy RGBA
        memcpy(dst, rgba_data, frame_size_);

        header->frame_counter++;

        if (mutex_) ReleaseMutex(mutex_);
        return true;
    }

    void close() {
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
    }

private:
    HANDLE mapping_ = nullptr;
    HANDLE mutex_ = nullptr;
    void* view_ = nullptr;
    size_t total_size_ = 0;
    size_t frame_size_ = 0;
    uint32_t width_ = 0;
    uint32_t height_ = 0;
};

} // namespace Decart

