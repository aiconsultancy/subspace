//! Secondary data for the list inspector belongs to its selected row.

use std::time::Duration;

use gpui_kit::{Context, Task};
use subspace_api_client::hub::IssuePeek;

use crate::Issues;

/// Give rapid keyboard selection a moment to settle before reading each row.
const SELECTION_PAUSE: Duration = Duration::from_millis(150);

#[derive(Clone, PartialEq, Eq)]
struct Selection {
    id: String,
    version: i64,
    scope_epoch: u64,
}

pub(crate) struct SelectionRead {
    selection: Selection,
    pub(crate) result: Option<IssuePeek>,
    pub(crate) loading: bool,
    _task: Task<()>,
}

// qual:allow(coupling, oi) reason: "This boundary coordinates the board's selected row and the lifetime of its async hub read."
impl Issues {
    pub(crate) fn sync_peek(&mut self, visible: bool, cx: &mut Context<Self>) {
        let Some((selection, identifier)) = visible.then(|| peek_target(self)).flatten() else {
            self.peek = None;
            return;
        };
        if self
            .peek
            .as_ref()
            .is_some_and(|peek| peek.selection == selection)
        {
            return;
        }
        let Some(hub) = self.hub.clone() else { return };
        let target = selection.clone();
        let task = cx.spawn(async move |this, cx| {
            cx.background_executor().timer(SELECTION_PAUSE).await;
            let result = hub.issue_peek(identifier).await;
            _ = this.update(cx, |this, cx| {
                if let Some(peek) = &mut this.peek
                    && peek.selection == target
                {
                    peek.result = result.filter(|value| {
                        value.detail.fields.id == target.id
                            && value.detail.fields.version >= target.version
                    });
                    peek.loading = false;
                    cx.notify();
                }
            });
        });
        self.peek = Some(SelectionRead {
            selection,
            result: None,
            loading: true,
            _task: task,
        });
    }
}

fn peek_target(issues: &Issues) -> Option<(Selection, String)> {
    let fields = &issues.issue(issues.list.selected()?)?.fields;
    let selection = Selection {
        id: fields.id.clone(),
        version: fields.version,
        scope_epoch: issues.scope_epoch,
    };
    Some((selection, fields.identifier.clone()))
}
