use gpui_kit::{AppContext as _, Context, Task};
use subspace_api_client::{Client, Error, search_cache::access_revision, signed_in_generation};

use crate::Projects;

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct ProjectScope {
    project: String,
    account: Option<u64>,
    revision: u64,
}

impl ProjectScope {
    pub(crate) fn selected(board: &Projects) -> Option<Self> {
        Some(Self {
            project: board.selected.clone()?,
            account: board.account,
            revision: board.access_revision,
        })
    }

    fn account_is_current(&self) -> bool {
        self.account == signed_in_generation() && self.revision == access_revision()
    }

    pub(crate) fn current(&self, board: &Projects) -> bool {
        self.account_is_current() && board.selected.as_ref() == Some(&self.project)
    }

    pub(crate) fn run_scoped<T, E>(
        self,
        work: impl FnOnce(Client, String) -> Result<T, E>,
    ) -> Result<T, E>
    where
        E: From<Error>,
    {
        let client = Client::new()?;
        if !self.account_is_current() {
            return Err(Error::SignInNeeded.into());
        }
        work(client, self.project)
    }

    pub(crate) fn spawn<T, E>(
        self,
        work: impl FnOnce(Client, String) -> Result<T, E> + Send + 'static,
        done: impl FnOnce(&mut Projects, Result<T, E>, &mut Context<Projects>) + 'static,
        cx: &Context<Projects>,
    ) -> Task<()>
    where
        T: Send + 'static,
        E: From<Error> + Send + 'static,
    {
        let target = self.clone();
        let pending = cx.background_spawn(async move { target.run_scoped(work) });
        cx.spawn(async move |board, cx| {
            let result = pending.await;
            _ = board.update(cx, |board, cx| {
                if self.current(board) {
                    done(board, result, cx);
                }
            });
        })
    }
}
