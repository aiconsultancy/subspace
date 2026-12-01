//! nsh, for drafts: build a draft's bundle, run its tests headless and keep
//! the output, and the runtime log of its last run. nsh writes the bundle
//! under `.nsh/`; app-owned build state and logs live in install-scoped data.
//!
//! nsh runs only after the draft guard passes, with a cleared environment,
//! and on macOS in a sandbox: it reads a private validated input snapshot,
//! its own install and the system, writes only the draft's `.nsh/` folder
//! and has no network.

use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use crate::drafts::Draft;

mod build_state;
mod input;
mod logs;
mod process;
mod resolver;
mod sandbox;
mod source_map;
#[cfg(test)]
pub(crate) use build_state::build;
pub(crate) use build_state::build_guarded;
pub(crate) use build_state::{WatchStamp, built, failed_build, stamp, watch_stamp};
pub(crate) use logs::{
    Log, app_state_dir, append_runtime_if_active, log_tail, read_log, read_state_file,
    reset_runtime_if_active,
};
use logs::{keep, read_state_dir};
#[cfg(test)]
#[cfg(unix)]
use process::plain;
use process::{failed, wait};
pub(crate) use resolver::find_nsh;
#[cfg(test)]
#[cfg(unix)]
use sandbox::install_dir;
use sandbox::{SANDBOX_EXEC, sandboxed};

/// How long a build or test run may take.
const RUN_LIMIT: Duration = Duration::from_secs(180);
/// The most output kept from one run, and of the runtime log.
const LOG_MAX: usize = 128 * 1024;

/// What a build or test run said.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Outcome {
    pub(crate) passed: bool,
    pub(crate) output: String,
}

/// A built draft, ready to run.
pub(crate) struct Built {
    pub(crate) source: String,
    pub(crate) source_map: Option<String>,
    /// The bundle's hash: a new build restarts the draft.
    pub(crate) sha256: String,
    pub(crate) identity: crate::grant::Identity,
    /// Keeps the per-name lock through host setup and AppView::load.
    pub(crate) _lock: crate::drafts::DraftLock,
}

/// Runs `draft`'s tests headless and keeps the output as its test log.
#[cfg(test)]
pub(crate) fn test(draft: &Draft) -> Outcome {
    test_guarded(draft, || Ok(()))
}

/// Revalidates the caller's scope after waiting for the draft-name lock.
pub(crate) fn test_guarded(
    draft: &Draft,
    mut check: impl FnMut() -> Result<(), String>,
) -> Outcome {
    let _lock = match draft.lock_name() {
        Ok(lock) => lock,
        Err(reason) => return failed(reason),
    };
    if let Err(reason) = draft.require_current() {
        return failed(reason);
    }
    if let Err(reason) = check() {
        return failed(reason);
    }
    let outcome = run_nsh(draft, &["test", "."], &mut check);
    let _ = keep(draft, Log::Test, &outcome);
    outcome
}

/// Runs nsh against a private snapshot, in plain text, for at most
/// [`RUN_LIMIT`], once the draft guard passes. The environment holds only
/// `PATH` (nsh's folder and the system's), `HOME` and `TMPDIR` inside the
/// draft's `.nsh/` folder, and the switches for plain output.
fn run_nsh(
    draft: &Draft,
    args: &[&str],
    check: &mut impl FnMut() -> Result<(), String>,
) -> Outcome {
    let prepared = match prepare(draft) {
        Ok(prepared) => prepared,
        Err(reason) => return failed(reason),
    };
    run_prepared(&prepared, args, check)
}

fn run_prepared(
    prepared: &Prepared,
    args: &[&str],
    check: &mut impl FnMut() -> Result<(), String>,
) -> Outcome {
    match launch(prepared, args, check) {
        Ok(child) => wait(child),
        Err(reason) => failed(reason),
    }
}

/// Starts nsh, checking its private input folder again just before launch.
fn launch(
    prepared: &Prepared,
    args: &[&str],
    check: &mut impl FnMut() -> Result<(), String>,
) -> Result<std::process::Child, String> {
    crate::guard::check_folder(&prepared.dir, &prepared.dir)?;
    let mut command = command_for(prepared, args)?;
    process::configure(&mut command);
    check()?;
    command
        .spawn()
        .map_err(|error| format!("nsh could not start: {error}"))
}

