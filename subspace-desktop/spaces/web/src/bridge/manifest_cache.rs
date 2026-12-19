//! Metadata-keyed cache for verified web-Space manifests on the bridge IPC boundary.
//!
//! Avoids re-reading, JSON-parsing, canonicalising and hashing `subspace-board.json`
//! on every bridge message while preserving immediate invalidation whenever the
//! manifest file, its symlink, or the canonical app root changes.

#[cfg(unix)]
use std::fs::{self, File, Metadata};
use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;
#[cfg(unix)]
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::manifest;
#[cfg(unix)]
use crate::manifest::MANIFEST;

/// Margin before trusting a cached metadata stamp, preventing "racy clean"
/// misses on filesystems with coarse mtime/ctime granularity (Linux jiffy,
/// HFS+ 1 s, FAT 2 s).
#[cfg(unix)]
const RACY_WINDOW: Duration = Duration::from_secs(2);

#[cfg(unix)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
    dev: u64,
    ino: u64,
    ctime: i64,
    ctime_nsec: i64,
}

#[cfg(unix)]
impl FileStamp {
    fn from_metadata(meta: &Metadata) -> Self {
        use std::os::unix::fs::MetadataExt as _;
        Self {
            len: meta.len(),
            modified: meta.modified().ok(),
            dev: meta.dev(),
            ino: meta.ino(),
            ctime: meta.ctime(),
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
        let Some(ctime) = unix_system_time(self.ctime, self.ctime_nsec) else {
            return false;
        };
        let Ok(ctime_age) = now.duration_since(ctime) else {
            return false;
        };
        ctime_age >= RACY_WINDOW
    }
}

#[cfg(unix)]
fn unix_system_time(secs: i64, nsec: i64) -> Option<SystemTime> {
    let secs = u64::try_from(secs).ok()?;
    let nsec = u32::try_from(nsec).ok()?;
    UNIX_EPOCH.checked_add(Duration::new(secs, nsec))
}

#[cfg(unix)]
#[derive(Clone, Debug, PartialEq, Eq)]
struct ManifestStamp {
    canonical_root: PathBuf,
    root_link: FileStamp,
    root_target: FileStamp,
    file_link: FileStamp,
    file_target: FileStamp,
}

#[cfg(unix)]
impl ManifestStamp {
    fn capture(root: &Path) -> Option<Self> {
        let link_meta = fs::symlink_metadata(root).ok()?;
        let root_is_symlink = link_meta.file_type().is_symlink();
        let root_link = FileStamp::from_metadata(&link_meta);
        let root_target = FileStamp::from_metadata(&fs::metadata(root).ok()?);
        let canonical_root = fs::canonicalize(root).ok()?;
        let canonical_dir = FileStamp::from_metadata(&fs::metadata(&canonical_root).ok()?);
        if canonical_dir.dev != root_target.dev || canonical_dir.ino != root_target.ino {
            return None;
        }
        let manifest_path = root.join(MANIFEST);
        let file_link = FileStamp::from_metadata(&fs::symlink_metadata(&manifest_path).ok()?);
        let file_target = FileStamp::from_metadata(&fs::metadata(&manifest_path).ok()?);
        file_target.modified?;
        if !root_unchanged(
            root,
            root_is_symlink,
            &root_link,
            &root_target,
            &canonical_root,
        ) {
            return None;
        }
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

    fn matches_directory(&self, opened: &OpenedManifest) -> bool {
        self.canonical_root == opened.canonical_root
            && self.root_target.dev == opened.dir_before.dev
            && self.root_target.ino == opened.dir_before.ino
    }

    fn matches_opened(&self, opened: &OpenedManifest) -> bool {
        self.matches_directory(opened)
            && self.file_target == opened.fd_before
            && opened.fd_before == opened.fd_after
    }
}

#[cfg(unix)]
fn root_unchanged(
    root: &Path,
    root_is_symlink: bool,
    root_link: &FileStamp,
    root_target: &FileStamp,
    canonical_root: &Path,
) -> bool {
    let (Ok(link_meta), Ok(target_meta), Ok(canonical_after)) = (
        fs::symlink_metadata(root),
        fs::metadata(root),
        fs::canonicalize(root),
    ) else {
        return false;
    };
    let link_after = FileStamp::from_metadata(&link_meta);
    let target_after = FileStamp::from_metadata(&target_meta);
    let link_ok = link_meta.file_type().is_symlink() == root_is_symlink
        && if root_is_symlink {
            link_after == *root_link
        } else {
            link_after.dev == root_link.dev && link_after.ino == root_link.ino
        };
    link_ok
        && target_after.dev == root_target.dev
        && target_after.ino == root_target.ino
        && canonical_after == canonical_root
}

/// Caches the filesystem metadata stamp of an already-verified manifest on Unix
/// where `(dev, ino, ctime, mtime, len)` detects in-place and rename swaps.
/// On non-Unix platforms every check rereads the manifest from disk.
#[derive(Debug, Default)]
pub(crate) struct ManifestCache {
    #[cfg(unix)]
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
    /// On Unix, uses fast metadata comparison when unchanged and past the racy-clean
    /// window; on non-Unix platforms it always performs full disk verification.
    pub(crate) fn is_current(&mut self, root: &Path, expected_identity: &str) -> bool {
        #[cfg(unix)]
        {
            self.is_current_at(root, expected_identity, SystemTime::now())
        }
        #[cfg(not(unix))]
        {
            self.revalidate_from_disk(root, expected_identity)
        }
    }

