//! The eight fixture decisions, their projections and the reads that answer from them.

use std::sync::{LazyLock, OnceLock};

use serde_json::{Value, json};
use subspace_api_client::DecisionQuery;
use subspace_api_client::model::{DecisionDetail, DecisionListItem};

use super::{OPERATOR, OPERATOR_NAME, directory, project_name};
use crate::load::{Answer, Found, Plan};

/// A related decision: its id, title and status.
type Related = (&'static str, &'static str, &'static str);

const RELAY_AFTER: Related = (
    "d2",
    "Read the relay position after the correction is applied",
    "accepted",
);
const RELAY_BEFORE: Related = (
    "d6",
    "Read the relay position before each burn",
    "superseded",
);
const STREAM: Related = ("d4", "Stream warp telemetry every five seconds", "accepted");
const POLL: Related = (
    "d7",
    "Poll warp telemetry every thirty seconds",
    "superseded",
);
const PREVIEW: (&str, &str) = ("NAV-2", "Course correction preview");
const CALIBRATE: (&str, &str) = ("NAV-5", "Calibrate the star tracker fixtures");
const EXPORT: (&str, &str) = ("WARP-7", "Warp field telemetry export");

/// A decision made and recorded by the operator, with no links.
pub(crate) fn item_value(
    id: &str,
    project: &str,
    title: &str,
    status: &str,
    decided: &str,
) -> Value {
    let identifier = id.strip_prefix('d').and_then(|number| {
        let number = number.parse::<u32>().ok()?;
        Some(format!("D-{number:05}-{project}"))
    });
    json!({
        "id": id, "identifier": identifier, "title": title, "status": status, "decidedOn": decided,
        "projectId": format!("project-{project}"), "projectKey": project,
        "project": {"id": format!("project-{project}"), "name": project_name(project), "archived": false},
        "issues": {"items": [], "count": 0},
        "tags": [project.to_lowercase()],
        "madeByType": "human", "madeByUserId": OPERATOR,
        "recordedByUserId": OPERATOR, "revisionNumber": 1, "version": 1,
        "createdAt": "2026-11-18T10:00:00Z", "updatedAt": "2026-11-18T10:00:00Z",
    })
}

fn agent(value: &mut Value, name: &str, rank: &str) {
    value["madeByType"] = json!("agent");
    value["madeByUserId"] = Value::Null;
    value["madeByAgentName"] = json!(name);
    value["madeByAgentRank"] = json!(rank);
    value["madeByAgentModel"] = json!("fixture-model");
}

fn issues(value: &mut Value, links: &[(&str, &str)]) {
    let items: Vec<Value> = links
        .iter()
        .map(|(identifier, title)| {
            json!({"id": format!("issue-{identifier}"), "identifier": identifier, "title": title})
        })
        .collect();
    value["issues"] = json!({"items": items, "count": links.len()});
}

/// `field` is `supersedes` or `supersededBy`.
fn relation(value: &mut Value, field: &str, (id, title, status): Related) {
    value[format!("{field}Id")] = json!(id);
    value[field] = json!({"id": id, "title": title, "status": status});
}

fn evidence(value: &mut Value, reference: &str, excerpt: &str) {
    value["evidenceKind"] = json!("ircMessage");
    value["evidenceReference"] = json!(reference);
    value["evidenceExcerpt"] = json!(excerpt);
}

fn proposed() -> Value {
    let mut value = item_value(
        "d1",
        "WARP",
        "Retry the plasma injector handshake three times",
        "proposed",
        "2026-11-20",
    );
    agent(&mut value, "borealis-vireo", "captain");
    issues(
        &mut value,
        &[("WARP-8", "Retry the plasma injector handshake")],
    );
    evidence(
        &mut value,
        "#borealis-warp",
        "Backoff schedule agreed: 1, 2 and 4 seconds.",
    );
    value
}

fn accepted() -> [Value; 4] {
    let mut relay = item_value("d2", "NAV", RELAY_AFTER.1, "accepted", "2026-11-19");
    agent(&mut relay, "aurora-lark", "captain");
    issues(&mut relay, &[PREVIEW, CALIBRATE]);
    relation(&mut relay, "supersedes", RELAY_BEFORE);
    evidence(
        &mut relay,
        "https://example.invalid/aurora-nav",
        "The preview reads the relay position after the correction.",
    );
    let mut headings = item_value(
        "d3",
        "NAV",
        "Keep the last ten headings in the console",
        "accepted",
        "2026-11-18",
    );
    issues(
        &mut headings,
        &[("NAV-4", "Show heading history in the console")],
    );
    let mut stream = item_value("d4", "WARP", STREAM.1, "accepted", "2026-11-16");
    agent(&mut stream, "aurora-admiral", "rearAdmiral");
    issues(&mut stream, &[EXPORT]);
    relation(&mut stream, "supersedes", POLL);
    stream["tags"] = json!(["warp", "telemetry"]);
    let beside = item_value(
        "d5",
        "NAV",
        "Fixtures live beside the code they test",
        "accepted",
        "2026-11-12",
    );
    [relay, headings, stream, beside]
}

fn rejected() -> Value {
    let mut value = item_value(
        "d8",
        "NAV",
        "Skip calibration when the fixture is under a day old",
        "rejected",
        "2026-11-10",
    );
    agent(&mut value, "aurora-ouzel", "captain");
    issues(&mut value, &[CALIBRATE]);
    value
}

fn superseded() -> [Value; 2] {
    let mut relay = item_value("d6", "NAV", RELAY_BEFORE.1, "superseded", "2026-11-04");
    agent(&mut relay, "aurora-ouzel", "captain");
    issues(&mut relay, &[PREVIEW]);
    relation(&mut relay, "supersededBy", RELAY_AFTER);
    let mut poll = item_value("d7", "WARP", POLL.1, "superseded", "2026-11-01");
    agent(&mut poll, "aurora-admiral", "rearAdmiral");
    issues(&mut poll, &[EXPORT]);
    relation(&mut poll, "supersededBy", STREAM);
    poll["tags"] = json!(["warp", "telemetry"]);
    [relay, poll]
}

/// The eight fixture decisions as the API lists them, newest decided first.
fn raw_items() -> &'static [Value] {
    static RAW: LazyLock<Vec<Value>> = LazyLock::new(|| {
        let [relay, headings, stream, beside] = accepted();
        let [relay_before, poll] = superseded();
        vec![
            proposed(),
            relay,
            headings,
            stream,
            beside,
            rejected(),
            relay_before,
            poll,
        ]
    });
    &RAW
}

