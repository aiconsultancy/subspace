use serde::Serialize;

const TITLE_LENGTH: usize = 200;
const NOTE_LENGTH: usize = 10_000;
const URL_LENGTH: usize = 2048;
const SHA_LENGTH: std::ops::RangeInclusive<usize> = 7..=64;

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueEvidenceFields {
    title: String,
    note: Option<String>,
    pull_request_url: Option<String>,
    commit_sha: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueEvidenceChanges {
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pull_request_url: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    commit_sha: Option<Option<String>>,
}

impl IssueEvidenceChanges {
    /// The note after this edit, retaining the current note if it was untouched.
    pub fn note_after<'a>(&'a self, saved: Option<&'a str>) -> Option<&'a str> {
        self.note.as_ref().map_or(saved, |note| note.as_deref())
    }

    pub fn is_empty(&self) -> bool {
        self.title.is_none()
            && self.note.is_none()
            && self.pull_request_url.is_none()
            && self.commit_sha.is_none()
    }
}

impl From<&super::IssueEvidence> for IssueEvidenceFields {
    // qual:allow(dry, boilerplate) reason: "The retained edit basis owns just the four editable fields while the read cache keeps the complete entry."
    fn from(entry: &super::IssueEvidence) -> Self {
        Self {
            title: entry.title.clone(),
            note: entry.note.clone(),
            pull_request_url: entry.pull_request_url.clone(),
            commit_sha: entry.commit_sha.clone(),
        }
    }
}

impl IssueEvidenceFields {
    pub fn new(
        title: &str,
        note: &str,
        pull_request: &str,
        commit: &str,
    ) -> Result<Self, &'static str> {
        Ok(Self {
            title: checked_title(title)?,
            note: checked_note(note)?,
            pull_request_url: checked_pull_request(pull_request)?,
            commit_sha: checked_commit(commit)?,
        })
    }

    /// Validate and encode the supplied edits against this basis.
    pub fn edited(
        &self,
        title: Option<&str>,
        note: Option<&str>,
        pull_request: Option<&str>,
        commit: Option<&str>,
    ) -> Result<IssueEvidenceChanges, &'static str> {
        Ok(IssueEvidenceChanges {
            title: changed_field(&self.title, title, checked_title)?,
            note: changed_field(&self.note, note, checked_note)?,
            pull_request_url: changed_field(
                &self.pull_request_url,
                pull_request,
                checked_pull_request,
            )?,
            commit_sha: changed_field(&self.commit_sha, commit, checked_commit)?,
        })
    }

    pub fn note(&self) -> Option<&str> {
        self.note.as_deref()
    }

    pub fn title(&self) -> &str {
        &self.title
    }

    pub fn pull_request_url(&self) -> Option<&str> {
        self.pull_request_url.as_deref()
    }

    pub fn commit_sha(&self) -> Option<&str> {
        self.commit_sha.as_deref()
    }
}

fn changed_field<T: PartialEq>(
    previous: &T,
    input: Option<&str>,
    check: impl FnOnce(&str) -> Result<T, &'static str>,
) -> Result<Option<T>, &'static str> {
    Ok(input
        .map(check)
        .transpose()?
        .filter(|value| value != previous))
}

fn control(c: char) -> bool {
    c.is_ascii_control()
}

fn checked_title(title: &str) -> Result<String, &'static str> {
    let title = title.trim();
    if title.is_empty() || title.encode_utf16().count() > TITLE_LENGTH || title.chars().any(control)
    {
        return Err("Enter a title of 1–200 characters on one line.");
    }
    Ok(title.into())
}

fn checked_note(note: &str) -> Result<Option<String>, &'static str> {
    if note.encode_utf16().count() > NOTE_LENGTH || note.contains('\0') {
        return Err("Enter notes of up to 10,000 characters without NUL characters.");
    }
    Ok((!note.trim().is_empty()).then(|| note.to_owned()))
}

fn checked_pull_request(value: &str) -> Result<Option<String>, &'static str> {
    let value = value.trim();
    if !value.is_empty() && !valid_pull_request(value) {
        return Err("Enter an https:// pull request URL with a hostname and no credentials.");
    }
    Ok((!value.is_empty()).then(|| value.to_owned()))
}

fn valid_pull_request(value: &str) -> bool {
    const SCHEME: &str = "https://";
    value.encode_utf16().count() <= URL_LENGTH
        && value
            .get(..SCHEME.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(SCHEME))
        && !value.chars().any(|c| c.is_whitespace() || control(c))
        && url::Url::parse(value).is_ok_and(|url| {
            url.host_str().is_some() && url.username().is_empty() && url.password().is_none()
        })
}

fn checked_commit(commit: &str) -> Result<Option<String>, &'static str> {
    let commit = commit.trim();
    if !commit.is_empty()
        && (!SHA_LENGTH.contains(&commit.len()) || !commit.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return Err("Enter a commit SHA of 7–64 hexadecimal characters.");
    }
    Ok((!commit.is_empty()).then(|| commit.to_ascii_lowercase()))
}
