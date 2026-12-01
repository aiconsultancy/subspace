//! Sending a selection of queued prompts as one cloud task: the
//! confirmation, the one request, and what follows once GitHub confirms it.

use gpui_kit::{AppContext as _, Context, Window};
use subspace_framework::client_github::copilot_agents::{
    StartTask, Task, TaskScope, validate_start,
};
use subspace_framework::core::copilot_agent_tasks::{
    SubjectTaskRef, Submission, TaskRef, TaskStore, valid_subject,
};
use subspace_framework::core::copilot_task_queue::{QueueClaim, QueuedPrompt, TaskQueue};
use subspace_framework::dashboard::{DashboardEvent, Toast, services};

use super::{Confirm, Sender};
use crate::CopilotAgents;
use crate::model::cloud_key;

// qual:allow(coupling, oi) reason: "One file per concern of the Copilot Agents Space; this one owns sending queued prompts as one task."
impl CopilotAgents {
    /// Opens the confirmation with the selection's combined prompt.
    pub(crate) fn open_send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Ok(combined) = self.queue.combined() else {
            return;
        };
        let previous_focus = window.focused(cx);
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        self.queue.confirm = Some(Confirm {
            combined,
            items: self.queue.selection(),
            allow: true,
            sending: false,
            error: None,
            focus,
            previous_focus,
        });
        cx.notify();
    }

    /// Closes the confirmation, unless a send is pending.
    pub(crate) fn cancel_send(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.queue.sending() {
            return false;
        }
        let focus = self
            .queue
            .confirm
            .take()
            .and_then(|confirm| confirm.previous_focus);
        if let Some(focus) = focus {
            focus.focus(window, cx);
        }
        cx.notify();
        true
    }

    pub(crate) fn set_send_allow(&mut self, allow: bool, cx: &mut Context<Self>) {
        if let Some(confirm) = self
            .queue
            .confirm
            .as_mut()
            .filter(|confirm| !confirm.sending)
        {
            confirm.allow = allow;
            cx.notify();
        }
    }

    /// Starts the one task. Exactly one request per Start; an ambiguous
    /// failure is shown and never retried.
    pub(crate) fn start_send(&mut self, cx: &mut Context<Self>) {
        let scope = Self::send_scope(cx);
        let Some(confirm) = self
            .queue
            .confirm
            .as_mut()
            .filter(|confirm| confirm.can_start())
        else {
            return;
        };
        let Some(sender) = self.queue.sender.clone() else {
            confirm.error = Some("Subspace has no GitHub credential sources.".into());
            cx.notify();
            return;
        };
        let (Some(queue), Some(store)) = (self.queue.store.clone(), self.store.clone()) else {
            confirm.error = Some("Subspace has no local queue or task store.".into());
            cx.notify();
            return;
        };
        let task = StartTask {
            repo: confirm.combined.repo.clone(),
            prompt: confirm.combined.prompt.clone(),
            model: None,
            base_ref: None,
            create_pull_request: confirm.allow,
            subject: None,
        };
        confirm.sending = true;
        let items = confirm.items.clone();
        let operation = cx.background_spawn(async move {
            send_claimed(&queue, &store, &items, &sender, (task, scope))
        });
        cx.spawn(async move |this, cx| {
            let result = operation.await;
            _ = this.update(cx, |this, cx| this.finish_send(result, cx));
        })
        .detach();
        cx.notify();
    }

    /// Only repositories configured for this app can authorise a task.
    fn send_scope(cx: &gpui_kit::App) -> TaskScope {
        let configured_repos = services(cx)
            .map(|services| services.config.repos.clone())
            .unwrap_or_default();
        TaskScope { configured_repos }
    }

    fn finish_send(&mut self, result: Result<Sent, String>, cx: &mut Context<Self>) {
        let Some(confirm) = self.queue.confirm.as_mut() else {
            return;
        };
        let sent = match result {
            Ok(sent) => sent,
            Err(error) => {
                confirm.sending = false;
                confirm.error = Some(error);
                self.load_queue(cx);
                cx.notify();
                return;
            }
        };
        let Some(confirm) = self.queue.confirm.take() else {
            return;
        };
        let count = confirm.items.len();
        self.queue.selected.clear();
        self.load_queue(cx);
        cx.emit(DashboardEvent::Toast(Toast::info(format!(
            "Copilot task started for {} queued prompt{}",
            count,
            if count == 1 { "" } else { "s" }
        ))));
        if let Some(warning) = sent.warning {
            cx.emit(DashboardEvent::Toast(Toast::error(warning)));
        }
        if let Err(error) = &sent.saved {
            cx.emit(DashboardEvent::Toast(Toast::error(format!(
                "Copilot task started, but its saved monitoring references could not be read: {error}."
            ))));
        }
        self.show_sent_task(sent.task, sent.saved, cx);
    }

    fn show_sent_task(
        &mut self,
        task: Task,
        saved: Result<Vec<SubjectTaskRef>, String>,
        cx: &mut Context<Self>,
    ) {
        self.invalidate_list_load();
        let key = cloud_key(&task.id);
        self.previous.insert(task.id.clone(), task.state.clone());
        self.known.insert(task.id.clone(), task.clone());
        self.tasks.retain(|old| old.id != task.id);
        self.tasks.insert(0, task);
        if let Ok(saved) = saved {
            self.saved = saved;
        }
        self.queue.showing = false;
        self.reveal_sent_task(cx);
        subspace_framework::dashboard::list::update(self, cx, |list| {
            list.select(key.into());
            list.scroll_to_selected();
        });
        self.show_list(cx);
        self.load_all(cx);
    }
}

