use std::path::Path;

use super::{Checkout, checkout_with_tool, paths};
use subspace_core::Secret;
use subspace_core::credentials::{Credential, Scheme, Source};

pub(super) mod fixture;
#[cfg(unix)]
mod ordering;
use fixture::Repository;

fn credential() -> Credential {
    Credential::new(
        Secret::new("dummy-test-only-canary-token"),
        Scheme::Bearer,
        Source::ConfigFile("github.token"),
    )
}

#[test]
fn rejects_empty_escaping_and_git_metadata_paths_before_writes() {
    for folder in [
        "",
        "/board",
        "../board",
        "a/../board",
        "a//b",
        "a\\b",
        "a/.git/b",
        "a/./b",
        "a\nb",
        "a:b",
        "a/b.",
        "a/CON",
        "a/COM0",
        "a/LPT0",
    ] {
        assert!(paths::folder(folder).is_err(), "{folder:?}");
    }
    assert!(paths::folder("boards/web [literal]").is_ok());
    assert_eq!(
        paths::pattern("boards/web [literal]"),
        "/boards/web \\[literal\\]/\n"
    );
}

#[test]
fn only_the_public_github_api_origin_may_start_a_github_com_checkout() {
    for endpoint in ["https://api.github.com", "https://api.github.com/"] {
        assert!(super::public_api_endpoint(endpoint), "{endpoint}");
    }
    for endpoint in [
        "http://api.github.com",
        "https://ghe.example.test/api/v3",
        "https://api.github.com:8443",
        "https://api.github.com/tenant",
        "https://user@api.github.com",
        "https://api.github.com/?x=1",
        "https://api.github.com/#fragment",
        "",
    ] {
        assert!(!super::public_api_endpoint(endpoint), "{endpoint}");
    }
}

#[test]
fn a_relative_git_tool_is_anchored_before_the_child_changes_directory() {
    let start = std::env::temp_dir();
    let relative = Path::new("bin").join("git");
    assert_eq!(
        super::tool_from(relative.clone(), &start),
        start.join(relative)
    );
    let absolute = start.join("bin").join("git");
    assert_eq!(super::tool_from(absolute.clone(), &start), absolute);
}

#[test]
fn missing_git_is_the_only_fallback_and_never_touches_destination() {
    let repo = Repository::new();
    let destination = repo.root.join("absent");
    let credential = credential();
    let request = repo.request(&credential, &destination, "boards/web [literal]");
    assert!(!checkout_with_tool(request, None).unwrap());
    assert!(!destination.exists());
    let request = repo.request(&credential, &destination, "boards/web [literal]");
    assert!(checkout_with_tool(request, Some(repo.root.join("missing-git"))).is_err());
}

