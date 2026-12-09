use super::*;
use std::sync::LazyLock;

mod checks;
mod parsing;

pub(super) const NOW: u64 = 1_800_000_000;
pub(super) const EXP: u64 = NOW + 600;
pub(super) const INVITE: &str =
    "spair1.0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_";
pub(super) static API: LazyLock<Url> = LazyLock::new(|| Url::parse("https://example.com").unwrap());
pub(super) static API_PORT: LazyLock<Url> =
    LazyLock::new(|| Url::parse("https://example.com:8443").unwrap());
pub(super) static CONTROL: LazyLock<Url> =
    LazyLock::new(|| Url::parse("https://headscale.example.com").unwrap());

const ALL_ERRORS: [PairingLinkError; 18] = [
    PairingLinkError::NotPairingLink,
    PairingLinkError::TooLarge,
    PairingLinkError::MalformedField,
    PairingLinkError::EmptyField,
    PairingLinkError::InvalidEncoding,
    PairingLinkError::UnknownVersion,
    PairingLinkError::MissingField("exp"),
    PairingLinkError::DuplicateField("v"),
    PairingLinkError::UnknownField,
    PairingLinkError::InvalidApi,
    PairingLinkError::InsecureApi,
    PairingLinkError::InvalidInvite,
    PairingLinkError::InvalidExpiry,
    PairingLinkError::InvalidControl,
    PairingLinkError::InsecureControl,
    PairingLinkError::KeyWithoutControl,
    PairingLinkError::InvalidKey,
    PairingLinkError::InvalidFingerprint,
];

pub(super) fn base_fields() -> Vec<(&'static str, String)> {
    vec![
        ("v", "1".into()),
        ("api", "https://example.com".into()),
        ("invite", INVITE.into()),
        ("exp", EXP.to_string()),
    ]
}

pub(super) fn raw(fields: &[(&str, String)]) -> String {
    let mut serializer = form_urlencoded::Serializer::new(String::new());
    for (name, value) in fields {
        serializer.append_pair(name, value);
    }
    format!("{PREFIX}{}", serializer.finish())
}

