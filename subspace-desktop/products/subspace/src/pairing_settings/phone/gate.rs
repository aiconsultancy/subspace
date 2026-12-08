//! One self-invite request at a time per account, of any kind.
//!
//! The API revokes a person's earlier pending invites when it issues a new
//! one, so a request that commits late, whether for a phone, a workstation,
//! a sign-in or a browser, would revoke the newer invite. Requests for one
//! account therefore run one at a time; requests of different accounts
//! cannot revoke each other's invites and do not wait.

/// An invite request in flight.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::pairing_settings) enum Request {
    /// A phone invite for attempt `0`.
    Phone(u64),
    /// Any other self-invite, by ticket.
    Other(u64),
}

#[derive(Default)]
pub(in crate::pairing_settings) struct Gate {
    in_flight: Vec<(Request, Option<u64>)>,
    tickets: u64,
}

impl Gate {
    /// Whether a new self-invite of `account` must wait.
    pub(in crate::pairing_settings) fn waits(&self, account: Option<u64>) -> bool {
        self.in_flight.iter().any(|(_, owner)| *owner == account)
    }

    /// Whether `request` is in flight.
    pub(in crate::pairing_settings) fn has(&self, request: Request) -> bool {
        self.in_flight.iter().any(|(held, _)| *held == request)
    }

    /// Admits `request` of `account` unless that account has one in flight.
    pub(in crate::pairing_settings) fn admit(
        &mut self,
        request: Request,
        account: Option<u64>,
    ) -> bool {
        if self.waits(account) {
            return false;
        }
        self.in_flight.push((request, account));
        true
    }

    /// A ticket for a self-invite other than a phone's, unless it must wait.
    pub(in crate::pairing_settings) fn ticket(&mut self, account: Option<u64>) -> Option<u64> {
        let ticket = self.tickets + 1;
        self.admit(Request::Other(ticket), account).then(|| {
            self.tickets = ticket;
            ticket
        })
    }

    pub(in crate::pairing_settings) fn release(&mut self, request: Request) {
        self.in_flight.retain(|(held, _)| *held != request);
    }
}

#[cfg(test)]
mod tests {
    use super::{Gate, Request};

    #[test]
    fn one_request_per_account_of_any_kind() {
        let mut gate = Gate::default();
        assert!(gate.admit(Request::Phone(1), Some(1)));
        assert!(gate.waits(Some(1)));
        assert!(gate.ticket(Some(1)).is_none(), "a workstation invite waits");
        assert!(!gate.waits(Some(2)), "another account does not wait");
        let other = gate.ticket(Some(2)).unwrap();
        gate.release(Request::Phone(1));
        assert!(!gate.waits(Some(1)));
        let ticket = gate.ticket(Some(1)).unwrap();
        assert_ne!(ticket, other);
        assert!(
            !gate.admit(Request::Phone(2), Some(1)),
            "a phone invite waits"
        );
        assert!(gate.has(Request::Other(ticket)));
        gate.release(Request::Other(ticket));
        assert!(gate.admit(Request::Phone(2), Some(1)));
    }
}
