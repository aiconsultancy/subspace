//! Store one account's document draft independently of the project used to open it.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use subspace_framework::core::state;

use super::{DocumentDraft, DocumentDraftSession, DraftResult};
use crate::{Error, documents::DocumentWriteError};

pub(super) fn file(directory: &Path, scope: [&str; 4]) -> Result<PathBuf, Error> {
    if scope.iter().any(|part| part.is_empty()) {
        return Err(Error::InvalidResponse);
    }
    let mut hash = Sha256::new();
    for part in scope {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    Ok(directory.join(format!("{}.json", URL_SAFE_NO_PAD.encode(hash.finalize()))))
}

pub(super) fn read(file: &Path) -> DraftResult<Option<DocumentDraft>> {
    match fs::read(file) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| DocumentWriteError::DraftStorage(io::Error::other(error))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(DocumentWriteError::DraftStorage(error)),
    }
}

pub(super) fn write(file: &Path, draft: &DocumentDraft) -> DraftResult<()> {
    state::write_private_json(file, draft).map_err(DocumentWriteError::DraftStorage)
}

pub(super) fn remove(file: &Path) -> DraftResult<()> {
    match fs::remove_file(file) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(DocumentWriteError::DraftStorage(error)),
    }
}

impl DocumentDraftSession {
    pub(super) fn with_storage_lock<T>(
        &self,
        action: impl FnOnce() -> DraftResult<T>,
    ) -> DraftResult<T> {
        self.with_lock("state", action)
    }

    pub(super) fn with_delivery_lock<T>(
        &self,
        action: impl FnOnce() -> DraftResult<T>,
    ) -> DraftResult<T> {
        self.with_lock("delivery", action)
    }

    fn with_lock<T>(&self, name: &str, action: impl FnOnce() -> DraftResult<T>) -> DraftResult<T> {
        self.client.current()?;
        let _lock = state::lock_private_json(&self.file.with_extension(name))
            .map_err(DocumentWriteError::DraftStorage)?;
        self.client.current()?;
        let result = action();
        self.client.current()?;
        result
    }
}
