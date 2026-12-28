//! GitHub accounts signed in through Subspace (credential step 3): the
//! logins in `github-accounts.json` beside the state file, and each
//! account's token in the build's [`vault`]: the system keychain under
//! `<data directory>.github`, or in a debug build the owner-only
//! `github-tokens.json` beside the state file. Logins are not secret; a
//! token never leaves its vault except to authorize a request.

#[cfg(test)]
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::hosts_yml::is_login;
use crate::vault::{self, Vault, VaultError, lock, read_json, write_json};
use crate::{Secret, state};

/// The signed-in logins, beside the state file. Not secret.
pub const LIST_FILE: &str = "github-accounts.json";
/// Debug builds only: the owner-only token file beside the state file.
pub const TOKEN_FILE: &str = "github-tokens.json";
/// Serializes every read-modify-write of the list.
static WRITES: Mutex<()> = Mutex::new(());

/// One signed-in login, spelled as GitHub spells it. `expired` once GitHub
/// rejected its token, until the account signs in again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedInAccount {
    pub login: String,
    #[serde(default)]
    pub expired: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error(
    "The app cannot read or save its GitHub sign-in. Unlock your system keychain and try again."
)]
pub struct StoreError;

/// Where the list of signed-in logins is kept.
enum List {
    File(Option<PathBuf>),
    Memory(Mutex<Vec<SignedInAccount>>),
}

impl List {
    fn read(&self) -> Result<Vec<SignedInAccount>, StoreError> {
        match self {
            Self::File(file) => Ok(read_json(file.as_deref())?),
            Self::Memory(accounts) => Ok(lock(accounts).clone()),
        }
    }

    /// The list, about to be replaced. A damaged one is copied aside and
    /// counts as empty, so that people can sign in again.
    fn read_to_replace(&self) -> Result<Vec<SignedInAccount>, StoreError> {
        let Self::File(Some(file)) = self else {
            return self.read();
        };
        let Some(bytes) = state::read_content(file).map_err(|_| StoreError)? else {
            return Ok(Vec::new());
        };
        serde_json::from_slice(&bytes).or_else(|_| {
            state::keep_invalid_file(file, &bytes).map_err(|_| StoreError)?;
            Ok(Vec::new())
        })
    }

    fn write(&self, accounts: Vec<SignedInAccount>) -> Result<(), StoreError> {
        match self {
            Self::File(file) => Ok(write_json(file.as_deref(), &accounts)?),
            Self::Memory(saved) => {
                *lock(saved) = accounts;
                Ok(())
            }
        }
    }
}

/// The signed-in accounts and their tokens.
pub struct SignedInAccounts {
    list: List,
    vault: Box<dyn Vault>,
}

impl From<VaultError> for StoreError {
    fn from(_: VaultError) -> Self {
        StoreError
    }
}

impl Default for SignedInAccounts {
    fn default() -> Self {
        Self::memory()
    }
}

/// The Keychain service of the signed-in GitHub tokens:
/// `<directory name>.github`.
pub fn keychain_service() -> String {
    format!("{}.github", state::directory_name())
}

impl SignedInAccounts {
    /// The list beside the state file, and the build's vault.
    pub fn system() -> Self {
        Self {
            list: List::File(state::sibling(LIST_FILE)),
            vault: vault::system(keychain_service(), TOKEN_FILE),
        }
    }

    /// Kept in memory for this run only, as tests need.
    pub fn memory() -> Self {
        Self {
            list: List::Memory(Mutex::default()),
            vault: vault::memory(),
        }
    }

    /// The list and the debug build's token file in `directory`.
    #[cfg(test)]
    fn in_directory(directory: &Path) -> Self {
        Self {
            list: List::File(Some(directory.join(LIST_FILE))),
            vault: vault::file(directory.join(TOKEN_FILE)),
        }
    }

    /// The accounts; none when the list cannot be read.
    pub fn accounts(&self) -> Vec<SignedInAccount> {
        self.list.read().unwrap_or_default()
    }

    /// The signed-in account `login`, whatever its case.
    pub fn find(&self, login: &str) -> Option<SignedInAccount> {
        self.accounts()
            .into_iter()
            .find(|account| account.login.eq_ignore_ascii_case(login))
    }

    /// The token of `login` while GitHub still accepts it.
    pub fn token(&self, login: &str) -> Result<Option<Secret>, StoreError> {
        match self.find(login) {
            Some(account) if !account.expired => Ok(self.vault.load(&key(login))?),
            _ => Ok(None),
        }
    }

    /// Keeps `token` for `login`, replacing an earlier sign-in.
    pub fn save(&self, login: &str, token: &Secret) -> Result<(), StoreError> {
        if !is_login(login) {
            return Err(StoreError);
        }
        self.update(|accounts| {
            self.vault.save(&key(login), token)?;
            signed_in(accounts, login);
            Ok(())
        })
    }

