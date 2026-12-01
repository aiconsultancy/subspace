//! The Queue view: prompts that other Spaces queued for one Copilot cloud
//! task, which the user selects and sends as one task.
//!
//! The queue file is the Framework's (`core::copilot_task_queue`). Each read
//! and write blocks, so it runs on the background executor; the view keeps
//! what the last read returned and which items are selected.

mod confirm;
mod send;
mod view;
pub(crate) use view::{QUEUE_ICON, QUEUE_LABEL};

use std::collections::BTreeSet;
use std::sync::Arc;

use gpui_kit::{AppContext as _, Context, FocusHandle, actions};
use subspace_framework::client_github::Client;
use subspace_framework::client_github::copilot_agents::{
    MAX_PROMPT_UTF16, StartTask, Task, TaskScope,
};
use subspace_framework::core::copilot_agent_tasks::Submission;
use subspace_framework::core::copilot_task_queue::{
    CombineError, Combined, QueuedPrompt, TaskQueue, combine,
};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use crate::CopilotAgents;

actions!(github_copilot_agents_queue, [CancelQueueSend]);
pub(crate) const CONFIRM_CONTEXT: &str = "CopilotQueueConfirm";

/// Starts one cloud task. Production calls the GitHub client; tests give a
/// fake, so no test can start a real task.
pub(crate) type Sender =
    Arc<dyn Fn(StartTask, TaskScope, Submission) -> Result<Task, String> + Send + Sync>;

/// The longest preview line, in characters.
const PREVIEW_CHARS: usize = 160;

#[derive(Default)]
pub(crate) struct Queue {
    /// `None` without a state directory: the view says the queue is unavailable.
    pub(crate) store: Option<TaskQueue>,
    pub(crate) sender: Option<Sender>,
    pub(crate) items: Vec<QueuedPrompt>,
    pub(crate) error: Option<String>,
    pub(crate) loaded: bool,
    /// The ids of the selected items.
    pub(crate) selected: BTreeSet<String>,
    /// Whether the pane shows the queue rather than the list.
    pub(crate) showing: bool,
    pub(crate) confirm: Option<Confirm>,
}

/// The confirmation of one send: the combined prompt, frozen when it opened.
pub(crate) struct Confirm {
    pub(crate) combined: Combined,
    pub(crate) items: Vec<QueuedPrompt>,
    pub(crate) allow: bool,
    pub(crate) sending: bool,
    pub(crate) error: Option<String>,
    pub(crate) focus: FocusHandle,
    pub(crate) previous_focus: Option<FocusHandle>,
}

impl Confirm {
    pub(crate) fn can_start(&self) -> bool {
        !self.sending && self.error.is_none()
    }
}

impl Queue {
    /// The production queue: the file beside the state file, sent through
    /// the Space's GitHub client.
    pub(crate) fn new(client: Option<Arc<Client>>) -> Self {
        Self {
            store: TaskQueue::from_system(),
            sender: client.map(|client| -> Sender {
                Arc::new(move |task, scope, submission| {
                    client
                        .start_copilot_agent_task_with_submission(&task, &scope, &submission)
                        .map_err(|error| error.to_string())
                })
            }),
            ..Self::default()
        }
    }

    /// The selected items, in queue order.
    pub(crate) fn selection(&self) -> Vec<QueuedPrompt> {
        self.items
            .iter()
            .filter(|item| self.selected.contains(&item.id))
            .cloned()
            .collect()
    }

    /// The selection as one prompt, or why it cannot be one.
    pub(crate) fn combined(&self) -> Result<Combined, CombineError> {
        combine(&self.selection(), MAX_PROMPT_UTF16)
    }

    pub(crate) fn sending(&self) -> bool {
        self.confirm.as_ref().is_some_and(|confirm| confirm.sending)
    }
}

/// The items by repository, ignoring case, in first-queued order.
pub(crate) fn groups(items: &[QueuedPrompt]) -> Vec<(String, Vec<&QueuedPrompt>)> {
    let mut groups: Vec<(String, Vec<&QueuedPrompt>)> = Vec::new();
    for item in items {
        match groups
            .iter_mut()
            .find(|(repo, _)| repo.eq_ignore_ascii_case(&item.repo))
        {
            Some((_, members)) => members.push(item),
            None => groups.push((item.repo.clone(), vec![item])),
        }
    }
    groups
}

