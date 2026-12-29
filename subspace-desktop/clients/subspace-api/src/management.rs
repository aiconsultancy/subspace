//! Exchange the signed-in account for a scoped fleet service session.
use serde::Deserialize;
use serde_json::{Map, Value};
use std::time::Duration;
use subspace_framework::core::Secret;

use crate::{Client, Error, transport};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagementSession {
    session: Secret,
    expires_in: u64,
}

impl ManagementSession {
    pub fn into_cookie(self) -> (Secret, Duration) {
        (self.session, Duration::from_secs(self.expires_in))
    }
}

#[derive(Deserialize)]
pub struct StargateSession {
    origin: String,
    #[serde(flatten)]
    issued: ManagementSession,
}

impl StargateSession {
    pub fn into_parts(self) -> (String, Secret, Duration) {
        let (token, lifetime) = self.issued.into_cookie();
        (self.origin, token, lifetime)
    }
}

fn stargate_origin(access: &Map<String, Value>) -> Result<Option<String>, Error> {
    match access
        .get("services")
        .and_then(Value::as_object)
        .and_then(|services| services.get("stargate"))
    {
        Some(Value::String(origin)) => Ok(Some(origin.clone())),
        Some(Value::Null) => Ok(None),
        _ => Err(Error::InvalidResponse),
    }
}

// qual:allow(coupling, oi) reason: "This signed HTTP boundary composes the account lease, single management request and typed response."
impl Client {
    /// The Stargate read origin the API host has registered for this fleet.
    pub fn stargate_read_origin(&self, fleet: &str) -> Result<Option<String>, Error> {
        self.pairing_available()?;
        let fleet = uuid::Uuid::try_parse(fleet).map_err(|_| Error::InvalidRequest)?;
        let access = self.get(&["fleets", &fleet.to_string(), "access"], &[])?;
        self.current()?;
        stargate_origin(&access)
    }

    /// Issues a short-lived personal read session for the registered Stargate origin.
    pub fn stargate_read_session(&self, fleet: &str) -> Result<StargateSession, Error> {
        self.pairing_available()?;
        let fleet = uuid::Uuid::try_parse(fleet).map_err(|_| Error::InvalidRequest)?;
        let url = self.endpoint(&["fleets", &fleet.to_string(), "service-read-session"], &[])?;
        let response = transport::post_json(
            self,
            &url,
            &serde_json::json!({"service": "stargate"}),
            transport::READ_TIMEOUT,
        )
        .map_err(|error| crate::route::blocking_failure(&error))?;
        let session = self.read(transport::check_response(response)?)?;
        self.current()?;
        Ok(session)
    }

    pub fn management_session(&self, fleet: uuid::Uuid) -> Result<ManagementSession, Error> {
        self.fleet_web_session(fleet, "management-session")
    }

    pub fn officer_code_session(&self, fleet: uuid::Uuid) -> Result<ManagementSession, Error> {
        self.fleet_web_session(fleet, "officer-code-session")
    }

    fn fleet_web_session(
        &self,
        fleet: uuid::Uuid,
        service: &str,
    ) -> Result<ManagementSession, Error> {
        self.pairing_available()?;
        let url = self.endpoint(&["fleets", &fleet.to_string(), service], &[])?;
        let response =
            transport::post_json(self, &url, &serde_json::json!({}), transport::READ_TIMEOUT)
                .map_err(|error| crate::route::blocking_failure(&error))?;
        self.read(transport::check_response(response)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use subspace_framework::client_test_support::Mock;

    #[test]
    fn stargate_access_and_session_use_the_api_account() {
        let server = Mock::new(|request| {
            assert!(request.headers.iter().any(|(name, value)| {
                name.eq_ignore_ascii_case("authorization") && value == "Bearer fixture-account"
            }));
            if request.path.ends_with("/access") {
                assert_eq!(request.method, "GET");
                return (
                    200,
                    r#"{"services":{"stargate":"https://fleet.example.com"}}"#.into(),
                );
            }
            assert!(request.path.ends_with("/service-read-session"));
            assert_eq!(request.method, "POST");
            assert_eq!(request.body, r#"{"service":"stargate"}"#);
            (200, r#"{"origin":"https://fleet.example.com","session":"fixture-session","expiresIn":300}"#.into())
        });
        let client = Client::loopback(
            &format!("{}/api", server.base_url()),
            Some(Secret::new("fixture-account")),
        )
        .unwrap();
        let fleet = "11111111-1111-4111-8111-111111111111";
        let registered = client.stargate_read_origin(fleet).unwrap();
        let (origin, token, lifetime) = client.stargate_read_session(fleet).unwrap().into_parts();
        assert_eq!(Some(origin), registered);
        assert_eq!(token.expose(), "fixture-session");
        assert_eq!(lifetime, Duration::from_secs(300));
    }

    #[test]
    fn stargate_access_distinguishes_direct_access_from_an_unclassified_fleet() {
        let fleet = "11111111-1111-4111-8111-111111111111";
        for (status, body, expected) in [
            (200, r#"{"services":{"stargate":null}}"#, Ok(None)),
            (200, r#"{"services":{}}"#, Err(Error::InvalidResponse)),
            (200, r#"{"services":[null]}"#, Err(Error::InvalidResponse)),
            (200, r#"[{"stargate":null}]"#, Err(Error::InvalidResponse)),
            (404, "{}", Err(Error::NotFound)),
        ] {
            let server = Mock::new(move |_| (status, body.to_owned()));
            let client = Client::loopback(
                &format!("{}/api", server.base_url()),
                Some(Secret::new("fixture-account")),
            )
            .unwrap();
            assert_eq!(client.stargate_read_origin(fleet), expected);
        }
    }
}
