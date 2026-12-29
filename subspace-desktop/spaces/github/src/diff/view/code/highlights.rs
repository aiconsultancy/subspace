//! Background tree-sitter syntax highlighting for diff files and expanded context.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use gpui_kit::component::ActiveTheme as _;
use gpui_kit::{AppContext as _, Context};

use super::super::super::highlight::{self, Runs};
use super::super::super::model::DiffRow;
use super::super::{DiffView, NO_RUNS, Text};

static NEXT_HIGHLIGHT_TOKEN: AtomicU64 = AtomicU64::new(1);

impl DiffView {
    pub(in super::super) fn patch_runs(&self, file: usize, line: usize) -> &Runs {
        self.highlights
            .get(&file)
            .and_then(|runs| runs.get(line))
            .unwrap_or(NO_RUNS)
    }

    pub(in super::super) fn clear_highlights(&mut self) {
        self.highlights.clear();
        self.highlighting.clear();
        self.context_highlights.clear();
        self.context_highlighting.clear();
        self.highlight_generation = self.highlight_generation.wrapping_add(1);
    }

    /// Schedules syntax highlighting off the UI thread for files in `range`.
    pub(in super::super) fn prepare_highlights(
        &mut self,
        range: std::ops::Range<usize>,
        cx: &mut Context<Self>,
    ) {
        let theme = cx.theme().highlight_theme.clone();
        if self.highlight_theme.as_ref() != Some(&theme) {
            self.clear_highlights();
            self.highlight_theme = Some(theme.clone());
        }
        let mut files: Vec<usize> = self.rows
            [range.start.min(self.rows.len())..range.end.min(self.rows.len())]
            .iter()
            .filter_map(|row| match *row {
                DiffRow::Line { file, .. }
                | DiffRow::Split { file, .. }
                | DiffRow::Context { file, .. } => Some(file),
                _ => None,
            })
            .collect();
        files.dedup();
        for file in files {
            let Some(language) = self
                .files
                .get(file)
                .and_then(|view| highlight::language(&view.file.path))
            else {
                continue;
            };
            self.schedule_patch_highlight(file, language, &theme, cx);
            self.schedule_context_highlight(file, language, &theme, cx);
        }
    }

    fn schedule_patch_highlight(
        &mut self,
        file: usize,
        language: &'static str,
        theme: &Arc<gpui_kit::component::highlighter::HighlightTheme>,
        cx: &mut Context<Self>,
    ) {
        if self.highlights.contains_key(&file) || self.highlighting.contains_key(&file) {
            return;
        }
        let Some(lines) = self.files.get(file).map(|view| view.patch.lines.clone()) else {
            return;
        };
        let token = NEXT_HIGHLIGHT_TOKEN.fetch_add(1, Ordering::Relaxed);
        self.highlighting.insert(file, token);
        let generation = self.highlight_generation;
        let theme = Arc::clone(theme);
        cx.spawn(async move |view, cx| {
            let runs = cx
                .background_spawn(async move {
                    Arc::new(highlight::highlight(language, &lines, &*theme))
                })
                .await;
            _ = view.update(cx, |view, cx| {
                if view.highlight_generation != generation
                    || view.highlighting.get(&file) != Some(&token)
                {
                    return;
                }
                view.highlighting.remove(&file);
                view.highlights.insert(file, runs);
                cx.notify();
            });
        })
        .detach();
    }

    fn schedule_context_highlight(
        &mut self,
        file: usize,
        language: &'static str,
        theme: &Arc<gpui_kit::component::highlighter::HighlightTheme>,
        cx: &mut Context<Self>,
    ) {
        if self.context_highlights.contains_key(&file) {
            return;
        }
        let Some(Text::Ready(lines)) = self.texts.get(&file) else {
            return;
        };
        if !self.context_highlighting.insert(file) {
            return;
        }
        let lines = Arc::clone(lines);
        let generation = self.highlight_generation;
        let theme = Arc::clone(theme);
        let expected = Arc::clone(&lines);
        cx.spawn(async move |view, cx| {
            let runs = cx
                .background_spawn(async move {
                    let shown: Vec<String> =
                        lines.iter().map(|line| highlight::shown(line)).collect();
                    Arc::new(highlight::side_runs(language, &shown, &*theme))
                })
                .await;
            _ = view.update(cx, |view, cx| {
                if view.highlight_generation != generation {
                    return;
                }
                view.context_highlighting.remove(&file);
                if matches!(view.texts.get(&file), Some(Text::Ready(cur)) if Arc::ptr_eq(cur, &expected))
                {
                    view.context_highlights.insert(file, runs);
                    cx.notify();
                }
            });
        })
        .detach();
    }
}
