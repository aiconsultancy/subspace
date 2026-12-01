use super::{BackgroundPress, OverflowAnchor, OverflowToolbar, OverflowUnit};
use crate::icon_button::{IconButton, Metrics};
use crate::workspace::FOCUS_RING_PX;
use gpui_kit::base::ElementExt as _;
use gpui_kit::component::{Sizable as _, button::ButtonVariants as _, h_flex};
use gpui_kit::{
    AnyElement, App, AppContext as _, AvailableSpace, Context, Entity, FocusHandle, Focusable as _,
    InteractiveElement as _, IntoElement, ParentElement as _, Rems, Render, Role,
    StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, Window, div, px, size,
};
use subspace_lucide::IconName;

impl OverflowToolbar {
    // Layout-only probes never prepaint: hidden controls register no hitboxes or focus nodes.
    fn measure_units(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.widths = self
            .units
            .iter()
            .map(|unit| {
                let mut element = (unit.measure.as_ref().unwrap_or(&unit.inline))(window, cx);
                let measured = element.layout_as_root(
                    size(AvailableSpace::MaxContent, AvailableSpace::MaxContent),
                    window,
                    cx,
                );
                f32::from(measured.width)
            })
            .collect();
    }

    fn hidden_units(&self) -> Vec<OverflowUnit> {
        let plan = self.plan();
        self.units[plan.visible..].to_vec()
    }

    /// Once everything fits the menu's button is gone, and with it the
    /// menu it renders, so a menu left open would stay open unseen. If the
    /// button held focus, the toolbar's own focus takes it, so Tab goes on
    /// to the toolbar's first control rather than starting again elsewhere.
    fn release_menu(&self, focus: &FocusHandle, window: &mut Window, cx: &mut App) {
        let Some(anchor) = &self.anchor else {
            return;
        };
        let chevron = anchor.focus_handle(cx);
        anchor.update(cx, |anchor, cx| anchor.dismiss(window, cx));
        if chevron.is_focused(window) {
            focus.focus(window, cx);
        }
    }

    fn refresh_popup(
        &mut self,
        anchor: &Entity<crate::anchored::Anchor>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !std::mem::take(&mut self.popup_dirty) {
            return;
        }
        let Some(popup) = self.popup.as_ref().and_then(|popup| popup.upgrade()) else {
            return;
        };
        let units = self.hidden_units();
        let anchor = OverflowAnchor {
            bounds: self.trigger_bounds,
            host: anchor.clone(),
        };
        let (changed, items) = self.projection.build(&units, anchor);
        popup.update(cx, |popup, cx| {
            if changed {
                popup.rebuild(window, cx, |menu, _, _| Self::popup(menu, items));
            } else {
                cx.notify();
            }
        });
    }

    fn prepare_roving_focus(&mut self, window: &mut Window, cx: &mut App) {
        // Resolve handles in the toolbar's render scope so they match the
        // handles created by each visible unit's inline builder.
        for row in self
            .units
            .iter_mut()
            .filter_map(|unit| unit.roving_focus.as_mut())
        {
            row.focus = Some((row.focus_builder)(window, cx));
        }
    }

    fn handoff_hidden_focus(&self, window: &mut Window, cx: &mut App) {
        // Called during prepaint so both focus handles still belong to this frame.
        let plan = self.plan();
        let Some((source_index, source)) =
            self.units.iter().enumerate().find_map(|(index, unit)| {
                unit.roving_focus
                    .as_ref()
                    .and_then(|row| row.focus.as_ref())
                    .filter(|focus| focus.is_focused(window))
                    .map(|focus| (index, focus.clone()))
            })
        else {
            return;
        };
        if source_index < plan.visible {
            return;
        }
        let visible_rows: Vec<_> = self.units[..plan.visible]
            .iter()
            .filter_map(|unit| unit.roving_focus.as_ref())
            .collect();
        let fallback = visible_rows
            .iter()
            .find(|row| row.selected)
            .or_else(|| visible_rows.first());
        let focus = fallback.and_then(|row| row.focus.clone()).or_else(|| {
            plan.has_overflow()
                .then(|| self.anchor.as_ref().map(|anchor| anchor.focus_handle(cx)))
                .flatten()
        });
        let Some(focus) = focus else {
            return;
        };
        let toolbar_focus = self.focus.clone();
        window.defer(cx, move |window, cx| {
            let current = window.focused(cx);
            if current
                .as_ref()
                .is_none_or(|current| current == &source || toolbar_focus.as_ref() == Some(current))
            {
                window.focus(&focus, cx);
            }
        });
    }

    fn more_button(
        &self,
        anchor: Entity<crate::anchored::Anchor>,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let entity = cx.weak_entity();
        let measured = entity.clone();
        div()
            .id("overflow-toolbar-more")
            .test_support()
            .flex_shrink_0()
            .w(px(self.chevron_width))
            .on_prepaint(move |bounds, _, cx| {
                _ = measured.update(cx, |toolbar, cx| {
                    if toolbar.trigger_bounds != bounds {
                        toolbar.trigger_bounds = bounds;
                        toolbar.popup_dirty = true;
                        cx.notify();
                    }
                });
            })
            .child(
                crate::anchored::dropdown_menu(
                    IconButton::new("overflow-toolbar-button")
                        .ghost()
                        .small()
                        .icon(IconName::ChevronDown)
                        .w(px(self.chevron_width))
                        .tooltip("More toolbar actions")
                        .accessibility_label("More toolbar actions"),
                    {
                        let anchor = anchor.clone();
                        move |menu, _, cx| {
                            let popup = cx.weak_entity();
                            let projection = entity.update(cx, |toolbar, _| {
                                toolbar.popup = Some(popup);
                                let units = toolbar.hidden_units();
                                let anchor = OverflowAnchor {
                                    bounds: toolbar.trigger_bounds,
                                    host: anchor.clone(),
                                };
                                toolbar.projection.build(&units, anchor).1
                            });
                            match projection {
                                Ok(items) => Self::popup(menu, items),
                                Err(_) => menu,
                            }
                        }
                    },
                )
                .with_anchor(&anchor),
            )
    }
}

