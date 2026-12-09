use super::*;

fn url(text: &str) -> Url {
    Url::parse(text).unwrap()
}

#[test]
fn new_accepts_api_urls_with_root_or_api_path_and_keeps_the_origin() {
    for text in [
        "https://example.com",
        "https://example.com/",
        "https://example.com/api",
    ] {
        let api = url(text);
        let link = PairingLink::new(LinkParts {
            api: &api,
            ..valid_parts()
        })
        .unwrap();

        assert_eq!(link.api().as_str(), "https://example.com/", "{text}");
        assert!(
            link.encode()
                .expose()
                .contains("&api=https%3A%2F%2Fexample.com&"),
            "{text}"
        );
    }
}

#[test]
fn new_rejects_api_urls_with_other_paths() {
    for text in [
        "https://example.com/api/v1",
        "https://example.com/api/",
        "https://example.com/other",
    ] {
        let api = url(text);
        assert_eq!(
            PairingLink::new(LinkParts {
                api: &api,
                ..valid_parts()
            })
            .map(|_| ()),
            Err(PairingLinkError::InvalidApi),
            "{text}"
        );
    }
}

#[test]
fn new_rejects_api_urls_with_credentials_query_fragment_or_port_zero() {
    for text in [
        "https://user:pass@example.com",
        "https://example.com?a=b",
        "https://example.com#x",
        "https://example.com:0",
    ] {
        let api = url(text);
        assert_eq!(
            PairingLink::new(LinkParts {
                api: &api,
                ..valid_parts()
            })
            .map(|_| ()),
            Err(PairingLinkError::InvalidApi),
            "{text}"
        );
    }
}

#[test]
fn new_rejects_an_insecure_api_url() {
    let api = url("http://example.com");

    assert_eq!(
        PairingLink::new(LinkParts {
            api: &api,
            ..valid_parts()
        })
        .map(|_| ()),
        Err(PairingLinkError::InsecureApi)
    );
}

#[test]
fn new_accepts_ipv6_with_a_port_and_punycode_from_a_unicode_host() {
    let ipv6 = url("https://[::1]:8443");
    let unicode = url("https://bücher.example");

    let ipv6_link = PairingLink::new(LinkParts {
        api: &ipv6,
        ..valid_parts()
    })
    .unwrap();
    let unicode_link = PairingLink::new(LinkParts {
        api: &unicode,
        ..valid_parts()
    })
    .unwrap();

    assert_eq!(
        ipv6_link.api().origin().ascii_serialization(),
        "https://[::1]:8443"
    );
    assert_eq!(
        unicode_link.api().origin().ascii_serialization(),
        "https://xn--bcher-kva.example"
    );
}

#[test]
fn new_rejects_control_urls_with_a_path_credentials_query_or_fragment() {
    for text in [
        "https://u@headscale.example.com",
        "https://headscale.example.com?q=1",
        "https://headscale.example.com#f",
        "https://headscale.example.com/a",
    ] {
        let control = url(text);
        assert_eq!(
            PairingLink::new(LinkParts {
                control: Some(&control),
                ..valid_parts()
            })
            .map(|_| ()),
            Err(PairingLinkError::InvalidControl),
            "{text}"
        );
    }
}

#[test]
fn new_accepts_a_control_url_with_the_root_path_and_rejects_http() {
    let root = url("https://headscale.example.com/");
    let plain = url("http://headscale.example.com");

    assert!(
        PairingLink::new(LinkParts {
            control: Some(&root),
            key: Some("k"),
            ..valid_parts()
        })
        .is_ok()
    );
    assert_eq!(
        PairingLink::new(LinkParts {
            control: Some(&plain),
            ..valid_parts()
        })
        .map(|_| ()),
        Err(PairingLinkError::InsecureControl)
    );
}

