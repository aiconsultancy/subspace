//! The device's foreground issue update stream, as the mobile core reads it.
use super::{Client, EventStream, IssueChanged, LiveError, Record, Response, chunk, open};
use crate::Error;

/// One foreground update stream for a device. Dropping it closes the connection.
pub struct IssueUpdates {
    stream: EventStream,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IssueUpdate {
    Changed(IssueChanged),
    AccessChanged,
}

// qual:allow(coupling, oi) reason: "The stream boundary composes the device-signed opener with the handle it returns."
impl Client {
    /// Opens `GET /updates` for `projects` (every project when empty), signed
    /// as this device. Cancel the future or drop the stream to stop it.
    // qual:api — the iOS mobile core streams issue updates through it.
    pub async fn issue_updates(&self, projects: &[String]) -> Result<IssueUpdates, Error> {
        let stream = open(self, projects).await?;
        Ok(IssueUpdates { stream })
    }
}

impl IssueUpdates {
    /// The next hint or access change. Other events are skipped.
    pub async fn next(&mut self) -> Result<IssueUpdate, Error> {
        loop {
            match self.stream.next().await? {
                Record::Changed(hint) => return Ok(IssueUpdate::Changed(hint)),
                Record::AccessChanged => return Ok(IssueUpdate::AccessChanged),
                Record::Ready | Record::DecisionChanged(_) | Record::Other => {}
            }
        }
    }
}

impl From<LiveError> for Error {
    fn from(error: LiveError) -> Self {
        match error {
            LiveError::Unavailable => Self::NotFound,
            LiveError::Refused | LiveError::Protocol => Self::InvalidResponse,
            LiveError::Network | LiveError::Closed | LiveError::Busy(_) => Self::Network,
            LiveError::ProxyRefused | LiveError::NotCarried => Self::ProxyRefused,
            LiveError::Unauthorized => Self::SignInNeeded,
            LiveError::Forbidden => Self::Forbidden,
            LiveError::Revoked => Self::DeviceRevoked,
            LiveError::Signing => Self::SigningFailed,
        }
    }
}

/// Whether a refusal's problem document names a revoked device. Bounded, so a
/// large or endless body cannot hold the stream open.
async fn revoked(response: &mut Response) -> bool {
    const REVOKED: &str = "urn:subspace:problem:device-revoked";
    const MAX_PROBLEM_BYTES: usize = 4096;
    let problem_json = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/problem+json"));
    if !problem_json {
        return false;
    }
    let mut body = Vec::new();
    while body.len() < MAX_PROBLEM_BYTES {
        match chunk(response).await {
            Ok(Some(bytes)) => body.extend_from_slice(&bytes),
            _ => break,
        }
    }
    serde_json::from_slice::<serde_json::Value>(&body)
        .ok()
        .and_then(|problem| problem.get("type")?.as_str().map(|kind| kind == REVOKED))
        .unwrap_or(false)
}

pub(super) async fn device_refusal(response: &mut Response) -> LiveError {
    if revoked(response).await {
        LiveError::Revoked
    } else {
        LiveError::Unauthorized
    }
}
