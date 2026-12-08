use super::*;

#[test]
fn minimal_link_parses_each_required_field() {
    let link = parse_fields(&base_fields()).unwrap();

    assert_eq!(
        link.api().origin().ascii_serialization(),
        "https://example.com"
    );
    assert_eq!(link.invite().expose(), INVITE);
    assert_eq!(link.expires_at(), EXP);
    assert_eq!(link.control(), None);
    assert_eq!(link.key(), None);
    assert_eq!(link.ca_fingerprint(), None);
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
        link.control().unwrap().origin().ascii_serialization(),
        "https://headscale.example.com"
    );
    assert_eq!(link.key().unwrap().expose(), "hskey-example");
    assert_eq!(link.ca_fingerprint(), Some("ab".repeat(32).as_str()));
}

#[test]
fn control_without_key_is_accepted() {
    let fields = with(&[("control", "https://headscale.example.com")]);

    assert!(parse_fields(&fields).is_ok());
}

#[test]
fn encode_writes_fields_in_order_in_the_fragment() {
    let link = PairingLink::new(valid_parts()).unwrap();

    assert_eq!(
        link.encode().expose(),
        format!("subspace://pair#v=1&api=https%3A%2F%2Fexample.com&invite={INVITE}&exp={EXP}")
    );
}

#[test]
fn encode_percent_encodes_reserved_characters() {
    let encoded = full_link().encode();

    assert!(
        encoded
            .expose()
            .contains("&control=https%3A%2F%2Fheadscale.example.com&")
    );
    assert!(encoded.expose().contains("&key=hskey-abc%2B%2F%3D&"));
    let question = PairingLink::new(LinkParts {
        control: Some(&CONTROL),
        key: Some("a?b"),
        ..valid_parts()
    })
    .unwrap();
    assert!(question.encode().expose().ends_with("&key=a%3Fb"));
}

#[test]
fn encode_then_parse_round_trips() {
    let link = full_link();

    assert_eq!(PairingLink::parse(link.encode().expose()).unwrap(), link);
}

#[test]
fn encoded_size_matches_the_encoder() {
    for link in [
        PairingLink::new(valid_parts()).unwrap(),
        full_link(),
        PairingLink::new(LinkParts {
            control: Some(&CONTROL),
            key: Some("a?c%d+e"),
            ca_fingerprint: Some("ab".repeat(32).as_str()),
            ..valid_parts()
        })
        .unwrap(),
    ] {
        assert_eq!(link.encoded_size(), link.encode().expose().len());
    }
}

#[test]
fn round_trip_normalises_an_uppercase_fingerprint() {
    let fields = with(&[("ca", &"0123456789ABCDEF".repeat(4))]);

    let link = parse_fields(&fields).unwrap();
    let again = PairingLink::parse(link.encode().expose()).unwrap();

    assert_eq!(
        link.ca_fingerprint(),
        Some("0123456789abcdef".repeat(4).as_str())
    );
    assert_eq!(again, link);
}

#[test]
fn percent_encoded_invite_decodes_to_the_same_invite() {
    let secret = INVITE.strip_prefix("spair1.").unwrap();
    let link =
        format!("{PREFIX}v=1&api=https%3A%2F%2Fexample.com&invite=spair1%2E{secret}&exp={EXP}");

    let parsed = PairingLink::parse(&link).unwrap();

    assert_eq!(parsed.invite().expose(), INVITE);
}

#[test]
fn percent_encoded_field_names_decode() {
    let link = format!("{PREFIX}%76=1&%61pi=https%3A%2F%2Fexample.com&invite={INVITE}&exp={EXP}");

    assert!(PairingLink::parse(&link).is_ok());
}

#[test]
fn accepts_canonical_api_text() {
    for api in [
        "https://example.com",
        "https://example.com/",
        "https://example.com:8443",
        "https://[::1]:8443",
        "https://xn--bcher-kva.example",
        "https://example.com.",
    ] {
        assert!(parse_fields(&with(&[("api", api)])).is_ok(), "{api}");
    }
}

