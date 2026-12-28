use gpui_kit::{AppContext as _, Context, Task};
use subspace_api_client::{Client, Error, documents::ProjectDocument, signed_in_generation};

use crate::{ProjectSection, Projects, requests::transient_read};

#[derive(Default)]
pub(crate) struct Recent {
    pub(crate) result: Option<Result<Vec<ProjectDocument>, Error>>,
    pub(super) task: Option<Task<()>>,
}

// qual:allow(coupling, oi) reason: "Recent document reads use the Projects account, selection and task lifetime."
impl Projects {
    pub(crate) fn read_recent_documents(&mut self, cx: &mut Context<Self>) {
        if self.documents.recent.task.is_some() {
            return;
        }
        let Some(project) = self
            .selected
            .clone()
            .filter(|_| self.section == ProjectSection::Overview)
        else {
            return;
        };
        let account = self.account;
        let target = project.clone();
        let read = cx.background_spawn(async move {
            let client = Client::new()?;
            if signed_in_generation() != account {
                return Err(Error::SignInNeeded);
            }
            client.recent_project_documents(&target)
        });
        self.documents.recent.task = Some(cx.spawn(async move |owner, cx| {
            let result = read.await;
            _ = owner.update(cx, |this, cx| {
                if this.selected.as_deref() == Some(&project) && signed_in_generation() == account {
                    let recent = &mut this.documents.recent;
                    recent.task = None;
                    let kept = recent.result.as_ref().is_some_and(Result::is_ok)
                        && result.as_ref().is_err_and(|error| transient_read(*error));
                    if !kept && recent.result.as_ref() != Some(&result) {
                        recent.result = Some(result);
                        cx.notify();
                    }
                }
            });
        }));
    }
}
