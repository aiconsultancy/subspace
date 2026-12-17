//! Fast local filters over the loaded list. Personal review requests belong
//! to GitHub's dedicated view, not the repository-wide review decision.
use gpui_kit::{AnyElement, Context};
use subspace_framework::client_github::model::{CheckState, GhItem, PrState, ReviewDecision};
use subspace_framework::dashboard::PaletteCommand;
use subspace_framework::dashboard::action::menu_button;
use subspace_framework::dashboard::menu::MenuOption;
use subspace_framework::lucide::IconName;

use crate::{Github, MenuRequest, MenuTarget};

pub(super) const ANCHOR: &str = "gh-status";

#[derive(Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum Filter {
    #[default]
    All,
    Failing,
    Changes,
    Drafts,
}

const FILTERS: [(Filter, &str, &str); 4] = [
    (Filter::All, "all", "All statuses"),
    (Filter::Failing, "failing", "Failing checks"),
    (Filter::Changes, "changes", "Changes requested"),
    (Filter::Drafts, "drafts", "Drafts"),
];

impl Filter {
    pub(super) fn includes(self, item: &GhItem) -> bool {
        match self {
            Self::All => true,
            Self::Failing => item.checks == Some(CheckState::Failure),
            Self::Changes => item.review_decision == Some(ReviewDecision::ChangesRequested),
            Self::Drafts => item.state == PrState::Draft,
        }
    }

    fn label(self) -> &'static str {
        FILTERS
            .iter()
            .find(|(value, _, _)| *value == self)
            .map_or("Status", |(_, _, name)| name)
    }
}

impl Github {
    pub(super) fn status_commands(&self) -> impl Iterator<Item = PaletteCommand> + use<> {
        let board = self.weak.clone();
        FILTERS.into_iter().map(move |(_, id, title)| {
            let weak = board.clone();
            PaletteCommand::callback(format!("Filter pull requests · {title}"), move |_, cx| {
                _ = weak.update(cx, |this, cx| {
                    if this.diff.is_none() && this.list.open_row().is_none() {
                        this.pick_status(id, cx);
                    }
                });
            })
            .keywords("status review checks drafts")
        })
    }

    pub(super) fn status_filter_button(&self, cx: &mut Context<Self>) -> AnyElement {
        let filter = self.status_filter;
        let button = menu_button(
            "gh-status-button",
            IconName::ListFilter,
            filter.label(),
            filter != Filter::All,
        )
        .accessibility_label(format!("Filter pull requests, {}", filter.label()))
        .on_click(cx.listener(|board, _, window, cx| {
            let mut options = FILTERS
                .into_iter()
                .map(|(value, id, label)| {
                    MenuOption::new(id, label).checked(board.status_filter == value)
                })
                .collect::<Vec<_>>();
            options.push(MenuOption::new("review", "Needs my review"));
            board.open_menu_at(
                MenuRequest {
                    label: "Filter pull requests",
                    placeholder: "Find a filter",
                    options,
                    target: MenuTarget::Status,
                },
                None,
                window,
                cx,
            );
        }));
        self.menu_anchors.trigger(ANCHOR, button, cx)
    }

    pub(super) fn pick_status(&mut self, id: &str, cx: &mut Context<Self>) {
        if id == "review" {
            self.go_section("review", cx);
        } else if let Some((filter, _, _)) = FILTERS.iter().find(|(_, key, _)| *key == id) {
            self.status_filter = *filter;
            self.rebuild(cx);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{model::SectionData, sample};
    use gpui_kit::TestAppContext;
    use subspace_framework::dashboard::Dashboard as _;

    #[gpui_kit::test]
    fn filter_counts_only_matching_rows_and_personal_review_uses_github(cx: &mut TestAppContext) {
        cx.update(|cx| {
            gpui_kit::init(cx);
            subspace_framework::dashboard::prefs::init_file(None, cx);
        });
        let window = cx.add_window(Github::new);
        window
            .update(cx, |board, _, cx| {
                let mut items = sample::items();
                items.retain(|item| {
                    item.kind == subspace_framework::client_github::model::ItemKind::Pr
                });
                for item in &mut items {
                    item.state = PrState::Open;
                    item.checks = None;
                    item.review_decision = Some(ReviewDecision::ReviewRequired);
                }
                items[0].checks = Some(CheckState::Failure);
                items[1].review_decision = Some(ReviewDecision::ChangesRequested);
                items[2].state = PrState::Draft;
                let keys: Vec<_> = items.iter().map(|item| item.key.clone()).collect();
                board.account = Some("octo-dev".into());
                board.section = "mine";
                let account = board.data.entry("octo-dev".into()).or_default();
                account.sections.insert(
                    board.section,
                    SectionData {
                        total: 5,
                        items,
                        at: 0,
                    },
                );
                for (index, id) in ["failing", "changes", "drafts"].into_iter().enumerate() {
                    board.pick_status(id, cx);
                    assert_eq!(board.list.rows().count(), 1);
                    assert_eq!(board.list.groups()[0].count.as_deref(), Some("1"));
                    assert_eq!(board.list.rows().next().unwrap().key.as_ref(), keys[index]);
                }
                board.pick_status("all", cx);
                assert_eq!(board.list.rows().count(), 5);
                board.pick_status("drafts", cx);
                board.pick_status("review", cx);
                assert_eq!(board.section, "review");
                assert!(board.status_filter == Filter::All);
                assert_eq!(board.list.rows().count(), 0);
            })
            .unwrap();
    }
}
