import Foundation

/// Bridges Swift cancellation to a blocking operation which cannot be stopped.
/// The operation's eventual result is discarded after cancellation.
private final class CallState<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Value, any Error>?
    private var finished = false

    func install(_ continuation: CheckedContinuation<Value, any Error>) -> Bool {
        lock.lock()
        if finished {
            lock.unlock()
            continuation.resume(throwing: CancellationError())
            return false
        }
        self.continuation = continuation
        lock.unlock()
        return true
    }

    func finish(_ result: Result<Value, any Error>) {
        claim()?.resume(with: result)
    }

    /// Marks the call finished and hands back the waiting continuation, if
    /// this is the first result and one is installed. The caller resumes it.
    /// A call finished before `install` throws `CancellationError` there.
    func claim() -> CheckedContinuation<Value, any Error>? {
        lock.lock()
        defer { lock.unlock() }
        guard !finished else { return nil }
        finished = true
        let continuation = self.continuation
        self.continuation = nil
        return continuation
    }
}

func cancellableCall<Value: Sendable>(
    onCancel: @escaping @Sendable () -> Void,
    _ operation: @escaping @Sendable () async throws -> Value
) async throws -> Value {
    let state = CallState<Value>()
    return try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { continuation in
            guard state.install(continuation) else { return }
            Task {
                do {
                    state.finish(.success(try await operation()))
                } catch {
                    state.finish(.failure(error))
                }
            }
        }
    } onCancel: {
        // Claim the result first, then stop Rust from starting queued work,
        // and only then resume the caller: a slot that opens in between
        // must not start an operation nobody is waiting for.
        let continuation = state.claim()
        onCancel()
        continuation?.resume(throwing: CancellationError())
    }
}

/// Task 09 uses this wrapper instead of calling the generated binding directly.
func deviceCertificate(signer: any DeviceKeySigner) async throws -> String {
    let cancellation = Cancellation()
    return try await cancellableCall(onCancel: { cancellation.cancel() }) {
        try await createDeviceCertificate(signer: signer, cancellation: cancellation)
    }
}

/// Task 09: read the profile without retrying.
func pairingProfile(api: any PairingApiProtocol) async throws -> PairingReply {
    let cancellation = Cancellation()
    return try await cancellableCall(onCancel: { cancellation.cancel() }) {
        try await api.profile(cancellation: cancellation)
    }
}

/// Task 09: a cancelled redemption may still have committed on the server.
func pairingRedeem(
    api: any PairingApiProtocol, secrets: PairingSecrets, certificate: String, label: String
) async throws -> PairingReply {
    let cancellation = Cancellation()
    return try await cancellableCall(onCancel: { cancellation.cancel() }) {
        try await api.redeem(
            secrets: secrets, certificate: certificate, label: label, cancellation: cancellation
        )
    }
}

/// Task 09: confirm once with a newly signed token.
func pairingConfirm(
    api: any PairingApiProtocol, signer: any DeviceKeySigner, certificate: String, audience: String
) async throws -> PairingReply {
    let cancellation = Cancellation()
    return try await cancellableCall(onCancel: { cancellation.cancel() }) {
        try await api.confirm(
            signer: signer, certificate: certificate, audience: audience, cancellation: cancellation
        )
    }
}

func loadIssueGroups(api: any IssuesClientProtocol, filters: CoreIssueFilters) async throws -> [CoreIssueGroup] {
    let cancellation = Cancellation()
    return try await cancellableCall(onCancel: { cancellation.cancel() }) {
        try await api.listIssues(filters: filters, cancellation: cancellation)
    }
}

func loadIssuePage(
    api: any IssuesClientProtocol, filters: CoreIssueFilters, groupKey: String, cursor: String?
) async throws -> CoreIssuePage {
    let cancellation = Cancellation()
    return try await cancellableCall(onCancel: { cancellation.cancel() }) {
        try await api.issuePage(filters: filters, groupKey: groupKey, cursor: cursor, cancellation: cancellation)
    }
}

func loadIssueDetail(api: any IssuesClientProtocol, reference: String) async throws -> CoreIssueDetail {
    let cancellation = Cancellation()
    return try await cancellableCall(onCancel: { cancellation.cancel() }) {
        try await api.issueDetail(reference: reference, cancellation: cancellation)
    }
}

func loadIrcCredential(api: any IssuesClientProtocol, endpoint: String) async throws -> ManagedIrcCredential {
    let cancellation = Cancellation()
    return try await cancellableCall(onCancel: { cancellation.cancel() }) {
        try await api.ircCredential(endpoint: endpoint, cancellation: cancellation)
    }
}
