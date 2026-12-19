//! Metadata-keyed cache for verified web-Space manifests on the bridge IPC boundary.
//!
//! Avoids re-reading, JSON-parsing, canonicalising and hashing `subspace-board.json`
//! on every bridge message while preserving immediate invalidation whenever the
//! manifest file, its symlink, or the canonical app root changes.

use std::fs::{self, Metadata};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::manifest::{self, MANIFEST};

/// Margin before trusting a cached metadata stamp, preventing "racy clean"
/// misses on filesystems with coarse mtime/ctime granularity (Linux jiffy,
/// HFS+ 1 s, FAT 2 s).
const RACY_WINDOW: Duration = Duration::from_secs(2);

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

    fn is_stable(&self, now: SystemTime) -> bool {
        let Some(modified) = self.modified else {
            return false;
        };
        let Ok(age) = now.duration_since(modified) else {
            return false;
        };
        if age < RACY_WINDOW {
            return false;
        }
        #[cfg(unix)]
        {
            let Some(ctime) = unix_system_time(self.ctime, self.ctime_nsec) else {
                return false;
            };
            let Ok(ctime_age) = now.duration_since(ctime) else {
                return false;
            };
            if ctime_age < RACY_WINDOW {
                return false;
            }
        }
        true
    }
}

#[cfg(unix)]
fn unix_system_time(secs: i64, nsec: i64) -> Option<SystemTime> {
    let secs = u64::try_from(secs).ok()?;
    let nsec = u32::try_from(nsec).ok()?;
    UNIX_EPOCH.checked_add(Duration::new(secs, nsec))
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ManifestStamp {
    canonical_root: PathBuf,
    root_link: FileStamp,
    root_target: FileStamp,
    file_link: FileStamp,
    file_target: FileStamp,
}

impl ManifestStamp {
    fn capture(root: &Path) -> Option<Self> {
        let canonical_root = fs::canonicalize(root).ok()?;
        let manifest_path = root.join(MANIFEST);
        let root_link = FileStamp::from_metadata(&fs::symlink_metadata(root).ok()?);
        let root_target = FileStamp::from_metadata(&fs::metadata(root).ok()?);
        let file_link = FileStamp::from_metadata(&fs::symlink_metadata(&manifest_path).ok()?);
        let file_target = FileStamp::from_metadata(&fs::metadata(&manifest_path).ok()?);
        file_target.modified?;
        Some(Self {
            canonical_root,
            root_link,
            root_target,
            file_link,
            file_target,
        })
    }

    fn is_stable(&self, now: SystemTime) -> bool {
        self.file_target.is_stable(now)
            && self.file_link.is_stable(now)
            && self.root_target.is_stable(now)
            && self.root_link.is_stable(now)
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
    /// Starts unverified so the first IPC check ties its stamp directly to a
    /// verified manifest read (eliminating constructor TOCTOU windows).
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Returns `true` iff the manifest at `root` still matches `expected_identity`.
    /// Uses fast metadata comparison when unchanged and past the racy-clean window,
    /// falling back to full disk read + JSON parse + canonicalised SHA-256 verification.
    pub(crate) fn is_current(&mut self, root: &Path, expected_identity: &str) -> bool {
        self.is_current_at(root, expected_identity, SystemTime::now())
    }

    fn is_current_at(&mut self, root: &Path, expected_identity: &str, now: SystemTime) -> bool {
        let current_stamp = ManifestStamp::capture(root);
        if let Some(ref stamp) = current_stamp
            && stamp.is_stable(now)
            && self.verified.as_ref() == Some(stamp)
        {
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
            self.verified = match (current_stamp, after_stamp) {
                (Some(before), Some(after)) if before == after && after.is_stable(now) => {
                    Some(after)
                }
                _ => None,
            };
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
    use std::time::{Duration, SystemTime};

    use super::ManifestCache;
    use crate::manifest::{self, MANIFEST};

    fn write_manifest(dir: &Path, name: &str, version: &str) {
        let json = format!(r#"{{"name":"{name}","version":"{version}","permissions":["badge"]}}"#);
        fs::write(dir.join(MANIFEST), json).expect("write manifest");
    }

    #[test]
    fn manifest_cache_revalidates_fresh_edits_and_hits_once_past_racy_window() {
        let dir = tempfile::tempdir().expect("tempdir");
        write_manifest(dir.path(), "Demo", "1.0.0");
        let manifest = manifest::read(dir.path()).expect("read").expect("manifest");
        let identity = manifest.identity(dir.path());
        let mut cache = ManifestCache::new();

        // While the file is freshly written (within the 2 s racy-clean window),
        // every check revalidates from disk so same-tick same-length edits are caught.
        let now = SystemTime::now();
        assert!(cache.is_current_at(dir.path(), &identity, now));
        assert_eq!(cache.revalidations(), 1);
        write_manifest(dir.path(), "Demo", "1.0.1");
        assert!(
            !cache.is_current_at(dir.path(), &identity, now),
            "same-tick same-length modification must be caught without trusting a fresh stamp"
        );
        assert_eq!(cache.revalidations(), 2);

        // Restore original content; once past the racy-clean window, repeated checks
        // populate and hit the metadata cache with zero additional disk reads.
        write_manifest(dir.path(), "Demo", "1.0.0");
        let stable_now = now + Duration::from_secs(5);
        assert!(cache.is_current_at(dir.path(), &identity, stable_now));
        assert_eq!(cache.revalidations(), 3);
        assert!(cache.is_current_at(dir.path(), &identity, stable_now));
        assert!(cache.is_current_at(dir.path(), &identity, stable_now));
        assert_eq!(
            cache.revalidations(),
            3,
            "stable unchanged manifest should hit metadata cache without re-reading disk"
        );

        // Deleting the manifest immediately fails verification.
        fs::remove_file(dir.path().join(MANIFEST)).expect("remove manifest");
        assert!(!cache.is_current_at(dir.path(), &identity, stable_now));
        assert_eq!(cache.revalidations(), 4);
    }

    #[test]
    fn manifest_cache_starts_unverified_so_constructor_replace_is_caught() {
        let dir = tempfile::tempdir().expect("tempdir");
        write_manifest(dir.path(), "Demo", "1.0.0");
        let manifest = manifest::read(dir.path()).expect("read").expect("manifest");
        let identity = manifest.identity(dir.path());
        let mut cache = ManifestCache::new();

        // Replace manifest immediately after constructing cache, before first IPC call.
        write_manifest(dir.path(), "Tampered", "1.0.0");
        let later = SystemTime::now() + Duration::from_secs(5);
        assert!(
            !cache.is_current_at(dir.path(), &identity, later),
            "manifest replaced right after bridge construction must fail first check"
        );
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
        let mut cache = ManifestCache::new();
        let stable_now = SystemTime::now() + Duration::from_secs(5);
        assert!(cache.is_current_at(dir.path(), &identity, stable_now));
        assert_eq!(cache.revalidations(), 1);

        fs::remove_file(dir.path().join(MANIFEST)).expect("remove original");
        std::os::unix::fs::symlink(other.path().join(MANIFEST), dir.path().join(MANIFEST))
            .expect("symlink");
        assert!(
            !cache.is_current_at(dir.path(), &identity, stable_now),
            "swapping manifest with a symlink to a different manifest must fail immediately"
        );
        assert_eq!(cache.revalidations(), 2);
    }
}
