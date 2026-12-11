//! The Inbox's logic: which notifications its filters match and what they
//! count, the days it groups them by, which rows are selected, and the rows
//! it keeps while they are read. The Space reads the notifications and
//! draws them; nothing here reads the network.

mod counts;
mod days;
mod filter;
mod rows;
mod selection;

pub use counts::Counts;
pub use days::{Day, Line, lines, long_time, time_label};
pub use filter::{Chip, Empty, InboxFilter, Shown, chip_of};
pub use rows::{Marked, Rows};
pub use selection::Selection;

#[cfg(test)]
#[path = "tests/inbox_days.rs"]
mod day_tests;
#[cfg(test)]
#[path = "tests/inbox_lists.rs"]
mod list_tests;
#[cfg(test)]
#[path = "tests/inbox_marks.rs"]
mod mark_tests;
#[cfg(test)]
#[path = "tests/inbox.rs"]
mod tests;