    /// Forgets `login` and gives back its token, so it can be revoked.
    pub fn remove(&self, login: &str) -> Result<Option<Secret>, StoreError> {
        self.update(|accounts| {
            let key = key(login);
            let token = self.vault.load(&key)?;
            self.vault.delete(&key)?;
            accounts.retain(|account| !same(&account.login, login));
            Ok(token)
        })
    }

    /// GitHub rejected `rejected`: marks `login` as needing sign-in again,
    /// unless it has signed in again since, with another token.
    pub fn reject(&self, login: &str, rejected: &Secret) -> Result<(), StoreError> {
        self.update(|accounts| {
            if self.vault.load(&key(login))?.as_ref() == Some(rejected) {
                expire(accounts, login);
            }
            Ok(())
        })
    }

    /// `saved` when it is a usable signed-in account, else the first one.
    pub fn preferred(&self, saved: Option<&str>) -> Option<String> {
        preferred(&self.accounts(), saved)
    }

    fn update<T>(
        &self,
        change: impl FnOnce(&mut Vec<SignedInAccount>) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let _writing = lock(&WRITES);
        let mut accounts = self.list.read_to_replace()?;
        let result = change(&mut accounts)?;
        self.list.write(accounts)?;
        Ok(result)
    }
}

fn key(login: &str) -> String {
    login.to_ascii_lowercase()
}

fn same(left: &str, right: &str) -> bool {
    left.eq_ignore_ascii_case(right)
}

fn signed_in(accounts: &mut Vec<SignedInAccount>, login: &str) {
    accounts.retain(|account| !same(&account.login, login));
    accounts.push(SignedInAccount {
        login: login.to_owned(),
        expired: false,
    });
}

fn expire(accounts: &mut [SignedInAccount], login: &str) {
    for account in accounts
        .iter_mut()
        .filter(|account| same(&account.login, login))
    {
        account.expired = true;
    }
}

fn preferred(accounts: &[SignedInAccount], saved: Option<&str>) -> Option<String> {
    let usable = || accounts.iter().filter(|account| !account.expired);
    saved
        .and_then(|saved| usable().find(|account| same(&account.login, saved)))
        .or_else(|| usable().next())
        .map(|account| account.login.clone())
}

#[cfg(test)]
mod tests {
    use std::sync::{Mutex, mpsc};
    use std::time::Duration;

    use super::{LIST_FILE, List, SignedInAccount, SignedInAccounts, StoreError, TOKEN_FILE};
    use crate::Secret;
    use crate::vault::{Vault, VaultError, lock};

    fn token(value: &str) -> Secret {
        Secret::new(value)
    }

    #[test]
    fn a_saved_account_gives_its_token_whatever_the_case() {
        let accounts = SignedInAccounts::memory();
        accounts.save("Octo-Dev", &token("first")).unwrap();
        assert_eq!(accounts.token("octo-dev").unwrap(), Some(token("first")));
        accounts.save("octo-dev", &token("second")).unwrap();
        assert_eq!(
            accounts.accounts(),
            [SignedInAccount {
                login: "octo-dev".into(),
                expired: false
            }]
        );
        assert_eq!(accounts.token("OCTO-DEV").unwrap(), Some(token("second")));
        assert_eq!(accounts.token("someone-else").unwrap(), None);
        assert_eq!(accounts.save("--help", &token("bad")), Err(StoreError));
    }

    #[test]
    fn a_rejected_token_needs_sign_in_again_unless_it_was_replaced() {
        let accounts = SignedInAccounts::memory();
        accounts.save("octo-dev", &token("old")).unwrap();
        accounts.save("octo-dev", &token("new")).unwrap();
        accounts.reject("octo-dev", &token("old")).unwrap();
        assert_eq!(accounts.token("octo-dev").unwrap(), Some(token("new")));
        accounts.reject("octo-dev", &token("new")).unwrap();
        assert!(accounts.find("octo-dev").unwrap().expired);
        assert_eq!(accounts.token("octo-dev").unwrap(), None);
        accounts.save("octo-dev", &token("again")).unwrap();
        assert!(!accounts.find("octo-dev").unwrap().expired);
    }

    /// A vault whose `save` waits for a `load`, to put one in the middle of it.
    struct SlowVault {
        saved: Mutex<Option<Secret>>,
        saving: mpsc::Sender<()>,
        loaded: (Mutex<mpsc::Receiver<()>>, mpsc::Sender<()>),
    }

    impl Vault for SlowVault {
        fn load(&self, _: &str) -> Result<Option<Secret>, VaultError> {
            let saved = lock(&self.saved).clone();
            self.loaded.1.send(()).unwrap();
            Ok(saved)
        }

        fn save(&self, _: &str, secret: &Secret) -> Result<(), VaultError> {
            self.saving.send(()).unwrap();
            let _ = lock(&self.loaded.0).recv_timeout(Duration::from_millis(200));
            *lock(&self.saved) = Some(secret.clone());
            Ok(())
        }

