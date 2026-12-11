//! Apply initiative changes without changing the selected Space initiative.

use gpui_kit::{App, Context, Window};
use subspace_api_client::initiative_admin::{Initiative, Repositories, SettingsError};
use subspace_api_client::{Client, initiatives::repositories};

use super::{Page, Screen, refresh_assignments};
use subspace_framework::dashboard::avatar::FleetUniverse;

const MAX_INITIATIVE_NAME: usize = 120;
const MAX_DIRECT_FLEETS: usize = 100;
const MAX_GITHUB_OWNER: usize = 39;
const MAX_GITHUB_REPO: usize = 100;

impl Page {
    pub(super) fn start_create(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.reset_feedback();
        self.screen = Screen::Create;
        self.inputs.name.update(cx, |input, cx| {
            input.set_value("", window, cx);
            input.focus(window, cx);
        });
        cx.notify();
    }

    pub(super) fn create_initiative(&mut self, cx: &mut Context<Self>) {
        let Some(catalogue) = self
            .catalogue
            .as_ref()
            .filter(|catalogue| catalogue.can_edit())
        else {
            return;
        };
        let name = self.inputs.name.read(cx).value().trim().to_owned();
        if name.is_empty()
            || name.encode_utf16().count() > MAX_INITIATIVE_NAME
            || name.chars().any(char::is_control)
        {
            self.error = Some("Enter an initiative name of up to 120 characters.".into());
            cx.notify();
            return;
        }
        let owner = catalogue.me.user_id.clone();
        let open = |page: &mut Self, initiative: Initiative, cx: &mut Context<Self>| {
            let id = initiative.id.clone();
            if let Some(catalogue) = &mut page.catalogue {
                catalogue.initiatives.insert(0, initiative);
            }
            page.open(id, cx);
            page.confirmation = Some("Initiative created.");
        };
        self.write(
            "Creating initiative…",
            move |client| client.create_initiative(&name, &owner),
            |_, cx| refresh_assignments(cx),
            open,
            cx,
        );
    }

    pub(super) fn toggle_fleet(&mut self, id: &str, checked: bool, cx: &mut Context<Self>) {
        if let Some(detail) = self.detail_mut() {
            if checked {
                if detail.assigned.len() >= MAX_DIRECT_FLEETS {
                    let universe = FleetUniverse::current(cx);
                    self.error = Some(super::words::too_many(universe, MAX_DIRECT_FLEETS));
                    cx.notify();
                    return;
                }
                detail.assigned.push(id.into());
            } else {
                detail.assigned.retain(|fleet| fleet != id);
            }
            self.error = None;
            cx.notify();
        }
    }

    pub(super) fn make_primary(&mut self, id: &str, cx: &mut Context<Self>) {
        if let Some(detail) = self.detail_mut()
            && let Some(index) = detail.assigned.iter().position(|fleet| fleet == id)
        {
            detail.assigned[..=index].rotate_right(1);
            self.error = None;
            cx.notify();
        }
    }

    pub(super) fn save_fleets(&mut self, cx: &mut Context<Self>) {
        let Some(detail) = self.detail() else { return };
        let id = detail.initiative.id.clone();
        let version = detail.initiative.version;
        let assigned = detail.assigned.clone();
        self.write(
            "Saving the assignment…",
            move |client| client.save_initiative_fleets(&id, &assigned, version),
            |_, cx| refresh_assignments(cx),
            Self::apply_fleets,
            cx,
        );
    }

    fn apply_fleets(&mut self, initiative: Initiative, _: &mut Context<Self>) {
        self.remember(&initiative);
        // Descendants can inherit this assignment. Read their summaries again on return.
        self.catalogue_stale = true;
        let Some(detail) = self.detail_mut() else {
            return;
        };
        detail.assigned = initiative.assigned_fleets().to_vec();
        detail.initiative = initiative;
        self.confirmation = Some("Assignment saved.");
    }

    pub(super) fn add_repository(&mut self, cx: &mut Context<Self>) {
        let name = self.inputs.repository.read(cx).value().trim().to_owned();
        if !repository_name(&name) {
            self.error = Some("Use a GitHub repository name in the form owner/repository.".into());
            cx.notify();
            return;
        }
        let Some(detail) = self.detail() else { return };
        if detail
            .repositories
            .items
            .iter()
            .any(|item| item.repository.eq_ignore_ascii_case(&name))
        {
            self.error = Some("This repository is already linked.".into());
            cx.notify();
            return;
        }
        self.change_repository(name, false, cx);
    }

    pub(super) fn change_repository(
        &mut self,
        repository: String,
        remove: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(detail) = self.detail() else { return };
        let id = detail.initiative.id.clone();
        let version = detail.initiative.version;
        let refresh_id = id.clone();
        self.write(
            if remove {
                "Removing repository…"
            } else {
                "Adding repository…"
            },
            move |client| {
                if remove {
                    client.remove_initiative_repository(&id, &repository, version)
                } else {
                    client.add_initiative_repository(&id, &repository, version)
                }
            },
            move |_, cx| repositories::refresh_after_edit(&refresh_id, cx),
            move |page, repos, cx| page.apply_repositories(repos, remove, cx),
            cx,
        );
    }

    fn apply_repositories(&mut self, repos: Repositories, remove: bool, cx: &mut Context<Self>) {
        let Some(detail) = self.detail_mut() else {
            return;
        };
        detail.initiative.version = repos.version;
        detail.repositories = repos;
        self.confirmation = Some(if remove {
            "Repository removed."
        } else {
            "Repository added."
        });
        if !remove {
            _ = self.window.update(cx, |_, window, cx| {
                self.inputs
                    .repository
                    .update(cx, |input, cx| input.set_value("", window, cx));
            });
        }
    }

    fn write<T: Send + 'static>(
        &mut self,
        label: &'static str,
        request: impl FnOnce(&Client) -> Result<T, SettingsError> + Send + 'static,
        refresh: impl FnOnce(&T, &mut App) + 'static,
        apply: impl FnOnce(&mut Self, T, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) {
        if self.busy.is_some() || self.reload_needed || !self.connected(cx) {
            return;
        }
        self.run(label, request, refresh, apply, cx);
    }
}

fn repository_name(name: &str) -> bool {
    let Some((owner, repo)) = name.split_once('/') else {
        return false;
    };
    (1..=MAX_GITHUB_OWNER).contains(&owner.len())
        && owner
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        && (1..=MAX_GITHUB_REPO).contains(&repo.len())
        && !matches!(repo, "." | "..")
        && repo
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}
