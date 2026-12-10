import AVFoundation
import XCTest
@testable import Subspace

final class PairingScannerTests: XCTestCase {
    func testDeniedOrRestrictedCameraAccessIsReportedEvenWhenTheScannerIsUnavailable() {
        // DataScannerViewController.isAvailable is false while access is denied, so it must not
        // be consulted before the authorisation status.
        for status in [AVAuthorizationStatus.denied, .restricted] {
            XCTAssertEqual(
                PairingScanner.availability(isSupported: true, authorisation: status, isAvailable: { false }),
                .accessDenied
            )
        }
    }

    func testScannerAvailabilityFollowsSupportThenAuthorisationThenAvailability() {
        XCTAssertEqual(
            PairingScanner.availability(isSupported: false, authorisation: .authorized, isAvailable: { true }),
            .unsupported
        )
        XCTAssertEqual(
            PairingScanner.availability(isSupported: true, authorisation: .notDetermined, isAvailable: { false }),
            .requestAccess
        )
        XCTAssertEqual(
            PairingScanner.availability(isSupported: true, authorisation: .authorized, isAvailable: { false }),
            .unavailable
        )
        XCTAssertEqual(
            PairingScanner.availability(isSupported: true, authorisation: .authorized, isAvailable: { true }),
            .ready
        )
    }

    func testOnlyPairingLinksAreAcceptedFromAScannedCode() {
        XCTAssertTrue(PairingScanner.isPairingLink(pairingTestLink()))
        XCTAssertTrue(PairingScanner.isPairingLink("  subspace://pair#v=2&api=https%3A%2F%2Fapi.example.test\n"))
        // The Rust parser matches the scheme and host with exact case, so the scanner does too.
        XCTAssertFalse(PairingScanner.isPairingLink("SUBSPACE://PAIR#v=1&api=https%3A%2F%2Fapi.example.test"))
        XCTAssertFalse(PairingScanner.isPairingLink("Subspace://pair#v=1"))
        XCTAssertFalse(PairingScanner.isPairingLink("https://www.example.test/menu"))
        XCTAssertFalse(PairingScanner.isPairingLink("subspace://other#x"))
        XCTAssertFalse(PairingScanner.isPairingLink(""))
    }
}
