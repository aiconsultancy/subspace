use std::time::Instant;

use crate::page::Page;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ConnectionEvent {
    Ready,
    Rejected,
    Unavailable,
}

impl ConnectionEvent {
    pub(crate) fn parse(message: &str) -> Option<Self> {
        match message {
            "ready" => Some(Self::Ready),
            "rejected" => Some(Self::Rejected),
            "unavailable" => Some(Self::Unavailable),
            _ => None,
        }
    }
}

pub(super) enum State {
    Setup,
    Opening { page: Page, started: Instant },
    Connected(Page),
    KeyRequired,
    Failed(&'static str),
}

impl State {
    pub(super) fn open(result: Result<Page, &'static str>) -> Self {
        match result {
            Ok(page) => Self::Opening {
                page,
                started: Instant::now(),
            },
            Err(error) => Self::Failed(error),
        }
    }

    pub(super) fn page(&self) -> Option<&Page> {
        match self {
            Self::Opening { page, .. } | Self::Connected(page) => Some(page),
            _ => None,
        }
    }
}
