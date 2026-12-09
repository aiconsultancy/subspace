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
        lock.lock()
        guard !finished else {
            lock.unlock()
            return
        }
        finished = true
        let continuation = self.continuation
        self.continuation = nil
        lock.unlock()
        continuation?.resume(with: result)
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
        onCancel()
        state.finish(.failure(CancellationError()))
    }
}

/// Task 09 uses this wrapper instead of calling the generated binding directly.
func deviceCertificate(signer: any DeviceKeySigner) async throws -> String {
    let cancellation = Cancellation()
    return try await cancellableCall(onCancel: { cancellation.cancel() }) {
        try await createDeviceCertificate(signer: signer, cancellation: cancellation)
    }
}
