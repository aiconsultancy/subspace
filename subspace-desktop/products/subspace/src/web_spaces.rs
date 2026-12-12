//! The web Spaces Subspace ships: Fleet Console, from
//! `web-spaces/fleet-console`, whose package files the build script embeds.
//! Each starts in the tab strip without an install, as a folder web board
//! the app keeps up to date (see `subspace_web_board::builtin`).

use std::path::PathBuf;
use std::sync::OnceLock;

use subspace_framework::core::config::{Config, web_boards::WebBoard};
use subspace_framework::product::ProductDescriptor;
use subspace_framework::shell::BoardRegistration;
use subspace_web_board::builtin::BuiltIn;

use crate::surfaces;

include!(concat!(env!("OUT_DIR"), "/web_spaces.rs"));

/// Fleet Console, under the board ID the installers and docs name.
pub(crate) const FLEET_CONSOLE: BuiltIn = BuiltIn {
    id: subspace_web_board::builtin::FLEET_CONSOLE_ID,
    title: "Fleet Console",
    files: FLEET_CONSOLE_FILES,
};

/// The folder beside the config file that holds the built-in Spaces' files,
/// with the web Spaces users install.
const STORE: &str = "web-board-apps";
static CONFIG_FILE: OnceLock<PathBuf> = OnceLock::new();

/// Adds the built-in web Spaces to the config file before the desktop reads
/// it. Web Spaces need a native web view, which Linux builds do not have.
/// A failure is reported and the app starts without them.
pub(crate) fn install(descriptor: &ProductDescriptor, version: &str) {
    if !cfg!(any(target_os = "macos", windows)) {
        return;
    }
    let config = match subspace_framework::shell::prepare_context(descriptor.clone(), version) {
        Ok(context) => subspace_framework::shell::config_file(&context),
        Err(error) => {
            eprintln!("Built-in web Spaces were not added: {error}");
            return;
        }
    };
    let Some(store) = config.parent().map(|folder| folder.join(STORE)) else {
        return;
    };
    if let Err(error) = subspace_web_board::builtin::install(&FLEET_CONSOLE, &config, &store) {
        eprintln!("{} was not added: {error}", FLEET_CONSOLE.title);
    }
    CONFIG_FILE.get_or_init(|| config);
}

/// Check against the configuration file the product installs its Spaces in.
pub(crate) fn is_fleet_console(board: &WebBoard) -> bool {
    CONFIG_FILE
        .get()
        .is_some_and(|file| subspace_web_board::builtin::is_fleet_console(board, file))
}

/// The configured web boards and private services available on the selected fleet.
pub(crate) fn web_boards(config: &Config) -> Vec<BoardRegistration> {
    let boards = config.web_boards.iter().map(configured_registration);
    #[cfg(target_os = "macos")]
    let boards = boards.chain(private_registrations(config));
    boards.collect()
}

fn configured_registration(board: &WebBoard) -> BoardRegistration {
    let page = board.clone();
    let mut registration = BoardRegistration::configured::<subspace_web_board::WebBoard>(
        &board.id,
        &board.title,
        &subspace_web_board::description(board),
        move |window, cx| subspace_web_board::create(&page, window, cx),
    );
    let fleet_console = is_fleet_console(board);
    if fleet_console {
        registration.settings.description = "View agent activity and status.";
    }
    let settings = board.clone();
    surfaces::order(registration)
        .with_configuration(subspace_web_board::configuration(board))
        .with_app_field_source(move |cx| {
            if fleet_console {
                subspace_web_board::fleet_console_settings_fields(
                    &settings,
                    subspace_client_fleet::headscale_service_auth_configured(),
                    subspace_framework::dashboard::avatar::FleetUniverse::current(cx),
                )
            } else {
                subspace_web_board::settings_fields(&settings)
            }
        })
}

#[cfg(target_os = "macos")]
fn private_registrations(config: &Config) -> impl Iterator<Item = BoardRegistration> + '_ {
    use subspace_web_board::fleet_sites::Service;

    [
        Service::CliProxyApi,
        Service::Previews,
        Service::OfficerCode,
    ]
    .into_iter()
    .filter(move |service| {
        service.available()
            && config
                .web_boards
                .iter()
                .all(|board| board.id != service.id())
    })
    .map(|service| {
        let description = if service == Service::OfficerCode {
            "Browse agent sessions in OpenCode"
        } else {
            "A private service on the selected initiative’s Stargate VM"
        };
        BoardRegistration::configured::<subspace_web_board::WebBoard>(
            service.id(),
            service.title(),
            description,
            move |window, cx| {
                subspace_web_board::create_fleet_site(
                    service,
                    crate::cli_proxy::session_factory(service),
                    window,
                    cx,
                )
            },
        )
    })
}

#[cfg(test)]
mod tests {
    use super::FLEET_CONSOLE;

    #[test]
    fn fleet_console_ships_its_package_files_only() {
        let names: Vec<&str> = FLEET_CONSOLE.files.iter().map(|(name, _)| *name).collect();
        for required in [
            "index.html",
            "subspace-board.json",
            "styles.css",
            "src/main.js",
        ] {
            assert!(names.contains(&required), "{required}");
        }
        assert!(
            names
                .iter()
                .all(|name| !name.starts_with("test/") && *name != "mise.toml"),
            "{names:?}"
        );
        let mut sorted = names.clone();
        sorted.sort_unstable();
        assert_eq!(names, sorted);
        assert!(
            FLEET_CONSOLE
                .files
                .iter()
                .all(|(_, bytes)| !bytes.is_empty())
        );
    }

    #[test]
    fn the_package_rules_match_the_package_script() {
        use super::super::web_spaces_build::packaged;
        for (name, is_dir) in [("src", true), ("index.html", false), ("README.md", false)] {
            assert!(packaged(name, is_dir), "{name}");
        }
        for (name, is_dir) in [
            ("test", true),
            ("node_modules", true),
            (".git", true),
            ("mise.toml", false),
            ("package.json", false),
            ("reducer.test.js", false),
            (".DS_Store", false),
        ] {
            assert!(!packaged(name, is_dir), "{name}");
        }
    }

    #[test]
    fn the_build_refuses_files_the_app_could_not_write() {
        use super::super::web_spaces_build::{package_files, portable};
        for name in ["index.html", "a b-c_d@(1)+,[x]{y}.js", "CONSOLE.js"] {
            assert!(portable(name), "{name}");
        }
        for name in [
            "a\\b.js", "a:b.js", "con.js", "COM1", "lpt9.txt", "end.", "end ", ".GIT", "é.js",
        ] {
            assert!(!portable(name), "{name}");
        }
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("index.html"), "x").unwrap();
        std::fs::write(root.path().join(".hidden"), "x").unwrap();
        assert_eq!(package_files(root.path()).unwrap(), ["index.html"]);
        std::fs::write(root.path().join("a:b.js"), "x").unwrap();
        assert!(package_files(root.path()).is_err());
        std::fs::remove_file(root.path().join("a:b.js")).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("index.html", root.path().join("link.html")).unwrap();
            let error = package_files(root.path()).unwrap_err().to_string();
            assert!(error.contains("link.html"), "{error}");
        }
    }
}
