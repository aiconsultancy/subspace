//! Private, validated inputs, never reread by nsh from the live draft.

use std::fs;
use std::path::Path;

use crate::drafts::{Draft, MANIFEST, RelPath};

pub(super) struct Input {
    folder: tempfile::TempDir,
    pub(super) manifest: Manifest,
}

pub(super) struct Manifest(String);

impl Manifest {
    pub(super) fn read(dir: &Path, app_id: &str) -> Result<Self, String> {
        let text = crate::drafts::read_file(dir, &RelPath::parse(MANIFEST)?)?;
        crate::guard::manifest(&text, app_id)?;
        let value: serde_json::Value =
            serde_json::from_str(&text).map_err(|error| error.to_string())?;
        if value["id"].as_str() != Some(app_id) {
            return Err(format!("nsh.json must keep the id {app_id}."));
        }
        Ok(Self(text))
    }

    pub(super) fn text(&self) -> &str {
        &self.0
    }

    pub(super) fn require_current(&self, draft: &Draft) -> Result<(), String> {
        draft.require_current()?;
        let current = Self::read(&draft.dir, &draft.identity.app_id)?;
        self.require_match(&current)
    }

    fn require_match(&self, current: &Self) -> Result<(), String> {
        if self.0 != current.0 {
            return Err("The draft manifest changed during its build; build it again.".into());
        }
        Ok(())
    }
}

impl Input {
    pub(super) fn capture(draft: &Draft) -> Result<Self, String> {
        crate::guard::check_folder(&draft.dir, &draft.dir)?;
        let folder = tempfile::Builder::new()
            .prefix("input-")
            .tempdir_in(super::app_state_dir(draft)?)
            .map_err(|error| error.to_string())?;
        for entry in draft.files()? {
            let text = draft.read(&entry.path)?;
            let path = entry.path.under(folder.path());
            let parent = path.parent().ok_or("An input file has no parent.")?;
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            fs::write(path, text).map_err(|error| error.to_string())?;
        }
        crate::guard::before_run(folder.path(), &draft.identity.app_id)?;
        let manifest = Manifest::read(folder.path(), &draft.identity.app_id)?;
        Ok(Self { folder, manifest })
    }

    pub(super) fn dir(&self) -> &Path {
        self.folder.path()
    }
}
