//! nsh 0.7 emits v3 maps with paths relative to the entry directory:
//! nsh-bundler/src/bundle.rs sets cwd to entry.parent() and dir to ".".

use crate::drafts::{Draft, RelPath};

const VERSION: u32 = 3;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DraftSourceMap {
    version: u32,
    sources: Vec<String>,
    #[serde(rename = "names")]
    _names: Vec<String>,
    mappings: String,
    #[serde(default)]
    source_root: Option<String>,
}

pub(super) fn validate(draft: &Draft, text: &str) -> Result<(), String> {
    let map = decode(text)?;
    let manifest = super::input::Manifest::read(&draft.dir, &draft.identity.app_id)?;
    let manifest: serde_json::Value =
        serde_json::from_str(manifest.text()).map_err(|error| error.to_string())?;
    let entry = RelPath::parse(manifest["entry"].as_str().unwrap_or("App.tsx"))?;
    let base = &entry.components()[..entry.components().len() - 1];
    for source in map.sources {
        let path = relative_source(base, &source)?;
        crate::drafts::read_file(&draft.dir, &path).map_err(|error| {
            format!("The build source map names an unavailable source: {error}")
        })?;
    }
    Ok(())
}

fn decode(text: &str) -> Result<DraftSourceMap, String> {
    let map: DraftSourceMap = serde_json::from_str(text)
        .map_err(|error| format!("The build source map is invalid: {error}"))?;
    if map.version != VERSION || map.sources.is_empty() {
        return Err("The build source map must be version 3 and name its sources.".into());
    }
    if map
        .source_root
        .as_ref()
        .is_some_and(|root| !root.is_empty())
    {
        return Err("The build source map must use paths relative to the entry.".into());
    }
    if !map
        .mappings
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"+/,;".contains(&byte))
    {
        return Err("The build source map has invalid mappings.".into());
    }
    Ok(map)
}

fn relative_source(base: &[String], source: &str) -> Result<RelPath, String> {
    if source.is_empty() || source.starts_with('/') || source.contains(['\\', ':', '\0']) {
        return Err("The build source map must use paths relative to the entry.".into());
    }
    let mut parts = base.to_vec();
    for part in source.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return Err("The build source map names files outside the draft.".into());
                }
            }
            part => parts.push(part.to_owned()),
        }
    }
    RelPath::parse(&parts.join("/"))
}

#[cfg(test)]
mod tests {
    use super::{decode, relative_source};

    #[test]
    fn source_paths_are_resolved_from_the_entry_directory_not_the_output() {
        let base = ["screens".to_owned()];
        assert_eq!(
            relative_source(&base, "../App.tsx").unwrap().to_string(),
            "App.tsx"
        );
        assert_eq!(
            relative_source(&[], "./src/view.tsx").unwrap().to_string(),
            "src/view.tsx"
        );
        assert!(relative_source(&[], "../App.tsx").is_err());
    }

    #[test]
    fn malformed_source_map_structures_are_not_accepted() {
        for text in [
            "",
            "null",
            "{}",
            r#"{"version":3,"sources":[null],"names":[],"mappings":""}"#,
            r#"{"version":3,"sources":["App.tsx"],"sourceRoot":"src","names":[],"mappings":""}"#,
        ] {
            assert!(decode(text).is_err());
        }
        assert!(decode(
            r#"{"version":3,"sources":["App.tsx"],"sourcesContent":["source"],"names":[],"mappings":"AAAA"}"#,
        ).is_ok());
    }
}
