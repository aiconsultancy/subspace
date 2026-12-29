use serde_json::{Value, json};

use super::DecisionWriteError;
use crate::model::DecisionOptionNotes;

#[derive(Clone, Debug)]
pub enum DecisionReview {
    Accept,
    Custom(String),
    Choose {
        id: String,
        label: String,
    },
    ChooseWithNotes {
        id: String,
        label: String,
        mode: DecisionOptionNotes,
        notes: String,
    },
    Reject,
    RequestChanges(String),
    AcceptWithComment(String),
    RejectWithComment(String),
    Withdraw(String),
    Reassign(Option<String>),
}

impl DecisionReview {
    pub fn valid_revision_notes(notes: &str) -> Option<&str> {
        const MAX_REVISION_NOTES_LENGTH: usize = 2_000;
        let notes = notes.trim();
        (!notes.is_empty()
            && notes.encode_utf16().count() <= MAX_REVISION_NOTES_LENGTH
            && !notes.contains('\0'))
        .then_some(notes)
    }

    pub fn answer_notes(
        input: &str,
        mode: DecisionOptionNotes,
    ) -> Result<Option<&str>, DecisionWriteError> {
        const MAX_ANSWER_NOTES_LENGTH: usize = 2_000;
        if input.encode_utf16().count() > MAX_ANSWER_NOTES_LENGTH || input.contains('\0') {
            return Err(DecisionWriteError::Invalid);
        }
        let notes = input.trim();
        if notes.is_empty() {
            return match mode {
                DecisionOptionNotes::Optional => Ok(None),
                DecisionOptionNotes::Required => Err(DecisionWriteError::Invalid),
            };
        }
        Ok(Some(notes))
    }

    fn status(&self) -> Result<&'static str, DecisionWriteError> {
        Ok(match self {
            Self::Accept
            | Self::Custom(_)
            | Self::AcceptWithComment(_)
            | Self::Choose { .. }
            | Self::ChooseWithNotes { .. } => "accepted",
            Self::Reject | Self::RejectWithComment(_) | Self::RequestChanges(_) => "rejected",
            Self::Withdraw(_) => "withdrawn",
            Self::Reassign(_) => return Err(DecisionWriteError::Invalid),
        })
    }
    fn requires_direct_response(&self) -> bool {
        matches!(
            self,
            Self::ChooseWithNotes { .. }
                | Self::Custom(_)
                | Self::Withdraw(_)
                | Self::AcceptWithComment(_)
                | Self::RejectWithComment(_)
        )
    }

    pub(super) fn status_body(
        self,
        version: u32,
        irc_reference: Option<&str>,
    ) -> Result<Value, DecisionWriteError> {
        if irc_reference.is_some() && self.requires_direct_response() {
            return Err(DecisionWriteError::Invalid);
        }
        let mut body = json!({"version": version, "status": self.status()?});
        match self {
            DecisionReview::Custom(answer) => {
                body["customAnswer"] =
                    json!(Self::answer_notes(&answer, DecisionOptionNotes::Required)?);
            }
            DecisionReview::Choose { id, .. } => body["selectedOptionId"] = json!(id),
            DecisionReview::ChooseWithNotes {
                id, notes, mode, ..
            } => {
                body["selectedOptionId"] = json!(id);
                add_answer_notes(&mut body, &notes, mode)?;
            }
            DecisionReview::RequestChanges(notes) => {
                let notes = DecisionReview::valid_revision_notes(&notes)
                    .ok_or(DecisionWriteError::Invalid)?;
                body["selectedOptionId"] = json!("request-changes");
                body["revisionNotes"] = json!(notes);
            }
            DecisionReview::Withdraw(reason) => {
                let reason = DecisionReview::valid_revision_notes(&reason)
                    .ok_or(DecisionWriteError::Invalid)?;
                body["withdrawalReason"] = json!(reason);
            }
            DecisionReview::AcceptWithComment(comment)
            | DecisionReview::RejectWithComment(comment) => {
                add_answer_notes(&mut body, &comment, DecisionOptionNotes::Optional)?;
            }
            DecisionReview::Accept | DecisionReview::Reject | DecisionReview::Reassign(_) => {}
        }
        if let Some(reference) = irc_reference {
            body["chatAnswerSource"] = json!({"kind": "ircMessage", "reference": reference});
        }
        Ok(body)
    }
}

fn add_answer_notes(
    body: &mut Value,
    input: &str,
    mode: DecisionOptionNotes,
) -> Result<(), DecisionWriteError> {
    if let Some(notes) = DecisionReview::answer_notes(input, mode)? {
        body["answerNotes"] = json!(notes);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_answers_use_the_current_version_and_require_a_direct_response() {
        let custom = |value: &str| DecisionReview::Custom(value.to_owned());
        assert_eq!(
            custom("  A smaller pilot  ").status_body(3, None).unwrap(),
            json!({"status":"accepted","customAnswer":"A smaller pilot","version":3})
        );
        assert!(custom(" ").status_body(3, None).is_err());
        assert!(custom(&"🌱".repeat(1001)).status_body(3, None).is_err());
        assert!(custom("A").status_body(3, Some("message")).is_err());
    }
}
