use std::sync::Once;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Context, Entity, IntoElement, Render, TestAppContext, VisualTestContext, Window};
use serde_json::{from_value, json};
use subspace_api_client::initiatives::Catalog;
use subspace_framework::dashboard::{CommandRun, Dashboard as _, prefs};

use crate::{WebBoard, create_fleet_site, fleet_sites};

const FLEET: &str = "officer-code-fleet";
const OFFICER: &str = "officer-code-officer";

struct Host(Entity<WebBoard>);

impl Render for Host {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        self.0.clone()
    }
}

fn standalone(cx: &mut TestAppContext) -> (Entity<WebBoard>, &mut VisualTestContext) {
    static PROFILE: Once = Once::new();
    PROFILE.call_once(|| {
        let fleets = from_value(json!({
            "atlas": {"officer_code": {
                "captain": {"name": "Atlas Captain", "url": "https://captain.atlas.example.com"}
            }},
            "beacon": {"officer_code": {
                "captain": {"name": "Beacon Captain", "url": "https://captain.beacon.example.com"},
                "commander": {"name": "Beacon Commander", "url": "https://commander.beacon.example.com"}
            }},
            "meridian": {"agentsview": "https://history.meridian.example.com"}
        }))
        .unwrap();
        fleet_sites::configure(fleets).unwrap();
    });
    cx.update(|cx| {
        gpui_kit::init(cx);
        prefs::init_file(None, cx);
    });
    let (host, cx) = cx.add_window_view(|window, cx| {
        let board = create_fleet_site(fleet_sites::Service::OfficerCode, |_, _| None, window, cx)
            .view()
            .downcast::<WebBoard>()
            .unwrap();
        Host(board)
    });
    let board = cx.update(|_, cx| host.read(cx).0.clone());
    (board, cx)
}

#[gpui_kit::test]
fn officer_code_opens_and_switches_configured_fleets_without_an_initiative(
    cx: &mut TestAppContext,
) {
    let (board, cx) = standalone(cx);
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert_eq!(
            board.read(cx).start.url,
            "https://captain.atlas.example.com"
        );
        assert_eq!(window.find(FLEET).label(), Some("Fleet: atlas.example.com"));
        assert_eq!(window.find(OFFICER).label(), Some("Officer: Atlas Captain"));

        window.click(FLEET, cx);
        let menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).label(), Some("atlas.example.com"));
        assert_eq!(menu.find(1usize).label(), Some("beacon.example.com"));
        assert!(menu.try_find(2usize).is_none());

        board.update(cx, |board, _| {
            board.state.title = Some("Previous session".into())
        });
        window.within("popup-menu").click(1usize, cx);
        assert_eq!(
            board.read(cx).start.url,
            "https://captain.beacon.example.com"
        );
        assert_eq!(board.read(cx).window_title(cx), None);
        assert_eq!(
            window.find(OFFICER).label(),
            Some("Officer: Beacon Captain")
        );
    });
    cx.run_until_parked();
    cx.update(|window, cx| {
        window.click(OFFICER, cx);
        window.within("popup-menu").click(1usize, cx);
        assert_eq!(
            board.read(cx).start.url,
            "https://commander.beacon.example.com"
        );
        assert_eq!(
            window.find(OFFICER).label(),
            Some("Officer: Beacon Commander")
        );
    });
    cx.update(|window, cx| {
        let command = board
            .update(cx, |board, cx| board.commands(cx))
            .into_iter()
            .find(|command| command.label == "Switch OfficerCode to fleet atlas.example.com")
            .unwrap();
        let CommandRun::Callback(switch) = command.run else {
            panic!("the fleet command must switch OfficerCode's selection");
        };
        switch(window, cx);
        assert_eq!(
            board.read(cx).start.url,
            "https://captain.atlas.example.com"
        );
    });
}

#[gpui_kit::test]
fn officer_code_and_initiative_selection_do_not_change_each_other(cx: &mut TestAppContext) {
    let (board, cx) = standalone(cx);
    let catalogue = cx.update(|_, cx| Catalog::shared(cx));
    cx.update(|window, cx| {
        window.render_frame(cx);
        window.click(FLEET, cx);
        window.within("popup-menu").click(1usize, cx);
    });
    cx.update(|_, cx| {
        catalogue.update(cx, |catalogue, cx| {
            catalogue.set_memberships_for_test(
                Some("test-user".into()),
                Ok(from_value(json!([
                    {"id": "beacon-ops", "name": "Beacon Ops", "channels": "#beacon", "fleet_id": "beacon"},
                    {"id": "atlas-ops", "name": "Atlas Ops", "channels": "#atlas", "fleet_id": "atlas"}
                ])).unwrap()),
                cx,
            );
        });
    });
    cx.update(|_, cx| {
        catalogue.update(cx, |catalogue, cx| catalogue.pick("atlas-ops", cx));
    });
    cx.update(|window, cx| {
        assert_eq!(
            board.read(cx).start.url,
            "https://captain.beacon.example.com"
        );
        assert_eq!(catalogue.read(cx).selected().unwrap().id, "atlas-ops");
        catalogue.update(cx, |catalogue, cx| catalogue.pick("beacon-ops", cx));
        window.click(FLEET, cx);
        window.within("popup-menu").click(0usize, cx);
        assert_eq!(
            board.read(cx).start.url,
            "https://captain.atlas.example.com"
        );
        assert_eq!(catalogue.read(cx).selected().unwrap().id, "beacon-ops");
    });
}
