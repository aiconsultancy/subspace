//! Metadata-keyed cache for verified web-Space manifests on the bridge IPC boundary.
//!
//! Avoids re-reading, JSON-parsing, canonicalising and hashing `subspace-board.json`
//! on every bridge message while preserving immediate invalidation whenever the
//! manifest file, its symlink, or the app root folder changes.

use std::fs::{self, Metadata};
use std::path::Path;
use std::time::SystemTime;

use crate::manifest::{self, MANIFEST};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}

impl FileStamp {
    fn from_metadata(meta: &Metadata) -> Self {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt as _;
        Self {
            len: meta.len(),
            modified: meta.modified().ok(),
            #[cfg(unix)]
            dev: meta.dev(),
            #[cfg(unix)]
            ino: meta.ino(),
            #[cfg(unix)]
            ctime: meta.ctime(),
            #[cfg(unix)]
            ctime_nsec: meta.ctime_nsec(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ManifestStamp {
    root_link: FileStamp,
    root_target: FileStamp,
    file_link: FileStamp,
    file_target: FileStamp,
}

impl ManifestStamp {
    fn capture(root: &Path) -> Option<Self> {
        let manifest_path = root.join(MANIFEST);
        let root_link = FileStamp::from_metadata(&fs::symlink_metadata(root).ok()?);
        let root_target = FileStamp::from_metadata(&fs::metadata(root).ok()?);
        let file_link = FileStamp::from_metadata(&fs::symlink_metadata(&manifest_path).ok()?);
        let file_target = FileStamp::from_metadata(&fs::metadata(&manifest_path).ok()?);
        // Require a usable modification timestamp before trusting a metadata hit.
        file_target.modified?;
        Some(Self {
            root_link,
            root_target,
            file_link,
            file_target,
        })
    }
}

/// Caches the filesystem metadata stamp of an already-verified manifest.
#[derive(Debug, Default)]
pub(crate) struct ManifestCache {
    verified: Option<ManifestStamp>,
    #[cfg(test)]
    revalidations: usize,
}

impl ManifestCache {
    /// Captures the initial verified stamp for a freshly read manifest.
    pub(crate) fn new(root: &Path) -> Self {
        Self {
            verified: ManifestStamp::capture(root),
            #[cfg(test)]
            revalidations: 0,
        }
    }

    /// Returns `true` iff the manifest at `root` still matches `expected_identity`.
    /// Uses fast metadata comparison when unchanged and falls back to full disk
    /// read + JSON parse + canonicalised SHA-256 verification on any metadata change.
    pub(crate) fn is_current(&mut self, root: &Path, expected_identity: &str) -> bool {
        let current_stamp = ManifestStamp::capture(root);
        if current_stamp.is_some() && current_stamp == self.verified {
            return true;
        }
        #[cfg(test)]
        {
            self.revalidations += 1;
        }
        let matches = manifest::read(root).is_ok_and(|current| {
            current.is_some_and(|manifest| manifest.identity(root) == expected_identity)
        });
        if matches {
            let after_stamp = ManifestStamp::capture(root);
            self.verified = (current_stamp.is_some() && current_stamp == after_stamp)
                .then_some(current_stamp)
                .flatten();
        } else {
            self.verified = None;
        }
        matches
    }

    #[cfg(test)]
    pub(crate) fn revalidations(&self) -> usize {
        self.revalidations
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::ManifestCache;
    use crate::manifest::{self, MANIFEST};

    fn write_manifest(dir: &Path, name: &str, version: &str) {
        let json = format!(r#"{{"name":"{name}","version":"{version}","permissions":["badge"]}}"#);
        fs::write(dir.join(MANIFEST), json).expect("write manifest");
    }

    #[test]
    fn manifest_cache_hits_when_unchanged_and_invalidates_immediately_on_change() {
        let dir = tempfile::tempdir().expect("tempdir");
        write_manifest(dir.path(), "Demo", "1.0.0");
        let manifest = manifest::read(dir.path()).expect("read").expect("manifest");
        let identity = manifest.identity(dir.path());
        let mut cache = ManifestCache::new(dir.path());

        assert!(cache.is_current(dir.path(), &identity));
        assert!(cache.is_current(dir.path(), &identity));
        assert_eq!(
            cache.revalidations(),
            0,
            "unchanged manifest should hit metadata cache without re-reading disk"
        );

        // Same-length modification must immediately invalidate and fail verification.
        write_manifest(dir.path(), "Demo", "1.0.1");
        assert!(!cache.is_current(dir.path(), &identity));
        assert_eq!(cache.revalidations(), 1);

        // Restoring the original content re-validates and succeeds again.
        write_manifest(dir.path(), "Demo", "1.0.0");
        assert!(cache.is_current(dir.path(), &identity));
        assert_eq!(cache.revalidations(), 2);

        // Deleting the manifest immediately fails verification.
        fs::remove_file(dir.path().join(MANIFEST)).expect("remove manifest");
        assert!(!cache.is_current(dir.path(), &identity));
        assert_eq!(cache.revalidations(), 3);
    }

    #[cfg(unix)]
    #[test]
    fn manifest_cache_detects_symlink_replacement() {
        let dir = tempfile::tempdir().expect("tempdir");
        let other = tempfile::tempdir().expect("other tempdir");
        write_manifest(dir.path(), "Demo", "1.0.0");
        write_manifest(other.path(), "Evil", "1.0.0");

        let manifest = manifest::read(dir.path()).expect("read").expect("manifest");
        let identity = manifest.identity(dir.path());
        let mut cache = ManifestCache::new(dir.path());
        assert!(cache.is_current(dir.path(), &identity));

        fs::remove_file(dir.path().join(MANIFEST)).expect("remove original");
        std::os::unix::fs::symlink(other.path().join(MANIFEST), dir.path().join(MANIFEST))
            .expect("symlink");
        assert!(
            !cache.is_current(dir.path(), &identity),
            "swapping manifest with a symlink to a different manifest must fail immediately"
        );
        assert_eq!(cache.revalidations(), 1);
    }
}
