//! Reading an identifier again after a write.
use std::time::Instant;

use subspace_api_client::resolution_cache::ResolutionOutcome;

use super::{cache, start};

#[test]
fn a_refresh_keeps_the_old_card_until_its_own_answer_replaces_it() {
    let now = Instant::now();
    let mut cache = cache();
    let read = start(&mut cache, "SUB-1", now);
    assert!(cache.finish(read, ResolutionOutcome::Available("before"), now));
    let stale = cache.refresh("SUB-1", now);
    let fresh = cache.refresh("SUB-1", now);
    assert_eq!(cache.peek("SUB-1", now), Some(Some(&"before")));
    assert!(
        !cache.finish(stale, ResolutionOutcome::Available("stale"), now),
        "a superseded read cannot land"
    );
    assert!(cache.finish(fresh, ResolutionOutcome::Available("after"), now));
    assert_eq!(cache.peek("SUB-1", now), Some(Some(&"after")));
    assert_eq!(cache.cards(now).count(), 1, "one entry per identifier");
    let failed = cache.refresh("SUB-1", now);
    assert!(cache.finish(failed, ResolutionOutcome::Error, now));
    assert_eq!(
        cache.peek("SUB-1", now),
        Some(Some(&"after")),
        "a failed refresh keeps what was shown"
    );
}

#[test]
fn a_refresh_refused_for_sign_in_or_permission_drops_the_card() {
    let now = Instant::now();
    let mut cache = cache();
    let read = start(&mut cache, "SUB-1", now);
    assert!(cache.finish(read, ResolutionOutcome::Available("before"), now));
    let denied = cache.refresh("SUB-1", now);
    assert!(cache.finish(denied, ResolutionOutcome::Denied, now));
    assert_eq!(cache.peek("SUB-1", now), None, "no longer shown");
}

#[test]
fn a_read_in_full_is_not_replaced_by_one_of_the_label() {
    let now = Instant::now();
    let mut cache = cache();
    let label = start(&mut cache, "SUB-1", now);
    let whole = cache.request_in_full("SUB-1", now).unwrap();
    assert!(whole.in_full() && !label.in_full());
    assert!(!cache.finish(label, ResolutionOutcome::Available("label"), now));
    assert!(cache.request_in_full("SUB-1", now).is_none(), "on its way");
    let again = cache.refresh("SUB-1", now);
    assert!(again.in_full(), "a person still looks at it");
    assert!(cache.finish(again, ResolutionOutcome::Available("whole"), now));
    assert!(!cache.refresh("SUB-1", now).in_full());
}
