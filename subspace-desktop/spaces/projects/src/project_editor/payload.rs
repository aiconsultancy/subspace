use chrono::NaiveDate;
use gpui_kit::App;
use subspace_api_client::{Backend, backend, projects::ProjectFields};

use super::{Form, editor};

const PROJECT_KEY_LENGTH: std::ops::RangeInclusive<usize> = 2..=10;
const MAX_SUBSPACE_NAME: usize = 120;
const MAX_NETT_NAME: usize = 200;

impl Form {
    pub(in super::super) fn creation_key(&self, cx: &App) -> Result<Option<String>, &'static str> {
        let Some(key) = &self.key else {
            return Ok(None);
        };
        let key = key.read(cx).value().trim().to_ascii_uppercase();
        if !PROJECT_KEY_LENGTH.contains(&key.len())
            || !key.as_bytes()[0].is_ascii_uppercase()
            || !key.bytes().all(|byte| byte.is_ascii_alphanumeric())
        {
            return Err("Enter a key of 2 to 10 letters or digits, starting with a letter.");
        }
        Ok(Some(key))
    }

    pub(in super::super) fn write(&self, cx: &App) -> Result<ProjectFields, &'static str> {
        let mut fields = if self.approval_only {
            ProjectFields {
                version: self.version(cx),
                ..Default::default()
            }
        } else {
            self.details(cx)?
        };
        if let Some(approvals) = &self.approvals {
            approvals.read(cx).write(&mut fields, cx)?;
        }
        if let Some(ownership) = &self.ownership {
            ownership.read(cx).write(&mut fields, cx);
        }
        if self.workflow_pending(cx) {
            return Err("Wait for the issue workflow to finish loading or saving.");
        }
        Ok(fields)
    }

    fn details(&self, cx: &App) -> Result<ProjectFields, &'static str> {
        let name = self.name.read(cx).value();
        let name = name.trim();
        let name = (self.key.is_some() || name != self.before.name.trim()).then_some(name);
        if let Some(name) = name {
            validate_name(name, backend())?;
        }
        let description = self.description.read(cx).value();
        let description_changed =
            description.as_str() != self.before.description.as_deref().unwrap_or_default();
        if description_changed
            && (description.contains('\0')
                || description.encode_utf16().count() > editor::MAX_DESCRIPTION_LENGTH)
        {
            return Err("Enter a description of at most 50,000 characters.");
        }
        let status = self
            .status
            .read(cx)
            .selected_value()
            .ok_or("Choose a status.")?;
        let priority = self
            .priority
            .read(cx)
            .selected_value()
            .and_then(|priority| priority.parse().ok())
            .ok_or("Choose a priority.")?;
        let (start_date, target_date) =
            project_dates(&self.start.read(cx).value(), &self.target.read(cx).value())?;
        Ok(ProjectFields {
            version: self.version(cx),
            // The Subspace PUT schema requires the current name on every edit.
            name: name
                .map(str::to_owned)
                .or_else(|| (backend() == Backend::Subspace).then(|| self.before.name.clone())),
            description: description_changed
                .then(|| (!description.is_empty()).then(|| description.to_string())),
            status: (status != &self.before.status).then(|| status.clone()),
            priority: (priority != self.before.priority).then_some(priority),
            start_date: (start_date != self.before.start_date).then_some(start_date),
            target_date: (target_date != self.before.target_date).then_some(target_date),
            ..Default::default()
        })
    }
}

fn validate_name(name: &str, backend: Backend) -> Result<(), &'static str> {
    let (max, message) = match backend {
        Backend::Subspace => (
            MAX_SUBSPACE_NAME,
            "Enter a project name of 1 to 120 characters on one line.",
        ),
        Backend::Nett => (
            MAX_NETT_NAME,
            "Enter a project name of 1 to 200 characters on one line.",
        ),
    };
    if name.is_empty() || name.chars().any(char::is_control) || name.encode_utf16().count() > max {
        return Err(message);
    }
    Ok(())
}

fn project_dates(
    start: &str,
    target: &str,
) -> Result<(Option<String>, Option<String>), &'static str> {
    let start = parse_date(start, "Enter a valid start date in YYYY-MM-DD format.")?;
    let target = parse_date(target, "Enter a valid target date in YYYY-MM-DD format.")?;
    if let (Some(start), Some(target)) = (start, target)
        && start > target
    {
        return Err("The target date must be on or after the start date.");
    }
    Ok((
        start.map(|day| day.to_string()),
        target.map(|day| day.to_string()),
    ))
}

fn parse_date(value: &str, invalid: &'static str) -> Result<Option<NaiveDate>, &'static str> {
    let text = value.trim();
    if text.is_empty() {
        return Ok(None);
    }
    NaiveDate::parse_from_str(text, "%Y-%m-%d")
        .ok()
        .filter(|date| date.to_string() == text)
        .map(Some)
        .ok_or(invalid)
}