fn inline_units(units: &[OverflowUnit], window: &mut Window, cx: &mut App) -> Vec<AnyElement> {
    units
        .iter()
        .map(|unit| {
            div()
                .id(gpui_kit::SharedString::from(format!(
                    "overflow-unit:{}",
                    unit.key
                )))
                .test_support()
                .flex_shrink_0()
                .child((unit.inline)(window, cx))
                .into_any_element()
        })
        .collect()
}

fn device_grid(value: Rems, window: &Window) -> f32 {
    let scale = window.scale_factor();
    (f32::from(value.to_pixels(window.rem_size())) * scale).round() / scale
}

impl Render for OverflowToolbar {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let size = Metrics::current(cx);
        // Unit measurements and viewport bounds already use the device grid. Keep
        // spacing on that same grid so a fractional rem cannot create false overflow.
        self.gap = device_grid(size.gap(), window);
        self.chevron_width = device_grid(size.overflow_width(), window);
        self.measure_units(window, cx);
        self.prepare_roving_focus(window, cx);
        let anchor = self
            .anchor
            .get_or_insert_with(|| cx.new(crate::anchored::Anchor::new))
            .clone();
        let focus = self
            .focus
            .get_or_insert_with(|| cx.focus_handle().tab_stop(false))
            .clone();
        self.refresh_popup(&anchor, window, cx);
        let plan = self.plan();
        self.update_roving_focus(plan.visible);
        let mut children = inline_units(&self.units[..plan.visible], window, cx);
        if plan.has_overflow() {
            children.push(self.more_button(anchor, cx).into_any_element());
        } else {
            self.release_menu(&focus, window, cx);
        }
        let entity = cx.weak_entity();
        // The row keeps the width it plans with: its bounds are the units'
        // allocation. Its clip is larger (see `clip`).
        let row = h_flex()
            .id("overflow-toolbar-row")
            .test_support()
            .flex_nowrap()
            .w(px(self.content_width()))
            .max_w_full()
            .min_w_0()
            .gap_x(px(self.gap))
            .on_prepaint(move |bounds, window, cx| {
                _ = entity.update(cx, |toolbar, cx| {
                    let width = f32::from(bounds.size.width);
                    let changed = toolbar
                        .viewport
                        .is_none_or(|viewport| crate::measure::changed(viewport, width));
                    if changed {
                        toolbar.viewport = Some(width);
                        toolbar.popup_dirty = true;
                        cx.notify();
                        // Native accessibility actions can finish on this first measured frame.
                        window.request_animation_frame();
                    }
                    toolbar.handoff_hidden_focus(window, cx);
                });
            })
            .children(children);
        clip(row, focus, self.background_press.clone())
    }
}

impl OverflowToolbar {
    /// Keep one visible destination as the tab stop.
    fn update_roving_focus(&self, visible: usize) {
        let visible_rows: Vec<_> = self.units[..visible]
            .iter()
            .filter_map(|unit| unit.roving_focus.as_ref())
            .collect();
        let selected = visible_rows.iter().position(|row| row.selected);
        let tab_stop = selected.or_else(|| (!visible_rows.is_empty()).then_some(0));
        for (row_index, row) in self
            .units
            .iter()
            .filter_map(|unit| unit.roving_focus.as_ref())
            .enumerate()
        {
            row.tab_stop.set(tab_stop == Some(row_index));
        }
    }
}

/// The toolbar's accessible name.
pub(super) const TOOLBAR_LABEL: &str = "Toolbar";

/// The row in its clip, a focus ring's width larger than the row on every
/// side, which its negative margin keeps out of the layout, so a focused
/// unit's ring shows. The clip is the toolbar to assistive technology and
/// holds its focus, which is no tab stop, so Tab passes on to the first unit.
fn clip(
    row: impl IntoElement,
    focus: FocusHandle,
    background_press: Option<BackgroundPress>,
) -> impl IntoElement {
    let ring = px(FOCUS_RING_PX);
    h_flex()
        .id("overflow-toolbar-clip")
        .role(Role::Toolbar)
        .aria_label(TOOLBAR_LABEL)
        .test_support()
        .track_focus(&focus)
        // The focus is for a menu closing on a widen only: a press on blank
        // space between units must not take focus from the rest of the
        // window. Units handle the press first and keep their own focus.
        .on_any_mouse_down(move |event, window, _| {
            if !window.default_prevented()
                && let Some(press) = &background_press
            {
                press(event, window);
            }
            window.prevent_default();
        })
        .min_w_0()
        .m(-ring)
        .p(ring)
        .overflow_hidden()
        .child(row)
}
