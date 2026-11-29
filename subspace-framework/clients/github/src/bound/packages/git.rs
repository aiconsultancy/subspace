//! Disposable Git metadata and checkout. Credentials exist only in child env.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use subspace_core::{
    credentials::Credential,
    http::Error,
    path::{ToolError, find_tool},
};

use super::super::BoundRead;
use crate::validate;

mod environment;
mod paths;
mod process;
#[cfg(test)]
mod tests;
mod tree;

const CHECKOUT_TIMEOUT: Duration = Duration::from_secs(180);
#[cfg(target_os = "macos")]
const GIT_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

struct Checkout<'a> {
    credential: &'a Credential,
    destination: &'a Path,
    commit: &'a str,
    folder: &'a str,
    remote: String,
    #[cfg(test)]
    local_test: bool,
}

enum Expected<'a> {
    Api {
        bound: &'a BoundRead,
        repository: &'a str,
    },
    #[cfg(test)]
    Local,
}

impl BoundRead {
    /// Fetch one pinned folder into a fresh, disposable repository worktree.
    ///
    /// `true` leaves the selected files at `destination.join(folder)`. Copy only
    /// that subtree, never `.git`, and remove the entire scratch directory.
    /// `false` means Git is absent; the destination has not been created.
    ///
    /// The checkout itself uses github.com, so a binding for any other API
    /// origin fails closed instead of resolving a commit on one origin and
    /// fetching the same repository name from another.
    // qual:api - the web Space installs a folder from a large repository with it.
    pub fn checkout_repository_folder(
        &self,
        repository: &str,
        commit: &str,
        folder: &str,
        destination: &Path,
    ) -> Result<bool, Error> {
        self.package_repository(repository)?;
        validate::check_sha(commit)?;
        paths::folder(folder)?;
        // The child fetches from github.com and scopes its credential header
        // to that host. A binding for any other API origin would resolve a
        // commit there and then fetch the same name from github.com, so fail
        // closed instead of mixing the two origins.
        if !public_api_endpoint(self.endpoint()) {
            return Err(validate::invalid(
                "Installing a repository folder uses github.com and is available only with the public GitHub API. Use a release ZIP for this GitHub endpoint.",
            ));
        }
        let tool = resolved_tool()?;
        if tool.is_none() {
            return Ok(false);
        }
        let request = Checkout {
            credential: &self.credential,
            destination,
            commit,
            folder,
            remote: remote(repository)?,
            #[cfg(test)]
            local_test: false,
        };
        checkout_with_contents(
            request,
            tool,
            Expected::Api {
                bound: self,
                repository,
            },
        )
    }
}

fn remote(repository: &str) -> Result<String, Error> {
    validate::check_repo(repository)?;
    Ok(format!("https://github.com/{repository}.git"))
}

fn resolved_tool() -> Result<Option<PathBuf>, Error> {
    match find_tool("git") {
        Ok(path) => Ok(Some(path)),
        Err(ToolError::NotFound(_)) => Ok(None),
        Err(_) => Err(failed()),
    }
}

fn checkout_with_contents(
    request: Checkout<'_>,
    tool: Option<PathBuf>,
    expected: Expected<'_>,
) -> Result<bool, Error> {
    validate::check_sha(request.commit)?;
    paths::folder(request.folder)?;
    let Some(tool) = tool else { return Ok(false) };
    let deadline = Instant::now() + CHECKOUT_TIMEOUT;
    // `find_tool("git")` can return a relative path when PATH holds a relative
    // folder. Anchor it here: every child runs with `current_dir` set to the
    // destination, so a relative path would resolve somewhere else.
    let directory = std::env::current_dir().map_err(|_| failed())?;
    let tool = tool_from(tool, &directory);
    // A stock macOS without the command line tools finds /usr/bin/git, but it
    // is a launcher that cannot run Git. Probe it locally before requiring
    // metadata so the existing bounded ZIP fallback can run even when the
    // metadata endpoint is unavailable. This writes no scratch files.
    #[cfg(target_os = "macos")]
    if tool.as_path() == Path::new("/usr/bin/git")
        && !git_launcher_usable(&tool, &request, &directory)
    {
        return Ok(false);
    }
    // The authenticated API preflight must complete before any Git network
    // acquisition, including the initial filtered fetch.
    let preflight = match expected {
        Expected::Api { bound, repository } => Some(tree::preflight(
            bound,
            repository,
            request.commit,
            request.folder,
        )?),
        #[cfg(test)]
        Expected::Local => None,
    };
    // create_dir, not create_dir_all: never reuse another operation's metadata.
    std::fs::create_dir(request.destination).map_err(|_| failed())?;
    let git = process::Git::new(&tool, &request, deadline);
    initialize(&git, &request)?;
    let folder_tree = tree::validate_ancestors(&git, &request)?;
    let contents = match preflight {
        Some((api_tree, contents)) => {
            if !api_tree.eq_ignore_ascii_case(&folder_tree) {
                return Err(tree::metadata_mismatch());
            }
            contents
        }
        #[cfg(test)]
        None => tree::local_contents(&git, &request)?,
        #[cfg(not(test))]
        None => return Err(failed()),
    };
    tree::validate_git(&git, &request, &contents)?;
    sparse_checkout(&git, &request)?;
    tree::verify_materialized(&request.destination.join(request.folder), &contents)?;
    Ok(true)
}

