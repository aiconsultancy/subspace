use subspace_client_irc::LineKind;
use subspace_framework::dashboard::Tone;
use subspace_irc_core::styled::{RunStyle, mirc_colour};

use super::{NICK_TONES, line_view, nick_tone, tone};
use crate::fixtures::{channel, line, message};
use crate::state::Entry;

fn entry(line: subspace_client_irc::Line) -> Entry {
    Entry {
        seq: 0,
        line,
        highlight: false,
    }
}

#[test]
fn nick_tones_are_stable_case_insensitive_and_varied() {
    assert_eq!(nick_tone("alice"), nick_tone("alice"));
    assert_eq!(nick_tone("Alice"), nick_tone("ALICE"));
    let nicks = [
        "alice", "bob", "carol", "dave", "erin", "frank", "grace", "heidi",
    ];
    let mut tones: Vec<Tone> = nicks.iter().map(|nick| nick_tone(nick)).collect();
    tones.dedup();
    assert!(tones.len() > 2, "{tones:?}");
    assert!(tones.iter().all(|tone| NICK_TONES.contains(tone)));
}

#[test]
fn mirc_colours_map_to_theme_tones_only() {
    // The mapping from before the core gave colours, code by code.
    let before = |code: u8| match code {
        0 => Some(Tone::Strong),
        2 | 12 => Some(Tone::Blue),
        3 | 9 => Some(Tone::Green),
        4 => Some(Tone::Red),
        5 | 7 => Some(Tone::Orange),
        6 | 13 => Some(Tone::Magenta),
        8 => Some(Tone::Yellow),
        10 | 11 => Some(Tone::Cyan),
        14 | 15 => Some(Tone::Muted),
        _ => None,
    };
    for code in 0..=99 {
        assert_eq!(mirc_colour(code).map(tone), before(code), "mIRC {code}");
    }
    assert_eq!(mirc_colour(1), None, "black follows the text colour");
    assert!((16..=99).all(|code| mirc_colour(code).is_none()));
}

#[test]
fn messages_lead_with_a_bold_nick_and_actions_are_italic() {
    let room = channel("#subspace");
    let said = line_view(&entry(message(&room, "alice", "hello", 0)));
    assert_eq!(said.styled.text, "alice hello");
    assert_eq!(
        said.styled.runs[0],
        (
            0..5,
            RunStyle {
                bold: true,
                ..RunStyle::default()
            }
        ),
        "a bold name without a tone, which a tint would mistake for mIRC colour"
    );
    assert!(!said.italic);
    let action = line_view(&entry(line(&room, LineKind::Action, "bob", "waves", 0)));
    assert_eq!(action.styled.text, "* bob waves");
    assert!(action.italic);
    let notice = line_view(&entry(line(&room, LineKind::Notice, "srv", "note", 0)));
    assert_eq!(
        (notice.styled.text.as_str(), notice.base),
        ("-srv- note", Tone::Muted)
    );
    let error = line_view(&entry(line(&room, LineKind::Error, "", "refused", 0)));
    assert_eq!(
        (error.styled.text.as_str(), error.base),
        ("refused", Tone::Red)
    );
}

#[test]
fn links_shift_with_the_nick_prefix() {
    let room = channel("#subspace");
    let view = line_view(&entry(message(&room, "alice", "https://example.org", 0)));
    let (range, url) = &view.styled.links[0];
    assert_eq!(&view.styled.text[range.clone()], url.as_str());
}
