//! Pure unified-diff run partitioning and line-count bounding.

/// Maximum number of diff lines rendered per file edit card before truncating.
pub(crate) const MAX_DIFF_LINES: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DiffLineKind {
    Hunk,
    Addition,
    Deletion,
    Context,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiffRun {
    pub kind: DiffLineKind,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DiffPreview {
    pub runs: Vec<DiffRun>,
    pub omitted_lines: usize,
}

/// Partition unified diff text into contiguous same-style runs, bounded to at
/// most `max_lines` visible lines to avoid creating unbounded `Div` trees on
/// large diffs.
pub(crate) fn partition_diff_runs(diff: &str, max_lines: usize) -> DiffPreview {
    let mut runs: Vec<DiffRun> = Vec::new();
    let mut shown = 0usize;
    let mut omitted_lines = 0usize;

    for line in diff.lines() {
        if shown >= max_lines {
            omitted_lines += 1;
            continue;
        }
        shown += 1;
        let kind = if line.starts_with("@@") {
            DiffLineKind::Hunk
        } else if line.starts_with('+') && !line.starts_with("+++") {
            DiffLineKind::Addition
        } else if line.starts_with('-') && !line.starts_with("---") {
            DiffLineKind::Deletion
        } else {
            DiffLineKind::Context
        };
        if let Some(last) = runs.last_mut()
            && last.kind == kind
        {
            last.text.push('\n');
            last.text.push_str(line);
        } else {
            runs.push(DiffRun {
                kind,
                text: line.to_owned(),
            });
        }
    }

    DiffPreview {
        runs,
        omitted_lines,
    }
}
