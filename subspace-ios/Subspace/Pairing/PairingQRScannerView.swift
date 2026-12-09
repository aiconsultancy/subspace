import AVFoundation
import SwiftUI
import VisionKit

/// In-app QR scanner sheet using VisionKit `DataScannerViewController` when supported,
/// with a clear fallback when camera hardware is unavailable (such as on the simulator).
struct PairingQRScannerView: View {
    let onScan: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var cameraAuthorisation = AVCaptureDevice.authorizationStatus(for: .video)

    var body: some View {
        NavigationStack {
            Group {
                if DataScannerViewController.isSupported && DataScannerViewController.isAvailable {
                    if cameraAuthorisation == .authorized {
                        DataScannerRepresentable { payload in
                            onScan(payload)
                            dismiss()
                        }
                        .ignoresSafeArea(edges: .bottom)
                        .accessibilityLabel("QR code camera viewfinder")
                    } else if cameraAuthorisation == .notDetermined {
                        VStack(spacing: 16) {
                            ProgressView()
                            Text("Requesting camera access…")
                                .font(.body)
                                .foregroundStyle(.secondary)
                        }
                        .padding()
                        .task {
                            let granted = await AVCaptureDevice.requestAccess(for: .video)
                            cameraAuthorisation = granted ? .authorized : .denied
                        }
                    } else {
                        ContentUnavailableView(
                            "Camera access needed",
                            systemImage: "camera.fill",
                            description: Text("Allow camera access for Subspace in Settings to scan QR codes, or use Paste link instead.")
                        )
                    }
                } else {
                    ContentUnavailableView(
                        "Camera scanner unavailable",
                        systemImage: "qrcode.viewfinder",
                        description: Text("QR scanning is not available on this device. Use Paste link instead.")
                    )
                }
            }
            .navigationTitle("Scan QR code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
            }
        }
    }
}

private struct DataScannerRepresentable: UIViewControllerRepresentable {
    let onScan: (String) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onScan: onScan)
    }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let controller = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            recognizesMultipleItems: false,
            isHighFrameRateTrackingEnabled: false,
            isPinchToZoomEnabled: true,
            isGuidanceEnabled: true,
            isHighlightingEnabled: true
        )
        controller.delegate = context.coordinator
        try? controller.startScanning()
        return controller
    }

    func updateUIViewController(_ uiViewController: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ uiViewController: DataScannerViewController, coordinator: Coordinator) {
        uiViewController.stopScanning()
    }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private let onScan: (String) -> Void
        private var hasDelivered = false

        init(onScan: @escaping (String) -> Void) {
            self.onScan = onScan
        }

        func dataScanner(
            _ dataScanner: DataScannerViewController,
            didAdd addedItems: [RecognizedItem],
            allItems: [RecognizedItem]
        ) {
            deliverFirstQR(from: addedItems, scanner: dataScanner)
        }

        func dataScanner(
            _ dataScanner: DataScannerViewController,
            didTapOn item: RecognizedItem
        ) {
            deliverFirstQR(from: [item], scanner: dataScanner)
        }

        private func deliverFirstQR(from items: [RecognizedItem], scanner: DataScannerViewController) {
            guard !hasDelivered else { return }
            for item in items {
                if case .barcode(let barcode) = item,
                   let payload = barcode.payloadStringValue,
                   !payload.isEmpty
                {
                    hasDelivered = true
                    scanner.stopScanning()
                    onScan(payload)
                    return
                }
            }
        }
    }
}
