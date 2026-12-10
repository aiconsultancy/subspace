pub mod channels;

use std::sync::Arc;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use subspace_api_client::pairing_link::{
    PairingLink as SharedPairingLink, PairingLinkError as SharedError,
};

mod issues;
mod pairing;
mod services;

// REQ-12: no request may reach a log. ureq-proto writes the raw request,
// bearer token included, at trace level; the `max_level_debug` feature of
// `log` compiles every trace call out of the app, and this keeps it that way.
const _: () = assert!(
    log::STATIC_MAX_LEVEL as usize <= log::LevelFilter::Debug as usize,
    "trace logging must stay compiled out of the mobile core"
);

uniffi::setup_scaffolding!();

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum DeviceKeyError {
    #[error("Device key unavailable")]
    Unavailable,
}

impl From<uniffi::UnexpectedUniFFICallbackError> for DeviceKeyError {
    fn from(_: uniffi::UnexpectedUniFFICallbackError) -> Self {
        Self::Unavailable
    }
}

/// Swift owns the key and returns an uncompressed SEC1 P-256 public key and
/// a 64-byte JWS signature. Implementations must not expose the private key.
#[uniffi::export(callback_interface)]
pub trait DeviceKeySigner: Send + Sync {
    fn public_key(&self) -> Result<Vec<u8>, DeviceKeyError>;
    fn sign(&self, message: Vec<u8>) -> Result<Vec<u8>, DeviceKeyError>;
}

#[derive(uniffi::Object)]
pub struct Cancellation {
    cancelled: AtomicBool,
    notify: tokio::sync::Notify,
}

#[uniffi::export]
impl Cancellation {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            cancelled: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        })
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_one();
    }
}

struct SignerAdapter(Box<dyn DeviceKeySigner>);

impl subspace_api_client::device_token::DeviceSigner for SignerAdapter {
    fn algorithm(&self) -> subspace_api_client::device_token::Algorithm {
        subspace_api_client::device_token::Algorithm::P256
    }

    fn public_key(&self) -> Result<Vec<u8>, subspace_api_client::Error> {
        self.0
            .public_key()
            .map_err(|_| subspace_api_client::Error::SigningFailed)
    }

    fn sign(&self, message: &[u8]) -> Result<Vec<u8>, subspace_api_client::Error> {
        self.0
            .sign(message.to_vec())
            .map_err(|_| subspace_api_client::Error::SigningFailed)
    }
}

/// Create the public certificate for task 09's pending identity. Synchronous
/// hardware signing runs on the core's blocking pool. Swift callers must use
/// the cancellation adapter; it discards the result without interrupting
/// signing already under way.
#[uniffi::export]
pub async fn create_device_certificate(
    signer: Box<dyn DeviceKeySigner>,
    cancellation: Arc<Cancellation>,
) -> Result<String, DeviceKeyError> {
    run_blocking(cancellation, move || {
        subspace_api_client::device_token::certificate(&SignerAdapter(signer))
            .map_err(|_| DeviceKeyError::Unavailable)
    })
    .await
}

const BLOCKING_LIMIT: usize = 4;

struct BlockingExecutor {
    runtime: Option<tokio::runtime::Runtime>,
    admission: Arc<tokio::sync::Semaphore>,
}

impl BlockingExecutor {
    fn new() -> Result<Arc<Self>, DeviceKeyError> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .max_blocking_threads(BLOCKING_LIMIT)
            .build()
            .map_err(|_| DeviceKeyError::Unavailable)?;
        Ok(Arc::new(Self {
            runtime: Some(runtime),
            admission: Arc::new(tokio::sync::Semaphore::new(BLOCKING_LIMIT)),
        }))
    }
}

impl Drop for BlockingExecutor {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
    }
}

fn blocking_executor() -> Result<Arc<BlockingExecutor>, DeviceKeyError> {
    static EXECUTOR: OnceLock<Result<Arc<BlockingExecutor>, ()>> = OnceLock::new();
    EXECUTOR
        .get_or_init(|| BlockingExecutor::new().map_err(|_| ()))
        .as_ref()
        .map(Arc::clone)
        .map_err(|_| DeviceKeyError::Unavailable)
}

async fn run_blocking<T: Send + 'static>(
    cancellation: Arc<Cancellation>,
    work: impl FnOnce() -> Result<T, DeviceKeyError> + Send + 'static,
) -> Result<T, DeviceKeyError> {
    run_blocking_on(blocking_executor()?, cancellation, work).await
}

