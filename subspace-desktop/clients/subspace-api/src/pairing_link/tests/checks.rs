use super::*;

#[test]
fn accepts_canonical_api_origins() {
    for api in [
        "https://example.com",
        "https://example.com/",
        "https://example.com:8443",
        "https://[::1]:8443",
        "https://xn--bcher-kva.example",
    ] {
        assert!(
            PairingLink::new(LinkParts {
                api,
                ..valid_parts()
            })
            .is_ok(),
            "{api}"
        );
    }
}

#[test]
fn rejects_api_values_that_are_not_canonical_origins() {
    for api in [
        "https://user:pass@example.com",
        "https://@example.com",
        "https://example.com?a=b",
        "https://example.com#x",
        "https://example.com/api",
        "https://example.com//",
        "https://example.com/.",
        "https://example.com ",
        " https://example.com",
        "https:\\\\example.com",
        "https://127.1",
        "https://example.com:0",
        "https://bücher.example",
        "https://EXAMPLE.com",
        "https://example.com:443",
    ] {
        assert_eq!(
            PairingLink::new(LinkParts {
                api,
                ..valid_parts()
            }),
            Err(PairingLinkError::InvalidApi),
            "{api}"
        );
    }
}

#[test]
fn rejects_an_api_over_plain_http() {
    assert_eq!(
        PairingLink::new(LinkParts {
            api: "http://example.com",
            ..valid_parts()
        }),
        Err(PairingLinkError::InsecureApi)
    );
}

#[test]
fn rejects_an_invalid_invite() {
    let prefixed = INVITE.replace("spair1.", "spair2.");
    let short = "spair1.abc";
    let outside_alphabet = format!("{}.", &INVITE[..INVITE.len() - 1]);

    for invite in [prefixed.as_str(), short, outside_alphabet.as_str()] {
        assert_eq!(
            PairingLink::new(LinkParts {
                invite,
                ..valid_parts()
            }),
            Err(PairingLinkError::InvalidInvite),
            "{invite}"
        );
    }
}

#[test]
fn rejects_an_expiry_that_is_not_a_number() {
    assert_eq!(
        parse_fields(&with(&[("exp", "soon")])),
        Err(PairingLinkError::InvalidExpiry)
    );
    assert_eq!(
        parse_fields(&with(&[("exp", "+5")])),
        Err(PairingLinkError::InvalidExpiry)
    );
    assert_eq!(
        parse_fields(&with(&[("exp", "18446744073709551616")])),
        Err(PairingLinkError::InvalidExpiry)
    );
}

#[test]
fn accepts_a_coordinator_origin_with_one_trailing_slash() {
    for control in [
        "https://headscale.example.com",
        "https://headscale.example.com/",
    ] {
        let link = PairingLink::new(LinkParts {
            control: Some(control),
            key: Some("hskey-example"),
            ..valid_parts()
        })
        .unwrap();

        assert_eq!(
            link.control().unwrap().origin().ascii_serialization(),
            "https://headscale.example.com"
        );
    }
}

#[test]
fn rejects_coordinators_with_userinfo_query_fragment_or_path() {
    for control in [
        "https://u@headscale.example.com",
        "https://headscale.example.com?q=1",
        "https://headscale.example.com#f",
        "https://headscale.example.com/a",
        "https://headscale.example.com//",
    ] {
        assert_eq!(
            PairingLink::new(LinkParts {
                control: Some(control),
                ..valid_parts()
            }),
            Err(PairingLinkError::InvalidControl),
            "{control}"
        );
    }
}

#[test]
fn rejects_a_coordinator_over_plain_http() {
    assert_eq!(
        PairingLink::new(LinkParts {
            control: Some("http://headscale.example.com"),
            ..valid_parts()
        }),
        Err(PairingLinkError::InsecureControl)
    );
}

#[test]
fn rejects_key_problems() {
    assert_eq!(
        PairingLink::new(LinkParts {
            key: Some("hskey-example"),
            ..valid_parts()
        }),
        Err(PairingLinkError::KeyWithoutControl)
    );
    for key in ["", "a b", "a\tb", "é"] {
        assert_eq!(
            PairingLink::new(LinkParts {
                control: Some("https://headscale.example.com"),
                key: Some(key),
                ..valid_parts()
            }),
            Err(PairingLinkError::InvalidKey),
            "{key:?}"
        );
    }
}

#[test]
fn rejects_fingerprints_of_the_wrong_length_or_alphabet() {
    let digits = "0123456789abcdef".repeat(4);
    let cases = [
        digits[..63].to_string(),
        format!("{digits}0"),
        "g".repeat(64),
        String::new(),
    ];

    for ca in &cases {
        assert_eq!(
            PairingLink::new(LinkParts {
                ca_fingerprint: Some(ca.as_str()),
                ..valid_parts()
            }),
            Err(PairingLinkError::InvalidFingerprint),
            "{ca}"
        );
    }
}

#[test]
fn new_checks_the_encoded_size() {
    let key = "k".repeat(MAX_LINK_BYTES);

    assert_eq!(
        PairingLink::new(LinkParts {
            control: Some("https://headscale.example.com"),
            key: Some(&key),
            ..valid_parts()
        }),
        Err(PairingLinkError::TooLarge)
    );
}
