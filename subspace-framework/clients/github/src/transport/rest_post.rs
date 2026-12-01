//! REST JSON writes, retaining response provenance separately from error mapping.

use subspace_core::credentials::Credential;
use subspace_core::http::{Error, agent, status as http_status};

use super::{
    Api, Failure, GraphQlResponse, JSON, USER_AGENT, http_failure, network, rejected, status,
};

/// POSTs JSON to a REST endpoint. The caller may retry a rejected API version
/// without retrying the operation itself.
pub fn post_rest_json(
    url: &str,
    credential: &Credential,
    account: &str,
    body: &str,
    version: &str,
) -> Result<(u16, String), Error> {
    post_rest_json_request(agent().post(url), credential, account, body, version)
}

/// The same JSON transport with caller-owned request configuration, such as a
/// remaining submission budget. Authentication, limits and status mapping agree.
pub(crate) fn post_rest_json_request(
    request: ureq::RequestBuilder<ureq::typestate::WithBody>,
    credential: &Credential,
    account: &str,
    body: &str,
    version: &str,
) -> Result<(u16, String), Error> {
    post_rest_json_request_with_status(request, credential, account, body, version)
        .map_err(|failure| failure.error)
}

/// Only task creation uses response provenance to distinguish rejection from
/// an unknown outcome; other callers keep the mapped error.
pub(crate) struct PostFailure {
    pub error: Error,
    pub response_status: Option<u16>,
}

pub(crate) fn post_rest_json_request_with_status(
    request: ureq::RequestBuilder<ureq::typestate::WithBody>,
    credential: &Credential,
    account: &str,
    body: &str,
    version: &str,
) -> Result<(u16, String), PostFailure> {
    let response = request
        .header("Authorization", credential.authorization().expose())
        .header("Content-Type", "application/json")
        .header("Accept", JSON)
        .header("X-GitHub-Api-Version", version)
        .header("User-Agent", USER_AGENT)
        .send(body)
        .map_err(|error| PostFailure {
            error: network(error),
            response_status: None,
        })?;
    let code = response.status().as_u16();
    let mut response = response;
    let text = response
        .body_mut()
        .with_config()
        .limit(subspace_core::http::MAX_BODY_BYTES)
        .read_to_string()
        .map_err(|error| PostFailure {
            error: network(error),
            response_status: Some(code),
        })?;
    if http_status::is_success(code) {
        return Ok((code, text));
    }
    Err(PostFailure {
        error: response_error(credential, account, code, &text),
        response_status: Some(code),
    })
}

fn response_error(credential: &Credential, account: &str, code: u16, text: &str) -> Error {
    if code == http_status::UNAUTHORIZED {
        return rejected(credential, account);
    }
    let message = serde_json::from_str::<GraphQlResponse>(text)
        .ok()
        .and_then(|body| body.message)
        .unwrap_or_default();
    if code == http_status::BAD_REQUEST {
        return status(http_status::BAD_REQUEST, message);
    }
    http_failure(
        account,
        Api::Rest,
        Failure {
            status: code,
            remaining: None,
            reset: None,
            retry_after: None,
            message: &message,
        },
    )
}
