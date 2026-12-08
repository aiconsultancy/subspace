//! Turns an issued invite into its pairing link and countdown.
use std::time::Duration;

use subspace_api_client::{
    pairing::Invite,
    pairing_link::{LinkParts, PairingLink},
    private_root_fingerprint,
};
use url::Url;

use super::{Failure, Issued, Link, RootProblem};

/// The `ca` pin for a profile's private certificates. A link pins one root
/// for both the API and IRC, so a profile that names different roots, or an
/// IRC root without an API root, cannot be paired with a link.
pub(in crate::pairing_settings) fn pairing_root(
    api_pem: Option<&str>,
    irc_pem: Option<&str>,
) -> Result<Option<String>, Failure> {
    let fingerprint = |pem| {
        private_root_fingerprint(pem).map_err(|_| Failure::PrivateRoot(RootProblem::Unreadable))
    };
    let api = api_pem.map(fingerprint).transpose()?;
    let irc = irc_pem.map(fingerprint).transpose()?;
    match (api, irc) {
        (api, None) => Ok(api),
        (None, Some(_)) => Err(Failure::PrivateRoot(RootProblem::IrcOnly)),
        (Some(api), Some(irc)) if api == irc => Ok(Some(api)),
        (Some(_), Some(_)) => Err(Failure::PrivateRoot(RootProblem::Differ)),
    }
}

/// Builds the pairing link of an issued invite. An invite requested for the
/// managed `coordinator` carries its Headscale coordinator and key, which
/// must name that coordinator; a sign-in invite carries neither, even if the
/// API returned a grant. The link keeps the absolute expiry; `time_left`, by
/// the API's clock, sets the countdown.
pub(in crate::pairing_settings) fn issued(
    invite: &Invite,
    time_left: Duration,
    api: &Url,
    coordinator: Option<&str>,
    ca_fingerprint: Option<&str>,
) -> Issued {
    let Some(id) = invite.invite_id else {
        return Issued::failed(Failure::Issue);
    };
    Issued {
        invite: Some(id),
        time_left,
        link: link(invite, api, coordinator, ca_fingerprint)
            .map(|(link, sign_in_only)| Link { link, sign_in_only }),
    }
}

fn link(
    invite: &Invite,
    api: &Url,
    coordinator: Option<&str>,
    ca_fingerprint: Option<&str>,
) -> Result<(subspace_framework::core::Secret, bool), Failure> {
    let grant = coordinator.map(|coordinator| {
        invite
            .network()
            .filter(|grant| grant.coordinator() == coordinator)
            .ok_or(Failure::MissingKey)
    });
    let grant = grant.transpose()?;
    let control = grant
        .map(|grant| Url::parse(grant.coordinator()))
        .transpose()
        .map_err(|_| Failure::InvalidLink)?;
    let expires_at =
        u64::try_from(invite.expires_at().timestamp()).map_err(|_| Failure::InvalidLink)?;
    let link = PairingLink::new(LinkParts {
        api,
        invite: invite.code().expose(),
        expires_at,
        control: control.as_ref(),
        key: grant.map(|grant| grant.key().expose()),
        ca_fingerprint,
    })
    .map_err(|_| Failure::InvalidLink)?;
    Ok((link.encode(), coordinator.is_none()))
}

#[cfg(test)]
mod tests;
