use subspace_api_client::{
    Client,
    issue_evidence::{EvidenceWriteError, IssueEvidence, IssueEvidenceFields},
};
use uuid::Uuid;

pub(in crate::issue_evidence) struct AddAttempt {
    fields: IssueEvidenceFields,
    key: Uuid,
}

impl AddAttempt {
    pub(super) fn new(fields: IssueEvidenceFields) -> Self {
        Self {
            fields,
            key: Uuid::new_v4(),
        }
    }

    pub(super) fn as_new(&self) -> Self {
        Self::new(self.fields.clone())
    }

    pub(super) fn send(
        &self,
        client: &Client,
        issue: &str,
    ) -> Result<IssueEvidence, EvidenceWriteError> {
        client.add_issue_evidence(issue, &self.fields, self.key)
    }
}
