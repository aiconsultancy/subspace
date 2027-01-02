//! What the PRs Space says it has read does not have a fleet read.
use gpui_kit::{Entity, TestAppContext};
use subspace_api_client::channel_status::ChannelUpdate;
use subspace_framework::contracts::Event;
use subspace_framework::contracts::github::{AccessChanged, Changed};
use subspace_framework::dashboard::Dashboard as _;
use subspace_framework::dashboard::contracts::{self, BoardContracts, Declaration};

use super::refresh::{FLEETS, Session};
use crate::hub::{self, Hub};

const PRS: &str = "fixture-prs";
const PRS_CONTRACTS: BoardContracts = BoardContracts::new(&[
    Declaration::publishes::<Changed>(),
    Declaration::publishes::<AccessChanged>(),
]);

/// Has `hub` hear `event` from the PRs Space with the statuses of `session`.
fn hear(session: &mut Session, event: impl Event, hub: &Entity<Hub>, cx: &mut TestAppContext) {
    let feed = &mut session.feed;
    hub.update(cx, |hub, _| std::mem::swap(&mut hub.briefings, feed));
    assert!(cx.update(|cx| contracts::publish(PRS, event, cx)).is_ok());
    cx.run_until_parked();
    hub.update(cx, |hub, _| std::mem::swap(&mut hub.briefings, feed));
}

#[gpui_kit::test]
fn ten_minutes_with_a_pull_request_on_screen_read_no_fleet_for_it(cx: &mut TestAppContext) {
    let hub = cx.update(|cx| {
        let boards = vec![(crate::ID, crate::Irc::contracts()), (PRS, PRS_CONTRACTS)];
        contracts::install(boards, cx);
        let hub = hub::install_for_test(&crate::tests::settings(), cx);
        crate::pull_requests::attach(&hub, cx);
        hub
    });
    let mut announced = Session::new();
    announced.run(1);
    announced.hear(ChannelUpdate::Announcing);
    announced.run(1);
    // Where nothing is announced, the clock stays as it is.
    for (session, reads) in [(&mut announced, 0), (&mut Session::new(), 40 * 3)] {
        let mut read = 0;
        for _ in 0..24 {
            // The PRs Space reads it every 25 seconds.
            hear(session, Changed, &hub, cx);
            read += session.run(25).len();
        }
        assert_eq!(read, reads);
    }
    hear(&mut announced, AccessChanged, &hub, cx);
    assert_eq!(announced.run(1), FLEETS);
}