#[cfg(target_os = "macos")]
#[test]
fn macos_launcher_probe_is_local_and_creates_no_destination() {
    use std::os::unix::fs::PermissionsExt;

    let repo = Repository::new();
    let tool = repo.root.join("fake-launcher");
    std::fs::write(&tool, "#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o700)).unwrap();
    let credential = credential();
    let destination = repo.root.join("probe-destination");
    let request = repo.request(&credential, &destination, "boards/web [literal]");
    assert!(!super::git_launcher_usable(&tool, &request, &repo.root));
    std::fs::write(&tool, "#!/bin/sh\nexit 0\n").unwrap();
    assert!(super::git_launcher_usable(&tool, &request, &repo.root));
    assert!(!destination.exists());
}

#[test]
fn sparse_partial_checkout_keeps_pinned_commit_after_branch_moves() {
    let repo = Repository::new();
    assert_ne!(
        repo.run_at(
            &repo.root.join("bare.git"),
            &["rev-parse", "refs/heads/main"]
        )
        .trim(),
        repo.pinned
    );
    let destination = repo.root.join("checkout");
    let credential = credential();
    let request = repo.request(&credential, &destination, "boards/web [literal]");
    assert!(checkout_with_tool(request, Some(repo.git.clone())).unwrap());
    assert_eq!(
        std::fs::read_to_string(destination.join("boards/web [literal]/index.html")).unwrap(),
        "pinned board\n"
    );
    assert!(!destination.join("unrelated.txt").exists());
    assert!(!destination.join("boards/other").exists());
    assert_eq!(
        repo.run_at(&destination, &["rev-parse", "HEAD"]).trim(),
        repo.pinned
    );
    // Check the real object database, not the local partial-clone config:
    // Git records `remote.origin.partialclonefilter=blob:none` even when the
    // server ignores the filter and sends every blob.
    assert_eq!(
        repo.run_at(&destination, &["rev-list", "--count", "HEAD"])
            .trim(),
        "1"
    );
    let objects = repo.run_at(
        &destination,
        &["rev-list", "--objects", "--all", "--missing=print"],
    );
    assert!(
        objects.lines().any(|line| line.starts_with('?')),
        "the fetch carried every blob instead of only selected ones"
    );
}

#[test]
fn a_real_server_that_ignores_the_filter_is_rejected_even_though_config_claims_it() {
    let repo = Repository::new();
    repo.disable_filter();
    let destination = repo.root.join("no-filter");
    let credential = credential();
    let request = repo.request(&credential, &destination, "boards/web [literal]");
    let error = checkout_with_tool(request, Some(repo.git.clone())).unwrap_err();
    assert!(error.to_string().contains("filtered partial fetches"));
    // The config hint is written even though the server ignored the filter.
    assert_eq!(
        repo.run_at(
            &destination,
            &["config", "--get", "remote.origin.partialclonefilter"]
        )
        .trim(),
        "blob:none"
    );
}

#[test]
fn case_variant_sibling_is_not_selected_into_the_folder() {
    let mut repo = Repository::new();
    repo.add_mode("100644", "boards/WEB [literal]/evil.txt");
    let source = repo.root.join("source");
    let listing = repo.run_at(&source, &["ls-tree", "-r", "--name-only", "HEAD"]);
    assert!(
        listing.contains("boards/WEB [literal]/evil.txt"),
        "{listing}"
    );
    let destination = repo.root.join("case-variant");
    let credential = credential();
    let request = repo.request(&credential, &destination, "boards/web [literal]");
    assert!(checkout_with_tool(request, Some(repo.git.clone())).unwrap());
    let selected = destination.join("boards/web [literal]");
    let names = std::fs::read_dir(&selected)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(names, ["index.html"]);
    assert!(selected.join("index.html").is_file());
}

#[test]
fn selected_and_ancestor_symlink_and_gitlink_modes_are_rejected_before_checkout() {
    for (mode, folder) in [
        ("120000", "boards/web [literal]/link"),
        ("160000", "boards/web [literal]/submodule"),
        ("120000", "alias"),
        ("160000", "module"),
    ] {
        let mut repo = Repository::new();
        repo.add_mode(mode, folder);
        let selected = if folder.starts_with("boards/") {
            "boards/web [literal]"
        } else {
            folder
        };
        let destination = repo.root.join(format!("reject-{mode}-{}", folder.len()));
        let credential = credential();
        let request = repo.request(&credential, &destination, selected);
        assert!(checkout_with_tool(request, Some(repo.git.clone())).is_err());
        assert!(!destination.join(selected).exists());
    }
}

#[test]
fn selected_folder_below_a_symlink_is_rejected() {
    for mode in ["120000", "160000"] {
        let mut repo = Repository::new();
        repo.add_mode(mode, "alias");
        let destination = repo.root.join("ancestor");
        let credential = credential();
        assert!(
            checkout_with_tool(
                repo.request(&credential, &destination, "alias/board"),
                Some(repo.git.clone())
            )
            .is_err()
        );
        assert!(!destination.join("alias").exists());
    }
}

#[test]
fn existing_destination_is_never_reused_or_removed() {
    let repo = Repository::new();
    let destination = repo.root.join("existing");
    std::fs::create_dir(&destination).unwrap();
    std::fs::write(destination.join("sentinel"), "preserve").unwrap();
    let credential = credential();
    assert!(
        checkout_with_tool(
            repo.request(&credential, &destination, "boards/web [literal]"),
            Some(repo.git.clone())
        )
        .is_err()
    );
    assert_eq!(
        std::fs::read_to_string(destination.join("sentinel")).unwrap(),
        "preserve"
    );
}

#[test]
fn untrusted_transport_cannot_be_chosen_by_production_repository_name() {
    assert!(super::remote("https://attacker.test/repo").is_err());
    assert!(super::remote("acme/repo.git/extra").is_err());
    assert_eq!(
        super::remote("acme/board").unwrap(),
        "https://github.com/acme/board.git"
    );
}

fn request<'a>(credential: &'a Credential, destination: &'a Path) -> Checkout<'a> {
    Checkout {
        credential,
        destination,
        commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        folder: "board",
        remote: "https://github.com/acme/board.git".into(),
        local_test: false,
    }
}

#[test]
fn credential_is_only_in_ephemeral_child_environment_not_arguments_or_errors() {
    let credential = credential();
    let checkout = request(&credential, Path::new("/dummy-test-only/checkout"));
    let command = super::environment::command(Path::new("git"), &checkout, &["fetch", "origin"]);
    let arguments = format!("{:?}", command.get_args().collect::<Vec<_>>());
    assert!(!arguments.contains(credential.value.expose()));
    assert!(!arguments.contains("Authorization"));
    let environment = command
        .get_envs()
        .filter_map(|(key, value)| {
            value.map(|value| {
                (
                    key.to_string_lossy().into_owned(),
                    value.to_string_lossy().into_owned(),
                )
            })
        })
        .collect::<Vec<_>>();
    assert!(
        environment
            .iter()
            .any(|(key, value)| key.starts_with("GIT_CONFIG_VALUE_")
                && value.starts_with("Authorization: Basic "))
    );
    assert!(
        !environment
            .iter()
            .any(|(key, _)| key.starts_with("GIT_TRACE") || key == "GH_TOKEN")
    );
    let message = super::failed().to_string();
    assert!(!message.contains(credential.value.expose()));
}