async fn run_blocking_on<T: Send + 'static>(
    executor: Arc<BlockingExecutor>,
    cancellation: Arc<Cancellation>,
    work: impl FnOnce() -> Result<T, DeviceKeyError> + Send + 'static,
) -> Result<T, DeviceKeyError> {
    let admission = Arc::clone(&executor.admission);
    if cancellation.cancelled.load(Ordering::SeqCst) {
        return Err(DeviceKeyError::Unavailable);
    }
    let permit = tokio::select! {
        permit = admission.acquire_owned() => permit.map_err(|_| DeviceKeyError::Unavailable)?,
        _ = cancellation.notify.notified() => return Err(DeviceKeyError::Unavailable),
    };
    executor
        .runtime
        .as_ref()
        .expect("taken only in Drop")
        .spawn_blocking(move || {
            let _permit = permit;
            if cancellation.cancelled.load(Ordering::SeqCst) {
                return Err(DeviceKeyError::Unavailable);
            }
            work()
        })
        .await
        .map_err(|_| DeviceKeyError::Unavailable)?
}

#[derive(uniffi::Object)]
pub struct PairingLink {
    shared: Arc<SharedPairingLink>,
    secrets: Arc<PairingSecrets>,
}

#[uniffi::export]
impl PairingLink {
    pub fn api(&self) -> String {
        self.shared.api().origin().ascii_serialization()
    }

    pub fn expires_at(&self) -> u64 {
        self.shared.expires_at()
    }

    pub fn control(&self) -> Option<String> {
        self.shared
            .control()
            .map(|url| url.origin().ascii_serialization())
    }

    pub fn ca_fingerprint(&self) -> Option<String> {
        self.shared.ca_fingerprint().map(str::to_owned)
    }

    /// Whether the link carries a Headscale key, without copying the key out.
    pub fn has_key(&self) -> bool {
        self.shared.key().is_some()
    }

    /// Move directly into the iOS Keychain; do not log or persist elsewhere.
    pub fn secrets(&self) -> Arc<PairingSecrets> {
        Arc::clone(&self.secrets)
    }

    pub fn is_expired(&self, now: u64) -> bool {
        self.shared.is_expired(now)
    }

    pub fn is_plausible(&self, now: u64) -> bool {
        self.shared.is_plausible(now)
    }
}

/// Opaque holder for the pairing invite and optional Headscale key.
///
/// Shares the single parsed link allocation without copying its `Secret`
/// values in Rust. Callers must move the strings returned by
/// `expose_invite` and `expose_key` straight into the iOS Keychain and never
/// log or retain them elsewhere.
#[derive(uniffi::Object)]
pub struct PairingSecrets {
    shared: Arc<SharedPairingLink>,
}

#[uniffi::export]
impl PairingSecrets {
    /// Returns a fresh copy of the pairing invite. Move it straight into the
    /// iOS Keychain; do not log or retain it.
    pub fn expose_invite(&self) -> String {
        self.shared.invite().expose().to_owned()
    }

    /// Returns a fresh copy of the optional Headscale key. Move it straight
    /// into the iOS Keychain; do not log or retain it.
    pub fn expose_key(&self) -> Option<String> {
        self.shared.key().map(|secret| secret.expose().to_owned())
    }
}

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum PairingLinkError {
    #[error("Not a pairing link")]
    NotPairingLink,
    #[error("Pairing link too large")]
    TooLarge,
    #[error("Malformed field")]
    MalformedField,
    #[error("Empty field")]
    EmptyField,
    #[error("Invalid encoding")]
    InvalidEncoding,
    #[error("Unknown version")]
    UnknownVersion,
    #[error("Missing required field")]
    MissingField { field: String },
    #[error("Duplicate field")]
    DuplicateField { field: String },
    #[error("Unknown field")]
    UnknownField,
    #[error("Invalid API address")]
    InvalidApi,
    #[error("Insecure API address")]
    InsecureApi,
    #[error("Invalid invite")]
    InvalidInvite,
    #[error("Invalid expiry")]
    InvalidExpiry,
    #[error("Invalid coordinator address")]
    InvalidControl,
    #[error("Insecure coordinator address")]
    InsecureControl,
    #[error("Key requires coordinator")]
    KeyWithoutControl,
    #[error("Invalid key")]
    InvalidKey,
    #[error("Invalid fingerprint")]
    InvalidFingerprint,
}

