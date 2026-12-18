//! Product-level navigation between Spaces. Only fleet and checkout IDs
//! cross the broker; the responder looks up the fleet's connection itself.

use subspace_framework::contracts::{Contract, Request};
use subspace_framework::dashboard::{BoardNavigation, contracts::MessageKey};
use url::Url;

const ROUTE: &str = "subspace-crew-diff://open";
const SESSION_FLOW_THREAD_ROUTE: &str = "subspace-session-flow://thread";
const MAX_THREAD_COMPONENT_LEN: usize = 512;

fn parse_route_url(route: &str, expected_prefix: &str) -> Option<Url> {
    let (prefix, _) = route.split_once('?')?;
    if prefix != expected_prefix {
        return None;
    }
    let url = Url::parse(route).ok()?;
    if url.fragment().is_some() {
        return None;
    }
    Some(url)
}

pub struct CrewDiffNavigation;

impl Contract for CrewDiffNavigation {
    const NAME: &'static str = "crew-diff";
    const VERSION: u32 = 1;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenCrewDiff {
    pub fleet: String,
    pub ship: String,
    pub member: String,
    pub project: Option<String>,
}

impl Request for OpenCrewDiff {
    type Contract = CrewDiffNavigation;
    const NAME: &'static str = "open-crew-diff";
    type Response = ();
}

impl OpenCrewDiff {
    /// Declare this request and emit `DashboardEvent::Navigate` with the
    /// returned route. Set `origin` to return to the initiating view.
    pub fn navigation(&self) -> BoardNavigation {
        Self::navigation_for(
            &self.fleet,
            &self.ship,
            &self.member,
            self.project.as_deref(),
        )
    }

    /// Build a route directly from the selected checkout's identifiers.
    pub fn navigation_for(
        fleet: &str,
        ship: &str,
        member: &str,
        project: Option<&str>,
    ) -> BoardNavigation {
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query
            .append_pair("fleet", fleet)
            .append_pair("ship", ship)
            .append_pair("member", member);
        if let Some(project) = project {
            query.append_pair("project", project);
        }
        BoardNavigation {
            responder: MessageKey::request::<Self>(),
            url: format!("{ROUTE}?{}", query.finish()).into(),
            origin: None,
        }
    }

    pub fn parse(route: &str) -> Option<Self> {
        let url = parse_route_url(route, ROUTE)?;
        let (mut fleet, mut ship, mut member, mut project) = (None, None, None, None);
        for (key, value) in url.query_pairs() {
            let field = match key.as_ref() {
                "fleet" => &mut fleet,
                "ship" => &mut ship,
                "member" => &mut member,
                "project" => &mut project,
                _ => return None,
            };
            if !valid_id(&value) || field.replace(value.into_owned()).is_some() {
                return None;
            }
        }
        Some(Self {
            fleet: fleet?,
            ship: ship?,
            member: member?,
            project,
        })
    }
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn valid_transport(value: &str) -> bool {
    ["irc", "slack", "teams"].contains(&value)
}

fn valid_thread_component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_THREAD_COMPONENT_LEN
        && !value.chars().any(char::is_control)
}

/// Cross-Space navigation contract for opening threads in Session Flow.
pub struct SessionFlowNavigation;

impl Contract for SessionFlowNavigation {
    const NAME: &'static str = "session-flow";
    const VERSION: u32 = 1;
}

/// Request to isolate a specific IRC, Slack, or Teams thread in Session Flow.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenSessionFlowThread {
    pub fleet: String,
    pub transport: String,
    pub channel: String,
    pub root: String,
}

impl Request for OpenSessionFlowThread {
    type Contract = SessionFlowNavigation;
    const NAME: &'static str = "open-thread";
    type Response = ();
}

impl OpenSessionFlowThread {
    /// Declare this request and emit `DashboardEvent::Navigate` with the
    /// returned route. Set `origin` to return to the initiating view.
    pub fn navigation(&self) -> BoardNavigation {
        Self::navigation_for(&self.fleet, &self.transport, &self.channel, &self.root)
    }

    /// Build a route directly from the thread identifiers.
    pub fn navigation_for(
        fleet: &str,
        transport: &str,
        channel: &str,
        root: &str,
    ) -> BoardNavigation {
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query
            .append_pair("fleet", fleet)
            .append_pair("transport", transport)
            .append_pair("channel", channel)
            .append_pair("root", root);
        BoardNavigation {
            responder: MessageKey::request::<Self>(),
            url: format!("{SESSION_FLOW_THREAD_ROUTE}?{}", query.finish()).into(),
            origin: None,
        }
    }

    pub fn parse(route: &str) -> Option<Self> {
        let url = parse_route_url(route, SESSION_FLOW_THREAD_ROUTE)?;
        let (mut fleet, mut transport, mut channel, mut root) = (None, None, None, None);
        for (key, value) in url.query_pairs() {
            let valid = match key.as_ref() {
                "fleet" => valid_id(&value),
                "transport" => valid_transport(&value),
                "channel" | "root" => valid_thread_component(&value),
                _ => return None,
            };
            if !valid {
                return None;
            }
            let field = match key.as_ref() {
                "fleet" => &mut fleet,
                "transport" => &mut transport,
                "channel" => &mut channel,
                "root" => &mut root,
                _ => return None,
            };
            if field.replace(value.into_owned()).is_some() {
                return None;
            }
        }
        Some(Self {
            fleet: fleet?,
            transport: transport?,
            channel: channel?,
            root: root?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{OpenCrewDiff, OpenSessionFlowThread};

    #[test]
    fn navigation_round_trips_both_named_and_default_projects() {
        for project in [None, Some("example".to_owned())] {
            let request = OpenCrewDiff {
                fleet: "example-fleet".into(),
                ship: "example-ship".into(),
                member: "example-crew".into(),
                project,
            };
            assert_eq!(
                OpenCrewDiff::parse(&request.navigation().url),
                Some(request)
            );
        }
        assert!(
            OpenCrewDiff::parse("https://example.com?fleet=example&ship=test&member=crew")
                .is_none()
        );
        assert!(
            OpenCrewDiff::parse("subspace-crew-diff://open?fleet=example&ship=%2fapi&member=crew")
                .is_none()
        );
    }

    #[test]
    fn session_flow_thread_navigation_round_trips_irc_slack_and_teams() {
        let cases = [
            ("aurora", "irc", "#bridge", "msg_root_14"),
            ("aurora", "slack", "C08OPS", "1734391200.001100"),
            (
                "aurora",
                "teams",
                "19:desktop@thread.tacv2",
                "1734220800001",
            ),
        ];
        for (fleet, transport, channel, root) in cases {
            let request = OpenSessionFlowThread {
                fleet: fleet.into(),
                transport: transport.into(),
                channel: channel.into(),
                root: root.into(),
            };
            assert_eq!(
                OpenSessionFlowThread::parse(&request.navigation().url),
                Some(request)
            );
        }
        assert!(
            OpenSessionFlowThread::parse(
                "subspace-session-flow://thread?fleet=aurora&transport=matrix&channel=%23bridge&root=1"
            )
            .is_none()
        );
        assert!(
            OpenSessionFlowThread::parse(
                "subspace-session-flow://thread?fleet=aurora&transport=irc&channel=%23bridge&root=1#frag"
            )
            .is_none()
        );
    }
}
