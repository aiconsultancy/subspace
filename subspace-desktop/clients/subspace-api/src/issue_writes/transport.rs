use super::{IssueChanges, IssueSave, IssueSaveError, SaveTarget};
use crate::{Client, Error, model::IssueDetail, transport};
use serde_json::{Value, json};
use ureq::http::StatusCode;

// qual:allow(coupling, oi) reason: "The HTTP boundary composes validation, encoding, pacing and single-attempt transport."
impl Client {
    pub fn create_issue(
        &self,
        project: &str,
        changes: &IssueChanges,
    ) -> Result<IssueSave, IssueSaveError> {
        self.write_issue(SaveTarget::Create { project }, changes)
    }

    pub fn update_issue(
        &self,
        issue: &str,
        version: u32,
        changes: &IssueChanges,
    ) -> Result<IssueSave, IssueSaveError> {
        self.write_issue(SaveTarget::Update { issue, version }, changes)
    }

    pub(super) fn write_issue(
        &self,
        target: SaveTarget<'_>,
        changes: &IssueChanges,
    ) -> Result<IssueSave, IssueSaveError> {
        let create = matches!(target, SaveTarget::Create { .. });
        let summaries = crate::Capabilities::of(self.backend).issue_summaries;
        changes.validate_for(create, create && summaries)?;
        if changes.is_tracker(false) && changes.tracker_properties() {
            return Err(IssueSaveError::Invalid);
        }
        let (reference, mut body) = encode(target, changes)?;
        if self.backend == crate::Backend::Nett {
            nett_body(&mut body);
        }
        let mut path = vec!["issues"];
        path.extend(reference);
        let url = self
            .endpoint(&path, &[])
            .map_err(|_| IssueSaveError::NotSent)?;
        transport::prepare(&url);
        let mut request = if reference.is_none() {
            self.agent.post(url.as_str())
        } else {
            self.agent.patch(url.as_str())
        }
        .header("User-Agent", transport::USER_AGENT)
        .header("Accept", "application/json")
        .header("Content-Type", "application/json");
        if let Some(jwt) = &self.access_jwt {
            request = request.header("Authorization", format!("Bearer {}", jwt.expose()));
        }
        let response = request
            .config()
            .timeout_global(Some(transport::READ_TIMEOUT))
            .max_redirects(0)
            .max_redirects_will_error(false)
            .build()
            .send(body.to_string().as_bytes())
            .map_err(|error| match crate::route::blocking_failure(&error) {
                Error::DeviceRevoked => IssueSaveError::DeviceRevoked,
                Error::SignInNeeded => IssueSaveError::SignIn,
                Error::ProxyRefused
                | Error::MissingRoot
                | Error::RootMismatch
                | Error::SigningFailed
                | Error::InvalidRequest => IssueSaveError::NotSent,
                _ => IssueSaveError::Unconfirmed,
            })?;
        decode(self, response, reference)
    }
}

/// NETT creates an issue in a team and has no summary or owner.
fn nett_body(body: &mut Value) {
    let Some(object) = body.as_object_mut() else {
        return;
    };
    object.remove("summary");
    object.remove("ownerId");
    if let Some(team) = object.remove("projectId") {
        object.insert("teamId".into(), team);
    }
}

fn encode<'a>(
    target: SaveTarget<'a>,
    changes: &IssueChanges,
) -> Result<(Option<&'a str>, Value), IssueSaveError> {
    let mut body = serde_json::to_value(changes).map_err(|_| IssueSaveError::NotSent)?;
    let reference = match target {
        SaveTarget::Create { project } => {
            body["projectId"] = json!(project);
            None
        }
        SaveTarget::Update { issue, version } => {
            body["version"] = json!(version);
            Some(issue)
        }
    };
    Ok((reference, body))
}

fn decode(
    client: &Client,
    response: ureq::http::Response<ureq::Body>,
    reference: Option<&str>,
) -> Result<IssueSave, IssueSaveError> {
    let status = response.status();
    if transport::is_access_challenge(&response) || status == StatusCode::UNAUTHORIZED {
        return Err(IssueSaveError::SignIn);
    }
    let expected = if reference.is_none() {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    if status == expected {
        let detail: IssueDetail = client
            .read(response)
            .map_err(|_| IssueSaveError::Unconfirmed)?;
        return saved(detail, reference);
    }
    Err(match status.as_u16() {
        400 if reference.is_some() => rejected_update(client, response),
        400 | 422 => IssueSaveError::Invalid,
        403 => IssueSaveError::Forbidden,
        404 => IssueSaveError::Unavailable,
        409 => rejected_conflict(client, response, reference.is_none()),
        429 => IssueSaveError::RateLimited,
        _ => IssueSaveError::Unconfirmed,
    })
}

fn rejected_update(client: &Client, response: ureq::http::Response<ureq::Body>) -> IssueSaveError {
    if client
        .read::<Value>(response)
        .is_ok_and(|body| body["errors"]["trackerChildren"].is_array())
    {
        IssueSaveError::TrackerChildrenBlocked
    } else {
        IssueSaveError::Invalid
    }
}

fn rejected_conflict(
    client: &Client,
    response: ureq::http::Response<ureq::Body>,
    create: bool,
) -> IssueSaveError {
    if client
        .read::<Value>(response)
        .is_ok_and(|body| body["errors"]["parentId"].is_array())
    {
        IssueSaveError::ParentRefused
    } else if create {
        IssueSaveError::ProjectArchived
    } else {
        IssueSaveError::Conflict
    }
}

fn saved(detail: IssueDetail, reference: Option<&str>) -> Result<IssueSave, IssueSaveError> {
    let fields = &detail.fields;
    if fields.id.is_empty()
        || fields.identifier.is_empty()
        || fields.version <= 0
        || reference.is_some_and(|r| r != fields.id && r != fields.identifier)
    {
        return Err(IssueSaveError::Unconfirmed);
    }
    Ok(IssueSave::Saved(Box::new(detail)))
}

impl From<Error> for IssueSaveError {
    fn from(error: Error) -> Self {
        match error {
            Error::SignInNeeded => Self::SignIn,
            Error::Forbidden => Self::Forbidden,
            Error::NotFound => Self::Unavailable,
            _ => Self::NotSent,
        }
    }
}