impl From<SharedError> for PairingLinkError {
    fn from(error: SharedError) -> Self {
        match error {
            SharedError::NotPairingLink => Self::NotPairingLink,
            SharedError::TooLarge => Self::TooLarge,
            SharedError::MalformedField => Self::MalformedField,
            SharedError::EmptyField => Self::EmptyField,
            SharedError::InvalidEncoding => Self::InvalidEncoding,
            SharedError::UnknownVersion => Self::UnknownVersion,
            SharedError::MissingField(field) => Self::MissingField {
                field: field.to_owned(),
            },
            SharedError::DuplicateField(field) => Self::DuplicateField {
                field: field.to_owned(),
            },
            SharedError::UnknownField => Self::UnknownField,
            SharedError::InvalidApi => Self::InvalidApi,
            SharedError::InsecureApi => Self::InsecureApi,
            SharedError::InvalidInvite => Self::InvalidInvite,
            SharedError::InvalidExpiry => Self::InvalidExpiry,
            SharedError::InvalidControl => Self::InvalidControl,
            SharedError::InsecureControl => Self::InsecureControl,
            SharedError::KeyWithoutControl => Self::KeyWithoutControl,
            SharedError::InvalidKey => Self::InvalidKey,
            SharedError::InvalidFingerprint => Self::InvalidFingerprint,
        }
    }
}

#[uniffi::export]
pub fn parse_pairing_link(link: String) -> Result<Arc<PairingLink>, PairingLinkError> {
    let shared = Arc::new(SharedPairingLink::parse(&link).map_err(PairingLinkError::from)?);
    let secrets = Arc::new(PairingSecrets {
        shared: Arc::clone(&shared),
    });
    Ok(Arc::new(PairingLink { shared, secrets }))
}

#[cfg(test)]
mod tests {
    use super::{PairingLinkError, parse_pairing_link};
    use serde_json::Value;

    #[tokio::test]
    async fn signer_failure_is_redacted() {
        use subspace_api_client::device_token::DeviceSigner;
        struct FailingSigner;
        impl super::DeviceKeySigner for FailingSigner {
            fn public_key(&self) -> Result<Vec<u8>, super::DeviceKeyError> {
                Err(super::DeviceKeyError::Unavailable)
            }
            fn sign(&self, _: Vec<u8>) -> Result<Vec<u8>, super::DeviceKeyError> {
                Err(super::DeviceKeyError::Unavailable)
            }
        }
        let adapter = super::SignerAdapter(Box::new(FailingSigner));
        assert_eq!(
            adapter.public_key().unwrap_err(),
            subspace_api_client::Error::SigningFailed
        );
        assert_eq!(
            adapter.sign(b"message").unwrap_err(),
            subspace_api_client::Error::SigningFailed
        );
        let result =
            super::create_device_certificate(Box::new(FailingSigner), super::Cancellation::new())
                .await;
        assert!(matches!(result, Err(super::DeviceKeyError::Unavailable)));
        assert_eq!(result.unwrap_err().to_string(), "Device key unavailable");
    }

    #[tokio::test]
    async fn dropping_a_rust_task_discards_the_blocking_result() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::Duration;

        #[derive(Debug)]
        struct ResultGuard(Arc<AtomicBool>);
        impl Drop for ResultGuard {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let dropped = Arc::new(AtomicBool::new(false));
        let result = Arc::clone(&dropped);
        let (started, wait) = tokio::sync::oneshot::channel();
        let (release, blocked) = std::sync::mpsc::channel();
        let executor = super::BlockingExecutor::new().unwrap();
        let task = tokio::spawn(super::run_blocking_on(
            executor,
            super::Cancellation::new(),
            move || {
                started.send(()).unwrap();
                blocked.recv().unwrap();
                Ok(ResultGuard(result))
            },
        ));
        wait.await.unwrap();
        task.abort();
        assert!(
            tokio::time::timeout(Duration::from_secs(1), task)
                .await
                .unwrap()
                .unwrap_err()
                .is_cancelled()
        );
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while !dropped.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn cancelled_waiter_never_starts_after_blocking_pool_is_full() {
        use std::future::Future;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Condvar, Mutex};
        use std::task::Poll;
        use std::time::Duration;

