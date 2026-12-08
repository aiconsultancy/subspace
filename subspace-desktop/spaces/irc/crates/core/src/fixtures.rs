//! Synthetic networks, buffers and lines for tests. No real hosts or people.

use chrono::{DateTime, TimeZone as _, Utc};
use subspace_client_irc::{BufferKey, Line, LineKind, Member, NetworkConfig, NetworkId, Target};

pub const NETWORK: &str = "local";

pub fn network_id() -> NetworkId {
    NetworkId(NETWORK.into())
}

pub fn config() -> NetworkConfig {
    serde_json::from_value(serde_json::json!({
        "id": NETWORK, "name": "Acme IRC", "host": "127.0.0.1", "port": 16667,
        "tls": false, "nickname": "subspace", "channels": ["#subspace"]
    }))
    .unwrap_or_else(|error| panic!("fixture config: {error}"))
}

pub fn channel(name: &str) -> BufferKey {
    BufferKey {
        network: network_id(),
        target: Target::Channel(name.into()),
    }
}

pub fn query(nick: &str) -> BufferKey {
    BufferKey {
        network: network_id(),
        target: Target::Query(nick.into()),
    }
}

/// The fixture day, 13 November 2026, and its first hour, 09:00 UTC.
const YEAR: i32 = 2026;
const MONTH: u32 = 11;
const DAY: u32 = 13;
const HOUR: u32 = 9;

/// 13 November 2026, `minute` minutes after 09:00 UTC.
pub fn at(minute: i64) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(YEAR, MONTH, DAY, HOUR, 0, 0)
        .single()
        .unwrap_or_default()
        + chrono::Duration::minutes(minute)
}

pub fn line(buffer: &BufferKey, kind: LineKind, from: &str, text: &str, minute: i64) -> Line {
    let mut line = Line::new(buffer.clone(), at(minute), kind, text.into());
    line.from = (!from.is_empty()).then(|| from.to_owned());
    line.own = from == "subspace";
    line
}

pub fn message(buffer: &BufferKey, from: &str, text: &str, minute: i64) -> Line {
    line(buffer, LineKind::Privmsg, from, text, minute)
}

pub fn member(nick: &str, prefixes: &str) -> Member {
    Member {
        nick: nick.into(),
        prefixes: prefixes.into(),
        away: false,
        account: None,
    }
}
