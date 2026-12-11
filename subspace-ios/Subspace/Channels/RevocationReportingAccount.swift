import Foundation

/// Reports a device revocation seen by the account's signed calls, then passes the error on
/// (REQ-09). The report only asks for the identity check; it never clears anything itself.
struct RevocationReportingAccount: ChannelsAccount {
    let base: any ChannelsAccount
    let onDeviceRevoked: @MainActor () -> Void

    func servers(memberID: String) async throws -> [CoreIrcServer] {
        do {
            return try await base.servers(memberID: memberID)
        } catch {
            await report(error)
            throw error
        }
    }

    func login(endpoint: String) async throws -> ManagedIrcLogin {
        do {
            return try await base.login(endpoint: endpoint)
        } catch {
            await report(error)
            throw error
        }
    }

    func forget(endpoint: String) {
        base.forget(endpoint: endpoint)
    }

    private func report(_ error: any Error) async {
        guard case ServiceError.DeviceRevoked = error else { return }
        await MainActor.run { onDeviceRevoked() }
    }
}