struct Sent {
    task: Task,
    warning: Option<String>,
    saved: Result<Vec<SubjectTaskRef>, String>,
}

/// Owns both the request and local settlement; neither depends on the view.
fn send_claimed(
    queue: &TaskQueue,
    store: &TaskStore,
    items: &[QueuedPrompt],
    sender: &Sender,
    (request, scope): (StartTask, TaskScope),
) -> Result<Sent, String> {
    validate_start(&request, &scope).map_err(|error| error.to_string())?;
    let subjects = subjects(items)?;
    let claim = queue
        .claim(items)
        .map_err(|error| format!("Cannot claim the queued prompts: {error}"))?;
    let submission = Submission::default();
    let task = match sender(request, scope, submission.clone()) {
        Ok(task) => task,
        Err(error) if submission.rejection_status().is_some() => {
            return Err(match claim.release() {
                Ok(()) => format!(
                    "GitHub rejected the task request: {error}. The prompts are still queued."
                ),
                Err(release) => format!(
                    "GitHub rejected the task request: {error}. The prompts remain held because the claim could not be released: {release}."
                ),
            });
        }
        Err(error) if submission.was_dispatched() => {
            return Err(format!(
                "The task outcome is unknown: {error}. The prompts are held and cannot be sent again. Check the Cloud tasks list."
            ));
        }
        Err(error) => {
            return Err(match claim.release() {
                Ok(()) => format!("The task was not sent: {error}. The prompts are still queued."),
                Err(release) => format!(
                    "The task was not sent: {error}. The prompts are still held because the claim could not be released: {release}."
                ),
            });
        }
    };
    let warning = settle_send(claim, store, task.clone(), subjects);
    let saved = store.all().map_err(|error| error.to_string());
    Ok(Sent {
        task,
        warning,
        saved,
    })
}

fn subjects(items: &[QueuedPrompt]) -> Result<Vec<String>, String> {
    let mut subjects: Vec<String> = items
        .iter()
        .filter_map(|item| item.subject.clone())
        .collect();
    if !subjects.iter().all(|subject| valid_subject(subject)) {
        return Err(
            "A queued prompt has an invalid or unregistered subject. No task was sent.".into(),
        );
    }
    subjects.sort();
    subjects.dedup();
    Ok(subjects)
}

fn settle_send(
    claim: QueueClaim,
    store: &TaskStore,
    task: Task,
    subjects: Vec<String>,
) -> Option<String> {
    let task_id = task.id.clone();
    let entry = TaskRef {
        repo: task.repo,
        task_id: task.id,
        created_at: task.created_at,
        monitor: true,
    };
    claim.confirm(entry, subjects, store).err().map(|_| {
        format!(
            "Copilot task {task_id} started, but its local settlement could not finish. Reopen Queue to recover any saved links. The prompts remain held."
        )
    })
}

#[cfg(test)]
#[path = "send_display_tests.rs"]
mod display_tests;
