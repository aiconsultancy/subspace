//! One update stream tells of changes to the questions that are still open,
//! in whichever conversation they are. What it does not tell of is read on a
//! clock, as with an API that is too old to announce decisions.

use std::collections::BTreeSet;

use gpui_kit::{App, Context, Entity, Task, WeakEntity};
use subspace_api_client::Client;
use subspace_api_client::channel_status::ASK_AGAIN;
use subspace_api_client::decision_updates::{DecisionUpdate, DecisionUpdates};

use super::Question;
use crate::hub::Hub;

#[derive(Default)]
pub(crate) struct Changes {
    questions: Vec<WeakEntity<Question>>,
    /// The projects that the stream follows, once it is open.
    projects: BTreeSet<String>,
    open: bool,
    stream: Option<(Client, Task<()>)>,
}

impl Changes {
    /// Whether the API would have said so, had a decision of `project` changed.
    pub(super) fn covers(&self, project: &str) -> bool {
        self.open && self.projects.contains(project)
    }
}

pub(super) fn add(hub: &mut Hub, questions: Vec<WeakEntity<Question>>) {
    hub.decision_questions.questions.extend(questions);
}

fn questions(hub: &Hub) -> impl Iterator<Item = Entity<Question>> + use<'_> {
    let questions = &hub.decision_questions.questions;
    questions.iter().filter_map(WeakEntity::upgrade)
}

/// The projects of the questions that still wait for an answer.
fn wanted(hub: &Hub, cx: &App) -> BTreeSet<String> {
    questions(hub)
        .filter_map(|question| question.read(cx).project().map(str::to_owned))
        .collect()
}

/// Follows the projects of the open questions. While it is open, a stream that
/// tells of more than these stays as it is.
pub(super) fn follow(hub: &mut Hub, cx: &mut Context<Hub>) {
    let wanted = wanted(hub, cx);
    let changes = &mut hub.decision_questions;
    changes.questions.retain(|it| it.is_upgradable());
    let stream = changes.stream.as_ref();
    let current = stream.is_some_and(|(client, _)| !client.account_changed());
    let enough = if changes.open {
        wanted.is_subset(&changes.projects)
    } else {
        wanted == changes.projects
    };
    if current && enough && !wanted.is_empty() {
        return;
    }
    changes.open = false;
    changes.projects.clear();
    changes.stream = None;
    let reader = hub.decision_support.reader();
    let Some((client, _)) = reader.filter(|(_, reader)| reader.cards && !wanted.is_empty()) else {
        return;
    };
    let client = client.clone();
    let updates = client.follow_decisions(wanted.clone());
    hub.decision_questions.projects = wanted;
    hub.decision_questions.stream = Some((client, listen(updates, cx)));
}

fn listen(updates: Option<DecisionUpdates>, cx: &mut Context<Hub>) -> Task<()> {
    cx.spawn(async move |hub, cx| {
        if let Some(mut updates) = updates {
            while let Some(update) = updates.next().await {
                _ = hub.update(cx, |hub, cx| hear(hub, &update, cx));
            }
        }
        // The API refused it, as for a project that is gone.
        _ = hub.update(cx, |hub, _| hub.decision_questions.open = false);
        cx.background_executor().timer(ASK_AGAIN).await;
        _ = hub.update(cx, |hub, cx| {
            hub.decision_questions.stream = None;
            follow(hub, cx);
        });
    })
}

fn hear(hub: &mut Hub, update: &DecisionUpdate, cx: &mut Context<Hub>) {
    match update {
        DecisionUpdate::Opened | DecisionUpdate::Resumed => hub.decision_questions.open = true,
        DecisionUpdate::Lost => {
            hub.decision_questions.open = false;
            return follow(hub, cx);
        }
        DecisionUpdate::Changed(hint) if hint.touches_comments() => return,
        DecisionUpdate::Changed(_) | DecisionUpdate::AccessChanged => {}
    }
    for question in questions(hub) {
        question.update(cx, |question, cx| {
            let told = match update {
                DecisionUpdate::Changed(hint) => hint
                    .identifier
                    .eq_ignore_ascii_case(&question.source.decision),
                _ => question.pending,
            };
            if told {
                question.read_again(cx);
            }
        });
    }
}

#[cfg(test)]
mod tests;