/// What nsh runs with: its binary, canonical input snapshot and output,
/// and private home and temporary folders.
struct Prepared {
    nsh: PathBuf,
    dir: PathBuf,
    home: PathBuf,
    temp: PathBuf,
    output: PathBuf,
    input: input::Input,
}

fn prepare(draft: &Draft) -> Result<Prepared, String> {
    let input = input::Input::capture(draft)?;
    let nsh = find_nsh()?;
    let dir = fs::canonicalize(input.dir()).map_err(|error| error.to_string())?;
    let output = owned_output(draft)?;
    let home = output.join("home");
    let temp = output.join("tmp");
    for folder in [&home, &temp] {
        crate::drafts::owner_folder(folder)?;
    }
    let output = fs::canonicalize(output).map_err(|error| error.to_string())?;
    link_output(&output, &dir.join(".nsh"))?;
    Ok(Prepared {
        nsh,
        dir,
        home,
        temp,
        output,
        input,
    })
}

#[cfg(unix)]
fn link_output(output: &Path, link: &Path) -> Result<(), String> {
    std::os::unix::fs::symlink(output, link).map_err(|error| error.to_string())
}

#[cfg(not(unix))]
fn link_output(_output: &Path, _link: &Path) -> Result<(), String> {
    Err(sandbox::no_sandbox())
}

/// The draft's `.nsh/` folder, created owner-only, never a symlink.
fn owned_output(draft: &Draft) -> Result<PathBuf, String> {
    let output = draft.output_dir();
    crate::drafts::owner_folder(&output)?;
    Ok(output)
}

fn command_for(prepared: &Prepared, args: &[&str]) -> Result<Command, String> {
    let mut command = sandboxed(prepared, Path::new(SANDBOX_EXEC))?;
    let path = std::env::join_paths([
        prepared.nsh.parent().unwrap_or(Path::new("/")),
        Path::new("/usr/bin"),
        Path::new("/bin"),
    ])
    .unwrap_or_default();
    command
        .args(args)
        .current_dir(&prepared.dir)
        .env_clear()
        .env("PATH", path)
        .env("HOME", &prepared.home)
        .env("TMPDIR", &prepared.temp)
        .env("NO_COLOR", "1")
        .env("CLICOLOR", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(command)
}

/// The file `parts` under the draft's `.nsh/` folder, if every component
/// on the way is a plain folder and it is a plain file.
fn output_file(dir: &Path, parts: &[&str]) -> Option<(PathBuf, fs::Metadata)> {
    let mut at = dir.join(".nsh");
    let mut meta = fs::symlink_metadata(&at).ok()?;
    for part in parts {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return None;
        }
        at.push(part);
        meta = fs::symlink_metadata(&at).ok()?;
    }
    meta.is_file().then_some((at, meta))
}

/// The text of the output file `parts`, at most `max` bytes of it.
fn read_output(draft: &Draft, parts: &[&str], max: u64) -> Option<String> {
    let (file, _) = output_file(&draft.dir, parts)?;
    let mut bytes = Vec::new();
    fs::File::open(file)
        .ok()?
        .take(max)
        .read_to_end(&mut bytes)
        .ok()?;
    String::from_utf8(bytes).ok()
}