#[cfg(test)]
fn checkout_with_tool(request: Checkout<'_>, tool: Option<PathBuf>) -> Result<bool, Error> {
    checkout_with_contents(request, tool, Expected::Local)
}

fn public_api_endpoint(endpoint: &str) -> bool {
    url::Url::parse(endpoint).is_ok_and(|url| {
        url.scheme() == "https"
            && url.host_str() == Some("api.github.com")
            && url.port_or_known_default() == Some(443)
            && url.path().trim_matches('/').is_empty()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.username().is_empty()
            && url.password().is_none()
    })
}

fn tool_from(tool: PathBuf, directory: &Path) -> PathBuf {
    if tool.is_absolute() {
        tool
    } else {
        directory.join(tool)
    }
}

#[cfg(target_os = "macos")]
fn git_launcher_usable(tool: &Path, request: &Checkout<'_>, directory: &Path) -> bool {
    let probe = Checkout {
        credential: request.credential,
        destination: directory,
        commit: request.commit,
        folder: request.folder,
        remote: String::new(),
        #[cfg(test)]
        local_test: request.local_test,
    };
    process::Git::new(tool, &probe, Instant::now() + GIT_PROBE_TIMEOUT)
        .run(&["--version"])
        .is_ok()
}

fn initialize(git: &process::Git<'_>, request: &Checkout<'_>) -> Result<(), Error> {
    git.run(&["init", "--template=", "."])?;
    git.run(&["remote", "add", "origin", &request.remote])?;
    git.run(&[
        "fetch",
        "--depth=1",
        "--filter=blob:none",
        "--no-tags",
        "--no-recurse-submodules",
        "origin",
        request.commit,
    ])?;
    Ok(())
}

fn sparse_checkout(git: &process::Git<'_>, request: &Checkout<'_>) -> Result<(), Error> {
    let info = request.destination.join(".git/info");
    std::fs::create_dir_all(&info).map_err(|_| failed())?;
    // Repository attributes cannot install filters or change package bytes.
    std::fs::write(
        info.join("attributes"),
        "* -filter -ident -text -eol -working-tree-encoding\n",
    )
    .map_err(|_| failed())?;
    std::fs::write(info.join("sparse-checkout"), paths::pattern(request.folder))
        .map_err(|_| failed())?;
    git.run(&["config", "core.sparseCheckout", "true"])?;
    git.run(&["config", "core.sparseCheckoutCone", "false"])?;
    // Sparse patterns are otherwise case-insensitive on a case-insensitive
    // filesystem, which can materialise a case-variant sibling under the
    // selected folder. Keep selection tied to the exact validated paths.
    git.run(&["config", "core.ignoreCase", "false"])?;
    git.run(&[
        "checkout",
        "--detach",
        "--no-recurse-submodules",
        request.commit,
        "--",
    ])?;
    let head = git.run(&["rev-parse", "--verify", "HEAD"])?;
    if !head
        .trim_ascii()
        .eq_ignore_ascii_case(request.commit.as_bytes())
    {
        return Err(failed());
    }
    // A depth-1 request must leave exactly the pinned commit, not its history.
    let depth = git.run(&["rev-list", "--count", "HEAD"])?;
    if depth.trim_ascii() != b"1" {
        return Err(failed());
    }
    Ok(())
}

fn failed() -> Error {
    Error::Network("Could not acquire the selected Git folder. Check the selected account, repository access, network and proxy settings. Git must support filtered partial fetches; install a current Git version or select a release ZIP. No archive fallback was attempted. github.packageDownloadLimitMiB applies to archives, not Git transfers.".into())
}

#[cfg(test)]
impl BoundRead {
    pub(crate) fn preflight_tree_metadata_for_test(
        &self,
        repository: &str,
        commit: &str,
        folder: &str,
    ) -> Result<(), Error> {
        tree::preflight(self, repository, commit, folder).map(|_| ())
    }
}
