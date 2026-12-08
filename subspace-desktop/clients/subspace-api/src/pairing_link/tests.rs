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

fn with_field(name: &'static str, value: &str) -> Vec<(&'static str, String)> {
    let mut fields = without_field(name);
    fields.push((name, value.into()));
    fields
}

fn without_field(name: &str) -> Vec<(&'static str, String)> {
    base_fields()
        .into_iter()
        .filter(|(field, _)| *field != name)
        .collect()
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
    let link = PairingLink::parse(&raw(&base_fields()), NOW).unwrap();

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
    let mut fields = base_fields();
    fields.push(("control", "https://headscale.example.com".into()));
    fields.push(("key", "hskey-example".into()));
    fields.push(("ca", "AB".repeat(32)));

    let link = PairingLink::parse(&raw(&fields), NOW).unwrap();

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
    let fields = with_field("ca", &"AB".repeat(32));

    let link = PairingLink::parse(&raw(&fields), NOW).unwrap();

    assert_eq!(link.ca_fingerprint, Some("ab".repeat(32)));
}

#[test]
fn control_without_key_is_accepted() {
    let fields = with_field("control", "https://headscale.example.com");

    assert!(PairingLink::parse(&raw(&fields), NOW).is_ok());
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
fn rejects_each_invalid_link() {
    let cases: Vec<(&str, String, PairingLinkError)> = vec![
        (
            "not a pairing link",
            "https://example.com/#v=1".into(),
            PairingLinkError::NotPairingLink,
        ),
        (
            "missing version",
            raw(&without_field("v")),
            PairingLinkError::MissingField("v"),
        ),
        (
            "unknown version",
            raw(&[("v", "2".into()), ("api", "https://example.com".into())]),
            PairingLinkError::UnknownVersion,
        ),
        (
            "missing api",
            raw(&without_field("api")),
            PairingLinkError::MissingField("api"),
        ),
        (
            "plain http api",
            raw(&with_field("api", "http://example.com")),
            PairingLinkError::InsecureApi,
        ),
        (
            "api with a path",
            raw(&with_field("api", "https://example.com/api")),
            PairingLinkError::InvalidApi,
        ),
        (
            "unparsable api",
            raw(&with_field("api", "not a url")),
            PairingLinkError::InvalidApi,
        ),
        (
            "missing invite",
            raw(&without_field("invite")),
            PairingLinkError::MissingField("invite"),
        ),
        (
            "invite without the prefix",
            raw(&with_field(
                "invite",
                &invite().replace("spair1.", "spair2."),
            )),
            PairingLinkError::InvalidInvite,
        ),
        (
            "short invite",
            raw(&with_field("invite", "spair1.abc")),
            PairingLinkError::InvalidInvite,
        ),
        (
            "missing expiry",
            raw(&without_field("exp")),
            PairingLinkError::MissingField("exp"),
        ),
        (
            "expiry that is not a number",
            raw(&with_field("exp", "soon")),
            PairingLinkError::InvalidExpiry,
        ),
        (
            "plain http coordinator",
            raw(&with_field("control", "http://headscale.example.com")),
            PairingLinkError::InsecureControl,
        ),
        (
            "unparsable coordinator",
            raw(&with_field("control", "not a url")),
            PairingLinkError::InvalidControl,
        ),
        (
            "key without coordinator",
            raw(&with_field("key", "hskey-example")),
            PairingLinkError::KeyWithoutControl,
        ),
        (
            "empty key",
            raw(&[
                ("control", "https://headscale.example.com".into()),
                ("key", String::new()),
            ]
            .into_iter()
            .chain(base_fields())
            .collect::<Vec<_>>()),
            PairingLinkError::InvalidKey,
        ),
        (
            "short CA fingerprint",
            raw(&with_field("ca", "abcd")),
            PairingLinkError::InvalidFingerprint,
        ),
        (
            "CA fingerprint that is not hex",
            raw(&with_field("ca", &"zz".repeat(32))),
            PairingLinkError::InvalidFingerprint,
        ),
        (
            "unknown field",
            raw(&with_field("extra", "1")),
            PairingLinkError::UnknownField,
        ),
        (
            "repeated field",
            raw(&[
                ("v", "1".into()),
                ("v", "1".into()),
                ("api", "https://example.com".into()),
            ]),
            PairingLinkError::DuplicateField("v"),
        ),
    ];

    for (case, link, expected) in cases {
        assert_eq!(
            PairingLink::parse(&link, NOW),
            Err(expected),
            "case: {case}"
        );
    }
}

#[test]
fn debug_redacts_invite_and_key() {
    let debug = format!("{:?}", full_link());

    assert!(!debug.contains(&invite()));
    assert!(!debug.contains("hskey-abc"));
    assert!(debug.contains("***"));
    assert!(debug.contains("headscale.example.com"));
}
