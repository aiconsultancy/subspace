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
    let mirc_tone = |code| mirc_colour(code).map(tone);
    assert_eq!(mirc_tone(4), Some(Tone::Red));
    assert_eq!(mirc_tone(12), Some(Tone::Blue));
    assert_eq!(mirc_tone(1), None, "black follows the text colour");
    assert_eq!(mirc_tone(99), None);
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
