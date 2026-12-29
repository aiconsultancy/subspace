use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use subspace_api_client::Backend;
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::fields_for;
use crate::view::tests::wide_no_frame;
use crate::view::tests::{Page, click_and_draw, settle};

#[gpui_kit::test]
fn deleting_a_milestone_asks_first(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Milestones, cx);
    let milestone = serde_json::from_value(serde_json::json!({
        "id": "delivery", "name": "First delivery", "targetDate": "2026-12-14",
        "status": "next", "version": 1
    }));
    board.update_in(view, |board, window, cx| {
        board.confirm_remove(milestone.unwrap(), window, cx);
    });
    settle(view);
    view.update(|window, cx| {
        let dialog = window.find("confirm-dialog");
        assert_eq!(dialog.label(), Some("Delete milestone"));
        click_and_draw(window, "confirm-cancel", cx);
        assert!(window.try_find("confirm-dialog").is_none());
    });
}

#[test]
fn subspace_can_clear_a_date_and_nett_requires_one() {
    assert!(fields_for(" Plan ", "", "", Backend::Nett).is_err());
    let fields = fields_for(" Plan ", "", "", Backend::Subspace).unwrap();
    assert_eq!(fields.name, "Plan");
    assert_eq!(fields.target_date, None);
    assert_eq!(fields.description, None);
    assert!(fields_for("Plan", "2026-02-29", "", Backend::Subspace).is_err());
    assert!(fields_for("Plan", "2028-02-29", "", Backend::Nett).is_ok());
}
