//! The selected initiative's linked GitHub repositories, shared across Spaces.

use std::collections::HashSet;

use gpui_kit::{App, AppContext as _, Context, Entity, Global, Subscription, Task};

use super::Catalog;
use crate::{Backend, Client, Error, native};

mod picker;
pub use picker::{Picker, navigator};

struct Shared(Entity<Repositories>);
impl Global for Shared {}

#[derive(Clone, PartialEq, Eq)]
struct Selection {
    scope: Option<u64>,
    place: String,
    initiative: String,
}

impl Selection {
    fn current(catalog: &Catalog) -> Option<Self> {
        let scope = catalog.scope;
        // A temporary membership failure leaves the last verified place and
        // memberships in the catalogue. Sign-out, refusals and scope changes retire them.
        if scope != native::generation() || !(catalog.memberships_known() || catalog.outcome.failed)
        {
            return None;
        }
        Some(Self {
            scope,
            place: catalog.place.clone()?,
            initiative: catalog.selected()?.id.clone(),
        })
    }

    fn same_scope(&self, other: &Self) -> bool {
        self.scope == other.scope && self.place == other.place
    }

    fn read(&self) -> Result<Vec<String>, Error> {
        if self.scope != native::generation() {
            return Err(Error::SignInNeeded);
        }
        let client = Client::new()?;
        let result = client.initiative_repository_catalogue(&self.initiative)?;
        Ok(result
            .items
            .into_iter()
            .map(|item| item.repository)
            .collect())
    }
}

/// One verified repository read, independent of the person's GitHub account
/// and local favourites. Changing the initiative retires the old read.
struct Repositories {
    catalog: Entity<Catalog>,
    selection: Option<Selection>,
    repos: Vec<String>,
    available: bool,
    retry_on_activation: bool,
    fetch: Option<Task<()>>,
    _selection: Subscription,
}

impl Repositories {
    fn shared(cx: &mut App) -> Option<Entity<Self>> {
        if !crate::has_backend() || crate::backend() != Backend::Subspace {
            return None;
        }
        if let Some(shared) = cx.try_global::<Shared>() {
            return Some(shared.0.clone());
        }
        let catalog = Catalog::shared(cx);
        let repositories = cx.new(|cx| Self::new(catalog, cx));
        cx.set_global(Shared(repositories.clone()));
        Some(repositories)
    }

    fn new(catalog: Entity<Catalog>, cx: &mut Context<Self>) -> Self {
        let selection = cx.observe(&catalog, |this, _, cx| this.load(false, cx));
        Self {
            catalog,
            selection: None,
            repos: Vec::new(),
            available: false,
            retry_on_activation: false,
            fetch: None,
            _selection: selection,
        }
    }

    /// Resolve repositories when a GitHub Space first opens.
    fn activate(&mut self, cx: &mut Context<Self>) {
        if !self.catalog.read(cx).memberships_known() {
            self.catalog.update(cx, Catalog::refresh);
        }
        self.load(self.retry_on_activation, cx);
    }

    /// Retry the repository read alongside an explicit reload.
    fn refresh(&mut self, cx: &mut Context<Self>) {
        self.catalog.update(cx, Catalog::refresh);
        self.load(true, cx);
    }

    fn names(&self) -> &[String] {
        &self.repos
    }

    fn load(&mut self, refresh: bool, cx: &mut Context<Self>) {
        let selection = Selection::current(self.catalog.read(cx));
        if self.selection != selection {
            self.follow(selection, cx);
        } else if refresh && self.fetch.is_none() {
            self.fetch(cx);
        }
    }

    fn follow(&mut self, selection: Option<Selection>, cx: &mut Context<Self>) {
        self.available &= self
            .selection
            .as_ref()
            .zip(selection.as_ref())
            .is_some_and(|(old, new)| old.same_scope(new));
        self.selection = selection;
        self.retry_on_activation = false;
        self.repos.clear();
        self.fetch = None;
        self.fetch(cx);
        cx.notify();
    }

    fn fetch(&mut self, cx: &mut Context<Self>) {
        let Some(selection) = self.selection.clone() else {
            return;
        };
        let read = selection.clone();
        let task = cx.background_spawn(async move { read.read() });
        self.fetch = Some(cx.spawn(async move |entity, cx| {
            let result = task.await;
            _ = entity.update(cx, |this, cx| this.finish(selection, result, cx));
        }));
    }

    fn finish(
        &mut self,
        selection: Selection,
        result: Result<Vec<String>, Error>,
        cx: &mut Context<Self>,
    ) {
        if self.selection.as_ref() != Some(&selection) {
            return;
        }
        self.fetch = None;
        if Selection::current(self.catalog.read(cx)).as_ref() == Some(&selection)
            && self.apply(result)
        {
            cx.notify();
        }
    }

    fn apply(&mut self, result: Result<Vec<String>, Error>) -> bool {
        self.retry_on_activation = false;
        match result {
            Ok(repos) => self.replace(true, repos),
            Err(Error::Forbidden) => self.replace(self.available, Vec::new()),
            Err(Error::NotFound | Error::SignInNeeded) => self.replace(false, Vec::new()),
            Err(_) => {
                self.retry_on_activation = true;
                false
            }
        }
    }

    fn replace(&mut self, available: bool, repos: Vec<String>) -> bool {
        let changed = self.available != available || self.repos != repos;
        self.available = available;
        self.repos = repos;
        changed
    }
}

/// Retire an older read after Settings changes this initiative's repository links.
pub fn refresh_after_edit(initiative: &str, cx: &mut App) {
    let Some(shared) = cx.try_global::<Shared>().map(|shared| shared.0.clone()) else {
        return;
    };
    shared.update(cx, |repos, cx| {
        if repos
            .selection
            .as_ref()
            .is_some_and(|selection| selection.initiative == initiative)
        {
            repos.fetch = None;
            repos.load(true, cx);
        }
    });
}

/// Linked repositories first. Preserve the spelling of a configured
/// favourite so existing GitHub keys and cached records still match it.
pub fn ordered(linked: &[String], favourites: &[String]) -> Vec<String> {
    if linked.is_empty() {
        return favourites.to_vec();
    }
    let mut seen = HashSet::new();
    linked
        .iter()
        .map(|name| {
            favourites
                .iter()
                .find(|repo| repo.eq_ignore_ascii_case(name))
                .unwrap_or(name)
        })
        .chain(favourites)
        .filter(|name| seen.insert(name.to_ascii_lowercase()))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests;
