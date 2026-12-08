use super::server_name;
use rustls::pki_types::ServerName;

#[test]
fn one_name_for_the_proxy_request_and_the_certificate_check() {
    let ip = |text: &str| ServerName::from(text.parse::<std::net::IpAddr>().unwrap());
    assert_eq!(server_name("[::1]"), Some(ip("::1")));
    assert_eq!(server_name("::1"), Some(ip("::1")));
    assert_eq!(server_name("192.0.2.7"), Some(ip("192.0.2.7")));
    assert_eq!(
        server_name("irc.example.invalid"),
        Some(ServerName::try_from("irc.example.invalid").unwrap())
    );
    assert_eq!(server_name("[irc.example.invalid]"), None);
    assert_eq!(server_name(""), None);
}
