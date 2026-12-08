use super::*;

const NOW: u64 = 1_800_000_000;
const EXP: u64 = NOW + 600;

fn invite() -> String {
    format!("spair1.{}-_{}", "A".repeat(31), "b".repeat(31))
}

fn base_fields() -> Vec<(&'static str, String)> {
    vec![
        ("v", "1".into()),
        ("api", "https://example.com".into()),
        ("invite", invite()),
        ("exp", EXP.to_string()),
    ]
}

fn raw(fields: &[(&str, String)]) -> String {
    let mut serializer = form_urlencoded::Serializer::new(String::new());
    for (name, value) in fields {
        serializer.append_pair(name, value);
    }
    format!("{PREFIX}{}", serializer.finish())
}

/// The base fields with each given field replaced or added.
fn with(replaced: &[(&'static str, &str)]) -> Vec<(&'static str, String)> {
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

fn without_field(name: &str) -> Vec<(&'static str, String)> {
    base_fields()
        .into_iter()
        .filter(|(field, _)| *field != name)
        .collect()
}

fn parse_fields(fields: &[(&str, String)]) -> Result<PairingLink, PairingLinkError> {
    PairingLink::parse(&raw(fields), NOW)
}

fn full_link() -> PairingLink {
    PairingLink {
        api: Url::parse("https://example.com:8443").unwrap(),
        invite: Secret::new(invite()),
        expires_at: EXP,
        control: Some(Url::parse("https://headscale.example.com/a?b=c").unwrap()),
        key: Some(Secret::new("hskey-abc+/=")),
        ca_fingerprint: Some("ab".repeat(32)),
    }
}

#[test]
fn minimal_link_parses_each_required_field() {
    let link = parse_fields(&base_fields()).unwrap();

    assert_eq!(
        link.api.origin().ascii_serialization(),
        "https://example.com"
    );
    assert_eq!(link.invite.expose(), invite());
    assert_eq!(link.expires_at, EXP);
    assert_eq!(link.control, None);
    assert_eq!(link.key, None);
    assert_eq!(link.ca_fingerprint, None);
}

#[test]
fn optional_fields_parse() {
    let fields = with(&[
        ("control", "https://headscale.example.com"),
        ("key", "hskey-example"),
        ("ca", &"AB".repeat(32)),
    ]);

    let link = parse_fields(&fields).unwrap();

    assert_eq!(
        link.control.unwrap().as_str(),
        "https://headscale.example.com/"
    );
    assert_eq!(link.key.unwrap().expose(), "hskey-example");
    assert_eq!(link.ca_fingerprint, Some("ab".repeat(32)));
}

#[test]
fn encode_writes_fields_in_order_in_the_fragment() {
    let link = PairingLink {
        api: Url::parse("https://example.com").unwrap(),
        invite: Secret::new(invite()),
        expires_at: EXP,
        control: None,
        key: None,
        ca_fingerprint: None,
    };

    assert_eq!(
        link.encode(),
        format!(
            "subspace://pair#v=1&api=https%3A%2F%2Fexample.com&invite={}&exp={EXP}",
            invite()
        )
    );
}

#[test]
fn encode_percent_encodes_coordinator_and_key() {
    let encoded = full_link().encode();

    assert!(encoded.contains("&control=https%3A%2F%2Fheadscale.example.com%2Fa%3Fb%3Dc&"));
    assert!(encoded.contains("&key=hskey-abc%2B%2F%3D&"));
}

#[test]
fn encode_then_parse_round_trips() {
    let link = full_link();

    assert_eq!(PairingLink::parse(&link.encode(), NOW).unwrap(), link);
}

#[test]
fn percent_encoded_invite_decodes_to_the_same_invite() {
    let body = invite();
    let secret = body.strip_prefix("spair1.").unwrap();
    let link =
        format!("{PREFIX}v=1&api=https%3A%2F%2Fexample.com&invite=spair1%2E{secret}&exp={EXP}");

    let parsed = PairingLink::parse(&link, NOW).unwrap();

    assert_eq!(parsed.invite.expose(), body);
}

#[test]
fn ca_fingerprint_is_stored_in_lowercase() {
    let fields = with(&[("ca", &"AB".repeat(32))]);

    let link = parse_fields(&fields).unwrap();

    assert_eq!(link.ca_fingerprint, Some("ab".repeat(32)));
}

#[test]
fn control_without_key_is_accepted() {
    let fields = with(&[("control", "https://headscale.example.com")]);

    assert!(parse_fields(&fields).is_ok());
}

#[test]
fn expiry_at_or_before_now_is_rejected() {
    let link = raw(&base_fields());

    assert_eq!(
        PairingLink::parse(&link, EXP),
        Err(PairingLinkError::Expired)
    );
    assert_eq!(
        PairingLink::parse(&link, EXP + 1),
        Err(PairingLinkError::Expired)
    );
    assert!(PairingLink::parse(&link, EXP - 1).is_ok());
}

#[test]
fn rejects_a_link_that_is_not_a_pairing_link() {
    assert_eq!(
        PairingLink::parse("https://example.com/#v=1", NOW),
        Err(PairingLinkError::NotPairingLink)
    );
}

#[test]
fn rejects_each_missing_required_field() {
    for field in ["v", "api", "invite", "exp"] {
        assert_eq!(
            parse_fields(&without_field(field)),
            Err(PairingLinkError::MissingField(field)),
        );
    }
}

#[test]
fn rejects_an_unknown_version() {
    assert_eq!(
        parse_fields(&with(&[("v", "2")])),
        Err(PairingLinkError::UnknownVersion)
    );
}

#[test]
fn rejects_an_api_that_is_not_an_https_origin() {
    assert_eq!(
        parse_fields(&with(&[("api", "http://example.com")])),
        Err(PairingLinkError::InsecureApi)
    );
    assert_eq!(
        parse_fields(&with(&[("api", "https://example.com/api")])),
        Err(PairingLinkError::InvalidApi)
    );
    assert_eq!(
        parse_fields(&with(&[("api", "not a url")])),
        Err(PairingLinkError::InvalidApi)
    );
}

#[test]
fn rejects_an_invalid_invite() {
    let prefixed = invite().replace("spair1.", "spair2.");
    let short = "spair1.abc";

    assert_eq!(
        parse_fields(&with(&[("invite", &prefixed)])),
        Err(PairingLinkError::InvalidInvite)
    );
    assert_eq!(
        parse_fields(&with(&[("invite", short)])),
        Err(PairingLinkError::InvalidInvite)
    );
}

#[test]
fn rejects_an_expiry_that_is_not_a_number() {
    assert_eq!(
        parse_fields(&with(&[("exp", "soon")])),
        Err(PairingLinkError::InvalidExpiry)
    );
}

#[test]
fn rejects_a_coordinator_that_is_not_a_valid_https_url() {
    assert_eq!(
        parse_fields(&with(&[("control", "http://headscale.example.com")])),
        Err(PairingLinkError::InsecureControl)
    );
    assert_eq!(
        parse_fields(&with(&[("control", "not a url")])),
        Err(PairingLinkError::InvalidControl)
    );
}

#[test]
fn rejects_a_key_without_a_coordinator_and_an_empty_key() {
    assert_eq!(
        parse_fields(&with(&[("key", "hskey-example")])),
        Err(PairingLinkError::KeyWithoutControl)
    );
    assert_eq!(
        parse_fields(&with(&[
            ("control", "https://headscale.example.com"),
            ("key", ""),
        ])),
        Err(PairingLinkError::InvalidKey)
    );
}

#[test]
fn rejects_a_ca_fingerprint_that_is_not_64_hex_digits() {
    assert_eq!(
        parse_fields(&with(&[("ca", "abcd")])),
        Err(PairingLinkError::InvalidFingerprint)
    );
    assert_eq!(
        parse_fields(&with(&[("ca", &"zz".repeat(32))])),
        Err(PairingLinkError::InvalidFingerprint)
    );
}

#[test]
fn rejects_unknown_and_repeated_fields() {
    assert_eq!(
        parse_fields(&with(&[("extra", "1")])),
        Err(PairingLinkError::UnknownField)
    );

    let mut repeated = base_fields();
    repeated.push(("v", "1".into()));
    assert_eq!(
        parse_fields(&repeated),
        Err(PairingLinkError::DuplicateField("v"))
    );
}

#[test]
fn debug_redacts_invite_and_key() {
    let debug = format!("{:?}", full_link());

    assert!(!debug.contains(&invite()));
    assert!(!debug.contains("hskey-abc"));
    assert!(debug.contains("***"));
    assert!(debug.contains("headscale.example.com"));
}
