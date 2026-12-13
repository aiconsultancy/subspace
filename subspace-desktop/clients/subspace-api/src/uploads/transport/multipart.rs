use std::time::Duration;
use ureq::http::StatusCode;

use super::{ImageDeclaration, UploadError};
use crate::{Client, transport};

const UPLOAD_TIMEOUT: Duration = Duration::from_secs(5 * 60);

// qual:allow(coupling, oi) reason: "Multipart writes use the scoped client transport and shared upload classification."
impl Client {
    pub(crate) fn send_multipart(
        &self,
        url: &url::Url,
        declaration: &ImageDeclaration,
        bytes: &[u8],
    ) -> Result<ureq::http::Response<ureq::Body>, UploadError> {
        self.send_multipart_for_request(url, declaration, bytes, None)
    }

    pub(crate) fn send_multipart_for_request(
        &self,
        url: &url::Url,
        declaration: &ImageDeclaration,
        bytes: &[u8],
        key: Option<uuid::Uuid>,
    ) -> Result<ureq::http::Response<ureq::Body>, UploadError> {
        let (boundary, body) = multipart(declaration, bytes, key);
        self.send_media(
            "POST",
            url,
            &format!("multipart/form-data; boundary={boundary}"),
            &body,
        )
    }

    pub(super) fn media_write(
        &self,
        method: &str,
        url: &url::Url,
        mime: &str,
        body: &[u8],
    ) -> Result<ureq::http::Response<ureq::Body>, UploadError> {
        classify(self.send_media(method, url, mime, body)?)
    }

    fn send_media(
        &self,
        method: &str,
        url: &url::Url,
        mime: &str,
        body: &[u8],
    ) -> Result<ureq::http::Response<ureq::Body>, UploadError> {
        transport::prepare(url);
        let mut request = if method == "DELETE" {
            self.agent.delete(url.as_str()).force_send_body()
        } else {
            self.agent.post(url.as_str())
        };
        request = request
            .header("User-Agent", transport::USER_AGENT)
            .header("Accept", "application/json")
            .header("Content-Type", mime);
        if let Some(jwt) = &self.access_jwt {
            request = request.header("Authorization", format!("Bearer {}", jwt.expose()));
        }
        let request = request
            .config()
            .timeout_global(Some(media_timeout(mime)))
            .max_redirects(0)
            .max_redirects_will_error(false)
            .build();
        request.send(body).map_err(|_| UploadError::Checking)
    }
}

fn media_timeout(mime: &str) -> Duration {
    if mime.starts_with("multipart/form-data;") {
        UPLOAD_TIMEOUT
    } else {
        transport::READ_TIMEOUT
    }
}

pub(super) fn classify(
    response: ureq::http::Response<ureq::Body>,
) -> Result<ureq::http::Response<ureq::Body>, UploadError> {
    let status = response.status();
    if transport::is_access_challenge(&response) || status == StatusCode::UNAUTHORIZED {
        return Err(UploadError::SignInNeeded);
    }
    if status == StatusCode::OK || status == StatusCode::CREATED {
        return Ok(response);
    }
    if status.is_client_error() && status != StatusCode::REQUEST_TIMEOUT {
        let retry_after = transport::header(&response, "retry-after")
            .parse::<u64>()
            .unwrap_or(0)
            .min(crate::writing::MAX_RETRY_SECONDS);
        return Err(UploadError::Refused {
            status: status.as_u16(),
            retry_after,
        });
    }
    let retry_after = transport::header(&response, "retry-after")
        .parse::<u64>()
        .unwrap_or(0)
        .min(crate::writing::MAX_RETRY_SECONDS);
    if retry_after > 0 {
        Err(UploadError::Unclear { retry_after })
    } else {
        Err(UploadError::Checking)
    }
}

fn multipart(
    declaration: &ImageDeclaration,
    bytes: &[u8],
    key: Option<uuid::Uuid>,
) -> (String, Vec<u8>) {
    let mut boundary = format!("subspace-{}", declaration.sha256);
    while bytes
        .windows(boundary.len())
        .any(|window| window == boundary.as_bytes())
    {
        boundary.push('x');
    }
    let mut body = format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{}\"\r\nContent-Type: {}\r\n\r\n", declaration.file_name, declaration.content_type).into_bytes();
    body.extend_from_slice(bytes);
    if let Some(key) = key {
        body.extend_from_slice(format!("\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"idempotencyKey\"\r\n\r\n{key}").as_bytes());
    }
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (boundary, body)
}

#[cfg(test)]
mod tests {
    use super::{UPLOAD_TIMEOUT, media_timeout};
    use crate::transport::READ_TIMEOUT;
    use std::time::Duration;

    #[test]
    fn multipart_gets_five_minutes_and_cleanup_keeps_the_read_deadline() {
        assert_eq!(
            media_timeout("multipart/form-data; boundary=fixture"),
            Duration::from_secs(300)
        );
        assert_eq!(media_timeout("application/json"), READ_TIMEOUT);
        assert!(UPLOAD_TIMEOUT > READ_TIMEOUT);
    }
}