#[test]
fn new_rejects_key_problems_and_invalid_values() {
    assert_eq!(
        PairingLink::new(LinkParts {
            key: Some("hskey-example"),
            ..valid_parts()
        })
        .map(|_| ()),
        Err(PairingLinkError::KeyWithoutControl)
    );
    for key in ["", "a b", "a\tb", "é"] {
        assert_eq!(
            PairingLink::new(LinkParts {
                control: Some(&CONTROL),
                key: Some(key),
                ..valid_parts()
            })
            .map(|_| ()),
            Err(PairingLinkError::InvalidKey),
            "{key:?}"
        );
    }
    assert_eq!(
        PairingLink::new(LinkParts {
            invite: "spair1.abc",
            ..valid_parts()
        })
        .map(|_| ()),
        Err(PairingLinkError::InvalidInvite)
    );
    assert_eq!(
        PairingLink::new(LinkParts {
            ca_fingerprint: Some("abcd"),
            ..valid_parts()
        })
        .map(|_| ()),
        Err(PairingLinkError::InvalidFingerprint)
    );
}

#[test]
fn new_checks_a_bad_fingerprint_before_the_cross_field_rule() {
    assert_eq!(
        PairingLink::new(LinkParts {
            key: Some("hskey-example"),
            ca_fingerprint: Some("abcd"),
            ..valid_parts()
        })
        .map(|_| ()),
        Err(PairingLinkError::InvalidFingerprint)
    );
}

#[test]
fn fingerprints_of_the_wrong_length_or_alphabet_are_rejected() {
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
            })
            .map(|_| ()),
            Err(PairingLinkError::InvalidFingerprint),
            "{ca}"
        );
    }
}

/// A key whose encoded form is exactly `target` bytes long: `?` encodes to
/// three bytes and each `x` to one.
fn key_of_encoded_length(target: usize) -> String {
    format!("?{}", "x".repeat(target - 3))
}

#[test]
fn new_checks_the_encoded_size_at_the_boundary() {
    let probe = PairingLink::new(LinkParts {
        control: Some(&CONTROL),
        key: Some("x"),
        ..valid_parts()
    })
    .unwrap()
    .encode()
    .expose()
    .len();
    let room = MAX_LINK_BYTES - (probe - 1);
    let fits = key_of_encoded_length(room);
    let too_long = key_of_encoded_length(room + 1);

    let link = PairingLink::new(LinkParts {
        control: Some(&CONTROL),
        key: Some(&fits),
        ..valid_parts()
    })
    .unwrap();
    assert_eq!(link.encode().expose().len(), MAX_LINK_BYTES);
    assert_eq!(
        PairingLink::new(LinkParts {
            control: Some(&CONTROL),
            key: Some(&too_long),
            ..valid_parts()
        })
        .map(|_| ()),
        Err(PairingLinkError::TooLarge)
    );
}

#[test]
fn new_rejects_an_oversized_key_before_scanning_or_copying() {
    let oversized_spaces = " ".repeat(MAX_LINK_BYTES + 1);

    assert_eq!(
        PairingLink::new(LinkParts {
            control: Some(&CONTROL),
            key: Some(&oversized_spaces),
            ..valid_parts()
        })
        .map(|_| ()),
        Err(PairingLinkError::TooLarge)
    );
}

#[test]
fn new_rejects_hosts_outside_the_domain_grammar() {
    let label_64 = format!("https://{}.example", "a".repeat(64));
    let host_254 = format!(
        "https://{}.{}.{}.{}.example",
        "a".repeat(60),
        "a".repeat(60),
        "a".repeat(60),
        "a".repeat(63)
    );
    assert_eq!(url(&host_254).host_str().unwrap().len(), 254);

    for text in [
        "https://-a.example",
        "https://a-.example",
        "https://a_b.example",
        &label_64,
        &host_254,
    ] {
        let bad = url(text);
        assert_eq!(
            PairingLink::new(LinkParts {
                api: &bad,
                ..valid_parts()
            })
            .map(|_| ()),
            Err(PairingLinkError::InvalidApi),
            "api: {text}"
        );
        assert_eq!(
            PairingLink::new(LinkParts {
                control: Some(&bad),
                ..valid_parts()
            })
            .map(|_| ()),
            Err(PairingLinkError::InvalidControl),
            "control: {text}"
        );
    }
}
