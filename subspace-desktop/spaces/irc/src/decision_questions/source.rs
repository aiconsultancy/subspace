//! Which messages ask a question: a captain's own, by its signed-in account.

use subspace_api_client::model::DecisionDetail;
use subspace_client_irc::{DECISION_QUESTION_TAG, Line, Target};

use crate::fleet::{Rank, Roster};

pub(super) struct Source {
    pub decision: String,
    account: String,
    pub message: String,
}

impl Source {
    pub fn from_line(line: &Line, roster: &Roster) -> Option<Self> {
        let account = line.account.as_deref()?;
        if roster.verified(line.from.as_deref()?, Some(account)) != Some(Rank::Captain) {
            return None;
        }
        let decision = line
            .client_tags
            .get(DECISION_QUESTION_TAG)
            .map(String::as_str)
            .or_else(|| plain_reference(&line.text))?;
        subspace_framework::contracts::decisions::link(decision)?;
        let channel = match &line.buffer.target {
            Target::Channel(channel) | Target::Query(channel) => channel,
            Target::Server => return None,
        };
        Some(Self {
            decision: decision.to_owned(),
            account: account.to_owned(),
            message: format!("{channel}/{}", line.id.as_deref()?),
        })
    }

    pub fn matches(&self, detail: &DecisionDetail) -> bool {
        detail
            .identifier
            .as_deref()
            .is_some_and(|id| id.eq_ignore_ascii_case(&self.decision))
            && detail
                .recorder_irc_account
                .as_deref()
                .is_some_and(|account| account.eq_ignore_ascii_case(&self.account))
            && detail.choices.is_some()
            && detail.chat_expires_at.is_some()
    }
}

fn plain_reference(text: &str) -> Option<&str> {
    text.trim_start()
        .lines()
        .next()?
        .strip_prefix("Decision requested: ")
        .map(str::trim)
}
