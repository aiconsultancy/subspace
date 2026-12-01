use super::super::{ImportRequest, prepare_with_limit};

const MIB: u64 = 1024 * 1024;

#[test]
fn public_preparation_rejects_invalid_limits_before_creating_files() {
    let store = tempfile::tempdir().unwrap();
    for limit in [0, 1025, u64::MAX] {
        let error = prepare_with_limit(
            ImportRequest::Website {
                url: "https://example.test".into(),
            },
            store.path(),
            None,
            limit,
        )
        .err()
        .unwrap();
        assert!(error.contains("github.packageDownloadLimitMiB"), "{error}");
    }
    for limit in [1, 1024] {
        assert!(
            prepare_with_limit(
                ImportRequest::Website {
                    url: "https://example.test".into()
                },
                store.path(),
                None,
                limit,
            )
            .is_ok()
        );
    }
    assert_eq!(std::fs::read_dir(store.path()).unwrap().count(), 0);
}

#[test]
fn local_zip_reads_accept_exact_limit_and_reject_one_more_byte() {
    let source = tempfile::tempdir().unwrap();
    let path = source.path().join("sparse-test-only.zip");
    let file = std::fs::File::create(&path).unwrap();
    file.set_len(MIB).unwrap();
    let limit = super::super::limit::DownloadLimit::new(1).unwrap();
    assert_eq!(
        super::super::files::read_zip(&path, limit).unwrap().len(),
        MIB as usize
    );
    file.set_len(MIB + 1).unwrap();
    let error = super::super::files::read_zip(&path, limit).unwrap_err();
    assert!(error.contains("1.000001 MiB"), "{error}");
    assert!(
        error.contains("1 MiB") && error.contains("github.packageDownloadLimitMiB"),
        "{error}"
    );
}

#[test]
fn extraction_enforces_configured_limit_before_parsing() {
    let root = tempfile::tempdir().unwrap();
    let bytes = vec![0; MIB as usize + 1];
    let limit = super::super::limit::DownloadLimit::new(1).unwrap();
    let error = super::super::archive::extract_with_limit(&bytes, root.path(), limit).unwrap_err();
    assert!(
        error.contains("1.000001 MiB") && error.contains("github.packageDownloadLimitMiB"),
        "{error}"
    );
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
}

#[test]
fn extraction_accepts_archive_exactly_at_configured_limit() {
    let overhead = super::archive(&[("asset.bin", b"")]).len();
    let payload = vec![0; MIB as usize - overhead];
    let bytes = super::archive(&[("asset.bin", &payload)]);
    assert_eq!(bytes.len(), MIB as usize);
    let root = tempfile::tempdir().unwrap();
    let limit = super::super::limit::DownloadLimit::new(1).unwrap();
    assert!(super::super::archive::extract_with_limit(&bytes, root.path(), limit).is_ok());
    assert_eq!(
        std::fs::metadata(root.path().join("asset.bin"))
            .unwrap()
            .len(),
        payload.len() as u64
    );
}

#[test]
fn configured_local_zip_failure_rolls_back_staging() {
    let source = tempfile::tempdir().unwrap();
    let store = tempfile::tempdir().unwrap();
    let path = source.path().join("sparse-test-only.zip");
    std::fs::File::create(&path)
        .unwrap()
        .set_len(MIB + 1)
        .unwrap();
    let error = prepare_with_limit(
        ImportRequest::Zip { path: path.clone() },
        store.path(),
        None,
        1,
    )
    .err()
    .unwrap();
    assert!(error.contains("github.packageDownloadLimitMiB"), "{error}");
    assert!(path.exists());
    assert_eq!(std::fs::read_dir(store.path()).unwrap().count(), 0);
}

#[test]
fn folder_checkout_success_and_errors_never_invoke_zip_fallback() {
    let folder = std::path::PathBuf::from("checkout/apps/board");
    let root = super::super::github::download::folder_or_archive(Ok(true), folder.clone(), || {
        panic!("Successful Git checkout must not download ZIP")
    })
    .unwrap();
    assert_eq!(root, folder);
    let error = super::super::github::download::folder_or_archive(
        Err("Git authorization denied".into()),
        folder,
        || panic!("Failed Git checkout must fail closed"),
    )
    .unwrap_err();
    assert_eq!(error, "Git authorization denied");
}

#[test]
fn missing_git_alone_falls_back_and_preserves_zip_error_context() {
    let root =
        super::super::github::download::folder_or_archive(Ok(false), "unused".into(), || {
            Ok("zip/board".into())
        })
        .unwrap();
    assert_eq!(root, std::path::PathBuf::from("zip/board"));
    let error =
        super::super::github::download::folder_or_archive(Ok(false), "unused".into(), || {
            Err("ZIP exceeds configured limit".into())
        })
        .unwrap_err();
    assert!(
        error.contains("Git is not installed") && error.contains("ZIP exceeds configured limit"),
        "{error}"
    );
}
