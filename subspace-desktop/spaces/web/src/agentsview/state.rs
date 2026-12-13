use std::time::Instant;

use gpui_kit::{Context, SharedString, Window};

use super::AgentsView;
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
    Opening {
        page: Page,
        started: Instant,
        attempt: Attempt,
    },
    Connected(Page),
    KeyRequired,
    Failed(SharedString),
}

#[derive(Clone, Copy)]
pub(super) enum Attempt {
    Initial,
    Retry,
}

impl State {
    fn open(result: Result<Page, &'static str>, attempt: Attempt) -> Self {
        match result {
            Ok(page) => Self::Opening {
                page,
                started: Instant::now(),
                attempt,
            },
            Err(error) => Self::Failed(error.into()),
        }
    }

    pub(super) fn page(&self) -> Option<&Page> {
        match self {
            Self::Opening { page, .. } | Self::Connected(page) => Some(page),
            _ => None,
        }
    }
}

impl AgentsView {
    pub(super) fn open(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.start(window, cx, Attempt::Initial);
    }

    pub(super) fn retry(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !matches!(
            self.state,
            State::Opening {
                attempt: Attempt::Initial,
                ..
            }
        ) {
            return false;
        }
        self.start(window, cx, Attempt::Retry);
        true
    }

    fn start(&mut self, window: &mut Window, cx: &mut Context<Self>, attempt: Attempt) {
        self.state = match &self.connection {
            Ok(Some(connection)) => {
                State::open(Page::open_agentsview(connection, window, cx), attempt)
            }
            Ok(None) => State::Setup,
            Err(error) => State::Failed((*error).into()),
        };
        self.mirror = crate::mirror::Mirror::new();
        cx.notify();
    }
}
