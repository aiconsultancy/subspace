//! One read of the memberships, and where the person's choice from it is
//! remembered.

use super::remembered;
use crate::{Client, Error, model::MemberInitiative};

/// One read of the memberships: the verified user it was made for, the
/// place their choice is remembered under (see [`remembered::place`]) and
/// what it found.
pub(super) struct Read {
    pub(super) actor: Option<String>,
    pub(super) place: Option<String>,
    pub(super) result: Result<Vec<MemberInitiative>, Error>,
}

impl Read {
    pub(super) fn failed(error: Error) -> Self {
        Self {
            actor: None,
            place: None,
            result: Err(error),
        }
    }

    /// A read a test supplies. Its scope stands in for the organisation, so
    /// each scope remembers its own choice.
    #[cfg(any(test, feature = "test-support"))]
    pub(super) fn for_test(
        actor: Option<String>,
        scope: Option<u64>,
        result: Result<Vec<MemberInitiative>, Error>,
    ) -> Self {
        let organisation = scope.map(|scope| scope.to_string());
        Self {
            place: actor
                .as_deref()
                .map(|actor| remembered::place("", actor, organisation.as_deref())),
            actor,
            result,
        }
    }
}

/// The caller's memberships, with where they were read: the client's API
/// and, for NETT, the organisation every one of its requests names.
pub(super) fn memberships() -> Read {
    Client::new().map_or_else(Read::failed, |client| {
        memberships_of(&client).unwrap_or_else(Read::failed)
    })
}

fn memberships_of(client: &Client) -> Result<Read, Error> {
    let actor = client.me()?;
    let result = client.member_initiatives();
    if matches!(result, Err(Error::SignInNeeded | Error::Forbidden)) {
        // Whether it refuses the person as well, an earlier answer cannot tell.
        client.me()?;
    }
    Ok(Read {
        place: Some(remembered::place(
            client.api_origin(),
            &actor.user_id,
            client.organisation(),
        )),
        result,
        actor: Some(actor.user_id),
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    use subspace_framework::client_test_support::Mock;

    use super::{Client, Error, memberships_of};
    use crate::tests::common;

    #[test]
    fn a_sign_in_refused_after_the_person_was_read_names_no_one() {
        let refusing = Arc::new(AtomicBool::new(false));
        let refused = refusing.clone();
        let mock = Mock::new(move |request| match refused.load(Ordering::SeqCst) {
            true => (401, "{}".into()),
            false => common(request),
        });
        let client = Client::loopback(&format!("{}/api", mock.base_url()), None).unwrap();
        client.me().unwrap();
        refusing.store(true, Ordering::SeqCst);
        assert_eq!(memberships_of(&client).err(), Some(Error::SignInNeeded));
    }
}
