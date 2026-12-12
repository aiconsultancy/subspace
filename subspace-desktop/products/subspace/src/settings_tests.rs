//! Check real board declarations rather than test-only shell registrations.

use subspace_framework::dashboard::settings::ConnectionField as Field;

#[test]
fn every_form_is_declared_by_its_board_with_exact_field_order_and_copy() {
    let boards = super::board_registrations();
    let fields = |id| {
        boards
            .iter()
            .find(|board| board.id == id)
            .unwrap()
            .connection_settings()
            .fields()
    };
    for id in ["github", "actions"] {
        assert_eq!(fields(id), &[Field::GitHubCredentials, Field::Repositories]);
    }
    #[cfg(feature = "copilot")]
    assert_eq!(
        fields("github-copilot-agents"),
        &[
            Field::GitHubCredentials,
            Field::Repositories,
            Field::Note(
                "Configure task filters, alerts and agent behavior in the Copilot Agents dashboard."
            )
        ]
    );
}

#[test]
#[cfg(feature = "copilot")]
fn default_off_boards_keep_their_fields() {
    let boards = super::board_registrations();
    assert!(
        !subspace_descriptor::subspace_descriptor()
            .boards
            .iter()
            .find(|board| board.id == "github-copilot-agents")
            .unwrap()
            .default_enabled
    );
    assert!(
        !boards
            .iter()
            .find(|board| board.id == "github-copilot-agents")
            .unwrap()
            .connection_settings()
            .fields()
            .is_empty(),
        "default-off boards retain their fields"
    );
}

#[test]
#[cfg(not(feature = "copilot"))]
fn a_build_without_copilot_has_no_space_or_settings() {
    let id = "github-copilot-agents";
    assert!(
        super::board_registrations()
            .iter()
            .all(|board| board.id != id)
    );
    assert!(
        subspace_descriptor::subspace_descriptor()
            .boards
            .iter()
            .all(|board| board.id != id)
    );
}

/// GitHub is signed in once, on Settings › Account: the Spaces and the
/// Settings page that declare the shared credentials are what list Account,
/// so it is there even in a build without the app's own account.
#[test]
fn the_github_spaces_and_web_spaces_take_github_from_account() {
    let mut using: Vec<_> = super::board_registrations()
        .iter()
        .filter(|board| {
            board
                .connection_settings()
                .fields()
                .contains(&Field::GitHubCredentials)
        })
        .map(|board| board.id)
        .collect();
    using.sort_unstable();
    let expected: &[&str] = if cfg!(feature = "copilot") {
        &["actions", "github", "github-copilot-agents"]
    } else {
        &["actions", "github"]
    };
    assert_eq!(using, expected);
    let pages: Vec<_> = super::SETTINGS_EXTENSIONS
        .iter()
        .filter(|extension| extension.has_github_credentials())
        .map(|extension| extension.id)
        .collect();
    assert_eq!(pages, ["web-boards"]);
}

#[gpui_kit::test]
fn the_fleets_page_takes_the_universe_s_name_and_glyph(cx: &mut gpui_kit::TestAppContext) {
    use subspace_framework::dashboard::avatar::FleetUniverse;
    use subspace_framework::lucide::IconName;
    cx.update(|cx| {
        assert_eq!(super::fleets_page_name(cx), ("Fleets", IconName::Ship));
        FleetUniverse::Movies.apply(cx);
        assert_eq!(super::fleets_page_name(cx), ("Productions", IconName::Film));
        FleetUniverse::Business.apply(cx);
        assert_eq!(
            super::fleets_page_name(cx),
            ("Engineering groups", IconName::Briefcase)
        );
    });
}