/// The prompt's first line of text that is not a heading, cut short. A
/// `Goal` section's first line wins: it says what the item is for.
pub(crate) fn preview(prompt: &str) -> String {
    let text = |line: &str| !line.is_empty() && !line.starts_with('#');
    let lines: Vec<&str> = prompt.lines().map(str::trim).collect();
    let goal = lines
        .iter()
        .position(|line| line.trim_start_matches('#').trim() == "Goal" && line.starts_with('#'))
        .and_then(|at| lines[at + 1..].iter().find(|line| text(line)));
    let line = goal
        .or_else(|| lines.iter().find(|line| text(line)))
        .copied()
        .unwrap_or_default();
    if line.chars().count() <= PREVIEW_CHARS {
        return line.to_owned();
    }
    let cut: String = line.chars().take(PREVIEW_CHARS - 1).collect();
    format!("{}…", cut.trim_end())
}

// qual:allow(coupling, oi) reason: "One file per concern of the Copilot Agents Space; this one owns the Queue view's list and selection."
impl CopilotAgents {
    /// Reads the queue file again, off the UI thread.
    pub(crate) fn load_queue(&mut self, cx: &mut Context<Self>) {
        self.read_queue(false, cx);
    }

    fn read_queue(&mut self, recover: bool, cx: &mut Context<Self>) {
        let Some(store) = self.queue.store.clone() else {
            self.queue.error =
                Some("The queue is unavailable: Subspace has no state directory.".into());
            return;
        };
        let tasks = self.store.clone().filter(|_| recover);
        cx.spawn(async move |this, cx| {
            let (items, settlement) = cx
                .background_spawn(async move {
                    let settlement = tasks.map(|tasks| store.settle_confirmed(&tasks));
                    (store.items(), settlement)
                })
                .await;
            _ = this.update(cx, |this, cx| {
                this.apply_queue(items, cx);
                if let Some(Err(error)) = settlement {
                    cx.emit(DashboardEvent::Toast(Toast::error(format!(
                        "Could not recover all confirmed task links: {error}. Their prompts remain held."
                    ))));
                }
            });
        })
        .detach();
    }

    fn apply_queue(&mut self, items: std::io::Result<Vec<QueuedPrompt>>, cx: &mut Context<Self>) {
        self.queue.loaded = true;
        match items {
            Ok(items) => {
                self.queue
                    .selected
                    .retain(|id| items.iter().any(|item| &item.id == id));
                self.queue.items = items;
                self.queue.error = None;
            }
            Err(error) => {
                self.queue.error = Some(format!("Cannot read the queue: {error}"));
            }
        }
        cx.notify();
    }

    /// Shows the queue in the pane, or the list again.
    pub(crate) fn show_queue(&mut self, showing: bool, cx: &mut Context<Self>) {
        self.queue.showing = showing;
        if showing {
            self.set_inspector(true, cx);
            self.read_queue(true, cx);
        }
        cx.notify();
    }

    /// Reveals a just-sent cloud task by returning to the established
    /// Cloud tasks view and clearing filters that could hide it.
    pub(crate) fn reveal_sent_task(&mut self, cx: &mut Context<Self>) {
        self.clear_filters(cx);
        self.pick_filter(
            crate::keys::Picking::Kind,
            crate::model::Kind::Cloud.id(),
            cx,
        );
    }

    pub(crate) fn select_queued(&mut self, id: &str, selected: bool, cx: &mut Context<Self>) {
        if self.queue.sending() {
            return;
        }
        if selected {
            self.queue.selected.insert(id.to_owned());
        } else {
            self.queue.selected.remove(id);
        }
        cx.notify();
    }

    /// Selects or clears every item in one repository.
    pub(crate) fn select_repository(&mut self, repo: &str, selected: bool, cx: &mut Context<Self>) {
        if self.queue.sending() {
            return;
        }
        for item in &self.queue.items {
            if item.repo.eq_ignore_ascii_case(repo) {
                if selected {
                    self.queue.selected.insert(item.id.clone());
                } else {
                    self.queue.selected.remove(&item.id);
                }
            }
        }
        cx.notify();
    }

    /// Removes the selected items from the queue file.
    pub(crate) fn remove_selected(&mut self, cx: &mut Context<Self>) {
        let ids: Vec<String> = self.queue.selected.iter().cloned().collect();
        let Some(store) = self.queue.store.clone() else {
            return;
        };
        if ids.is_empty() || self.queue.sending() {
            return;
        }
        cx.spawn(async move |this, cx| {
            let removed = cx
                .background_spawn(async move {
                    store.remove(&ids)?;
                    store.items()
                })
                .await;
            _ = this.update(cx, |this, cx| {
                if let Err(error) = &removed {
                    cx.emit(DashboardEvent::Toast(Toast::error(format!(
                        "Cannot remove the queued prompts: {error}"
                    ))));
                }
                this.apply_queue(removed, cx);
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod send_tests;
#[cfg(test)]
mod tests;
