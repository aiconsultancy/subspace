//! Project plain navigator rows into measured toolbar units.

use gpui_kit::component::ActiveTheme as _;
use gpui_kit::{App, IntoElement as _, SharedString, Window};
use subspace_lucide::SvgIcon;

use super::super::row_parts::ClickHandler;
use super::{NavRow, row_focus};
use crate::overflow_toolbar::{OverflowUnit, PopupEntry};
use crate::tokens::Tokens;

impl NavRow {
    pub(super) fn can_project_overflow(&self) -> bool {
        self.leading.is_none() && self.trailing.is_none() && self.menu.is_none()
    }

    pub(super) fn overflow_unit(self) -> OverflowUnit {
        let selected = self.selected;
        let actionable = self.on_click.is_some();
        let tab_stop = std::rc::Rc::new(std::cell::Cell::new(selected));
        let mut nav_row = self;
        nav_row.focus_stop = Some(tab_stop.clone());
        let row = RowProjection::from_nav_row(nav_row);
        let inline = row.clone();
        let measure = row.clone();
        let key = row.key.clone();
        let unit = OverflowUnit::inline(
            row.key.clone(),
            OverflowUnit::UNMEASURED_WIDTH,
            move |window, cx| inline.render(window, cx),
            vec![row.popup_entry()],
        )
        .with_measure(move |_, cx| measure.measure(cx));
        if !actionable {
            return unit;
        }
        unit.with_roving_focus(
            move |window, cx| row_focus(&key, false, window, cx).0,
            selected,
            tab_stop,
        )
    }
}

#[derive(Clone)]
struct RowProjection {
    key: SharedString,
    label: SharedString,
    icon: Option<SvgIcon>,
    count: Option<SharedString>,
    selected: bool,
    focus_stop: Option<std::rc::Rc<std::cell::Cell<bool>>>,
    quiet: bool,
    strong: bool,
    on_click: Option<ClickHandler>,
}

impl RowProjection {
    fn from_nav_row(row: NavRow) -> Self {
        Self {
            key: row.key,
            label: row.label,
            icon: row.icon,
            count: row.count,
            selected: row.selected,
            focus_stop: row.focus_stop,
            quiet: row.quiet,
            strong: row.strong,
            on_click: row.on_click,
        }
    }

    // qual:allow(dry, boilerplate) reason: "A projected row rebuilds only cloneable semantic fields; arbitrary elements and menus are excluded before projection, and measurement/rendering need independent values."
    fn row(&self) -> NavRow {
        NavRow {
            key: self.key.clone(),
            label: self.label.clone(),
            icon: self.icon,
            leading: None,
            count: self.count.clone(),
            trailing: None,
            selected: self.selected,
            focus_stop: self.focus_stop.clone(),
            quiet: self.quiet,
            strong: self.strong,
            indent: 0,
            expanded: None,
            on_click: self.on_click.clone(),
            menu: None,
            side_only: false,
        }
    }

    fn render(&self, window: &mut Window, cx: &mut App) -> gpui_kit::AnyElement {
        let row = self.row();
        let (focus, rows) = row_focus(&row.key, row.on_click.is_some(), window, cx);
        row.lozenge(focus, rows, window, cx).into_any_element()
    }

    fn measure(&self, cx: &mut App) -> gpui_kit::AnyElement {
        let tokens = Tokens::current(cx);
        self.row()
            .lozenge_presentation(false, &tokens, cx.theme().mono_font_family.clone())
            .into_any_element()
    }

    fn popup_entry(&self) -> PopupEntry {
        let label = self.label.clone();
        let icon = self.icon;
        let selected = self.selected;
        let on_click = self.on_click.clone();
        PopupEntry::new(move || {
            let mut item =
                gpui_kit::component::menu::PopupMenuItem::new(label.clone()).checked(selected);
            if let Some(icon) = icon {
                item = item.icon(icon);
            }
            if let Some(on_click) = &on_click {
                let on_click = on_click.clone();
                item = item.on_click(move |event, window, cx| on_click(event, window, cx));
            }
            item
        })
    }
}
