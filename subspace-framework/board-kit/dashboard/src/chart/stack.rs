//! Precomputed cumulative stacks for stacked area charts and extents.

use subspace_charts::Series;

use crate::chart::layout::x_positions;

/// Precomputed cumulative totals of stacked point series at every shared x.
pub(crate) struct StackedPoints {
    pub xs: Vec<f64>,
    pub rows: Vec<Vec<f64>>,
}

impl StackedPoints {
    pub(crate) fn new(series: &[Series]) -> Self {
        Self::from_positions(x_positions(series), series)
    }

    fn from_positions(xs: Vec<f64>, series: &[Series]) -> Self {
        let width = xs.len();
        let mut rows: Vec<Vec<f64>> = Vec::with_capacity(series.len());
        let mut seen = vec![0usize; width];
        for (series_idx, one) in series.iter().enumerate() {
            let mut row = rows.last().cloned().unwrap_or_else(|| vec![0.0; width]);
            let stamp = series_idx + 1;
            for point in &one.points {
                let target = if point.x == 0.0 { 0.0 } else { point.x };
                let found = xs.binary_search_by(|probe| {
                    let probe = if *probe == 0.0 { 0.0 } else { *probe };
                    probe.total_cmp(&target)
                });
                if let Ok(col) = found
                    && seen[col] != stamp
                {
                    seen[col] = stamp;
                    row[col] += point.y;
                }
            }
            rows.push(row);
        }
        Self { xs, rows }
    }

    pub(crate) fn extent(&self) -> (f64, f64) {
        let Some(last) = self.rows.last() else {
            return (0.0, 0.0);
        };
        last.iter().copied().fold((0.0, 0.0), |(low, high), total| {
            (low.min(total), high.max(total))
        })
    }
}

/// Running top value for every series at every category in a stacked chart.
pub(crate) fn category_stack_tops(series: &[Series], categories: usize) -> Vec<Vec<f64>> {
    let mut tops = vec![Vec::with_capacity(categories); series.len()];
    for category in 0..categories {
        let mut negative = 0.0;
        let mut positive = 0.0;
        for (row, one) in tops.iter_mut().zip(series) {
            let value = one
                .values
                .get(category)
                .copied()
                .flatten()
                .filter(|value| value.is_finite());
            let top = match value {
                Some(v) if v < 0.0 => {
                    let top = negative;
                    negative += v;
                    top
                }
                Some(v) => {
                    positive += v;
                    positive
                }
                None => 0.0,
            };
            row.push(top);
        }
    }
    tops
}
