//! Render, keyboard and focus tests for the board. The pure modules keep
//! their own tests beside them, under `tests/`.

mod activity;
mod authoring;
mod board_view;
mod decisions;
mod detail;
mod editing;
mod first_pages;
mod http_details;
mod inbox;
mod inbox_keys;
mod inbox_missing;
mod inbox_palette;
mod inbox_place;
mod inbox_records;
mod inbox_refresh;
mod inbox_senders;
mod inbox_sync;
mod initiative;
mod issue_panels;
mod keyboard;
mod list_filters;
mod live_reread;
pub(crate) mod offline;
mod peek;
mod reads;
pub(crate) mod renewal;
mod search;
mod storage;
mod timeline;
mod workspace;

mod fixtures;
mod support;

pub(crate) use fixtures::*;
pub(crate) use support::*;
