use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{Context, IntoElement, ParentElement as _, Render, Styled as _, Window, div};
use subspace_api_client::signed_in_generation;
use subspace_api_client::{Backend, backend};
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    feedback, segmented,
};
use subspace_framework::lucide::IconName;

use super::{Form, ProjectsSettings};

impl Render for ProjectsSettings {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if signed_in_generation() != self.account {
            self.account = signed_in_generation();
            self.listing = None;
            self.fleet_checkout = Default::default();
            self.select(None, window, cx);
            self.reload(window, cx);
        }
        let tokens = Tokens::current(cx);
        let owner = cx.entity().downgrade();
        let mut labels = vec!["Projects".to_owned(), "Document types".to_owned()];
        if self.checkouts_supported() || self.fleet_checkout.tab {
            labels.push(super::fleet_checkout::CheckoutWords::new(FleetUniverse::current(cx)).tab);
        }
        let sections = segmented::control(
            "projects-settings-section",
            labels.into_iter().map(segmented::Segment::new),
            Some(if self.fleet_checkout.tab {
                2
            } else {
                usize::from(self.document_types)
            }),
            &tokens,
            move |index, _, window, cx| {
                _ = owner.update(cx, |this, cx| {
                    if index == 2 && !this.fleet_checkout.tab && !this.project_pending(cx) {
                        this.load_checkouts(window, cx);
                    }
                    this.document_types = index == 1;
                    this.fleet_checkout.tab = index == 2;
                    cx.notify();
                });
            },
        );
        let body = if self.fleet_checkout.tab {
            self.project_controls(&tokens, cx).into_any_element()
        } else if self.document_types {
            self.types.view().into_any_element()
        } else {
            self.project_controls(&tokens, cx).into_any_element()
        };
        v_flex().gap_3().child(sections).child(body)
    }
}

impl ProjectsSettings {
    fn project_controls(&self, tokens: &Tokens, cx: &Context<Self>) -> impl IntoElement {
        v_flex()
            .gap_3()
            .children((!self.fleet_checkout.tab).then(|| self.toolbar(cx)))
            .children(
                self.error.as_ref().map(|error| {
                    feedback::empty_line(tokens, "manage-project-error", error.clone())
                }),
            )
            .children((self.listing.is_none() && self.task.is_some()).then(|| {
                feedback::loading_line(tokens, "manage-project-loading", "Loading projects…")
            }))
            .child(
                h_flex()
                    .items_start()
                    .gap_4()
                    .child(self.directory(tokens, cx))
                    .child(div().min_w_0().flex_1().child(if self.fleet_checkout.tab {
                        self.checkout_view(tokens, cx).into_any_element()
                    } else {
                        self.form_view(tokens, cx).into_any_element()
                    })),
            )
    }

    fn toolbar(&self, cx: &Context<Self>) -> impl IntoElement {
        h_flex()
            .gap_2()
            .child(
                action_button(
                    "settings-new-project",
                    Intent::Primary,
                    Some(IconName::Plus),
                    "New project",
                )
                .disabled(!self.can_create() || self.project_pending(cx))
                .on_click(cx.listener(|this, _, window, cx| {
                    let approvals = this.listing.as_ref().is_some_and(|listing| {
                        listing.projects.is_empty()
                            || listing
                                .projects
                                .iter()
                                .any(|row| row.required_human_approval_types.is_some())
                    });
                    this.select(None, window, cx);
                    this.form = Some(Box::new(Form::create(approvals, window, cx)));
                    cx.notify();
                })),
            )
            .child(
                action_button(
                    "settings-reload-projects",
                    Intent::Quiet,
                    Some(IconName::RefreshCw),
                    "Reload projects",
                )
                .disabled(self.project_pending(cx))
                .on_click(cx.listener(|this, _, window, cx| this.reload(window, cx))),
            )
    }

    fn directory(&self, tokens: &Tokens, cx: &Context<Self>) -> impl IntoElement {
        let owner = cx.entity().downgrade();
        let filter = segmented::control(
            "projects-settings-filter",
            ["Active", "Archived"].map(segmented::Segment::new),
            Some(usize::from(self.archived)),
            tokens,
            move |index, _, window, cx| {
                _ = owner.update(cx, |this, cx| {
                    if !this.project_pending(cx) {
                        this.set_archived(index == 1, window, cx);
                    }
                })
            },
        );
        v_flex()
            .gap_2()
            .flex_shrink_0()
            .max_w_1_3()
            .child(filter)
            .children(
                self.listing
                    .iter()
                    .flat_map(|listing| &listing.projects)
                    .filter(|row| row.archived == self.archived)
                    .map(|row| {
                        let id = row.id.clone();
                        action_button(
                            format!("settings-project:{id}"),
                            if self.selected.as_ref() == Some(&id) {
                                Intent::Neutral
                            } else {
                                Intent::Quiet
                            },
                            Some(IconName::Folder),
                            row.name.clone(),
                        )
                        .disabled(self.project_pending(cx))
                        .on_click(cx.listener(
                            move |this, _, window, cx| this.select(Some(id.clone()), window, cx),
                        ))
                    }),
            )
    }

    fn form_view(&self, tokens: &Tokens, cx: &Context<Self>) -> impl IntoElement {
        let Some(form) = &self.form else {
            return v_flex();
        };
        let current = self.current();
        let creating = current.is_none();
        let locked = if creating {
            !self.can_create()
        } else {
            !self.can_edit() || current.is_some_and(|row| row.archived)
        };
        let title = current.map_or("New project", |row| row.name.as_str());
        let submit = (!locked).then(|| {
            action_button(
                "settings-save-project",
                Intent::Primary,
                Some(IconName::Check),
                if creating {
                    "Create project"
                } else {
                    "Save project"
                },
            )
            .disabled(form.workflow_pending(cx) || !form.approval_settings_editable(cx))
            .on_click(cx.listener(|this, _, window, cx| this.save(window, cx)))
        });
        v_flex()
            .gap_3()
            .child(div().text_size(tokens.heading_font).child(title.to_owned()))
            .child(
                h_flex().flex_wrap().gap_2().children(submit).children(
                    current
                        .filter(|_| backend() == Backend::Subspace)
                        .map(|row| {
                            self.archive_controls(row.archived, form.workflow_pending(cx), cx)
                        }),
                ),
            )
            .child(form.body(locked, tokens, cx))
    }

    fn archive_controls(
        &self,
        archived: bool,
        workflow_pending: bool,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let label = if archived {
            "Restore project"
        } else {
            "Archive project"
        };
        let mut row = h_flex().gap_2();
        if self.archive_confirmation {
            row = row
                .child(
                    action_button(
                        "settings-confirm-project-life",
                        Intent::Primary,
                        None,
                        label,
                    )
                    .disabled(!self.can_edit() || workflow_pending)
                    .on_click(cx.listener(|this, _, window, cx| this.confirm_archive(window, cx))),
                )
                .child(
                    action_button(
                        "settings-cancel-project-life",
                        Intent::Neutral,
                        None,
                        "Cancel",
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.archive_confirmation = false;
                        cx.notify();
                    })),
                );
        } else {
            row = row.child(
                action_button(
                    "settings-project-life",
                    Intent::Neutral,
                    Some(IconName::Archive),
                    label,
                )
                .disabled(!self.can_edit() || workflow_pending)
                .on_click(cx.listener(|this, _, _, cx| {
                    this.archive_confirmation = true;
                    cx.notify();
                })),
            );
        }
        row
    }
}
