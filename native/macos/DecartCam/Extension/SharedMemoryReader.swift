import Foundation
import os.log

private let logger = Logger(subsystem: "com.decart.camera.extension", category: "SharedMemory")

/// Frame data read from shared memory
struct SharedMemoryFrame {
    let width: UInt32
    let height: UInt32
    let frameCounter: UInt32
    let data: Data
}

/// Reads RGBA frames from a POSIX shared memory segment.
///
/// Shared memory layout:
/// ```
/// Offset 0-3:   uint32 magic (0xDECA4700)
/// Offset 4-7:   uint32 width
/// Offset 8-11:  uint32 height
/// Offset 12-15: uint32 frame_counter
/// Offset 16-19: uint32 format (0 = RGBA)
/// Offset 20-23: uint32 reserved
/// Offset 24-27: uint32 reserved
/// Offset 28-31: uint32 reserved
/// Offset 32+:   RGBA pixel data (width * height * 4 bytes)
/// ```
class SharedMemoryReader {

    private static let shmName = "/decart_vcam_frames"
    private static let headerSize = 32
    private static let magicValue: UInt32 = 0xDECA4700
    private static let formatRGBA: UInt32 = 0

    // Maximum supported resolution to cap mmap size
    private static let maxWidth: UInt32 = 3840
    private static let maxHeight: UInt32 = 2160
    private static let maxShmSize = headerSize + Int(maxWidth) * Int(maxHeight) * 4

    private typealias ShmOpenFn = @convention(c) (UnsafePointer<CChar>, Int32, mode_t) -> Int32
    private static let shmOpenFn: ShmOpenFn? = {
        guard let sym = dlsym(dlopen(nil, RTLD_NOW), "shm_open") else { return nil }
        return unsafeBitCast(sym, to: ShmOpenFn.self)
    }()

    private var _fd: Int32 = -1
    private var _mappedMemory: UnsafeMutableRawPointer?
    private var _mappedSize: Int = 0
    private var _lastFrameCounter: UInt32 = 0
    private var _isConnected = false

    deinit {
        disconnect()
    }

    // MARK: - Connection

    /// Attempts to connect to the shared memory segment.
    /// Returns true if the connection was successful or already connected.
    @discardableResult
    func connect() -> Bool {
        guard !_isConnected else { return true }

        // Open the shared memory segment (read-only)
        guard let openFn = SharedMemoryReader.shmOpenFn else {
            logger.error("shm_open symbol not found")
            return false
        }
        let fd = openFn(SharedMemoryReader.shmName, O_RDONLY, 0)
        guard fd >= 0 else {
            // This is expected when the Electron app hasn't started writing yet
            return false
        }

        _fd = fd

        // Get the size of the shared memory segment
        var stat = stat()
        guard fstat(fd, &stat) == 0 else {
            logger.error("Failed to stat shared memory: \(errno)")
            close(fd)
            _fd = -1
            return false
        }

        let shmSize = Int(stat.st_size)
        guard shmSize >= SharedMemoryReader.headerSize else {
            logger.error("Shared memory too small: \(shmSize) bytes")
            close(fd)
            _fd = -1
            return false
        }

        // Limit the mapping size
        let mapSize = min(shmSize, SharedMemoryReader.maxShmSize)

        // Map the shared memory
        let mapped = mmap(nil, mapSize, PROT_READ, MAP_SHARED, fd, 0)
        guard mapped != MAP_FAILED else {
            logger.error("Failed to mmap shared memory: \(errno)")
            close(fd)
            _fd = -1
            return false
        }

        _mappedMemory = mapped
        _mappedSize = mapSize
        _isConnected = true

        logger.info("Connected to shared memory segment '\(SharedMemoryReader.shmName)' (\(mapSize) bytes)")
        return true
    }

    /// Disconnects from the shared memory segment.
    func disconnect() {
        if let mapped = _mappedMemory, _mappedSize > 0 {
            munmap(mapped, _mappedSize)
            _mappedMemory = nil
            _mappedSize = 0
        }

        if _fd >= 0 {
            close(_fd)
            _fd = -1
        }

        _isConnected = false
    }

    // MARK: - Frame Reading

    /// Reads the latest frame from shared memory.
    /// Returns nil if no valid frame is available or if the shared memory is not connected.
    func readFrame() -> SharedMemoryFrame? {
        // Try to connect if not already connected
        if !_isConnected {
            guard connect() else { return nil }
        }

        guard let memory = _mappedMemory else { return nil }

        // Read header fields
        let magic = memory.load(fromByteOffset: 0, as: UInt32.self)
        guard magic == SharedMemoryReader.magicValue else {
            logger.debug("Invalid magic: 0x\(String(magic, radix: 16))")
            // The shared memory may have been recreated; try reconnecting
            disconnect()
            return nil
        }

        let width = memory.load(fromByteOffset: 4, as: UInt32.self)
        let height = memory.load(fromByteOffset: 8, as: UInt32.self)
        let frameCounter = memory.load(fromByteOffset: 12, as: UInt32.self)
        let format = memory.load(fromByteOffset: 16, as: UInt32.self)

        // Validate dimensions
        guard width > 0, width <= SharedMemoryReader.maxWidth,
              height > 0, height <= SharedMemoryReader.maxHeight else {
            logger.error("Invalid dimensions: \(width)x\(height)")
            return nil
        }

        // Validate format
        guard format == SharedMemoryReader.formatRGBA else {
            logger.error("Unsupported format: \(format)")
            return nil
        }

        // Check if this is a new frame
        guard frameCounter != _lastFrameCounter else {
            // Same frame as before — still return it so the stream has data,
            // but callers could optimize by caching
            let dataSize = Int(width) * Int(height) * 4
            let requiredSize = SharedMemoryReader.headerSize + dataSize
            guard _mappedSize >= requiredSize else {
                logger.error("Shared memory too small for frame: need \(requiredSize), have \(self._mappedSize)")
                return nil
            }

            let dataPtr = memory.advanced(by: SharedMemoryReader.headerSize)
            let data = Data(bytes: dataPtr, count: dataSize)

            return SharedMemoryFrame(
                width: width,
                height: height,
                frameCounter: frameCounter,
                data: data
            )
        }

        // New frame available
        let dataSize = Int(width) * Int(height) * 4
        let requiredSize = SharedMemoryReader.headerSize + dataSize

        guard _mappedSize >= requiredSize else {
            logger.error("Shared memory too small for frame: need \(requiredSize), have \(self._mappedSize)")
            // May need to remap with a larger size
            disconnect()
            return nil
        }

        let dataPtr = memory.advanced(by: SharedMemoryReader.headerSize)
        let data = Data(bytes: dataPtr, count: dataSize)

        _lastFrameCounter = frameCounter

        return SharedMemoryFrame(
            width: width,
            height: height,
            frameCounter: frameCounter,
            data: data
        )
    }
}
