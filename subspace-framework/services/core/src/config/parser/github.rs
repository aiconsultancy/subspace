use serde_json::{Map, Value};

use super::Parser;
use crate::config::{DEFAULT_PACKAGE_DOWNLOAD_LIMIT_MIB, GitHub, MAX_PACKAGE_DOWNLOAD_LIMIT_MIB};

pub(super) fn parse(parser: &mut Parser<'_>, root: &Map<String, Value>) -> GitHub {
    let section = parser.section(root, "github");
    GitHub {
        token: parser.token(section, "github"),
        package_download_limit_mib: package_download_limit(parser, section),
    }
}

fn package_download_limit(parser: &mut Parser<'_>, section: Option<&Map<String, Value>>) -> u64 {
    let Some(value) = section.and_then(|section| section.get("packageDownloadLimitMiB")) else {
        return DEFAULT_PACKAGE_DOWNLOAD_LIMIT_MIB;
    };
    match value
        .as_u64()
        .filter(|value| (1..=MAX_PACKAGE_DOWNLOAD_LIMIT_MIB).contains(value))
    {
        Some(value) => value,
        None => {
            parser.warn(
                "github.packageDownloadLimitMiB",
                "must be an integer from 1 to 1024; using the default of 300 MiB",
            );
            DEFAULT_PACKAGE_DOWNLOAD_LIMIT_MIB
        }
    }
}
