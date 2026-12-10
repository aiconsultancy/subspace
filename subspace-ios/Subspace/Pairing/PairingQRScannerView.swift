import AVFoundation
import SwiftUI
import VisionKit

/// Decisions behind the in-app scanner, kept free of UIKit so they can be tested.
enum PairingScanner {
    enum Availability: Equatable {
        case unsupported
        case requestAccess
        case accessDenied
        case unavailable
        case ready
    }

    /// Support first, then camera authorisation, and availability only once authorised:
    /// `DataScannerViewController.isAvailable` is false while access is denied.
    static func availability(
        isSupported: Bool,
        authorisation: AVAuthorizationStatus,
        isAvailable: () -> Bool
    ) -> Availability {
        guard isSupported else { return .unsupported }
        switch authorisation {
        case .notDetermined:
            return .requestAccess
        case .authorized:
            return isAvailable() ? .ready : .unavailable
        case .denied, .restricted:
            return .accessDenied
        @unknown default:
            return .accessDenied
        }
    }

    /// Whether a scanned code is a Subspace pairing link; anything else keeps the scanner open.
    static func isPairingLink(_ payload: String) -> Bool {
        payload.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .hasPrefix("subspace://pair#")
    }
}

/// In-app QR scanner sheet using VisionKit `DataScannerViewController` when supported,
/// with clear fallbacks for missing hardware and denied camera access.
struct PairingQRScannerView: View {
    let onScan: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var cameraAuthorisation = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var scanningFailed = false
    @State private var rejectedCode = false

    var body: some View {
        NavigationStack {
            content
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

    @ViewBuilder
    private var content: some View {
        switch PairingScanner.availability(
            isSupported: DataScannerViewController.isSupported,
            authorisation: cameraAuthorisation,
            isAvailable: { DataScannerViewController.isAvailable }
        ) {
        case .ready where scanningFailed:
            ContentUnavailableView(
                "Camera could not start",
                systemImage: "camera.badge.ellipsis",
                description: Text("The camera could not start scanning. Close this and try again, or use Paste link instead.")
            )
        case .ready:
            DataScannerRepresentable(
                onScan: { payload in
                    onScan(payload)
                    dismiss()
                },
                onRejected: { rejectedCode = true },
                onStartFailure: { scanningFailed = true }
            )
            .ignoresSafeArea(edges: .bottom)
            .accessibilityLabel("QR code camera viewfinder")
            .overlay(alignment: .bottom) {
                if rejectedCode {
                    Text("That QR code is not a Subspace pairing link.")
                        .font(.subheadline)
                        .padding(12)
                        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
                        .padding()
                        .accessibilityIdentifier("pairing.scannerRejectedText")
                }
            }
        case .requestAccess:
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
        case .accessDenied:
            ContentUnavailableView(
                "Camera access needed",
                systemImage: "camera.fill",
                description: Text("Allow camera access for Subspace in Settings to scan QR codes, or use Paste link instead.")
            )
        case .unavailable, .unsupported:
            ContentUnavailableView(
                "Camera scanner unavailable",
                systemImage: "qrcode.viewfinder",
                description: Text("QR scanning is not available on this device. Use Paste link instead.")
            )
        }
    }
}

/// Hosts the scanner and starts scanning only once it is on screen.
private final class ScannerHostController: UIViewController {
    let scanner: DataScannerViewController
    var onStartFailure: () -> Void = {}

    init(scanner: DataScannerViewController) {
        self.scanner = scanner
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        addChild(scanner)
        scanner.view.frame = view.bounds
        scanner.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(scanner.view)
        scanner.didMove(toParent: self)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !scanner.isScanning else { return }
        do {
            try scanner.startScanning()
        } catch {
            onStartFailure()
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        scanner.stopScanning()
    }
}

private struct DataScannerRepresentable: UIViewControllerRepresentable {
    let onScan: (String) -> Void
    let onRejected: () -> Void
    let onStartFailure: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onScan: onScan, onRejected: onRejected)
    }

    func makeUIViewController(context: Context) -> ScannerHostController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            recognizesMultipleItems: false,
            isHighFrameRateTrackingEnabled: false,
            isPinchToZoomEnabled: true,
            isGuidanceEnabled: true,
            isHighlightingEnabled: true
        )
        scanner.delegate = context.coordinator
        let host = ScannerHostController(scanner: scanner)
        host.onStartFailure = onStartFailure
        return host
    }

    func updateUIViewController(_ uiViewController: ScannerHostController, context: Context) {}

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private let onScan: (String) -> Void
        private let onRejected: () -> Void
        private var hasDelivered = false

        init(onScan: @escaping (String) -> Void, onRejected: @escaping () -> Void) {
            self.onScan = onScan
            self.onRejected = onRejected
        }

        func dataScanner(
            _ dataScanner: DataScannerViewController,
            didAdd addedItems: [RecognizedItem],
            allItems: [RecognizedItem]
        ) {
            deliverFirstPairingLink(from: addedItems, scanner: dataScanner)
        }

        func dataScanner(
            _ dataScanner: DataScannerViewController,
            didTapOn item: RecognizedItem
        ) {
            deliverFirstPairingLink(from: [item], scanner: dataScanner)
        }

        private func deliverFirstPairingLink(from items: [RecognizedItem], scanner: DataScannerViewController) {
            guard !hasDelivered else { return }
            for item in items {
                guard case .barcode(let barcode) = item,
                      let payload = barcode.payloadStringValue,
                      !payload.isEmpty
                else {
                    continue
                }
                guard PairingScanner.isPairingLink(payload) else {
                    // Another kind of QR code: say so and keep scanning.
                    onRejected()
                    continue
                }
                hasDelivered = true
                scanner.stopScanning()
                onScan(payload)
                return
            }
        }
    }
}
