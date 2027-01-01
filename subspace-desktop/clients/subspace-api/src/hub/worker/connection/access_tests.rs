//! A new read of the access against the one held.
use super::{Doubt, Project, read_access, same_project_access};
use crate::{
    Client,
    hub::{Hub, HubStatus},
    tests::{common, page, wait},
};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use subspace_framework::client_test_support::Mock;

fn project(key: &str, editable: bool) -> Value {
    json!({
        "id": key,
        "key": key,
        "name": "Fixture project",
        "defaultStateId": "todo",
        "access": { "source": "direct", "canEditWork": editable }
    })
}

/// What the API says: the person, and a status for each part.
#[derive(Clone, Copy)]
struct Served {
    user: &'static str,
    admin: bool,
    mode: &'static str,
    access: &'static str,
    editable: bool,
    /// Whether there is another project.
    added: bool,
    me: u16,
    projects: u16,
    initiatives: u16,
}

const LIMITED: Served = Served {
    user: "first",
    admin: false,
    mode: "scoped",
    access: "available",
    editable: true,
    added: false,
    me: 200,
    projects: 200,
    initiatives: 200,
};
const EVERYWHERE: Served = Served {
    mode: "organisation",
    ..LIMITED
};
/// Of an organisation with limited access.
const ADMINISTRATOR: Served = Served {
    admin: true,
    ..LIMITED
};
/// No answer, and those of a service in trouble.
const PASSING: [u16; 4] = [0, 429, 500, 503];
const REFUSED: [u16; 2] = [401, 403];

/// A hub that holds the access as it was served first.
struct Held {
    hub: Hub,
    mock: Mock,
    served: Arc<Mutex<Served>>,
}

impl Held {
    fn new(first: Served) -> Self {
        let served = Arc::new(Mutex::new(first));
        let now = served.clone();
        let mock = Mock::new(move |request| {
            let now = *now.lock().unwrap();
            let (status, body) = match request.path.split('?').next().unwrap() {
                "/api/v1/me" => {
                    let me = json!({"userId": now.user, "kind": "human", "displayName": "Fixture",
                        "isAdmin": now.admin, "initiativeAccessMode": now.mode, "accessStatus": now.access});
                    (now.me, me.to_string())
                }
                "/api/v1/projects" => {
                    let added = now.added.then(|| project("NEW", true));
                    let projects = [project("FIX", now.editable)].into_iter().chain(added);
                    (now.projects, page(projects.collect(), None))
                }
                "/api/v1/me/initiatives" => (now.initiatives, page(vec![], None)),
                _ => common(request),
            };
            (status, if status == 200 { body } else { "{}".into() })
        });
        let client = Client::loopback(&format!("{}/api", mock.base_url()), None).unwrap();
        let hub = Hub::from_client(client.without_live(), crate::PROFILE_NAME);
        wait(&hub, |snapshot| snapshot.status() == &HubStatus::Ready);
        Self { hub, mock, served }
    }

    /// What a read says while the API serves `now`, and how many parts of the
    /// access it asked for.
    fn read(&self, now: Served) -> (Result<(), Doubt>, usize) {
        *self.served.lock().unwrap() = now;
        let before = self.mock.requests().len();
        let read = read_access(&self.hub.0).map(drop);
        (read, self.mock.requests().len() - before)
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.hub.stop();
    }
}

#[test]
fn revalidation_detects_demotion_and_revocation() {
    let project =
        |editable| -> Project { serde_json::from_value(project("FIX", editable)).unwrap() };
    let contributor = [project(true)];
    assert!(same_project_access(&contributor, &[project(true)]));
    assert!(!same_project_access(&contributor, &[project(false)]));
    assert!(!same_project_access(&contributor, &[]));
}

#[test]
fn another_project_is_another_access_only_for_whoever_does_not_see_them_all() {
    for (first, same) in [(LIMITED, false), (EVERYWHERE, true), (ADMINISTRATOR, true)] {
        let added = Served {
            added: true,
            ..first
        };
        let (read, _) = Held::new(first).read(added);
        assert_eq!(read, same.then_some(()).ok_or(Doubt::Changed));
    }
}

#[test]
fn a_failure_that_passes_keeps_the_access_of_a_confirmed_person() {
    for (first, parts) in [(LIMITED, 3), (EVERYWHERE, 2), (ADMINISTRATOR, 2)] {
        let held = Held::new(first);
        assert_eq!(held.read(first), (Ok(()), parts));
        for projects in PASSING {
            let (read, _) = held.read(Served { projects, ..first });
            assert_eq!(read, Err(Doubt::Unread), "{projects}");
        }
    }
    let held = Held::new(LIMITED);
    for initiatives in PASSING {
        let now = Served {
            initiatives,
            ..LIMITED
        };
        assert_eq!(held.read(now).0, Err(Doubt::Unread), "{initiatives}");
    }
}

#[test]
fn a_refusal_retires_the_access() {
    for first in [LIMITED, EVERYWHERE, ADMINISTRATOR] {
        let held = Held::new(first);
        for status in REFUSED {
            for now in [
                Served {
                    me: status,
                    ..first
                },
                Served {
                    projects: status,
                    ..first
                },
            ] {
                assert_eq!(held.read(now).0, Err(Doubt::Changed), "{status}");
            }
        }
    }
}

#[test]
fn a_change_retires_the_access_before_anything_else_is_asked() {
    let held = Held::new(LIMITED);
    let another = Served {
        user: "second",
        ..LIMITED
    };
    let waiting = Served {
        access: "waitingForInitiative",
        ..LIMITED
    };
    for now in [another, waiting, ADMINISTRATOR, EVERYWHERE] {
        assert_eq!(held.read(now), (Err(Doubt::Changed), 1));
    }
    let demoted = Served {
        editable: false,
        initiatives: 503,
        ..LIMITED
    };
    assert_eq!(held.read(demoted), (Err(Doubt::Changed), 2));
}

#[test]
fn limited_access_is_not_kept_without_word_of_the_person() {
    for (first, doubt) in [
        (LIMITED, Doubt::Changed),
        (EVERYWHERE, Doubt::Unread),
        (ADMINISTRATOR, Doubt::Unread),
    ] {
        let held = Held::new(first);
        for me in PASSING {
            assert_eq!(held.read(Served { me, ..first }).0.as_ref(), Err(&doubt));
        }
    }
}
