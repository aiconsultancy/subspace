//! Durable receipts for local settlement of confirmed tasks.

use std::io;

use serde::{Deserialize, Serialize};

use crate::copilot_agent_tasks::{SubjectTaskRef, TaskRef, TaskStore};
use crate::state;

use super::{File, QueueClaim, TaskQueue, save};

#[derive(Deserialize, Serialize)]
pub(super) struct ConfirmedBatch {
    pub(super) ids: Vec<String>,
    task: TaskRef,
    subjects: Vec<String>,
}

impl QueueClaim {
    /// Save the outcome while the prompts are still held. A new process can
    /// finish local settlement from this receipt without dispatching a task.
    pub fn confirm(
        self,
        task: TaskRef,
        mut subjects: Vec<String>,
        store: &TaskStore,
    ) -> io::Result<()> {
        let _guard = state::lock_private_json(&self.file)?;
        let mut file = File::read(&self.file)?;
        if subjects.is_empty() {
            subjects.push(format!("other:{}", task.task_id));
        }
        let batch = ConfirmedBatch {
            ids: self.ids.clone(),
            task,
            subjects,
        };
        let references = batch.references();
        file.confirmed.push(batch);
        save(&self.file, &file)?;
        store.record_missing(&references)?;
        file.forget(&self.ids);
        save(&self.file, &file)
    }
}

impl TaskQueue {
    /// Link confirmed tasks and remove their prompts only after the links
    /// are saved. Unknown outcomes have no receipt and are never released.
    // qual:api - The desktop Queue calls this when reopened.
    pub fn settle_confirmed(&self, store: &TaskStore) -> io::Result<()> {
        let _guard = state::lock_private_json(&self.file)?;
        let mut file = File::read(&self.file)?;
        let count = file.confirmed.len();
        let result = replay(&mut file, store);
        if file.confirmed.len() != count {
            save(&self.file, &file)?;
        }
        result
    }
}

fn replay(file: &mut File, store: &TaskStore) -> io::Result<()> {
    let mut failure = None;
    let mut settled = Vec::new();
    for batch in &file.confirmed {
        if let Err(error) = store.record_missing(&batch.references()) {
            failure.get_or_insert(error);
        } else {
            settled.push(batch.ids.clone());
        }
    }
    for ids in settled {
        file.forget(&ids);
    }
    failure.map_or(Ok(()), Err)
}

impl ConfirmedBatch {
    fn references(&self) -> Vec<SubjectTaskRef> {
        self.subjects
            .iter()
            .map(|subject| SubjectTaskRef {
                subject: subject.clone(),
                task: self.task.clone(),
            })
            .collect()
    }
}
