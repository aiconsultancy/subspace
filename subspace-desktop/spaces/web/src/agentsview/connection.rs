//! The address and its credential are saved and replaced together.

use serde_json::{Map, Value};
use subspace_framework::core::{Secret, config::web_boards::web_board_url_allowed};
use url::Url;

pub(super) const ADDRESS: &str = "address";
pub(super) const KEY: &str = "apiKey";
pub(super) const FLEET_KEYS: &str = "fleetKeys";
const MAX_KEY_BYTES: usize = 4096;

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Connection {
    pub(crate) address: Url,
    pub(crate) key: Option<Secret>,
}

impl Connection {
    pub(super) fn from_saved(saved: &Map<String, Value>) -> Result<Option<Self>, &'static str> {
        Self::parse(
            saved.get(ADDRESS).and_then(Value::as_str).unwrap_or(""),
            saved.get(KEY).and_then(Value::as_str).unwrap_or(""),
        )
    }

    pub(super) fn for_selection(
        address: Option<&str>,
        saved: &Map<String, Value>,
    ) -> Result<Option<Self>, &'static str> {
        match address {
            Some(address) => Self::from_fleet(address, saved),
            None => Self::from_saved(saved),
        }
    }

    pub(super) fn from_fleet(
        address: &str,
        saved: &Map<String, Value>,
    ) -> Result<Option<Self>, &'static str> {
        let origin = parse_address(address.trim())?;
        let key = fleet_key(&origin, address, saved)?;
        Ok(Some(Self {
            address: origin,
            key,
        }))
    }

    pub(super) fn parse(address: &str, key: &str) -> Result<Option<Self>, &'static str> {
        let address = address.trim();
        let key = key.trim();
        if address.is_empty() {
            return if key.is_empty() {
                Ok(None)
            } else {
                Err("Enter the fleet’s AgentsView address.")
            };
        }
        let address = parse_address(address)?;
        let key = parse_key(key)?;
        let managed = subspace_client_fleet::uses_headscale_service_auth(&address);
        Ok(Some(Self {
            address,
            key: key.filter(|_| !managed),
        }))
    }

    pub(crate) fn admits(home: &Url, target: &str) -> bool {
        Url::parse(target).is_ok_and(|url| {
            web_board_url_allowed(&url)
                && url.origin() == home.origin()
                && url.path().starts_with(home.path())
        })
    }
}

fn parse_address(address: &str) -> Result<Url, &'static str> {
    let mut address = Url::parse(address)
        .ok()
        .filter(|url| {
            web_board_url_allowed(url) && url.query().is_none() && url.fragment().is_none()
        })
        .ok_or("Enter an HTTPS address or a local HTTP address without a query or fragment.")?;
    if !address.path().bytes().all(|byte| {
        byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'~' | b'/' | b'-')
    }) {
        return Err(
            "Use a simple AgentsView URL path with letters, numbers, dots, underscores, tildes or hyphens.",
        );
    }
    if subspace_client_fleet::configured_operator_proxy().is_some()
        && subspace_client_fleet::operator_proxy(&address).is_none()
    {
        return Err("Add a private Headscale route for this AgentsView address.");
    }
    if !address.path().ends_with('/') {
        let path = format!("{}/", address.path());
        address.set_path(&path);
    }
    Ok(address)
}

fn parse_key(key: &str) -> Result<Option<Secret>, &'static str> {
    if key.len() > MAX_KEY_BYTES || !key.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err("Enter a single AgentsView API key without spaces.");
    }
    Ok((!key.is_empty()).then(|| Secret::new(key)))
}

fn fleet_key(
    origin: &Url,
    address: &str,
    saved: &Map<String, Value>,
) -> Result<Option<Secret>, &'static str> {
    if subspace_client_fleet::uses_headscale_service_auth(origin) {
        return Ok(None);
    }
    if let Some(key) = saved.get(FLEET_KEYS).and_then(|keys| keys.get(address)) {
        return parse_key(key.as_str().unwrap_or("").trim());
    }
    Ok(Connection::from_saved(saved)
        .ok()
        .flatten()
        .filter(|legacy| &legacy.address == origin)
        .and_then(|legacy| legacy.key))
}

#[cfg(test)]
mod tests {
    use super::Connection;

    #[test]
    fn fleet_switching_uses_only_the_key_for_the_current_address() {
        let settings = serde_json::json!({
            "address": "https://legacy.example.com/",
            "apiKey": "example-legacy",
            "fleetKeys": {
                "https://a.example.com/": "example-a",
                "https://b.example.com/": ""
            }
        });
        let settings = settings.as_object().unwrap();
        for (address, key) in [
            ("https://a.example.com/", Some("example-a")),
            ("https://b.example.com/", None),
            ("https://legacy.example.com/", Some("example-legacy")),
            ("https://other.example.com/", None),
        ] {
            let current = Connection::from_fleet(address, settings).unwrap().unwrap();
            assert_eq!(current.key.as_ref().map(|key| key.expose()), key);
        }
    }

    #[test]
    fn validates_the_address_and_keeps_a_proxy_prefix() {
        let connection =
            Connection::parse(" https://fleet.example.com:8443/view ", " example-key ")
                .unwrap()
                .unwrap();
        assert_eq!(
            connection.address.as_str(),
            "https://fleet.example.com:8443/view/"
        );
        assert_eq!(connection.key.unwrap().expose(), "example-key");
        for address in [
            "http://fleet.example.com/",
            "https://user@fleet.example.com/",
            "https://fleet.example.com/?key=example",
            "https://fleet.example.com/#sessions",
            "https://fleet.example.com/view{team}/",
        ] {
            assert!(Connection::parse(address, "").is_err());
        }
        assert!(
            Connection::parse("http://127.0.0.1:8080", "")
                .unwrap()
                .is_some()
        );
        assert!(Connection::parse("", "").unwrap().is_none());
    }

    #[test]
    fn navigation_stays_at_the_configured_service() {
        let home = url::Url::parse("https://fleet.example.com:8443/view/").unwrap();
        assert!(Connection::admits(
            &home,
            "https://fleet.example.com:8443/view/sessions/1"
        ));
        for outside in [
            "https://fleet.example.com:8443/views/",
            "https://fleet.example.com:8443/view/../elsewhere",
            "https://fleet.example.com/view/",
            "https://other.example.com:8443/view/",
        ] {
            assert!(!Connection::admits(&home, outside));
        }
    }
}
