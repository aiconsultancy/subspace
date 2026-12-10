//! Search's view of account networks: the store keeps every account
//! network's lines; search shows them only while their person is signed
//! in. The ids themselves are the core's.

use subspace_client_irc::NetworkId;
use subspace_framework::dashboard::full_text::Document;
use subspace_irc_core::managed::ids::owner;

/// The network a stored record belongs to, from its structured fields: a
/// line's navigation, or an ending's buffer. Never from its ids or text.
fn network_of(document: &Document) -> Option<NetworkId> {
    crate::store::navigation(document)
        .map(|navigation| navigation.network)
        .or_else(|| crate::store::ended(document).map(|ended| ended.buffer.network))
}

/// Whether search must hide a stored `document` now: it belongs to an
/// account network of a person other than `current`, the person signed in
/// (`None` while nobody is).
pub(crate) fn hidden(document: &Document, current: Option<&str>) -> bool {
    network_of(document)
        .as_ref()
        .and_then(|network| owner(&network.0))
        .is_some_and(|owner| Some(owner) != current)
}

#[cfg(test)]
mod tests {
    use subspace_client_irc::{BufferKey, NetworkId, Target};
    use subspace_framework::dashboard::full_text::Document;

    use super::hidden;
    use subspace_irc_core::endpoint::Endpoint;
    use subspace_irc_core::managed::ids::{digest, network_id};

    fn endpoint(host: &str, tls: bool) -> Endpoint {
        Endpoint {
            host: host.into(),
            port: 6697,
            tls,
        }
    }

    /// A stored line of `network`'s `channel`, with its ids and parent as
    /// the store writes them.
    fn line(network: &str, channel: &str) -> Document {
        let navigation = serde_json::json!({
            "network": NetworkId(network.into()),
            "target": Target::Channel(channel.into()),
            "msgid": null,
            "time": chrono::Utc::now(),
            "from": "lark",
        });
        Document {
            id: format!("msgid:{network}:{channel}"),
            title: String::new(),
            body: "launch".into(),
            metadata: String::new(),
            parent_id: Some(format!("buffer:{network}:c:{channel}")),
            kind: "message".into(),
            url: None,
            navigation: navigation.to_string(),
            refreshed_at: 0,
            payload: None,
        }
    }

    #[test]
    fn search_hides_another_person_s_account_lines_only() {
        let ada = network_id("user-ada", &endpoint("irc.example.com", true));
        let mine = digest("user-ada");
        assert!(!hidden(&line(&ada.0, "#nav"), Some(&mine)));
        assert!(hidden(&line(&ada.0, "#nav"), Some(&digest("user-bob"))));
        assert!(hidden(&line(&ada.0, "#nav"), None), "nobody signed in");
        assert!(
            !hidden(&line("local", "#nav"), None),
            "a saved network's lines always show"
        );
        assert!(!hidden(&line("@work", "#nav"), Some(&mine)));
        assert!(
            !hidden(&line("@account.x.y", "#nav"), None),
            "a hand-made id is never classified as an account's"
        );
        let ended = crate::store::Ended {
            buffer: BufferKey {
                network: ada.clone(),
                target: Target::Channel("#nav".into()),
            },
            request: "request-1".into(),
            outcome: None,
            at: None,
        };
        let ending = Document {
            // The kind the store gives a request's ending.
            kind: "Channels request ending".into(),
            navigation: String::new(),
            payload: serde_json::to_string(&ended).ok(),
            ..line("local", "#nav")
        };
        assert!(hidden(&ending, None), "an ending by its buffer's network");
    }

    #[test]
    fn only_the_record_s_network_decides_never_its_names() {
        let ada = network_id("user-ada", &endpoint("irc.example.com", true));
        let named = line("local", &format!("#{}", ada.0));
        assert!(
            !hidden(&named, None),
            "a saved channel named like an account network shows"
        );
        for id in [
            "@account.0123456789abcdeé.0123456789abcdef",
            "@account.0123456789abcdef.0123456789abcdeé",
            "@account.0123456789abcdef.0123456789abcdef\u{e9}",
            "@account.é",
            "@account.0123456789abcdef.",
            "@account.0123456789ABCDEF.0123456789abcdef",
            "@account.0123456789abcdef.0123456789abcdef.0",
        ] {
            assert!(!hidden(&line(id, "#nav"), None), "{id}");
            let text = format!("#{id}é");
            assert!(!hidden(&line("local", &text), None), "{text}");
        }
    }
}
