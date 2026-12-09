//! The network's Other group starts collapsed and can be opened.

use gpui_kit::TestAppContext;

use crate::fixtures::network_id;
use crate::rows;

#[gpui_kit::test]
fn other_starts_collapsed_and_can_be_opened(cx: &mut TestAppContext) {
    let (board, _, cx) = super::fleet::ship(cx);
    let group = rows::other_group_key(&network_id());
    let server = rows::row_key(&crate::state::server_key(&network_id()));
    board.read_with(cx, |board, _| {
        assert!(board.list.is_folded(&group));
        assert!(!board.list.visible_keys().contains(&server));
    });
    board.update(cx, |board, cx| {
        subspace_framework::dashboard::list::update(board, cx, |list| {
            list.select(group.clone());
            list.activate();
        });
    });
    board.read_with(cx, |board, _| {
        assert!(!board.list.is_folded(&group));
        assert!(board.list.visible_keys().contains(&server));
    });
}
