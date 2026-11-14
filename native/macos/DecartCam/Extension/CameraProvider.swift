import Foundation
import CoreMediaIO
import os.log

private let logger = Logger(subsystem: "com.decart.camera.extension", category: "Provider")

class CameraProviderSource: NSObject, CMIOExtensionProviderSource {

    private(set) var provider: CMIOExtensionProvider!
    private var deviceSource: CameraDeviceSource!

    init(clientQueue: DispatchQueue?) {
        super.init()
        
        self.provider = CMIOExtensionProvider(source: self, clientQueue: clientQueue)
        
        deviceSource = CameraDeviceSource()
        
        do {
            try provider.addDevice(deviceSource.device)
            logger.info("Successfully added Decart Camera device to provider")
        } catch {
            logger.error("Failed to add device: \(error.localizedDescription)")
        }
    }

    // MARK: - CMIOExtensionProviderSource

    var availableProperties: Set<CMIOExtensionProperty> {
        return [.providerManufacturer]
    }

    func providerProperties(forProperties properties: Set<CMIOExtensionProperty>) throws -> CMIOExtensionProviderProperties {
        let providerProperties = CMIOExtensionProviderProperties(dictionary: [:])
        if properties.contains(.providerManufacturer) {
            providerProperties.manufacturer = "Decart"
        }
        return providerProperties
    }

    func setProviderProperties(_ providerProperties: CMIOExtensionProviderProperties) throws {
        // Read-only provider
    }

    func connect(to client: CMIOExtensionClient) throws {
        logger.info("Client connected: \(client.description)")
    }

    func disconnect(from client: CMIOExtensionClient) {
        logger.info("Client disconnected: \(client.description)")
    }
}
