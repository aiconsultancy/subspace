//! A local echo may also be delivered by the server as an ordinary line.

use super::*;

#[test]
fn an_idless_echo_confirms_the_held_row_once() {
    let room = channel("#subspace");
    let mut state = IrcState::default();
    let mut delivery = message(&room, "subspace", "to myself", 1);
    delivery.own = true;
    assert!(delivery.id.is_none());
    state.apply(Event::Line(delivery.clone()), at(1));
    let entry = state.buffer(&room).unwrap().entries[0].seq;
    assert_eq!(state.buffer(&room).unwrap().sent_echoes.latest, None);

    delivery.sent_here = true;
    state.apply(Event::Line(delivery.clone()), at(1));
    let held = state.buffer(&room).unwrap();
    assert_eq!(held.entries.len(), 1);
    assert!(held.sent_echoes.after(entry, None));
    let watermark = held.sent_echoes.latest;
    assert!(watermark.is_some_and(|receipt| receipt > entry));
    state.apply(Event::Line(delivery), at(1));
    assert_eq!(state.buffer(&room).unwrap().sent_echoes.latest, watermark);
}
