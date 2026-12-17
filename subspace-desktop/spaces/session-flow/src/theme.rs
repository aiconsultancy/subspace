//! Theme token projection from `subspace_framework::dashboard::Tokens` into
//! `gpui-flow` colours, ensuring WCAG AA text contrast on card surfaces.

use gpui_flow::{Controls, FlowGraph, Minimap};
use gpui_kit::{App, Entity, Hsla, rgb};
use subspace_framework::dashboard::Tokens;

use crate::layout::EdgeColors;
use crate::model::{AgentRole, SessionStatus};

const CHANNEL_MAX: f32 = 255.0;
const RED_SHIFT: u32 = 16;
const GREEN_SHIFT: u32 = 8;
const WCAG_AA_CONTRAST: f32 = 4.5;

/// Convert an `Hsla` token colour into the `0xRRGGBB` format `gpui-flow` takes.
pub(crate) fn hsla_to_u32(color: Hsla) -> u32 {
    let rgba = color.to_rgb();
    let r = (rgba.r.clamp(0.0, 1.0) * CHANNEL_MAX).round() as u32;
    let g = (rgba.g.clamp(0.0, 1.0) * CHANNEL_MAX).round() as u32;
    let b = (rgba.b.clamp(0.0, 1.0) * CHANNEL_MAX).round() as u32;
    (r << RED_SHIFT) | (g << GREEN_SHIFT) | b
}

/// Read the active theme tokens, guaranteeing legible foreground ink on cards.
pub(crate) fn flow_tokens(cx: &App) -> Tokens {
    let mut tokens = Tokens::current(cx);
    let pane = hsla_to_u32(tokens.pane);
    let readable = |ink| gpui_flow::contrast_ratio(hsla_to_u32(ink), pane) >= WCAG_AA_CONTRAST;
    if !readable(tokens.fg) {
        tokens.fg = rgb(gpui_flow::readable_ink(pane)).into();
    }
    if !readable(tokens.fg_strong) {
        tokens.fg_strong = tokens.fg;
    }
    if !readable(tokens.muted) {
        tokens.muted = tokens.fg;
    }
    tokens
}

/// Semantic card accent colour for an agent role.
pub(crate) fn role_accent(role: AgentRole, tokens: &Tokens) -> Hsla {
    match role {
        AgentRole::RearAdmiral => tokens.accent,
        AgentRole::Captain => tokens.blue,
        AgentRole::Crew => tokens.cyan,
        AgentRole::Subagent => tokens.magenta,
        AgentRole::Subsession => tokens.yellow,
    }
}

/// Semantic colour for a session execution status.
pub(crate) fn status_color(status: SessionStatus, tokens: &Tokens) -> Hsla {
    match status {
        SessionStatus::Streaming => tokens.green,
        SessionStatus::Active => tokens.cyan,
        SessionStatus::Queued => tokens.yellow,
        SessionStatus::Completed | SessionStatus::Idle => tokens.muted,
        SessionStatus::Failed => tokens.red,
    }
}

/// Semantic edge colours derived from the active theme tokens.
pub(crate) fn edge_colors(tokens: &Tokens) -> EdgeColors {
    EdgeColors {
        active: hsla_to_u32(tokens.green),
        settled: hsla_to_u32(tokens.muted),
        subagent: hsla_to_u32(tokens.magenta),
        subsession: hsla_to_u32(tokens.yellow),
    }
}

/// Synchronise the active Subspace theme into a `FlowGraph`, `Controls` and `Minimap`.
pub(crate) fn sync_flow_theme(
    flow: &Entity<FlowGraph>,
    controls: &Entity<Controls>,
    minimap: &Entity<Minimap>,
    cx: &mut App,
) -> Tokens {
    let tokens = flow_tokens(cx);
    let bg = hsla_to_u32(tokens.bg);
    let grid = hsla_to_u32(tokens.line);
    let node_bg = hsla_to_u32(tokens.pane);
    let node_border = hsla_to_u32(tokens.line);
    flow.update(cx, |graph, _| {
        graph.set_theme_colors(bg, grid, node_bg, node_border);
    });
    let surface = hsla_to_u32(tokens.surface);
    let fg = hsla_to_u32(tokens.fg);
    let hover = hsla_to_u32(tokens.button_hover);
    let accent = hsla_to_u32(tokens.accent);
    controls.update(cx, |ctrl, _| {
        ctrl.set_theme_colors(surface, node_border, fg, hover, accent);
    });
    minimap.update(cx, |mm, _| {
        mm.set_theme_colors(surface, node_border);
    });
    tokens
}
