//! What developer mode adds to the view: the Drafts rows, the Panel and
//! Source tabs, the source pane with its file list and code editor, the
//! draft toolbar, the Output panel and the draft states.

use gpui_kit::component::Disableable as _;
use gpui_kit::{
    Context, InteractiveElement as _, IntoElement, ParentElement as _, Styled as _,
    TestSupportExt as _, div,
};
use subspace_framework::dashboard::action::{self, Intent};
use subspace_framework::dashboard::tabs::{self, TabSpec};
use subspace_framework::dashboard::workspace::{self, InspectorTab};
use subspace_framework::dashboard::{Tokens, feedback, fields};
use subspace_framework::lucide::IconName;

use crate::TsxSpaces;
use crate::drafts::Draft;
use crate::studio::Tab;
use crate::toolchain::Log;

mod source;
pub(crate) use source::source_pane;

/// How much of a failed build the content pane shows; Output has it all.
const FAILURE_LINES: usize = 12;

/// The navigator's Drafts rows, each marked as unsigned.
pub(crate) fn draft_rows(this: &TsxSpaces, cx: &mut Context<TsxSpaces>) -> Vec<workspace::NavRow> {
    this.drafts
        .iter()
        .map(|draft| {
            let name = draft.name.clone();
            workspace::NavRow::new(format!("draft:{name}"), draft.title.clone())
                .icon(IconName::FileCode)
                .count("Draft · unsigned")
                .selected(this.selected_draft.as_ref() == Some(&draft.name))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.select_draft(name.clone(), window, cx);
                }))
        })
        .collect()
}

/// Panel, then Source: the source is read-only for a signed package.
pub(crate) fn tabs(this: &TsxSpaces, cx: &mut Context<TsxSpaces>) -> tabs::TabBar {
    tabs::pane_tab_bar("tsx-tabs")
        .child(tabs::tab(TabSpec::new("Panel", IconName::LayoutPanelTop)))
        .child(tabs::tab(TabSpec::new(source_label(this), IconName::Code)))
        .selected_index(tab_index(this.tab))
        .on_click(cx.listener(|this, index: &usize, window, cx| {
            let tab = if *index == 1 { Tab::Source } else { Tab::Panel };
            this.set_tab(tab, window, cx);
        }))
}

/// The Source tab's name: read-only unless a draft is open.
fn source_label(this: &TsxSpaces) -> &'static str {
    if this.saved.developer_mode
        && this.selected_draft.is_none()
        && !this.recovery_source.is_empty()
    {
        return "Retained source";
    }
    match this.selected_draft {
        Some(_) => "Source",
        None => "Source (read-only)",
    }
}

/// The tab bar's index of `tab`.
fn tab_index(tab: Tab) -> usize {
    usize::from(tab == Tab::Source)
}

/// The draft's toolbar: Save, Test and Run, with New draft and Delete.
pub(crate) fn draft_toolbar(this: &TsxSpaces, cx: &mut Context<TsxSpaces>) -> workspace::Toolbar {
    let dirty = this.source.as_ref().is_some_and(|source| source.dirty);
    let working = this.working.is_some();
    let button = |id: &'static str, icon, label: &'static str, intent: Intent| {
        action::toolbar_button(id, icon, label, (intent, true), cx).disabled(working)
    };
    let save = button(
        "tsx-save",
        IconName::Save,
        "Save",
        if dirty {
            Intent::Primary
        } else {
            Intent::Neutral
        },
    )
    .disabled(working || !dirty)
    .on_click(cx.listener(|this, _, window, cx| {
        this.save(window, cx);
    }));
    let test = button("tsx-test", IconName::FlaskConical, "Test", Intent::Neutral)
        .loading(this.working == Some(Log::Test))
        .on_click(cx.listener(|this, _, window, cx| this.test_draft(window, cx)));
    let run = button("tsx-run", IconName::Play, "Run", Intent::Primary)
        .loading(this.working == Some(Log::Build))
        .on_click(cx.listener(|this, _, window, cx| this.run_draft(window, cx)));
    let new = action::toolbar_button(
        "tsx-new-draft",
        IconName::FilePlus,
        "New draft",
        (Intent::Neutral, false),
        cx,
    )
    .on_click(cx.listener(|_, _, window, cx| TsxSpaces::new_draft(window, cx)));
    let delete = action::toolbar_button(
        "tsx-delete-draft",
        IconName::Trash,
        "Delete draft",
        (Intent::Neutral, false),
        cx,
    )
    .disabled(working)
    .on_click(cx.listener(|this, _, window, cx| this.delete_draft(window, cx)));
    workspace::Toolbar::new("tsx-toolbar")
        .trailing(save)
        .trailing(test)
        .trailing(run)
        .trailing(new)
        .trailing(delete)
}

