//! Cached parsing of theme documents across a test process.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock};

use super::super::ThemeDocument;

type Parsed = Result<BTreeMap<String, ThemeDocument>, String>;

pub(crate) fn theme_documents(content: &str, parse: fn(&str) -> Parsed) -> Parsed {
    static CACHE: OnceLock<Mutex<HashMap<String, Parsed>>> = OnceLock::new();
    let mut cache = CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap();
    if let Some(documents) = cache.get(content) {
        return documents.clone();
    }
    let parsed = parse(content);
    cache.insert(content.to_owned(), parsed.clone());
    parsed
}