/// The parsed fixture decisions, built once per test process.
fn fixture_items() -> &'static [DecisionListItem] {
    static ITEMS: LazyLock<Vec<DecisionListItem>> = LazyLock::new(|| {
        raw_items()
            .iter()
            .map(|value| serde_json::from_value(value.clone()).unwrap())
            .collect()
    });
    &ITEMS
}

pub(crate) fn items() -> Vec<DecisionListItem> {
    fixture_items().to_vec()
}

pub(crate) fn item(id: &str) -> DecisionListItem {
    fixture_items()
        .iter()
        .find(|item| item.id == id)
        .unwrap()
        .clone()
}

/// The parsed detail of fixture decision `index`, built at most once.
fn detail_at(index: usize) -> Option<DecisionDetail> {
    static DETAILS: LazyLock<Vec<OnceLock<Option<DecisionDetail>>>> =
        LazyLock::new(|| raw_items().iter().map(|_| OnceLock::new()).collect());
    DETAILS[index]
        .get_or_init(|| {
            let mut value = raw_items()[index].clone();
            let accepted = value["status"] == "accepted";
            let fields = json!({
                "decision": "The preview reads the relay position **after** the correction is applied.",
                "context": "The preview drifted when the correction landed late.",
                "why": "Reading after the correction matches what the helm sees.",
                "implications": "Older previews show a different position.",
                "alternatives": "",
                "acceptedAt": accepted.then_some("2026-11-19T09:30:00Z"),
                "acceptedByUserId": accepted.then_some(OPERATOR),
                "provenance": {"madeByType": value["madeByType"].clone()},
                "recordedBy": {"userId": OPERATOR, "displayName": OPERATOR_NAME, "available": true, "kind": "human"},
            });
            if let Some(object) = value.as_object_mut() {
                object.extend(fields.as_object().unwrap().clone());
            }
            serde_json::from_value(value).ok()
        })
        .clone()
}

/// The detail of fixture decision `id`; its Alternatives are empty.
pub(crate) fn detail(id: &str) -> Option<DecisionDetail> {
    let index = raw_items().iter().position(|value| {
        value["id"] == id
            || value["identifier"]
                .as_str()
                .is_some_and(|key| key.eq_ignore_ascii_case(id))
    })?;
    detail_at(index)
}

/// Whether the API would list `item` for `query`.
pub(crate) fn keeps(item: &DecisionListItem, query: &DecisionQuery) -> bool {
    let search = query.q.as_deref().map(str::to_lowercase);
    (query.status.is_empty() || query.status.contains(&item.status))
        && query
            .made_by_type
            .is_none_or(|kind| kind == item.made_by_type)
        && query
            .project
            .as_deref()
            .is_none_or(|key| key == item.project_key)
        && query
            .tag
            .as_deref()
            .is_none_or(|tag| item.tags.iter().any(|t| t == tag))
        && search.is_none_or(|text| item.title.to_lowercase().contains(&text))
}

pub(crate) fn answer(plan: &Plan) -> Answer {
    let items = fixture_items()
        .iter()
        .filter(|item| keeps(item, &plan.query))
        .cloned()
        .collect();
    let mut found = Found {
        items,
        ..Found::default()
    };
    found.reveal = crate::load::reveal(plan, &found, |wider| {
        fixture_items()
            .iter()
            .find(|item| keeps(item, &wider.query))
            .cloned()
    });
    Answer {
        directory: plan.directory.then(|| Ok(directory())),
        found: Ok(found),
    }
}
