//! Headless GPUI integration tests for the Session Flow Space.

mod access_and_threads;
mod live;
mod live_fixtures;
mod live_harness;
mod perf;
mod refusal_and_switch;
mod thread_fixtures;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    Context, Entity, Focusable as _, IntoElement as _, Render as _, TestAppContext,
    VisualTestContext, Window,
};
use subspace_framework::dashboard::test_support::ToolbarTestAppContext as _;
use subspace_framework::dashboard::workspace::SpaceDock;
use subspace_framework::dashboard::{Dashboard as _, bind_keys, prefs};

use crate::SessionFlow;
use crate::model::{
    ActiveTab, AgeFilter, GraphScope, TranscriptDetail, TranscriptScope, WalkDirection,
};

fn root(
    board: &mut SessionFlow,
    window: &mut Window,
    cx: &mut Context<SessionFlow>,
) -> gpui_kit::AnyElement {
    board.render(window, cx).into_any_element()
}

fn draw(cx: &mut VisualTestContext) {
    cx.run_until_parked();
    cx.update(|window, cx| window.render_frame(cx));
}

fn mounted(cx: &mut TestAppContext) -> (Entity<SessionFlow>, &mut VisualTestContext) {
    cx.update(|cx| {
        prefs::init_file(None, cx);
        bind_keys(cx);
        SessionFlow::bind_keys(cx);
    });
    let (board, cx) = cx.mount_toolbar(1280.0, root);
    board.update(cx, |this, cx| {
        this.toggle_stream(cx);
    });
    let handle = board.read_with(cx, |this, cx| this.focus_handle(cx));
    cx.update(|window, cx| window.focus(&handle, cx));
    draw(cx);
    (board, cx)
}

#[gpui_kit::test]
fn renders_sessions_inline_subagents_and_four_transcript_detail_levels(cx: &mut TestAppContext) {
    let (board, cx) = mounted(cx);

    board.update(cx, |this, cx| {
        assert_eq!(this.view.active_tab, ActiveTab::Graph);
        assert!(this.view.show_subagents);
        this.set_age_filter(AgeFilter::All, cx);
        this.toggle_subagents_overlay(cx);
        assert!(!this.view.show_subagents);
        this.toggle_subagents_overlay(cx);
        this.select_scope(GraphScope::Thread("conv-14".to_owned()), cx);
        assert_eq!(this.view.transcript_scope, TranscriptScope::ThreadOnly);
        this.walk_hop(WalkDirection::Next, cx);
        this.open_subagents("crew-wren", None, cx);
        assert_eq!(this.view.active_tab, ActiveTab::Subagents);
    });
    draw(cx);

    for level in TranscriptDetail::ALL {
        board.update(cx, |this, cx| {
            this.open_transcript("crew-wren", None, cx);
            this.set_transcript_detail(level, cx);
            assert_eq!(this.view.transcript_detail, level);
        });
        draw(cx);
    }

    let docks = board.update(cx, |this, cx| {
        this.toggle_transcript_scope(cx);
        assert_eq!(this.view.transcript_scope, TranscriptScope::FullSession);
        assert!(this.view.docks.sidebar_summary);
        this.toggle_sidebar_summary(cx);
        assert!(!this.view.docks.sidebar_summary);
        this.toggle_sidebar_summary(cx);
        assert!(this.view.docks.sidebar_summary);
        this.toggle_dock_visibility(SpaceDock::Inspector, cx);
        this.docks(cx)
    });
    assert_eq!(docks.navigator, Some(true));
    assert_eq!(docks.inspector, Some(false));

    board.update(cx, |this, cx| {
        assert!(this.open_link("session-flow://sidebar-summary/off", cx));
        assert!(!this.view.docks.sidebar_summary);
        assert!(this.open_link("session-flow://sidebar-summary/on", cx));
        assert!(this.view.docks.sidebar_summary);
        assert!(this.view.docks.inspector);
    });
    draw(cx);
}

fn press_key(cx: &mut VisualTestContext, key: &str) {
    cx.simulate_keystrokes(key);
    draw(cx);
}

