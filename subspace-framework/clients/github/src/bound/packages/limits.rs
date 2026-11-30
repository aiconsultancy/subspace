use std::io::Read;

use subspace_core::config::{DEFAULT_PACKAGE_DOWNLOAD_LIMIT_MIB, MAX_PACKAGE_DOWNLOAD_LIMIT_MIB};
use subspace_core::http::{Error, status};
use ureq::{Body, http::Response};

use crate::{transport, validate};

const MIB: u64 = 1024 * 1024;

#[derive(Clone, Copy)]
pub(super) struct DownloadLimit(u64);

impl Default for DownloadLimit {
    fn default() -> Self {
        Self(DEFAULT_PACKAGE_DOWNLOAD_LIMIT_MIB)
    }
}

impl DownloadLimit {
    pub(super) fn new(mib: u64) -> Result<Self, Error> {
        if !(1..=MAX_PACKAGE_DOWNLOAD_LIMIT_MIB).contains(&mib) {
            return Err(validate::invalid(
                "github.packageDownloadLimitMiB must be an integer from 1 to 1024 MiB.",
            ));
        }
        Ok(Self(mib))
    }

    pub(super) fn check(self, bytes: u64, repository: bool) -> Result<(), Error> {
        if bytes > self.0 * MIB {
            return Err(self.exceeded(bytes, false, repository));
        }
        Ok(())
    }

    fn exceeded(self, bytes: u64, at_least: bool, repository: bool) -> Error {
        let qualifier = if at_least { "at least " } else { "" };
        let alternative = if repository {
            " Select a folder path to use Git instead of downloading the whole repository."
        } else {
            ""
        };
        transport::status(
            status::PAYLOAD_TOO_LARGE,
            format!(
                "The package download is {qualifier}{:.2} MiB ({bytes} bytes), above the selected {} MiB cap. Set github.packageDownloadLimitMiB to an integer from 1 to 1024 to change the archive cap.{alternative}",
                bytes as f64 / MIB as f64,
                self.0,
            ),
        )
    }
}

pub(super) fn read_response(
    mut response: Response<Body>,
    limit: DownloadLimit,
    repository: bool,
) -> Result<Vec<u8>, Error> {
    let declared = response
        .headers()
        .get("content-length")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());
    read_bytes(response.body_mut().as_reader(), declared, limit, repository)
}

pub(super) fn read_bytes(
    reader: impl Read,
    declared: Option<u64>,
    limit: DownloadLimit,
    repository: bool,
) -> Result<Vec<u8>, Error> {
    if let Some(bytes) = declared {
        limit.check(bytes, repository)?;
    }
    let mut bytes = Vec::new();
    reader
        .take(limit.0 * MIB + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| {
            Error::Network(
                "Could not read the package download. Check your connection and proxy settings."
                    .into(),
            )
        })?;
    if bytes.len() as u64 > limit.0 * MIB {
        return Err(limit.exceeded(bytes.len() as u64, true, repository));
    }
    Ok(bytes)
}