/// Fork to draft, on a signed package's source.
pub(crate) fn fork_button(
    cx: &mut Context<TsxSpaces>,
) -> subspace_framework::dashboard::icon_button::IconButton {
    action::toolbar_button(
        "tsx-fork",
        IconName::GitFork,
        "Fork to draft",
        (Intent::Neutral, true),
        cx,
    )
    .on_click(cx.listener(|this, _, window, cx| this.fork(window, cx)))
}

/// New draft, in the navigator's header when developer mode is on.
pub(crate) fn new_draft_action(cx: &mut Context<TsxSpaces>) -> impl IntoElement {
    action::icon_button(
        "tsx-nav-new-draft",
        Intent::Quiet,
        IconName::FilePlus,
        "New draft",
    )
    .on_click(cx.listener(|_, _, window, cx| TsxSpaces::new_draft(window, cx)))
}

/// The Output panel: the draft's build, test and runtime output.
pub(crate) fn output(this: &TsxSpaces, cx: &mut Context<TsxSpaces>) -> workspace::Inspector {
    let selected = Log::ALL
        .iter()
        .position(|log| *log == this.output_log())
        .unwrap_or_default();
    let space = cx.entity().downgrade();
    let inspector = workspace::Inspector::new("tsx-output", "Output")
        .tabs(
            Log::ALL.iter().map(|log| InspectorTab::new(log.title())),
            selected,
            move |index, _, window, cx| {
                if let Some(log) = Log::ALL.get(index) {
                    space
                        .update(cx, |this, cx| this.show_log(*log, window, cx))
                        .ok();
                }
            },
        )
        .on_close(
            "Close output",
            cx.listener(|this, _, _, cx| {
                this.output_shown = false;
                cx.notify();
            }),
        );
    match &this.output {
        Some(output) => inspector.child(
            div()
                .id("tsx-output-text")
                .test_support()
                .size_full()
                .child(fields::code_editor(&output.view, "Output").h_full()),
        ),
        None => inspector,
    }
}

/// A draft with no build yet.
pub(crate) fn not_built(tokens: &Tokens, cx: &mut Context<TsxSpaces>) -> gpui_kit::Div {
    let run = feedback::recovery_action(
        "tsx-not-built-run",
        Intent::Primary,
        IconName::Play,
        "Run",
        cx.listener(|this, _, window, cx| this.run_draft(window, cx)),
    );
    feedback::empty_with_actions(
        tokens,
        "tsx-not-built",
        "This draft has not been built",
        "Run builds it with nsh and shows it here. Edit it under Source; Output shows the build, test and runtime output.",
        [run],
    )
}

/// A draft whose last build failed: the start of the output, and Run again.
pub(crate) fn build_failed(
    tokens: &Tokens,
    output: &str,
    cx: &mut Context<TsxSpaces>,
) -> gpui_kit::Div {
    let lines: Vec<&str> = output
        .lines()
        .filter(|line| !line.trim().is_empty())
        .take(FAILURE_LINES)
        .collect();
    let run = feedback::recovery_action(
        "tsx-build-failed-run",
        Intent::Primary,
        IconName::Play,
        "Run again",
        cx.listener(|this, _, window, cx| this.run_draft(window, cx)),
    );
    feedback::error_box_with_actions(
        tokens,
        "tsx-build-failed",
        "The draft did not build",
        format!(
            "{}\n\nOutput › Build has the whole output.",
            lines.join("\n")
        ),
        [run],
    )
}

/// The status bar for a draft: unsigned, and what it may read.
pub(crate) fn draft_status(this: &TsxSpaces, draft: &Draft) -> String {
    let granted = draft.identity.granted(&this.saved);
    let reads = if draft.identity.declared.is_empty() {
        "asks for no capabilities".to_owned()
    } else {
        format!(
            "{} of {} capabilities granted",
            granted.len(),
            draft.identity.declared.len()
        )
    };
    let working = match this.working {
        Some(Log::Build) => " · building",
        Some(Log::Test) => " · testing",
        _ => "",
    };
    format!(
        "{} · unsigned draft ({}) · {reads}{working}",
        draft.title, draft.identity.app_id
    )
}
