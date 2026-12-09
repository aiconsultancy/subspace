//! Account network ids: `@account.<person>.<server>`, 16 lower-case
//! hexadecimal digits each of SHA-256 of the API's user ID and of the
//! canonical endpoint. Only this exact form is an account network's; a saved
//! network may have any other id, including others that start with `@`, and
//! one that starts with `@account.` is refused when the settings load.

use sha2::{Digest as _, Sha256};
use subspace_client_irc::NetworkId;

use crate::endpoint::Endpoint;

/// Why a saved network with an id in the account networks' namespace is
/// not used.
pub const RESERVED: &str = "this id starts with @account., which is kept for networks from your account, so this network is not used until it has another id";
/// The start of every account network's id, kept from saved networks.
const ACCOUNT_PREFIX: &str = "@account.";
/// Hexadecimal digits kept of each digest in an id.
const DIGEST_DIGITS: usize = 16;

/// The account network's id for the person with the API's user ID
/// `person` on the server at `endpoint`: the same on every run, different
/// for every other person and server.
pub fn network_id(person: &str, endpoint: &Endpoint) -> NetworkId {
    let server = format!("{}|{}|{}", endpoint.host, endpoint.port, endpoint.tls);
    NetworkId(format!(
        "{ACCOUNT_PREFIX}{}.{}",
        digest(person),
        digest(&server)
    ))
}

/// The person part of account network ids, from the API's user ID.
pub fn digest(text: &str) -> String {
    let mut digest = hex::encode(Sha256::digest(text.as_bytes()));
    digest.truncate(DIGEST_DIGITS);
    digest
}

/// Whether a saved network's `id` would be taken for an account network's.
pub fn reserved(id: &str) -> bool {
    id.starts_with(ACCOUNT_PREFIX)
}

/// The person part of `id` when it is exactly an account network id:
/// `@account.`, then 16 lower-case hexadecimal digits, a dot and 16 more.
pub fn owner(id: &str) -> Option<&str> {
    let (person, server) = id.strip_prefix(ACCOUNT_PREFIX)?.split_once('.')?;
    (is_digest(person) && is_digest(server)).then_some(person)
}

fn is_digest(part: &str) -> bool {
    part.len() == DIGEST_DIGITS
        && part
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::{network_id, reserved};
    use crate::endpoint::Endpoint;

    fn endpoint(host: &str, tls: bool) -> Endpoint {
        Endpoint {
            host: host.into(),
            port: 6697,
            tls,
        }
    }

    #[test]
    fn an_account_network_s_id_is_its_person_s_and_server_s_alone() {
        let ada = network_id("user-ada", &endpoint("irc.example.com", true));
        assert_eq!(
            ada,
            network_id("user-ada", &endpoint("irc.example.com", true))
        );
        assert_ne!(
            ada,
            network_id("user-bob", &endpoint("irc.example.com", true))
        );
        assert_ne!(
            ada,
            network_id("user-ada", &endpoint("irc.example.org", true))
        );
        assert_ne!(
            ada,
            network_id("user-ada", &endpoint("irc.example.com", false))
        );
        assert!(reserved(&ada.0));
    }

    #[test]
    fn only_the_account_prefix_is_kept_from_saved_networks() {
        for saved in [
            "@work",
            "@acc",
            "@accounts",
            "local",
            "ada-irc-example-com-6697",
        ] {
            assert!(!reserved(saved), "{saved}");
        }
        assert!(reserved("@account.x.y"));
    }
}