    #[cfg(unix)]
    fn is_current_at(&mut self, root: &Path, expected_identity: &str, now: SystemTime) -> bool {
        let current_stamp = ManifestStamp::capture(root);
        if self.matches_cached(current_stamp.as_ref(), now) {
            return true;
        }
        self.revalidate_unix(root, expected_identity, now)
    }

    #[cfg(unix)]
    fn matches_cached(&self, current: Option<&ManifestStamp>, now: SystemTime) -> bool {
        current.is_some_and(|stamp| stamp.is_stable(now) && self.verified.as_ref() == Some(stamp))
    }

    /// Verifies the manifest directly from a single opened file descriptor and
    /// resolved canonical directory, rejecting the current call as well as
    /// withholding cache population if the folder or file changes mid-read.
    #[cfg(unix)]
    fn revalidate_unix(&mut self, root: &Path, expected_identity: &str, now: SystemTime) -> bool {
        self.revalidate_unix_with(root, expected_identity, now, || {})
    }

    #[cfg(unix)]
    fn revalidate_unix_with(
        &mut self,
        root: &Path,
        expected_identity: &str,
        now: SystemTime,
        mut after_read: impl FnMut(),
    ) -> bool {
        const MAX_ATTEMPTS: usize = 2;
        let mut pinned_dir: Option<(PathBuf, u64, u64)> = None;
        for _ in 0..MAX_ATTEMPTS {
            #[cfg(test)]
            {
                self.revalidations += 1;
            }
            let Some(opened) = read_opened_manifest(root) else {
                self.verified = None;
                return false;
            };
            let current_dir = opened.directory_key();
            if *pinned_dir.get_or_insert_with(|| current_dir.clone()) != current_dir {
                self.verified = None;
                return false;
            }
            after_read();
            if !opened.matches_identity(expected_identity) {
                self.verified = None;
                return false;
            }
            let Some(after) = ManifestStamp::capture(root) else {
                self.verified = None;
                return false;
            };
            if after.matches_opened(&opened) {
                self.verified = after.is_stable(now).then_some(after);
                return true;
            }
            if !after.matches_directory(&opened) {
                self.verified = None;
                return false;
            }
        }
        self.verified = None;
        false
    }

    #[cfg(not(unix))]
    fn revalidate_from_disk(&mut self, root: &Path, expected_identity: &str) -> bool {
        #[cfg(test)]
        {
            self.revalidations += 1;
        }
        manifest::read(root).is_ok_and(|current| {
            current.is_some_and(|manifest| manifest.identity(root) == expected_identity)
        })
    }

    #[cfg(test)]
    pub(crate) fn revalidations(&self) -> usize {
        self.revalidations
    }
}

#[cfg(unix)]
struct OpenedManifest {
    canonical_root: PathBuf,
    dir_before: FileStamp,
    fd_before: FileStamp,
    fd_after: FileStamp,
    manifest: Option<manifest::Manifest>,
}

#[cfg(unix)]
impl OpenedManifest {
    fn directory_key(&self) -> (PathBuf, u64, u64) {
        (
            self.canonical_root.clone(),
            self.dir_before.dev,
            self.dir_before.ino,
        )
    }