        fn delete(&self, _: &str) -> Result<(), VaultError> {
            Ok(())
        }
    }

    #[test]
    fn a_token_rejected_during_a_new_sign_in_does_not_expire_it() {
        let (saving, started) = mpsc::channel();
        let (loaded, loads) = mpsc::channel();
        let accounts = SignedInAccounts {
            list: List::Memory(Mutex::new(vec![SignedInAccount {
                login: "octo-dev".into(),
                expired: false,
            }])),
            vault: Box::new(SlowVault {
                saved: Mutex::new(Some(token("old"))),
                saving,
                loaded: (Mutex::new(loads), loaded),
            }),
        };
        std::thread::scope(|scope| {
            scope.spawn(|| accounts.save("octo-dev", &token("new")).unwrap());
            started.recv().unwrap();
            accounts.reject("octo-dev", &token("old")).unwrap();
        });
        assert!(!accounts.find("octo-dev").unwrap().expired);
    }

    #[test]
    fn removing_an_account_gives_back_its_token_for_revocation() {
        let accounts = SignedInAccounts::memory();
        accounts.save("octo-dev", &token("value")).unwrap();
        accounts.save("mona", &token("other")).unwrap();
        assert_eq!(accounts.remove("OCTO-dev").unwrap(), Some(token("value")));
        assert_eq!(accounts.find("octo-dev"), None);
        assert_eq!(accounts.remove("octo-dev").unwrap(), None);
        assert_eq!(accounts.token("mona").unwrap(), Some(token("other")));
    }

    #[test]
    fn the_preferred_account_is_the_saved_one_while_it_still_works() {
        let accounts = SignedInAccounts::memory();
        assert_eq!(accounts.preferred(Some("mona")), None);
        accounts.save("octo-dev", &token("one")).unwrap();
        accounts.save("mona", &token("two")).unwrap();
        assert_eq!(accounts.preferred(Some("MONA")).as_deref(), Some("mona"));
        assert_eq!(accounts.preferred(None).as_deref(), Some("octo-dev"));
        accounts.reject("mona", &token("two")).unwrap();
        assert_eq!(
            accounts.preferred(Some("mona")).as_deref(),
            Some("octo-dev")
        );
    }

    #[test]
    fn the_file_store_is_owner_only_and_keeps_tokens_out_of_the_list() {
        let directory = tempfile::tempdir().unwrap();
        let accounts = SignedInAccounts::in_directory(directory.path());
        accounts.save("octo-dev", &token("fixture-value")).unwrap();
        let reopened = SignedInAccounts::in_directory(directory.path());
        assert_eq!(
            reopened.token("octo-dev").unwrap(),
            Some(token("fixture-value"))
        );
        for name in [LIST_FILE, TOKEN_FILE] {
            let file = directory.path().join(name);
            assert!(crate::private_file::is_owner_only(&file).unwrap(), "{name}");
        }
        let list = std::fs::read_to_string(directory.path().join(LIST_FILE)).unwrap();
        assert!(list.contains("octo-dev") && !list.contains("fixture-value"));
        reopened.remove("octo-dev").unwrap();
        let tokens = std::fs::read_to_string(directory.path().join(TOKEN_FILE)).unwrap();
        assert!(!tokens.contains("fixture-value"));
    }

    #[test]
    fn a_damaged_list_is_kept_aside_and_does_not_stop_a_sign_in() {
        let damaged: [&[u8]; 3] = [b"[{\"login\": \"octo-dev\"", b"{}", b"[\xff]"];
        for bytes in damaged {
            let directory = tempfile::tempdir().unwrap();
            let accounts = SignedInAccounts::in_directory(directory.path());
            accounts.save("octo-dev", &token("fixture-value")).unwrap();
            std::fs::write(directory.path().join(LIST_FILE), bytes).unwrap();

            accounts.save("mona", &token("other")).unwrap();

            assert_eq!(accounts.token("mona").unwrap(), Some(token("other")));
            assert_eq!(accounts.find("octo-dev"), None);
            assert_eq!(
                accounts.vault.load("octo-dev").unwrap(),
                Some(token("fixture-value"))
            );
            let copies: Vec<_> = std::fs::read_dir(directory.path())
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .filter(|path| path.to_string_lossy().contains(".json.invalid-"))
                .collect();
            assert_eq!(copies.len(), 1);
            assert_eq!(std::fs::read(&copies[0]).unwrap(), bytes);
        }
    }

    #[test]
    fn a_list_that_cannot_be_read_stops_a_sign_in_before_the_vault_changes() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::create_dir(directory.path().join(LIST_FILE)).unwrap();
        let accounts = SignedInAccounts::in_directory(directory.path());
        assert_eq!(accounts.save("mona", &token("value")), Err(StoreError));
        assert_eq!(accounts.vault.load("mona").unwrap(), None);
    }
}