/// Points `NSH` at a stand-in for nsh, once per test process: `build`
/// copies App.tsx to the bundle and fails on `BROKEN`, maps a source
/// outside the draft on `ESCAPE`; `test` fails on `FAILTEST`.
#[cfg(test)]
#[cfg(unix)]
pub(crate) fn fake_nsh() {
    static FAKE: std::sync::Once = std::sync::Once::new();
    FAKE.call_once(|| {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap().keep();
        let script = dir.join("nsh");
        fs::write(
            &script,
            r#"#!/bin/sh
case "$1" in
build)
  if grep -q BROKEN App.tsx; then printf '\033[31mApp.tsx:1:1 error: BROKEN\033[0m\n' >&2; exit 1; fi
  mkdir -p "$4"; cp App.tsx "$4/bundle.js"
  if grep -q ESCAPE App.tsx; then src='../../secret.ts'; else src='App.tsx'; fi
   printf '{"version":3,"sources":["%s"],"names":[],"mappings":""}' "$src" > "$4/bundle.js.map"
  echo "built App.tsx";;
test)
  if grep -q FAILTEST App.tsx; then echo "1 tests: 0 passed, 1 failed"; exit 1; fi
  # RUN <command>: what a test that runs it in nsh's place would see.
  if grep -q '^RUN ' App.tsx; then sh -c "$(sed -n 's/^RUN //p' App.tsx)" 2>&1; fi
  echo "1 tests: 1 passed, 0 failed";;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        // SAFETY: set once, before any test reads it, by this Once.
        unsafe { std::env::set_var("NSH", &script) };
    });
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    #[cfg(target_os = "macos")]
    use super::stamp;
    use super::{Log, WatchStamp, build, built, fake_nsh, plain, read_log, test, watch_stamp};
    use crate::drafts::{Drafts, Name, Origin, RelPath, Template};
    use crate::store::Paths;
    use std::process::Command;

    fn draft(app: &str) -> (tempfile::TempDir, crate::drafts::Draft) {
        fake_nsh();
        let folder = tempfile::tempdir().unwrap();
        let paths = Paths::beside(&folder.path().join("config.json"));
        let draft = Drafts::of(&paths)
            .create(
                &Name::parse("panel").unwrap(),
                Origin::Template(Template::Minimal),
            )
            .unwrap();
        draft
            .write(&RelPath::parse("App.tsx").unwrap(), app)
            .unwrap();
        (folder, draft)
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_build_error_is_kept_as_plain_text_and_nothing_runs() {
        let (_folder, draft) = draft("BROKEN");
        let outcome = build(&draft);
        assert!(!outcome.passed);
        assert!(outcome.output.contains("App.tsx:1:1 error: BROKEN"));
        assert!(!outcome.output.contains('\u{1b}'));
        assert!(read_log(&draft, Log::Build).starts_with("Build failed"));
        assert!(built(&draft).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_failed_build_is_remembered_until_one_passes() {
        let (_folder, draft) = draft("BROKEN");
        build(&draft);
        assert!(
            super::failed_build(&draft)
                .unwrap()
                .contains("error: BROKEN")
        );
        draft
            .write(&RelPath::parse("App.tsx").unwrap(), "fixed")
            .unwrap();
        build(&draft);
        assert!(super::failed_build(&draft).is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_long_failed_build_keeps_its_marker_and_cannot_run_a_stale_bundle() {
        let (_folder, draft) = draft("fixed");
        assert!(build(&draft).passed);
        let failed = super::Outcome {
            passed: false,
            output: "diagnostic\n".repeat(super::LOG_MAX),
        };
        super::keep(&draft, Log::Build, &failed).unwrap();
        super::build_state::write_build_status(
            &draft,
            super::build_state::BuildStatus::FailedWithLog,
        )
        .unwrap();
        let log = read_log(&draft, Log::Build);
        assert!(log.starts_with("Build failed"));
        assert!(super::failed_build(&draft).is_some());
        assert!(built(&draft).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_failed_build_cannot_reuse_a_bundle_when_its_log_cannot_be_saved() {
        let (_folder, draft) = draft("valid");
        assert!(build(&draft).passed);
        let log = draft.state_dir().unwrap().join(Log::Build.file());
        std::fs::remove_file(&log).unwrap();
        std::fs::create_dir(&log).unwrap();
        draft
            .write(&RelPath::parse("App.tsx").unwrap(), "BROKEN")
            .unwrap();

        let outcome = build(&draft);

        assert!(!outcome.passed);
        assert!(built(&draft).is_err());
        assert_eq!(
            super::build_state::build_status(&draft),
            Some(super::build_state::BuildStatus::Failed)
        );
    }

    #[test]
    fn a_successful_exit_without_a_bundle_never_publishes_a_passing_status() {
        let (_folder, draft) = draft("valid");
        let lock = super::build_state::acquire_build_lock(&draft).unwrap();
        super::build_state::begin_build(&draft).unwrap();
        std::fs::create_dir_all(draft.output_dir().join("out")).unwrap();

        let outcome = super::build_state::finish_build(
            &draft,
            &super::input::Manifest::read(&draft.dir, &draft.identity.app_id).unwrap(),
            super::Outcome {
                passed: true,
                output: "build passed".into(),
            },
        );
        super::build_state::record_build_failure(&draft, &outcome);
        drop(lock);

        assert!(!outcome.passed);
        assert_eq!(
            super::build_state::build_status(&draft),
            Some(super::build_state::BuildStatus::FailedWithLog)
        );
        assert!(built(&draft).is_err());
    }

    #[test]
    fn bundle_validation_requires_a_readable_structured_source_map() {
        let (_folder, draft) = draft("valid");
        let output = draft.output_dir().join("out");
        std::fs::create_dir_all(&output).unwrap();
        std::fs::write(output.join("bundle.js"), "valid").unwrap();
        assert!(super::build_state::check_bundle(&draft).is_err());
        let map = output.join("bundle.js.map");
        for text in [
            "",
            "{}",
            r#"{"version":3,"sources":[null],"names":[],"mappings":""}"#,
            r#"{"version":2,"sources":["App.tsx"],"names":[],"mappings":""}"#,
            r#"{"version":3,"sources":[],"names":[],"mappings":""}"#,
        ] {
            std::fs::write(&map, text).unwrap();
            assert!(super::build_state::check_bundle(&draft).is_err(), "{text}");
        }
        std::fs::write(
            &map,
            r#"{"version":3,"sources":["./App.tsx"],"names":[],"mappings":"AAAA"}"#,
        )
        .unwrap();
        assert!(super::build_state::check_bundle(&draft).is_ok());
        std::fs::remove_file(&map).unwrap();
        std::fs::create_dir(&map).unwrap();
        assert!(super::build_state::check_bundle(&draft).is_err());
    }

    #[test]
    fn nsh_source_maps_resolve_relative_to_a_nested_manifest_entry() {
        let (_folder, draft) = draft("valid");
        draft
            .write(&RelPath::parse("screens/Entry.tsx").unwrap(), "valid")
            .unwrap();
        draft
            .write(
                &RelPath::parse(crate::drafts::MANIFEST).unwrap(),
                r#"{"entry":"screens/Entry.tsx"}"#,
            )
            .unwrap();
        let map =
            r#"{"version":3,"sources":["Entry.tsx","../App.tsx"],"names":[],"mappings":"AAAA"}"#;
        assert!(super::source_map::validate(&draft, map).is_ok());
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn mise_discovery_preserves_query_and_cwd_while_bounding_its_wait() {
        use std::os::unix::fs::PermissionsExt as _;
        use std::time::{Duration, Instant};
        let folder = tempfile::tempdir().unwrap();
        let mise = folder.path().join("mise");
        let nsh = folder.path().join("nsh");
        std::fs::write(&nsh, "stand-in binary").unwrap();
        std::fs::write(&mise, format!(
            "#!/bin/sh\n[ \"$1\" = which ] && [ \"$2\" = nsh ] && [ \"$(pwd)\" = / ] || exit 1\nprintf '%s\\n' '{}'\n",
            nsh.display(),
        )).unwrap();
        std::fs::set_permissions(&mise, std::fs::Permissions::from_mode(0o700)).unwrap();
        let output = super::resolver::mise_which_nsh(mise.clone(), Duration::from_secs(1)).unwrap();
        assert_eq!(
            super::resolver::installed_nsh(output),
            Some(std::fs::canonicalize(&nsh).unwrap())
        );
        std::fs::write(&mise, "#!/bin/sh\n/bin/sleep 10\n").unwrap();
        let started = Instant::now();
        let output = super::resolver::mise_which_nsh(mise, Duration::from_millis(80)).unwrap();
        assert!(!output.passed);
        assert!(super::resolver::installed_nsh(output).is_none());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_draft_build_lock_is_exclusive_across_processes() {
        if let Some(path) = std::env::var_os("TSX_TEST_BUILD_LOCK") {
            let file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(path)
                .unwrap();
            assert!(matches!(
                file.try_lock(),
                Err(std::fs::TryLockError::WouldBlock)
            ));
            return;
        }

        let (_folder, draft) = draft("valid");
        let lock = super::build_state::acquire_build_lock(&draft).unwrap();
        let lock_path = draft
            .dir
            .parent()
            .unwrap()
            .join(".locks")
            .join(format!("{}.lock", draft.name));
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "toolchain::tests::a_draft_build_lock_is_exclusive_across_processes",
            ])
            .env("TSX_TEST_BUILD_LOCK", lock_path)
            .output()
            .unwrap();
        drop(lock);

        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn a_stale_build_cannot_write_into_a_recreated_draft() {
        let (folder, old) = draft("valid");
        let paths = Paths::beside(&folder.path().join("config.json"));
        let drafts = Drafts::of(&paths);
        drafts.delete(&paths, &old).unwrap();
        let current = drafts
            .create(
                &Name::parse("panel").unwrap(),
                Origin::Template(Template::Minimal),
            )
            .unwrap();

        let outcome = build(&old);

        assert!(!outcome.passed);
        assert!(!current.output_dir().exists());
        assert_ne!(old.identity.install, current.identity.install);
        assert!(built(&old).is_err());
    }

    #[test]
    fn runtime_logs_keep_working_with_stable_build_locks() {
        let (_folder, draft) = draft("valid");
        let _lock = draft.lock_name().unwrap();
        let active = std::sync::atomic::AtomicBool::new(true);
        assert!(super::reset_runtime_if_active(&draft, &active));
        super::append_runtime_if_active(&draft, "Runtime started", &active);

        assert!(read_log(&draft, Log::Runtime).contains("Runtime started"));
    }

    #[test]
    fn log_reads_do_not_create_state_or_change_existing_folder_permissions() {
        use std::os::unix::fs::PermissionsExt as _;
        let (_folder, draft) = draft("valid");
        let state = draft.state_dir().unwrap();
        assert!(!state.exists());
        for log in Log::ALL {
            assert_eq!(read_log(&draft, log), "");
        }
        assert!(!state.exists());
        std::fs::create_dir_all(&state).unwrap();
        std::fs::set_permissions(&state, std::fs::Permissions::from_mode(0o750)).unwrap();
        assert_eq!(read_log(&draft, Log::Runtime), "");
        assert_eq!(
            std::fs::metadata(&state).unwrap().permissions().mode() & 0o777,
            0o750
        );
    }

    #[test]
    fn stale_runtime_callbacks_cannot_recreate_deleted_install_state() {
        let (folder, old) = draft("valid");
        let active = std::sync::atomic::AtomicBool::new(true);
        super::append_runtime_if_active(&old, "before deletion", &active);
        let state = old.state_dir().unwrap();
        let paths = Paths::beside(&folder.path().join("config.json"));
        let drafts = Drafts::of(&paths);
        drafts.delete(&paths, &old).unwrap();
        assert!(!state.exists());
        super::append_runtime_if_active(&old, "after deletion", &active);
        assert!(!super::reset_runtime_if_active(&old, &active));
        assert!(!state.exists());
        let current = drafts
            .create(&old.name, Origin::Template(Template::Minimal))
            .unwrap();
        super::append_runtime_if_active(&old, "after replacement", &active);
        assert!(!super::reset_runtime_if_active(&old, &active));
        assert!(!state.exists());
        assert!(!current.state_dir().unwrap().exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn admission_is_rechecked_immediately_before_each_nsh_launch() {
        let (_folder, draft) = draft("valid");
        let mut calls = 0;
        let mut check = || {
            calls += 1;
            if calls == 1 {
                Ok(())
            } else {
                Err("scope changed before spawn".into())
            }
        };
        let outcome = super::build_guarded(&draft, &mut check);
        assert!(!outcome.passed);
        assert_eq!(calls, 2);
        assert!(outcome.output.contains("scope changed before spawn"));
        assert!(!draft.output_dir().join("out/bundle.js").exists());
        let mut calls = 0;
        let outcome = super::test_guarded(&draft, || {
            calls += 1;
            if calls == 1 {
                Ok(())
            } else {
                Err("scope changed before spawn".into())
            }
        });
        assert!(!outcome.passed);
        assert_eq!(calls, 2);
        assert!(!outcome.output.contains("1 passed"));
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn platforms_without_the_sandbox_refuse_otherwise_valid_runs() {
        let (_folder, draft) = draft("valid");
        for outcome in [build(&draft), test(&draft)] {
            assert!(!outcome.passed);
            assert!(outcome.output.contains("sandbox"), "{}", outcome.output);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_failing_test_says_so() {
        let (_folder, draft) = draft("FAILTEST");
        let outcome = test(&draft);
        assert!(!outcome.passed);
        assert!(read_log(&draft, Log::Test).contains("1 failed"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn completed_sandboxed_runs_keep_their_successful_exit_status_after_cleanup() {
        let (_folder, draft) = draft("valid");
        let tested = test(&draft);
        assert!(tested.passed, "{}", tested.output);
        assert!(tested.output.contains("1 passed"));
        let compiled = build(&draft);
        assert!(compiled.passed, "{}", compiled.output);
        assert_eq!(built(&draft).unwrap().source, "valid");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_rebuild_after_a_change_gives_a_newer_bundle() {
        let (_folder, draft) = draft("first");
        assert!(build(&draft).passed);
        let first = stamp(&draft).unwrap();
        assert_eq!(built(&draft).unwrap().source, "first");
        std::thread::sleep(std::time::Duration::from_millis(20));
        draft
            .write(&RelPath::parse("App.tsx").unwrap(), "second")
            .unwrap();
        assert!(build(&draft).passed);
        assert_ne!(stamp(&draft).unwrap(), first);
        assert_eq!(built(&draft).unwrap().source, "second");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_manifest_edit_invalidates_old_provenance_and_builds_its_current_declaration() {
        let (_folder, draft) = draft("valid");
        assert!(build(&draft).passed);
        assert!(built(&draft).is_ok());

        draft
            .write(
                &RelPath::parse(crate::drafts::MANIFEST).unwrap(),
                r#"{"capabilities":{"host":["subspace.system.metrics"]}}"#,
            )
            .unwrap();
        assert!(built(&draft).is_err());

        assert!(build(&draft).passed);
        let built = built(&draft).unwrap();
        assert_eq!(
            built.identity.declared,
            [subspace_tsx_system::Tier::Metrics]
        );
        assert!(draft.try_lock_name().unwrap().is_none());
        drop(built);
        assert!(draft.try_lock_name().unwrap().is_some());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_build_uses_private_inputs_and_rejects_a_manifest_changed_while_compiling() {
        let (_folder, draft) = draft("original source");
        let lock = super::build_state::acquire_build_lock(&draft).unwrap();
        super::build_state::begin_build(&draft).unwrap();
        let prepared = super::prepare(&draft).unwrap();
        let manifest = prepared.input.manifest.text().to_owned();
        std::fs::write(draft.dir.join("App.tsx"), "changed source").unwrap();
        std::fs::write(
            draft.dir.join(crate::drafts::MANIFEST),
            r#"{"id":"draft.panel","capabilities":{"host":["subspace.system.metrics"]}}"#,
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(prepared.dir.join("App.tsx")).unwrap(),
            "original source"
        );
        assert_eq!(
            std::fs::read_to_string(prepared.dir.join(crate::drafts::MANIFEST)).unwrap(),
            manifest
        );

        let outcome = super::run_prepared(
            &prepared,
            &[
                "build",
                ".",
                "-o",
                prepared.output.join("out").to_str().unwrap(),
            ],
            &mut || Ok(()),
        );
        let outcome = super::build_state::finish_build(&draft, &prepared.input.manifest, outcome);
        assert!(!outcome.passed);
        assert!(outcome.output.contains("manifest changed during"));
        assert_ne!(
            super::build_state::build_status(&draft),
            Some(super::build_state::BuildStatus::Passed)
        );
        assert!(!draft.output_dir().join("out/bundle.js").exists());
        drop(lock);
        assert!(built(&draft).is_err());
    }

    #[test]
    fn build_and_test_scope_checks_run_under_the_name_lock_before_work_begins() {
        let (_folder, draft) = draft("valid");
        let check = || {
            assert!(draft.try_lock_name().unwrap().is_none());
            Err("scope changed".into())
        };
        let outcome = super::build_guarded(&draft, check);
        assert!(!outcome.passed);
        assert_eq!(outcome.output, "scope changed");
        assert!(!draft.output_dir().exists());
        let outcome = super::test_guarded(&draft, check);
        assert!(!outcome.passed);
        assert_eq!(outcome.output, "scope changed");
        assert!(!draft.output_dir().exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn malformed_live_manifest_cannot_be_treated_as_build_provenance() {
        let (_folder, draft) = draft("valid");
        assert!(build(&draft).passed);
        std::fs::write(
            draft.dir.join(crate::drafts::MANIFEST),
            r#"{"id":"draft.panel","capabilities":{"host":false}}"#,
        )
        .unwrap();
        assert!(built(&draft).is_err());
        assert!(!build(&draft).passed);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn changing_a_bundle_without_a_new_successful_build_invalidates_provenance() {
        let (_folder, draft) = draft("valid");
        assert!(build(&draft).passed);
        let bundle = draft.output_dir().join("out/bundle.js");
        std::fs::write(&bundle, "other").unwrap();

        assert!(built(&draft).is_err());
    }

    #[test]
    fn a_watch_distinguishes_build_contention_from_an_unavailable_identity() {
        let (folder, draft) = draft("valid");
        let lock = draft.lock_name().unwrap();
        assert!(matches!(watch_stamp(&draft), WatchStamp::Busy));
        drop(lock);
        let paths = Paths::beside(&folder.path().join("config.json"));
        Drafts::of(&paths).delete(&paths, &draft).unwrap();

        assert!(matches!(watch_stamp(&draft), WatchStamp::Unavailable(_)));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn app_owned_logs_and_build_state_are_outside_nsh_output() {
        let (_folder, draft) = draft("valid");
        assert!(build(&draft).passed);
        let state = draft.state_dir().unwrap();
        assert!(!state.starts_with(draft.output_dir()));
        assert!(state.join("build.status").is_file());
        assert!(state.join("build.identity").is_file());
        assert!(state.join(Log::Build.file()).is_file());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_failed_build_without_a_bundle_still_changes_the_watch_stamp() {
        let (_folder, draft) = draft("valid");
        assert!(build(&draft).passed);
        let passed = stamp(&draft).unwrap();

        draft
            .write(&RelPath::parse("App.tsx").unwrap(), "BROKEN")
            .unwrap();
        assert!(!build(&draft).passed);

        assert_ne!(stamp(&draft).unwrap(), passed);
        assert!(built(&draft).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_bundle_built_from_files_outside_the_draft_does_not_run() {
        let (_folder, draft) = draft("ESCAPE");
        let outcome = build(&draft);
        assert!(!outcome.passed);
        assert!(outcome.output.contains("outside the draft"));
        assert!(built(&draft).is_err());
    }

    #[test]
    fn native_or_package_files_on_disk_stop_nsh_before_it_runs() {
        for planted in [
            "build.rs",
            "Cargo.toml",
            "mise.toml",
            ".tool-versions",
            "src/lib.RS",
        ] {
            let (_folder, draft) = draft("fine");
            let file = draft.dir.join(planted);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, "x").unwrap();
            let outcome = test(&draft);
            assert!(!outcome.passed, "{planted}");
            assert!(!outcome.output.contains("1 passed"), "{planted}");
        }
        let (_folder, draft) = draft("fine");
        std::fs::write(
            draft.dir.join("nsh.json"),
            r#"{"id":"draft.panel","rust":["native"]}"#,
        )
        .unwrap();
        assert!(test(&draft).output.contains("rust"));
    }

    #[test]
    fn a_test_cannot_import_a_file_outside_the_draft() {
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("s.json");
        std::fs::write(&secret, r#"{"secret":"outside-secret"}"#).unwrap();
        let (_folder, draft) = draft(&format!(
            "import s from \"{}\";\nconsole.log(s);\n",
            secret.display()
        ));
        let outcome = test(&draft);
        assert!(!outcome.passed);
        assert!(outcome.output.contains("imports"), "{}", outcome.output);
        assert!(!outcome.output.contains("outside-secret"));
        assert!(!read_log(&draft, Log::Test).contains("outside-secret"));
    }

    /// Whatever slips past the import check, nsh itself cannot read outside
    /// the draft on macOS.
    #[cfg(target_os = "macos")]
    #[test]
    fn nsh_runs_in_a_sandbox_that_reads_only_the_draft() {
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("s.json");
        std::fs::write(&secret, "outside-secret").unwrap();
        let (_folder, draft) = draft(&format!("RUN cat {}\n", secret.display()));
        let outcome = test(&draft);
        assert!(
            !outcome.output.contains("outside-secret"),
            "{}",
            outcome.output
        );
        assert!(
            outcome.output.contains("Operation not permitted"),
            "{}",
            outcome.output
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_sandbox_refuses_launchctl_open_osascript_and_apple_events() {
        let (_folder, draft) = draft(
            "RUN /usr/bin/osascript -e 'tell application \"Finder\" to get name'; /usr/bin/open -h; /bin/launchctl list; echo done\n",
        );
        let output = test(&draft).output;
        assert_eq!(
            output.matches("Operation not permitted").count(),
            3,
            "{output}"
        );
        assert!(output.contains("done"), "{output}");
    }

    #[test]
    fn without_a_sandbox_runner_nothing_runs() {
        let (_folder, draft) = draft("fine");
        let prepared = super::prepare(&draft).unwrap();
        let refused =
            super::sandboxed(&prepared, std::path::Path::new("/nonexistent/sandbox-exec"))
                .err()
                .unwrap();
        assert!(refused.contains("sandbox"), "{refused}");
    }

    #[test]
    fn the_input_folder_is_checked_again_just_before_nsh_starts() {
        let (_folder, draft) = draft("fine");
        let prepared = super::prepare(&draft).unwrap();
        std::fs::write(prepared.dir.join("Cargo.toml"), "[package]").unwrap();
        let refused = super::launch(&prepared, &["test", "."], &mut || Ok(()))
            .err()
            .unwrap();
        assert!(refused.contains("Cargo.toml"), "{refused}");
    }

    #[test]
    fn only_an_nsh_install_opens_the_folder_above_bin() {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let nsh = bin.join("nsh");
        assert_eq!(super::install_dir(&nsh), bin);
        std::fs::create_dir(root.path().join("runtime")).unwrap();
        assert_eq!(super::install_dir(&nsh), root.path());
        let loose = root.path().join("tools/nsh");
        assert_eq!(super::install_dir(&loose), root.path().join("tools"));
    }

    #[test]
    fn a_symlinked_log_is_not_read() {
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.log");
        std::fs::write(&secret, "Build failed\n\noutside-secret").unwrap();
        let (_folder, linked_log) = draft("fine");
        std::fs::create_dir_all(linked_log.state_dir().unwrap()).unwrap();
        std::os::unix::fs::symlink(&secret, linked_log.state_dir().unwrap().join("build.log"))
            .unwrap();
        assert_eq!(read_log(&linked_log, Log::Build), "");
        assert!(super::failed_build(&linked_log).is_none());
        let (_other, linked_folder) = draft("fine");
        let state = linked_folder.state_dir().unwrap();
        std::fs::create_dir_all(state.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(outside.path(), state).unwrap();
        assert_eq!(read_log(&linked_folder, Log::Build), "");
        assert!(built(&linked_folder).is_err());
    }

    #[test]
    fn colour_codes_are_stripped() {
        assert_eq!(plain("\u{1b}[38;5;246m╭\u{1b}[0m x"), "╭ x");
    }
}
