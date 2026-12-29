use gpui_kit::{AppContext as _, Context, Task, Window};
use subspace_api_client::{Client, Error, search_cache::access_revision, signed_in_generation};

use crate::Projects;

#[cfg(test)]
thread_local! {
    /// Stands in for the signed-in client on the thread of a test.
    pub(crate) static STAND_IN: std::cell::RefCell<Option<Client>> =
        const { std::cell::RefCell::new(None) };
}

fn client() -> Result<Client, Error> {
    #[cfg(test)]
    if let Some(client) = STAND_IN.with_borrow(Clone::clone) {
        return Ok(client);
    }
    Client::new()
}

/// Who is signed in, and what they may see, for as long as both stay the same.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct AccountScope {
    account: Option<u64>,
    revision: u64,
}

impl AccountScope {
    pub(crate) fn now() -> Self {
        Self {
            account: signed_in_generation(),
            revision: access_revision(),
        }
    }

    pub(crate) fn is_current(self) -> bool {
        self.matches(Self::now())
    }

    fn matches(self, other: Self) -> bool {
        self.account == other.account && self.revision == other.revision
    }

    pub(crate) fn of(board: &Projects) -> Self {
        Self {
            account: board.account,
            revision: board.access_revision,
        }
    }

    pub(crate) fn spawn<T: Send + 'static, E: From<Error> + Send + 'static>(
        self,
        work: impl FnOnce(&Client) -> Result<T, E> + Send + 'static,
        done: impl FnOnce(&mut Projects, Result<T, E>, &mut Context<Projects>) + 'static,
        cx: &Context<Projects>,
    ) -> Task<()> {
        let pending = cx.background_spawn(async move { self.run(work) });
        cx.spawn(async move |board, cx| {
            let result = pending.await;
            _ = board.update(cx, |board, cx| {
                if self.is_current() && self.matches(Self::of(board)) {
                    done(board, result, cx);
                }
            });
        })
    }

    pub(crate) fn run<T, E: From<Error>>(
        self,
        work: impl FnOnce(&Client) -> Result<T, E>,
    ) -> Result<T, E> {
        let client = client()?;
        if !self.is_current() {
            return Err(Error::SignInNeeded.into());
        }
        work(&client)
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct ProjectScope {
    project: String,
    account: AccountScope,
}

impl ProjectScope {
    pub(crate) fn selected(board: &Projects) -> Option<Self> {
        Some(Self {
            project: board.selected.clone()?,
            account: AccountScope::of(board),
        })
    }

    pub(crate) fn current(&self, board: &Projects) -> bool {
        self.account.is_current() && board.selected.as_ref() == Some(&self.project)
    }

    pub(crate) fn run_scoped<T, E>(
        self,
        work: impl FnOnce(Client, String) -> Result<T, E>,
    ) -> Result<T, E>
    where
        E: From<Error>,
    {
        self.account
            .run(|client| work(client.clone(), self.project))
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

    /// Like `spawn`, for a reply that needs the window.
    pub(crate) fn spawn_in<T, E>(
        self,
        work: impl FnOnce(Client, String) -> Result<T, E> + Send + 'static,
        done: impl FnOnce(&mut Projects, Result<T, E>, &mut Window, &mut Context<Projects>) + 'static,
        window: &Window,
        cx: &Context<Projects>,
    ) -> Task<()>
    where
        T: Send + 'static,
        E: From<Error> + Send + 'static,
    {
        let target = self.clone();
        let pending = cx.background_spawn(async move { target.run_scoped(work) });
        cx.spawn_in(window, async move |board, cx| {
            let result = pending.await;
            _ = board.update_in(cx, |board, window, cx| {
                if self.current(board) {
                    done(board, result, window, cx);
                }
            });
        })
    }
}
