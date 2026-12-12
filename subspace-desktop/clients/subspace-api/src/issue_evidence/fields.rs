use serde::Serialize;

const TITLE_LENGTH: usize = 200;
const NOTE_LENGTH: usize = 10_000;
const URL_LENGTH: usize = 2048;
const SHA_LENGTH: std::ops::RangeInclusive<usize> = 7..=64;

#[derive(Serialize)]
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
        let title = title.trim();
        if !valid_title(title) {
            return Err("Enter a title of 1–200 characters on one line.");
        }
        if note.encode_utf16().count() > NOTE_LENGTH || note.contains('\0') {
            return Err("Enter notes of up to 10,000 characters without NUL characters.");
        }
        let pull_request = pull_request.trim();
        if !pull_request.is_empty() && !valid_pull_request(pull_request) {
            return Err("Enter an https:// pull request URL with a hostname and no credentials.");
        }
        let commit = commit.trim();
        if !commit.is_empty() && !valid_commit(commit) {
            return Err("Enter a commit SHA of 7–64 hexadecimal characters.");
        }
        Ok(Self {
            title: title.into(),
            note: (!note.trim().is_empty()).then(|| note.to_owned()),
            pull_request_url: (!pull_request.is_empty()).then(|| pull_request.to_owned()),
            commit_sha: (!commit.is_empty()).then(|| commit.to_ascii_lowercase()),
        })
    }

    pub fn changes_since(self, original: &Self) -> IssueEvidenceChanges {
        IssueEvidenceChanges {
            title: changed(&original.title, self.title),
            note: changed(&original.note, self.note),
            pull_request_url: changed(&original.pull_request_url, self.pull_request_url),
            commit_sha: changed(&original.commit_sha, self.commit_sha),
        }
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

fn changed<T: PartialEq>(previous: &T, value: T) -> Option<T> {
    (previous != &value).then_some(value)
}

fn control(c: char) -> bool {
    c.is_ascii_control()
}

fn valid_title(title: &str) -> bool {
    !title.is_empty() && title.encode_utf16().count() <= TITLE_LENGTH && !title.chars().any(control)
}

fn valid_pull_request(value: &str) -> bool {
    value.encode_utf16().count() <= URL_LENGTH
        && value.starts_with("https://")
        && !value.chars().any(|c| c.is_whitespace() || control(c))
        && url::Url::parse(value).is_ok_and(|url| {
            url.host_str().is_some() && url.username().is_empty() && url.password().is_none()
        })
}

fn valid_commit(commit: &str) -> bool {
    SHA_LENGTH.contains(&commit.len()) && commit.bytes().all(|c| c.is_ascii_hexdigit())
}