/// The base fields with each given field replaced or added.
pub(super) fn with(replaced: &[(&'static str, &str)]) -> Vec<(&'static str, String)> {
    let mut fields: Vec<_> = base_fields()
        .into_iter()
        .filter(|(name, _)| !replaced.iter().any(|(other, _)| other == name))
        .collect();
    fields.extend(
        replaced
            .iter()
            .map(|(name, value)| (*name, value.to_string())),
    );
    fields
}

pub(super) fn without_field(name: &str) -> Vec<(&'static str, String)> {
    base_fields()
        .into_iter()
        .filter(|(field, _)| *field != name)
        .collect()
}

pub(super) fn parse_fields(fields: &[(&str, String)]) -> Result<PairingLink, PairingLinkError> {
    PairingLink::parse(&raw(fields))
}

pub(super) fn valid_parts() -> LinkParts<'static> {
    LinkParts {
        api: &API,
        invite: INVITE,
        expires_at: EXP,
        control: None,
        key: None,
        ca_fingerprint: None,
    }
}

pub(super) fn full_link() -> PairingLink {
    PairingLink::new(LinkParts {
        api: &API_PORT,
        control: Some(&CONTROL),
        key: Some("hskey-abc+/="),
        ca_fingerprint: Some(&"ab".repeat(32)),
        ..valid_parts()
    })
    .unwrap()
}

#[test]
fn expiry_has_a_five_minute_skew_judged_by_the_device() {
    let link = PairingLink::new(valid_parts()).unwrap();

    assert!(!link.is_expired(EXP + 300));
    assert!(link.is_expired(EXP + 301));
    assert!(!link.is_expired(EXP));
}

#[test]
fn expiry_near_u64_max_does_not_overflow() {
    let far = PairingLink::new(LinkParts {
        expires_at: u64::MAX,
        ..valid_parts()
    })
    .unwrap();
    let near = PairingLink::new(LinkParts {
        expires_at: u64::MAX - 1,
        ..valid_parts()
    })
    .unwrap();

    assert!(!far.is_expired(u64::MAX));
    assert!(!near.is_expired(u64::MAX));
    assert!(!far.is_expired(0));
    assert!(far.is_plausible(u64::MAX));
}

#[test]
fn plausibility_allows_a_day_ahead_and_no_more() {
    let link = |exp: u64| {
        PairingLink::new(LinkParts {
            expires_at: exp,
            ..valid_parts()
        })
        .unwrap()
    };

    assert!(link(NOW + MAX_EXPIRY_AHEAD_SECONDS).is_plausible(NOW));
    assert!(!link(NOW + MAX_EXPIRY_AHEAD_SECONDS + 1).is_plausible(NOW));
}

#[test]
fn link_parts_debug_redacts_invite_and_key() {
    let fingerprint = "ab".repeat(32);
    let parts = LinkParts {
        key: Some("hskey-secret"),
        control: Some(&CONTROL),
        ca_fingerprint: Some(&fingerprint),
        ..valid_parts()
    };
    let debug = format!("{parts:?}");
    let without_ca = format!("{:?}", valid_parts());

    assert!(!debug.contains(INVITE));
    assert!(!debug.contains("hskey-secret"));
    assert!(!debug.contains(&fingerprint));
    assert!(debug.contains("invite: ***"));
    assert!(debug.contains("key: Some(***)"));
    assert!(debug.contains("ca_fingerprint: true"));
    assert!(without_ca.contains("ca_fingerprint: false"));
    assert!(debug.contains("headscale.example.com"));
}

#[test]
fn debug_redacts_invite_and_key() {
    let debug = format!("{:?}", full_link());

    assert!(!debug.contains(INVITE));
    assert!(!debug.contains("hskey"));
    assert!(debug.contains("invite: ***"));
    assert!(debug.contains("key: Some(***)"));
    assert!(debug.contains("headscale.example.com"));
    assert!(debug.contains("example.com:8443"));
}

#[test]
fn errors_name_no_field_value() {
    for error in ALL_ERRORS {
        let text = error.to_string();

        assert!(!text.contains("spair1"), "{text}");
        assert!(!text.contains("example"), "{text}");
        assert!(!text.contains("hskey"), "{text}");
    }
}

#[test]
fn vectors_match_the_shared_file() {
    let vectors: serde_json::Value =
        serde_json::from_str(include_str!("../../tests/pairing_link_vectors.json")).unwrap();
    let now = vectors["now"].as_u64().unwrap();

    for case in vectors["valid"].as_array().unwrap() {
        check_valid_vector(case, now);
    }
    for case in vectors["invalid"].as_array().unwrap() {
        check_invalid_vector(case);
    }
}

fn check_valid_vector(case: &serde_json::Value, now: u64) {
    let name = case["name"].as_str().unwrap();
    let link = PairingLink::parse(case["link"].as_str().unwrap())
        .unwrap_or_else(|error| panic!("{name}: {error:?}"));

    assert_eq!(
        link.api().origin().ascii_serialization(),
        case["api"].as_str().unwrap(),
        "{name}"
    );
    assert_eq!(
        link.expires_at(),
        case["expiresAt"].as_u64().unwrap(),
        "{name}"
    );
    assert_eq!(
        link.is_expired(now),
        case["expired"].as_bool().unwrap(),
        "{name}"
    );
    assert_eq!(
        link.is_plausible(now),
        case["plausible"].as_bool().unwrap(),
        "{name}"
    );
    assert_eq!(
        link.control().map(|url| url.origin().ascii_serialization()),
        case["control"].as_str().map(str::to_owned),
        "{name}"
    );
    assert_eq!(
        link.key().map(|key| key.expose().to_owned()),
        case["key"].as_str().map(str::to_owned),
        "{name}"
    );
    assert_eq!(link.ca_fingerprint(), case["ca"].as_str(), "{name}");
    let encoded = link.encode();
    if encoded.expose().len() <= MAX_LINK_BYTES {
        assert_eq!(
            PairingLink::parse(encoded.expose()).unwrap(),
            link,
            "{name}"
        );
    } else {
        assert_eq!(
            PairingLink::parse(encoded.expose()),
            Err(PairingLinkError::TooLarge),
            "{name}"
        );
    }
}

/// The full error, as `Debug` prints it: the variant and, where it has one,
/// the field name in quotes, such as `MissingField("v")`.
fn check_invalid_vector(case: &serde_json::Value) {
    let name = case["name"].as_str().unwrap();
    let variant = case["error"].as_str().unwrap();
    let expected = match case["field"].as_str() {
        Some(field) => format!("{variant}(\"{field}\")"),
        None => variant.to_owned(),
    };
    let error = PairingLink::parse(case["link"].as_str().unwrap()).unwrap_err();

    assert_eq!(format!("{error:?}"), expected, "{name}");
}
