//! One clock for the questions that wait for an answer, in all conversations.
//! An API with cards is asked for all of them in one call.

use gpui_kit::{AppContext as _, AsyncApp, Context, Task, WeakEntity};
use subspace_api_client::Client;

use super::{Question, REFRESH_INTERVAL};
use crate::hub::Hub;

#[derive(Default)]
pub(crate) struct Clock {
    /// Those that waited when the clock last looked, and new ones.
    questions: Vec<WeakEntity<Question>>,
    running: Option<Task<()>>,
}

pub(super) fn add(hub: &mut Hub, questions: Vec<WeakEntity<Question>>, cx: &mut Context<Hub>) {
    let clock = &mut hub.decision_questions;
    clock.questions.extend(questions);
    if clock.running.is_none() && !clock.questions.is_empty() {
        clock.running = Some(cx.spawn(run));
    }
}

async fn run(hub: WeakEntity<Hub>, cx: &mut AsyncApp) {
    loop {
        cx.background_executor().timer(REFRESH_INTERVAL).await;
        let Ok(Some((client, questions))) = hub.update(cx, waiting) else {
            return;
        };
        let (questions, decisions): (Vec<_>, Vec<_>) = questions.into_iter().unzip();
        let cards = cx.background_spawn(async move { client.decision_cards(&decisions) });
        for (question, card) in questions.iter().zip(cards.await) {
            _ = question.update(cx, |question, cx| question.check(card, cx));
        }
    }
}

type Waiting = (Client, Vec<(WeakEntity<Question>, String)>);

/// The questions that wait, each with its decision, and the client to ask.
/// Without any the clock stops.
fn waiting(hub: &mut Hub, cx: &mut Context<Hub>) -> Option<Waiting> {
    let client = hub.decision_support.client().cloned();
    let clock = &mut hub.decision_questions;
    let waits = |question: WeakEntity<Question>| {
        let decision = question.upgrade()?.read(cx).waits_for()?;
        Some((question, decision))
    };
    let waiting: Vec<_> = clock.questions.drain(..).filter_map(waits).collect();
    clock.questions = waiting.iter().map(|(it, _)| it.clone()).collect();
    let client = client.filter(|_| !waiting.is_empty());
    if client.is_none() {
        clock.running = None;
    }
    Some((client?, waiting))
}

#[cfg(test)]
mod tests;