#[test]
fn rejects_api_text_that_is_not_canonical() {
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
        "https://example.com:443",
        "https://example.com:08443",
        "https://[0:0::1]",
        "https://[::A]",
        "https://010.0.0.1",
        "https://ex%61mple.com",
        "https://bücher.example",
        "https://EXAMPLE.com",
    ] {
        assert_eq!(
            parse_fields(&with(&[("api", api)])),
            Err(PairingLinkError::InvalidApi),
            "{api}"
        );
    }
}

#[test]
fn rejects_control_text_that_is_not_canonical() {
    for control in [
        "https://u@headscale.example.com",
        "https://headscale.example.com?q=1",
        "https://headscale.example.com#f",
        "https://headscale.example.com/a",
        "https://headscale.example.com//",
        "https://headscale.example.com:443",
    ] {
        assert_eq!(
            parse_fields(&with(&[("control", control), ("key", "hskey-example")])),
            Err(PairingLinkError::InvalidControl),
            "{control}"
        );
    }
}

#[test]
fn rejects_a_field_without_a_value_separator() {
    let link = raw(&base_fields()).replacen("v=1", "v", 1);

    assert_eq!(
        PairingLink::parse(&link),
        Err(PairingLinkError::MalformedField)
    );
}

#[test]
fn rejects_a_link_that_is_not_a_pairing_link() {
    assert_eq!(
        PairingLink::parse("https://example.com/#v=1"),
        Err(PairingLinkError::NotPairingLink)
    );
    assert_eq!(
        PairingLink::parse(&format!(" {}", raw(&base_fields()))),
        Err(PairingLinkError::NotPairingLink)
    );
}

#[test]
fn rejects_empty_segments() {
    let trailing = format!("{}&", raw(&base_fields()));
    let doubled = raw(&base_fields()).replacen("&api", "&&api", 1);

    assert_eq!(
        PairingLink::parse(&trailing),
        Err(PairingLinkError::EmptyField)
    );
    assert_eq!(
        PairingLink::parse(&doubled),
        Err(PairingLinkError::EmptyField)
    );
}

#[test]
fn rejects_malformed_escapes_and_invalid_utf8() {
    let base = format!("{PREFIX}v=1&invite={INVITE}&exp={EXP}&api=");

    assert_eq!(
        PairingLink::parse(&format!("{base}https%3A%2F%2Fexample.com%zz")),
        Err(PairingLinkError::InvalidEncoding)
    );
    assert_eq!(
        PairingLink::parse(&format!("{base}https%3A%2F%2Fexample.com%2")),
        Err(PairingLinkError::InvalidEncoding)
    );
    assert_eq!(
        PairingLink::parse(&format!("{base}https%3A%2F%2Fexample.com%FF")),
        Err(PairingLinkError::InvalidEncoding)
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

    let percent_repeated =
        format!("{PREFIX}v=1&%76=1&api=https%3A%2F%2Fexample.com&invite={INVITE}&exp={EXP}");
    assert_eq!(
        PairingLink::parse(&percent_repeated),
        Err(PairingLinkError::DuplicateField("v"))
    );
}

#[test]
fn raw_plus_in_a_key_is_a_space_and_is_rejected() {
    let fields = with(&[
        ("control", "https://headscale.example.com"),
        ("key", "hskey+abc"),
    ]);
    let plus_as_space = raw(&fields).replace("hskey%2Babc", "hskey+abc");

    assert_eq!(
        PairingLink::parse(&plus_as_space),
        Err(PairingLinkError::InvalidKey)
    );
}

#[test]
fn parse_rejects_an_oversized_link_before_decoding() {
    let link = format!("{PREFIX}{}", "k".repeat(MAX_LINK_BYTES));

    assert_eq!(PairingLink::parse(&link), Err(PairingLinkError::TooLarge));
}
