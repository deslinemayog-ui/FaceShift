import Foundation
import CoreMediaIO
import CoreVideo
import os.log

private let logger = Logger(subsystem: "com.decart.camera.extension", category: "Device")
private let kFaceShiftVirtualTransportType: UInt32 = 0x76697274 // 'virt'

class CameraDeviceSource: NSObject, CMIOExtensionDeviceSource {

    private(set) var device: CMIOExtensionDevice!
    private var _streamSource: CameraStreamSource!
    private var _streamSink: CameraStreamSink!
    private var _streamingCounter: UInt32 = 0
    private var _streamingSinkCounter: UInt32 = 0

    private let _timerQueue = DispatchQueue(label: "com.decart.camera.timer", qos: .userInteractive)
    private var _placeholderTimer: DispatchSourceTimer?
    private var _consumeBufferTimer: DispatchSourceTimer?

    private let _width: Int32 = 1920
    private let _height: Int32 = 1080
    private let _frameRate: Int32 = 30
    private var _videoDescription: CMFormatDescription!
    private var _placeholderBuffer: CVPixelBuffer?

    override init() {
        super.init()

        // Fixed deterministic UUIDs so macOS remembers the device across restarts
        let deviceID = UUID(uuidString: "7B3E8C10-5D86-4F2A-9B1C-100000000001") ?? UUID()
        let sourceID = UUID(uuidString: "7B3E8C10-5D86-4F2A-9B1C-100000000002") ?? UUID()
        let sinkID   = UUID(uuidString: "7B3E8C10-5D86-4F2A-9B1C-100000000003") ?? UUID()

        self.device = CMIOExtensionDevice(
            localizedName: "FaceShift Camera",
            deviceID: deviceID,
            legacyDeviceID: nil,
            source: self
        )

        CMVideoFormatDescriptionCreate(
            allocator: kCFAllocatorDefault,
            codecType: kCVPixelFormatType_32BGRA,
            width: _width,
            height: _height,
            extensions: nil,
            formatDescriptionOut: &_videoDescription
        )

        let streamFormat = CMIOExtensionStreamFormat(
            formatDescription: _videoDescription,
            maxFrameDuration: CMTime(value: 1, timescale: _frameRate),
            minFrameDuration: CMTime(value: 1, timescale: _frameRate),
            validFrameDurations: nil
        )

        _streamSource = CameraStreamSource(
            localizedName: "FaceShift Camera Stream Source",
            streamID: sourceID,
            streamFormat: streamFormat,
            device: device
        )

        _streamSink = CameraStreamSink(
            localizedName: "FaceShift Camera Stream Sink",
            streamID: sinkID,
            streamFormat: streamFormat,
            device: device
        )

        do {
            try device.addStream(_streamSource.stream)
            try device.addStream(_streamSink.stream)
            logger.info("Successfully added Source and Sink streams to FaceShift Camera")
        } catch {
            logger.error("Failed to add streams: \(error.localizedDescription)")
        }
    }

    // MARK: - CMIOExtensionDeviceSource

    var availableProperties: Set<CMIOExtensionProperty> {
        return [.deviceTransportType, .deviceModel]
    }

    func deviceProperties(forProperties properties: Set<CMIOExtensionProperty>) throws -> CMIOExtensionDeviceProperties {
        let deviceProperties = CMIOExtensionDeviceProperties(dictionary: [:])
        if properties.contains(.deviceTransportType) {
            deviceProperties.transportType = Int(kFaceShiftVirtualTransportType)
        }
        if properties.contains(.deviceModel) {
            deviceProperties.model = "FaceShift Virtual Camera"
        }
        return deviceProperties
    }

    func setDeviceProperties(_ deviceProperties: CMIOExtensionDeviceProperties) throws {}

    // MARK: - Source & Sink Streaming Lifecycle

    private func createPlaceholderBuffer() -> CVPixelBuffer? {
        if let existing = _placeholderBuffer { return existing }
        var pb: CVPixelBuffer?
        let attrs: [String: Any] = [
            kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any]
        ]
        guard CVPixelBufferCreate(
            kCFAllocatorDefault,
            Int(_width),
            Int(_height),
            kCVPixelFormatType_32BGRA,
            attrs as CFDictionary,
            &pb
        ) == kCVReturnSuccess, let buffer = pb else {
            return nil
        }

