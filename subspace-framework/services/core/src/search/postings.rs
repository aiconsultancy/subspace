//! Sorted inverted postings table and BM25F scoring for [`super::SearchIndex`].

use std::collections::HashMap;

use super::{
    B, EXACT_NUMBER_BONUS, FIELD_COUNT, FIELD_WEIGHTS, Hit, IDF_SMOOTHING, K1, PREFIX_NUMBER_BONUS,
    SearchDoc, natural_cmp, tokenize,
};

#[derive(Debug, Clone, Copy)]
pub(super) struct Posting {
    pub(super) doc: usize,
    pub(super) score: f64,
}

pub(super) struct TermPostings {
    pub(super) term: String,
    pub(super) postings: Vec<Posting>,
}

pub(super) struct NumberEntry {
    pub(super) digits: String,
    pub(super) doc: usize,
}

pub(super) struct RawIndex {
    terms: Vec<[HashMap<String, u32>; FIELD_COUNT]>,
    lengths: Vec<[usize; FIELD_COUNT]>,
    average: [f64; FIELD_COUNT],
    frequency: [HashMap<String, u32>; FIELD_COUNT],
}

pub(super) fn build_raw_index(docs: &[SearchDoc]) -> RawIndex {
    let mut terms = Vec::with_capacity(docs.len());
    let mut lengths = Vec::with_capacity(docs.len());
    for doc in docs {
        let tokens = doc.fields().map(tokenize);
        lengths.push([tokens[0].len(), tokens[1].len(), tokens[2].len()]);
        terms.push(tokens.map(count_tokens));
    }
    let mut average = [1.0; FIELD_COUNT];
    let mut frequency: [HashMap<String, u32>; FIELD_COUNT] = Default::default();
    for field in 0..FIELD_COUNT {
        let total: usize = lengths.iter().map(|len| len[field]).sum();
        let mean = total as f64 / docs.len().max(1) as f64;
        average[field] = if mean > 0.0 { mean } else { 1.0 };
        for doc_terms in &terms {
            for term in doc_terms[field].keys() {
                *frequency[field].entry(term.clone()).or_insert(0) += 1;
            }
        }
    }
    RawIndex {
        terms,
        lengths,
        average,
        frequency,
    }
}

fn count_tokens(tokens: Vec<String>) -> HashMap<String, u32> {
    let mut counts = HashMap::new();
    for token in tokens {
        *counts.entry(token).or_insert(0) += 1;
    }
    counts
}

pub(super) fn build_postings(raw: &RawIndex, doc_count: usize) -> Vec<TermPostings> {
    let mut by_term: HashMap<String, Vec<Posting>> = HashMap::new();
    let count = doc_count as f64;
    for (doc_idx, doc_terms) in raw.terms.iter().enumerate() {
        let mut doc_scores: HashMap<&str, f64> = HashMap::new();
        for (field, &weight) in FIELD_WEIGHTS.iter().enumerate() {
            let avg = raw.average[field];
            let len = raw.lengths[doc_idx][field] as f64;
            for (term, &tf_raw) in &doc_terms[field] {
                let df = f64::from(raw.frequency[field].get(term).copied().unwrap_or(0));
                let idf = (1.0 + (count - df + IDF_SMOOTHING) / (df + IDF_SMOOTHING)).ln();
                let tf = f64::from(tf_raw);
                let norm = tf + K1 * (1.0 - B + B * len / avg);
                let contribution = weight * idf * (tf * (K1 + 1.0)) / norm;
                *doc_scores.entry(term.as_str()).or_insert(0.0) += contribution;
            }
        }
        for (term, score) in doc_scores {
            by_term.entry(term.to_owned()).or_default().push(Posting {
                doc: doc_idx,
                score,
            });
        }
    }
    let mut postings: Vec<TermPostings> = by_term
        .into_iter()
        .map(|(term, postings)| TermPostings { term, postings })
        .collect();
    postings.sort_by(|left, right| left.term.cmp(&right.term));
    postings
}

pub(super) fn build_numbers(docs: &[SearchDoc]) -> Vec<NumberEntry> {
    let mut numbers: Vec<NumberEntry> = docs
        .iter()
        .enumerate()
        .filter_map(|(doc, item)| {
            item.number.map(|number| NumberEntry {
                digits: number.to_string(),
                doc,
            })
        })
        .collect();
    numbers.sort_by(|left, right| left.digits.cmp(&right.digits));
    numbers
}

pub(super) fn extract_id_query(query: &str) -> Option<&str> {
    let trimmed = query.trim();
    let digits = trimmed.strip_prefix('#').unwrap_or(trimmed);
    (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())).then_some(digits)
}

pub(super) fn apply_coverage_and_numbers(
    totals: &mut HashMap<usize, (f64, usize)>,
    word_count: usize,
    id_query: Option<&str>,
    numbers: &[NumberEntry],
) {
    let denom = word_count as f64;
    for (score, matched) in totals.values_mut() {
        *score *= (*matched as f64 / denom).powi(2);
    }
    let Some(id) = id_query else {
        return;
    };
    let start = numbers.partition_point(|entry| entry.digits.as_str() < id);
    for entry in numbers[start..]
        .iter()
        .take_while(|entry| entry.digits.starts_with(id))
    {
        let bonus = if entry.digits == id {
            EXACT_NUMBER_BONUS
        } else {
            PREFIX_NUMBER_BONUS
        };
        totals.entry(entry.doc).or_insert((0.0, 0)).0 += bonus;
    }
}

pub(super) fn rank_hits(
    docs: &[SearchDoc],
    totals: HashMap<usize, (f64, usize)>,
    limit: usize,
) -> Vec<Hit> {
    let mut hits: Vec<Hit> = totals
        .into_iter()
        .filter_map(|(index, (score, _))| (score > 0.0).then_some(Hit { index, score }))
        .collect();
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| natural_cmp(&docs[a.index].id, &docs[b.index].id))
            .then_with(|| a.index.cmp(&b.index))
    });
    hits.truncate(limit);
    hits
}
