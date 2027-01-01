//! People and agents as the tracker credits them.
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Me {
    pub user_id: String,
    pub kind: String,
    pub display_name: String,
    #[serde(default)]
    pub features: Vec<String>,
    #[serde(default)]
    pub is_admin: bool,
    #[serde(default)]
    pub(crate) initiative_access_mode: Option<String>,
    #[serde(default)]
    pub(crate) access_status: Option<String>,
    /// The person's username, which is also their IRC account name. `None`
    /// from an API that does not allocate usernames.
    #[serde(default)]
    pub username: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ScopedAccess {
    Available,
    WaitingForInitiative,
}

impl Me {
    pub(crate) fn has_feature(&self, feature: &str) -> bool {
        self.features.iter().any(|name| name == feature)
    }

    pub(crate) fn supports_access_recheck(&self) -> bool {
        self.scoped_access().is_some()
            || self
                .features
                .iter()
                .any(|name| name == "initiativeMembershipRoles")
    }

    /// Whether another project is nothing new in what they may see.
    pub(crate) fn sees_every_project(&self) -> bool {
        self.is_admin || self.scoped_access().is_none()
    }

    pub fn scoped_access(&self) -> Option<ScopedAccess> {
        (self.initiative_access_mode.as_deref() == Some("scoped")).then_some(
            if self.access_status.as_deref() == Some("waitingForInitiative") {
                ScopedAccess::WaitingForInitiative
            } else {
                ScopedAccess::Available
            },
        )
    }
}

#[derive(Clone, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Person {
    pub user_id: String,
    pub display_name: String,
    pub is_former_member: bool,
    pub kind: String,
    pub agent: Option<Agent>,
    /// For a NETT agent, the person it acted for.
    #[serde(default)]
    pub on_behalf_of: Option<Box<Person>>,
}

impl Person {
    /// The name as shown where the person is credited: for a NETT agent,
    /// marked as an agent with the person it acted for; otherwise the name
    /// alone, as Subspace API's people have always been shown.
    pub fn attribution(&self) -> String {
        match &self.on_behalf_of {
            Some(person) => format!("{} (agent, for {})", self.display_name, person.display_name),
            None => self.display_name.clone(),
        }
    }

    /// The name in a list of facts: a former member marked as such, then a
    /// NETT agent's attribution.
    pub fn fact_label(&self) -> String {
        let name = if self.is_former_member {
            format!("{} (former member)", self.display_name)
        } else {
            self.display_name.clone()
        };
        match &self.on_behalf_of {
            Some(person) => format!("{name} (agent, for {})", person.display_name),
            None => name,
        }
    }
}

#[derive(Clone, Deserialize, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Agent {
    pub rank: Option<String>,
    pub ship: Option<String>,
    /// NETT's fleet for the agent; none for an agent outside a fleet.
    #[serde(default)]
    pub fleet_id: Option<String>,
    /// The model the agent runs, when NETT records it.
    #[serde(default)]
    pub model: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::Person;

    #[test]
    fn subspace_people_and_agents_keep_their_names_and_former_member_mark() {
        // A Subspace API agent that left the organisation: no agent suffix
        // where it is credited, and the former-member mark in facts.
        let agent: Person = serde_json::from_value(serde_json::json!({
            "userId": "agent-1", "displayName": "Enterprise", "isFormerMember": true,
            "kind": "agent", "agent": {"rank": "captain", "ship": "Enterprise"}
        }))
        .unwrap();
        assert_eq!(agent.attribution(), "Enterprise");
        assert_eq!(agent.fact_label(), "Enterprise (former member)");
        let human: Person = serde_json::from_value(serde_json::json!({
            "userId": "u1", "displayName": "Ada", "isFormerMember": false,
            "kind": "human", "agent": null
        }))
        .unwrap();
        assert_eq!(
            (human.attribution(), human.fact_label()),
            ("Ada".into(), "Ada".into())
        );
    }
}