        CVPixelBufferLockBaseAddress(buffer, [])
        if let base = CVPixelBufferGetBaseAddress(buffer) {
            let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
            let ptr = base.assumingMemoryBound(to: UInt8.self)
            for y in 0..<Int(_height) {
                for x in 0..<Int(_width) {
                    let offset = y * bytesPerRow + x * 4
                    ptr[offset + 0] = 19 // B (#060813 dark studio background)
                    ptr[offset + 1] = 8  // G
                    ptr[offset + 2] = 6  // R
                    ptr[offset + 3] = 255
                }
            }
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        _placeholderBuffer = buffer
        return buffer
    }

    private func emitPlaceholderFrame() {
        guard _streamingSinkCounter == 0, let pb = createPlaceholderBuffer() else { return }
        let now = CMClockGetTime(CMClockGetHostTimeClock())
        var timing = CMSampleTimingInfo(
            duration: CMTime(value: 1, timescale: _frameRate),
            presentationTimeStamp: now,
            decodeTimeStamp: .invalid
        )
        var sbuf: CMSampleBuffer?
        if CMSampleBufferCreateReadyWithImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pb,
            formatDescription: _videoDescription,
            sampleTiming: &timing,
            sampleBufferOut: &sbuf
        ) == noErr, let sampleBuffer = sbuf {
            _streamSource.stream.send(
                sampleBuffer,
                discontinuity: [],
                hostTimeInNanoseconds: UInt64(now.seconds * Double(NSEC_PER_SEC))
            )
        }
    }

    var sinkStarted = false
    var lastTimingInfo = CMSampleTimingInfo()

    private func consumeBuffer(_ client: CMIOExtensionClient) {
        guard sinkStarted else { return }
        _streamSink.stream.consumeSampleBuffer(from: client) { [weak self] sbuf, seq, discontinuity, hasMoreSamples, error in
            guard let self = self else { return }
            if error != nil { return }
            if let sbuf = sbuf {
                let now = CMClockGetTime(CMClockGetHostTimeClock())
                let hostTimeNs = UInt64(now.seconds * Double(NSEC_PER_SEC))
                if self._streamingCounter > 0 {
                    self._streamSource.stream.send(
                        sbuf,
                        discontinuity: [],
                        hostTimeInNanoseconds: hostTimeNs
                    )
                }
                let output = CMIOExtensionScheduledOutput(
                    sequenceNumber: seq,
                    hostTimeInNanoseconds: hostTimeNs
                )
                self._streamSink.stream.notifyScheduledOutputChanged(output)
            }
        }
    }

    func startStreaming() {
        _streamingCounter += 1
        guard _streamingCounter == 1 else { return }

        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: _timerQueue)
        timer.schedule(deadline: .now(), repeating: 1.0 / Double(_frameRate), leeway: .seconds(0))
        timer.setEventHandler { [weak self] in
            self?.emitPlaceholderFrame()
        }
        timer.resume()
        _placeholderTimer = timer
    }

    func stopStreaming() {
        if _streamingCounter > 1 {
            _streamingCounter -= 1
        } else {
            _streamingCounter = 0
            _placeholderTimer?.cancel()
            _placeholderTimer = nil
        }
    }

    func startStreamingSink(client: CMIOExtensionClient) {
        _streamingSinkCounter += 1
        sinkStarted = true

        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: _timerQueue)
        timer.schedule(deadline: .now(), repeating: 1.0 / (Double(_frameRate) * 3.0), leeway: .seconds(0))
        timer.setEventHandler { [weak self] in
            self?.consumeBuffer(client)
        }
        timer.resume()
        _consumeBufferTimer = timer
    }

    func stopStreamingSink() {
        sinkStarted = false
        if _streamingSinkCounter > 1 {
            _streamingSinkCounter -= 1
        } else {
            _streamingSinkCounter = 0
            _consumeBufferTimer?.cancel()
            _consumeBufferTimer = nil
        }
    }
}