        struct Release(Arc<(Mutex<bool>, Condvar)>);
        impl Drop for Release {
            fn drop(&mut self) {
                let (lock, wake) = &*self.0;
                *lock
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
                wake.notify_all();
            }
        }
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Release(Arc::clone(&gate));
        let executor = super::BlockingExecutor::new().unwrap();
        let mut workers = Vec::new();
        for _ in 0..super::BLOCKING_LIMIT {
            let gate = Arc::clone(&gate);
            let (started, wait) = tokio::sync::oneshot::channel();
            workers.push(tokio::spawn(super::run_blocking_on(
                Arc::clone(&executor),
                super::Cancellation::new(),
                move || {
                    started.send(()).unwrap();
                    let (lock, wake) = &*gate;
                    drop(
                        wake.wait_while(lock.lock().unwrap(), |open| !*open)
                            .unwrap(),
                    );
                    Ok(())
                },
            )));
            tokio::time::timeout(Duration::from_secs(2), wait)
                .await
                .unwrap()
                .unwrap();
        }
        let ran = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&ran);
        let cancellation = super::Cancellation::new();
        let mut waiter = Box::pin(super::run_blocking_on(
            executor,
            Arc::clone(&cancellation),
            move || {
                flag.store(true, Ordering::SeqCst);
                Ok(())
            },
        ));
        let pending =
            std::future::poll_fn(|cx| Poll::Ready(waiter.as_mut().poll(cx).is_pending())).await;
        assert!(pending);
        cancellation.cancel();
        assert!(
            tokio::time::timeout(Duration::from_secs(2), waiter)
                .await
                .unwrap()
                .is_err()
        );
        drop(release);
        for worker in workers {
            worker.await.unwrap().unwrap();
        }
        assert!(!ran.load(Ordering::SeqCst));
    }

    #[test]
    fn parses_shared_valid_and_invalid_vectors() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../subspace-desktop/clients/subspace-api/tests/pairing_link_vectors.json"
        ))
        .unwrap();
        let now = vectors["now"].as_u64().unwrap();
        for case in vectors["valid"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let link = case["link"].as_str().unwrap();
            let parsed = parse_pairing_link(link.to_owned())
                .unwrap_or_else(|error| panic!("{name}: {error:?}"));
            assert_eq!(parsed.api(), case["api"].as_str().unwrap(), "{name}");
            assert_eq!(
                parsed.control().as_deref(),
                case["control"].as_str(),
                "{name}"
            );
            assert_eq!(
                parsed.ca_fingerprint().as_deref(),
                case["ca"].as_str(),
                "{name}"
            );
            assert_eq!(
                parsed.expires_at(),
                case["expiresAt"].as_u64().unwrap(),
                "{name}"
            );
            let expected_invite = fragment_field(link, "invite").unwrap();
            assert_eq!(parsed.secrets().expose_invite(), expected_invite, "{name}");
            assert_eq!(
                parsed.secrets().expose_key().as_deref(),
                case["key"].as_str(),
                "{name}"
            );
            assert_eq!(parsed.has_key(), case["key"].is_string(), "{name}");
            assert_eq!(
                parsed.is_expired(now),
                case["expired"].as_bool().unwrap(),
                "{name}"
            );
            assert_eq!(
                parsed.is_plausible(now),
                case["plausible"].as_bool().unwrap(),
                "{name}"
            );
        }
        for case in vectors["invalid"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let variant = case["error"].as_str().unwrap();
            let result = parse_pairing_link(case["link"].as_str().unwrap().to_owned());
            let Err(error) = result else {
                panic!("{name}: unexpectedly accepted")
            };
            let (actual, field) = error_details(&error);
            assert_eq!(actual, variant, "{name}");
            assert_eq!(field, case["field"].as_str(), "{name}");
        }
    }

    fn fragment_field<'a>(link: &'a str, name: &str) -> Option<&'a str> {
        let (_, fragment) = link.split_once('#')?;
        fragment.split('&').find_map(|pair| {
            let (key, value) = pair.split_once('=')?;
            (key == name).then_some(value)
        })
    }

    fn error_details(error: &PairingLinkError) -> (&'static str, Option<&str>) {
        match error {
            PairingLinkError::NotPairingLink => ("NotPairingLink", None),
            PairingLinkError::TooLarge => ("TooLarge", None),
            PairingLinkError::MalformedField => ("MalformedField", None),
            PairingLinkError::EmptyField => ("EmptyField", None),
            PairingLinkError::InvalidEncoding => ("InvalidEncoding", None),
            PairingLinkError::UnknownVersion => ("UnknownVersion", None),
            PairingLinkError::MissingField { field } => ("MissingField", Some(field)),
            PairingLinkError::DuplicateField { field } => ("DuplicateField", Some(field)),
            PairingLinkError::UnknownField => ("UnknownField", None),
            PairingLinkError::InvalidApi => ("InvalidApi", None),
            PairingLinkError::InsecureApi => ("InsecureApi", None),
            PairingLinkError::InvalidInvite => ("InvalidInvite", None),
            PairingLinkError::InvalidExpiry => ("InvalidExpiry", None),
            PairingLinkError::InvalidControl => ("InvalidControl", None),
            PairingLinkError::InsecureControl => ("InsecureControl", None),
            PairingLinkError::KeyWithoutControl => ("KeyWithoutControl", None),
            PairingLinkError::InvalidKey => ("InvalidKey", None),
            PairingLinkError::InvalidFingerprint => ("InvalidFingerprint", None),
        }
    }
}
