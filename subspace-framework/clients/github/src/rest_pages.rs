//! Bounded, authenticated REST reads for app-owned projections.

use serde_json::Value;
use subspace_core::http::{Error, send_with_retry};
use url::Url;

use crate::{Client, MAX_BODY_BYTES, model::GhRepository, transport, validate};

const MAX_PAGES: usize = 10;

/// Raw rows from a REST array or search response. Apps own field projection
/// and must discard sensitive fields before logging or constructing prompts.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub struct RestPage {
    pub items: Vec<Value>,
    /// Whether pages remain past the limit or GitHub reports the search
    /// results as incomplete.
    pub truncated: bool,
}

// qual:allow(coupling, oi) reason: "This module adds cohesive REST reads to the shared Client without exposing its credentials or transport."
impl Client {
    /// Read 1-10 REST pages on this client's API origin. `path` starts with
    /// `/` and may include an encoded query. Array responses and search
    /// responses with an `items` array are supported. Each body uses the
    /// client's size limit, timeout and credential retry policy. Pagination
    /// cannot send credentials outside the configured API origin/path.
    /// This is a raw-data API: app-owned projections must exclude secrets.
    // qual:api - App-owned evidence projections consume this read through the facade.
    pub fn rest_pages(&self, login: &str, path: &str, max_pages: usize) -> Result<RestPage, Error> {
        validate::check_login(login)?;
        validate_request(path, max_pages)?;
        self.collect_rest_pages(login, path, max_pages)
    }

    /// Repositories accessible through the account's organisation memberships,
    /// most recently pushed first. Follows all pages before the picker filters.
    pub fn organisation_repositories(&self, login: &str) -> Result<Vec<GhRepository>, Error> {
        validate::check_login(login)?;
        let path = "/user/repos?affiliation=organization_member&sort=pushed&per_page=100";
        self.collect_rest_pages(login, path, usize::MAX)?
            .items
            .into_iter()
            .map(|row| serde_json::from_value(row).map_err(|_| transport::unexpected("response")))
            .collect()
    }

    fn collect_rest_pages(
        &self,
        login: &str,
        path: &str,
        max_pages: usize,
    ) -> Result<RestPage, Error> {
        let base = Url::parse(&format!("{}/", self.api_url.trim_end_matches('/')))
            .map_err(|_| transport::unexpected("GitHub API URL"))?;
        let mut next = Some(format!("{}{}", self.api_url.trim_end_matches('/'), path));
        let mut items = Vec::new();
        let mut incomplete = false;
        for _ in 0..max_pages {
            let Some(url) = next.take() else { break };
            validate_url(&base, &url)?;
            let (mut rows, page_incomplete, link) = self.rest_page(login, &url)?;
            items.append(&mut rows);
            incomplete |= page_incomplete;
            next = link.map(|link| resolve_link(&url, &link)).transpose()?;
        }
        Ok(RestPage {
            items,
            truncated: incomplete || next.is_some(),
        })
    }

    fn rest_page(
        &self,
        login: &str,
        url: &str,
    ) -> Result<(Vec<Value>, bool, Option<String>), Error> {
        let response = send_with_retry(
            &self.credentials,
            |credentials| credentials.github(Some(login)),
            |credential| {
                let account = transport::account_label(credential, Some(login));
                transport::get_rest(url, credential, &account, transport::JSON)
            },
        )?;
        let next = next_link(&response);
        let bytes = transport::read_limited(response, MAX_BODY_BYTES)?;
        let value =
            serde_json::from_slice(&bytes).map_err(|_| transport::unexpected("response"))?;
        let (rows, incomplete) = rows(value)?;
        Ok((rows, incomplete, next))
    }
}

fn validate_request(path: &str, max_pages: usize) -> Result<(), Error> {
    let pathname = path.split('?').next().unwrap_or_default();
    if !(1..=MAX_PAGES).contains(&max_pages)
        || !path.starts_with('/')
        || path.starts_with("//")
        || path.contains(['#', '\\'])
        || path
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
        || pathname.split('/').any(|part| matches!(part, "." | ".."))
    {
        return Err(validate::invalid(
            "REST reads need a relative API path and 1-10 pages.",
        ));
    }
    Ok(())
}

fn validate_url(base: &Url, url: &str) -> Result<(), Error> {
    let target = Url::parse(url).map_err(|_| transport::unexpected("pagination link"))?;
    if target.origin() != base.origin()
        || !target.username().is_empty()
        || target.password().is_some()
        || target.fragment().is_some()
        || !target.path().starts_with(base.path())
    {
        return Err(transport::unexpected("pagination link"));
    }
    Ok(())
}

fn resolve_link(current: &str, link: &str) -> Result<String, Error> {
    Url::parse(current)
        .and_then(|current| current.join(link))
        .map(String::from)
        .map_err(|_| transport::unexpected("pagination link"))
}

fn rows(value: Value) -> Result<(Vec<Value>, bool), Error> {
    match value {
        Value::Array(rows) => Ok((rows, false)),
        Value::Object(mut object) => {
            let incomplete = object.get("incomplete_results") == Some(&Value::Bool(true));
            match object.remove("items") {
                Some(Value::Array(rows)) => Ok((rows, incomplete)),
                _ => Err(transport::unexpected("REST page response")),
            }
        }
        _ => Err(transport::unexpected("REST page response")),
    }
}

pub(crate) fn next_link(response: &ureq::http::Response<ureq::Body>) -> Option<String> {
    response
        .headers()
        .get("link")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            value.split(',').find_map(|part| {
                let (target, parameters) = part.trim().split_once(';')?;
                let is_next = parameters
                    .split(';')
                    .any(|parameter| parameter.trim() == "rel=\"next\"");
                is_next
                    .then(|| {
                        target
                            .trim()
                            .strip_prefix('<')?
                            .strip_suffix('>')
                            .map(str::to_owned)
                    })
                    .flatten()
            })
        })
}