    fn matches_identity(&self, expected_identity: &str) -> bool {
        self.manifest.as_ref().is_some_and(|manifest| {
            manifest.identity_for_canonical(&self.canonical_root) == expected_identity
        })
    }
}

#[cfg(unix)]
fn read_opened_manifest(root: &Path) -> Option<OpenedManifest> {
    let canonical_root = fs::canonicalize(root).ok()?;
    let dir_before = FileStamp::from_metadata(&fs::metadata(&canonical_root).ok()?);
    let file = File::open(canonical_root.join(MANIFEST)).ok()?;
    let fd_before = FileStamp::from_metadata(&file.metadata().ok()?);
    let manifest = manifest::read_from_file(&file).ok();
    let fd_after = FileStamp::from_metadata(&file.metadata().ok()?);
    Some(OpenedManifest {
        canonical_root,
        dir_before,
        fd_before,
        fd_after,
        manifest,
    })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;
    #[cfg(unix)]
    use std::time::{Duration, SystemTime};

    use super::ManifestCache;
    use crate::manifest::{self, MANIFEST};

    fn write_manifest(dir: &Path, name: &str, version: &str) {
        let json = format!(r#"{{"name":"{name}","version":"{version}","permissions":["badge"]}}"#);
        fs::write(dir.join(MANIFEST), json).expect("write manifest");
    }

    #[cfg(unix)]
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

        // Replace manifest with same-length tampered content BETWEEN identity
        // calculation and ManifestCache construction (the exact constructor TOCTOU).
        write_manifest(dir.path(), "Evil", "1.0.0");
        let mut cache = ManifestCache::new();
        #[cfg(unix)]
        let current = cache.is_current_at(
            dir.path(),
            &identity,
            SystemTime::now() + Duration::from_secs(5),
        );
        #[cfg(not(unix))]
        let current = cache.is_current(dir.path(), &identity);
        assert!(
            !current,
            "manifest replaced between manifest::read and cache construction must fail first check"
        );
        assert_eq!(
            cache.revalidations(),
            1,
            "unverified cache must perform a full disk check on first IPC call"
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

    #[cfg(unix)]
    #[test]
    fn manifest_cache_detects_root_and_ancestor_symlink_swaps() {
        let host = tempfile::tempdir().expect("host tempdir");
        let original_parent = host.path().join("parent-a");
        let replacement_parent = host.path().join("parent-b");
        let original = original_parent.join("app");
        let replacement = replacement_parent.join("app");
        fs::create_dir_all(&original).expect("create original");
        fs::create_dir_all(&replacement).expect("create replacement");
        write_manifest(&original, "Demo", "1.0.0");
        write_manifest(&replacement, "Demo", "1.0.0");

        let parent_link = host.path().join("active-parent");
        std::os::unix::fs::symlink(&original_parent, &parent_link).expect("symlink parent");
        let app_via_ancestor = parent_link.join("app");

        let manifest = manifest::read(&app_via_ancestor)
            .expect("read")
            .expect("manifest");
        let identity = manifest.identity(&app_via_ancestor);
        let mut cache = ManifestCache::new();
        let stable_now = SystemTime::now() + Duration::from_secs(5);
        assert!(cache.is_current_at(&app_via_ancestor, &identity, stable_now));
        assert_eq!(cache.revalidations(), 1);

        // Retarget the ancestor symlink above root to a different folder with identical JSON.
        fs::remove_file(&parent_link).expect("remove parent link");
        std::os::unix::fs::symlink(&replacement_parent, &parent_link)
            .expect("symlink replacement parent");
        assert!(
            !cache.is_current_at(&app_via_ancestor, &identity, stable_now),
            "ancestor symlink swap must invalidate the cached stamp immediately"
        );
        assert_eq!(cache.revalidations(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn manifest_cache_rejects_current_call_when_folder_swaps_during_revalidation() {
        let host = tempfile::tempdir().expect("host tempdir");
        let original = host.path().join("app-a");
        let replacement = host.path().join("app-b");
        fs::create_dir(&original).expect("create original");
        fs::create_dir(&replacement).expect("create replacement");
        write_manifest(&original, "Demo", "1.0.0");
        write_manifest(&replacement, "Evil", "1.0.0");

        let link = host.path().join("active-app");
        std::os::unix::fs::symlink(&original, &link).expect("symlink original");

        let manifest = manifest::read(&link).expect("read").expect("manifest");
        let identity = manifest.identity(&link);
        let mut cache = ManifestCache::new();
        let stable_now = SystemTime::now() + Duration::from_secs(5);

        // Swap the folder symlink to a sibling directory with a different
        // manifest after the old fd was opened and read.
        let mut swapped = false;
        let allowed = cache.revalidate_unix_with(&link, &identity, stable_now, || {
            if !swapped {
                swapped = true;
                fs::remove_file(&link).expect("remove link");
                std::os::unix::fs::symlink(&replacement, &link).expect("symlink replacement");
            }
        });
        assert!(
            !allowed,
            "current call must be rejected when folder changes during revalidation"
        );
        assert_eq!(
            cache.revalidations(),
            1,
            "directory swap must fail closed without retrying onto the replacement directory"
        );
        assert!(
            cache.verified.is_none(),
            "stale stamp must not be cached after mid-revalidation swap"
        );
    }

    #[cfg(unix)]
    #[test]
    fn manifest_cache_rejects_same_path_directory_replacement_with_identical_manifest() {
        let host = tempfile::tempdir().expect("host tempdir");
        let app = host.path().join("app");
        let moved = host.path().join("app-old");
        fs::create_dir(&app).expect("create app");
        write_manifest(&app, "Demo", "1.0.0");

        let manifest = manifest::read(&app).expect("read").expect("manifest");
        let identity = manifest.identity(&app);
        let mut cache = ManifestCache::new();
        let stable_now = SystemTime::now() + Duration::from_secs(5);

        // Replace `app` in place at the exact same canonical path with a new
        // directory containing a hardlink to the original manifest (same bytes,
        // same file inode, different directory inode).
        let mut replaced = false;
        let allowed = cache.revalidate_unix_with(&app, &identity, stable_now, || {
            if !replaced {
                replaced = true;
                fs::rename(&app, &moved).expect("move original dir");
                fs::create_dir(&app).expect("create replacement dir");
                fs::hard_link(moved.join(MANIFEST), app.join(MANIFEST)).expect("hardlink manifest");
            }
        });
        assert!(
            !allowed,
            "same-path directory replacement must fail even with an identical hardlinked manifest"
        );
        assert_eq!(
            cache.revalidations(),
            1,
            "directory replacement must not retry onto the replacement directory"
        );
        assert!(cache.verified.is_none());

        // Also reject same-path directory replacement with a copied identical manifest.
        let moved2 = host.path().join("app-old-2");
        let mut replaced_copy = false;
        let allowed_copy = cache.revalidate_unix_with(&app, &identity, stable_now, || {
            if !replaced_copy {
                replaced_copy = true;
                fs::rename(&app, &moved2).expect("move dir");
                fs::create_dir(&app).expect("create replacement dir");
                write_manifest(&app, "Demo", "1.0.0");
            }
        });
        assert!(
            !allowed_copy,
            "same-path directory replacement with copied identical manifest must not be accepted on retry"
        );
        assert_eq!(cache.revalidations(), 2);
        assert!(cache.verified.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn manifest_cache_accepts_harmless_same_content_rewrite_during_revalidation() {
        let dir = tempfile::tempdir().expect("tempdir");
        write_manifest(dir.path(), "Demo", "1.0.0");
        let manifest = manifest::read(dir.path()).expect("read").expect("manifest");
        let identity = manifest.identity(dir.path());
        let mut cache = ManifestCache::new();
        let stable_now = SystemTime::now() + Duration::from_secs(5);

        let mut rewrote = false;
        let allowed = cache.revalidate_unix_with(dir.path(), &identity, stable_now, || {
            if !rewrote {
                rewrote = true;
                let tmp = dir.path().join("manifest.tmp");
                fs::write(&tmp, fs::read(dir.path().join(MANIFEST)).unwrap()).unwrap();
                fs::rename(&tmp, dir.path().join(MANIFEST)).unwrap();
            }
        });
        assert!(
            allowed,
            "harmless atomic rewrite of identical content must succeed on retry"
        );
        assert_eq!(cache.revalidations(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn matches_opened_rejects_fd_change_target_mismatch_and_directory_mismatch() {
        let dir = tempfile::tempdir().expect("tempdir");
        write_manifest(dir.path(), "Demo", "1.0.0");
        let stamp = super::ManifestStamp::capture(dir.path()).expect("stamp");
        let opened = super::read_opened_manifest(dir.path()).expect("opened");
        assert!(stamp.matches_opened(&opened));

        let mut modified_in_place = super::read_opened_manifest(dir.path()).expect("opened");
        modified_in_place.fd_after.len += 1;
        assert!(
            !stamp.matches_opened(&modified_in_place),
            "fd metadata changing during read must be rejected"
        );

        let mut swapped_target = stamp.clone();
        swapped_target.file_target.ino = swapped_target.file_target.ino.wrapping_add(1);
        assert!(
            !swapped_target.matches_opened(&opened),
            "path pointing to a different inode than opened fd must be rejected"
        );

        let mut swapped_dir = stamp.clone();
        swapped_dir.root_target.ino = swapped_dir.root_target.ino.wrapping_add(1);
        assert!(
            !swapped_dir.matches_opened(&opened),
            "stamp from a different directory inode must be rejected even with same manifest file"
        );
    }
}
