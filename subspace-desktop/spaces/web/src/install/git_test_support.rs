use std::cell::Cell;

thread_local! {
    static MISSING: Cell<bool> = const { Cell::new(false) };
}

struct Restore(bool);

impl Drop for Restore {
    fn drop(&mut self) {
        MISSING.set(self.0);
    }
}

pub(crate) fn missing() -> bool {
    MISSING.get()
}

/// Scope missing-tool injection to this synchronous test thread, including panic cleanup.
pub(crate) fn without_git<T>(run: impl FnOnce() -> T) -> T {
    let _restore = Restore(MISSING.replace(true));
    run()
}
