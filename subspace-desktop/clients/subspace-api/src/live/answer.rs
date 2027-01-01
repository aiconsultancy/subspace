//! What the API's answer to a request for a stream means.
use reqwest::{
    StatusCode,
    header::{CONTENT_TYPE, RETRY_AFTER},
};

use super::{LiveError, MEDIA_TYPE, Response};

/// Subspace API's refusals keep their meaning; NETT's also say why, so the
/// hub can wait as asked, renew the bearer or check access again. `own` is
/// for a person's stream that follows no project.
pub(super) fn check(response: &Response, own: bool, nett: bool) -> Result<(), LiveError> {
    match response.status() {
        StatusCode::OK => {}
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE if nett => {
            let wait = header(response, &RETRY_AFTER);
            let wait = wait.and_then(|value| value.trim().parse::<u64>().ok());
            return Err(LiveError::Busy(wait));
        }
        StatusCode::UNAUTHORIZED if nett => return Err(LiveError::Unauthorized),
        StatusCode::FORBIDDEN if nett => return Err(LiveError::Forbidden),
        status => return Err(refusal(status, own, nett)),
    }
    let mime = header(response, &CONTENT_TYPE).and_then(|value| value.split(';').next());
    if mime.is_some_and(|value| value.trim().eq_ignore_ascii_case(MEDIA_TYPE)) {
        Ok(())
    } else {
        Err(LiveError::Refused)
    }
}

fn refusal(status: StatusCode, own: bool, nett: bool) -> LiveError {
    match status {
        StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => LiveError::Unavailable,
        // An older API follows a person only together with a project.
        StatusCode::BAD_REQUEST if own => LiveError::Unavailable,
        StatusCode::TOO_MANY_REQUESTS => LiveError::Network,
        // A failure that passes, such as a gateway's while the API restarts.
        status if status.is_server_error() && !nett => LiveError::Network,
        _ => LiveError::Refused,
    }
}

fn header<'a>(response: &'a Response, name: &reqwest::header::HeaderName) -> Option<&'a str> {
    response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
}

#[cfg(test)]
mod tests {
    use super::{LiveError, StatusCode, refusal};

    #[test]
    fn only_a_persons_own_stream_finds_an_older_api_by_a_bad_request() {
        let bad = |own| refusal(StatusCode::BAD_REQUEST, own, false);
        assert_eq!(bad(true), LiveError::Unavailable);
        assert_eq!(bad(false), LiveError::Refused);
    }

    #[test]
    fn a_failing_gateway_means_to_nett_what_it_did() {
        let gateway = |nett| refusal(StatusCode::BAD_GATEWAY, false, nett);
        assert_eq!(gateway(true), LiveError::Refused);
        assert_eq!(gateway(false), LiveError::Network);
    }
}