#[gpui_kit::test]
fn quick_summary_detail_keys_and_escape_return_to_origin(cx: &mut TestAppContext) {
    let (board, cx) = mounted(cx);

    board.update(cx, |this, cx| {
        this.select_scope(GraphScope::Thread("conv-14".to_owned()), cx);
        this.focus_node("crew-wren", None, cx);
        this.open_subagents("crew-wren", None, cx);
        this.focus_node("sub-wren-bench", None, cx);
    });
    draw(cx);

    press_key(cx, "s");
    board.read_with(cx, |this, _| {
        assert_eq!(this.view.active_tab, ActiveTab::Transcript);
        assert_eq!(
            this.view.transcript_session_id.as_deref(),
            Some("sub-wren-bench")
        );
        assert_eq!(this.view.transcript_detail, TranscriptDetail::Summary);
    });

    for (key, expected) in [
        ("2", TranscriptDetail::Compact),
        ("3", TranscriptDetail::Detailed),
        ("4", TranscriptDetail::Everything),
    ] {
        press_key(cx, key);
        board.read_with(cx, |this, _| {
            assert_eq!(this.view.transcript_detail, expected)
        });
    }

    press_key(cx, "escape");
    board.read_with(cx, |this, _| {
        assert_eq!(this.view.active_tab, ActiveTab::Subagents);
        assert_eq!(this.view.selected_id.as_deref(), Some("sub-wren-bench"));
        assert_eq!(this.view.subagents_parent_id.as_deref(), Some("crew-wren"));
    });

    press_key(cx, "escape");
    board.read_with(cx, |this, _| {
        assert_eq!(this.view.active_tab, ActiveTab::Graph);
        assert_eq!(this.view.scope, GraphScope::Thread("conv-14".to_owned()));
        assert_eq!(this.view.selected_id.as_deref(), Some("crew-wren"));
    });

    press_key(cx, "escape");
    board.read_with(cx, |this, _| {
        assert_eq!(this.view.active_tab, ActiveTab::Graph);
        assert_eq!(this.view.scope, GraphScope::AllSessions);
    });
}

#[gpui_kit::test]
fn open_link_routes_thread_refs_summary_detail_and_focus(cx: &mut TestAppContext) {
    let (board, cx) = mounted(cx);

    board.update(cx, |this, cx| {
        assert!(!this.open_link("https://example.com", cx));
        assert!(!this.open_link("session-flow://unknown/foo", cx));
        assert!(!this.open_link("session-flow://thread/irc/%23missing/nope", cx));

        assert!(this.open_link("session-flow://thread/irc/%23bridge/msg_01JCONV14", cx));
        assert_eq!(this.view.scope, GraphScope::Thread("conv-14".to_owned()));
        assert_eq!(this.view.active_tab, ActiveTab::Graph);

        assert!(this.open_link("session-flow://summary/crew-wren", cx));
        assert_eq!(this.view.active_tab, ActiveTab::Transcript);
        assert_eq!(this.view.transcript_detail, TranscriptDetail::Summary);
        assert_eq!(
            this.view.transcript_session_id.as_deref(),
            Some("crew-wren")
        );

        assert!(this.open_link("session-flow://detail/compact", cx));
        assert_eq!(this.view.transcript_detail, TranscriptDetail::Compact);

        assert!(this.open_link("session-flow://detail/detailed", cx));
        assert_eq!(this.view.transcript_detail, TranscriptDetail::Detailed);

        assert!(this.open_link("session-flow://detail/everything", cx));
        assert_eq!(this.view.transcript_detail, TranscriptDetail::Everything);

        assert!(this.open_link("session-flow://focus/sub-atlas-security", cx));
        assert_eq!(
            this.view.transcript_session_id.as_deref(),
            Some("sub-atlas-security")
        );

        assert!(this.open_link("session-flow://subagents/crew-wren", cx));
        assert_eq!(this.view.active_tab, ActiveTab::Subagents);
        assert_eq!(this.view.subagents_parent_id.as_deref(), Some("crew-wren"));
    });
    draw(cx);
}
