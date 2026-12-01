//! Cloud-task creation with one end-to-end deadline and a final dispatch gate.

use serde_json::{Value, json};
use subspace_core::copilot_agent_tasks::Submission;
use subspace_core::http::{Error, TIMEOUT, agent, status};

use super::{
    AGENT_API_VERSION, FALLBACK_API_VERSION, StartTask, Task, TaskScope, to_task, validate_start,
    validate_task_id,
};
use crate::{Client, transport};

pub(super) fn start<K: AsRef<str> + Clone>(
    client: &Client,
    input: &StartTask<K>,
    scope: &TaskScope,
    submission: &Submission,
) -> Result<Task<K>, Error> {
    let repo = validate_start(input, scope)?;
    submission
        .remaining()
        .map_err(|error| Error::Network(error.to_string()))?;
    let work = client.pin_work()?;
    let login = work.login().to_owned();
    submission
        .remaining()
        .map_err(|error| Error::Network(error.to_string()))?;
    let base_ref = match &input.base_ref {
        Some(value) => Some(value.clone()),
        None => client.default_branch(&login, &repo).ok(),
    };
    let mut body = json!({"prompt":input.prompt,"create_pull_request":input.create_pull_request});
    if let Some(model) = &input.model {
        body["model"] = json!(model);
    }
    if let Some(base) = base_ref {
        body["base_ref"] = json!(base);
    }
    let raw = post(
        client,
        &login,
        &format!("/agents/repos/{repo}/tasks"),
        body,
        submission,
    )?;
    let id = raw.get("id").and_then(Value::as_str).unwrap_or_default();
    validate_task_id(id).map_err(|_| transport::unexpected("task creation response"))?;
    let pulls = work.resolve_pull_artifacts(&repo, std::slice::from_ref(&raw));
    Ok(to_task(&repo, &raw, None, &pulls).with_subject(input.subject.clone()))
}

pub(super) fn post(
    client: &Client,
    login: &str,
    path: &str,
    body: Value,
    submission: &Submission,
) -> Result<Value, Error> {
    let url = format!("{}{}", client.api_url, path);
    let body = body.to_string();
    let send = |version| -> Result<_, transport::PostFailure> {
        let credential =
            client
                .credentials
                .github(Some(login))
                .map_err(|error| transport::PostFailure {
                    error: Error::Status {
                        status: status::BAD_GATEWAY,
                        message: error.to_string(),
                    },
                    response_status: None,
                })?;
        // Credentials may block. Admission must be after them, immediately
        // before transport dispatch, and must serialize with UI expiration.
        let remaining = submission
            .begin_dispatch()
            .map_err(|error| transport::PostFailure {
                error: Error::Network(error.to_string()),
                response_status: None,
            })?;
        let request = agent()
            .post(&url)
            .config()
            .timeout_global(Some(remaining.min(TIMEOUT)))
            .build();
        let result = transport::post_rest_json_request_with_status(
            request,
            &credential,
            login,
            &body,
            version,
        );
        if matches!(
            result,
            Err(transport::PostFailure {
                response_status: Some(status::UNAUTHORIZED),
                ..
            })
        ) {
            client.credentials.invalidate(&credential);
        }
        result
    };
    let result = match send(AGENT_API_VERSION) {
        Err(failure) if transport::is_api_version_rejection(&failure.error) => {
            submission.reject_api_version(status::BAD_REQUEST);
            send(FALLBACK_API_VERSION)
        }
        result => result,
    };
    finish(result, submission)
}

fn finish(
    result: Result<(u16, String), transport::PostFailure>,
    submission: &Submission,
) -> Result<Value, Error> {
    let (_, text) = result.map_err(|failure| {
        if let Some(code) = failure.response_status
            && status::is_client_error(code)
            && code != status::REQUEST_TIMEOUT
        {
            submission.reject(code);
        }
        failure.error
    })?;
    serde_json::from_str(&text).map_err(|_| transport::unexpected("response"))
}

#[cfg(test)]
mod tests;
