//! Replies that stay on their way until the test lets them go.
use std::{
    sync::{Arc, Condvar, Mutex, PoisonError},
    time::Duration,
};

#[derive(Default)]
struct Door {
    arrived: usize,
    open: bool,
}

/// What a reply goes through. Only [`Gate`] opens it.
#[derive(Clone, Default)]
pub(in crate::tests) struct Hold(Arc<(Mutex<Door>, Condvar)>);

impl Hold {
    /// Says that a reply is on its way and waits for the gate to open.
    pub(in crate::tests) fn pass(&self) {
        let (door, moved) = &*self.0;
        let mut door = door.lock().unwrap_or_else(PoisonError::into_inner);
        door.arrived += 1;
        moved.notify_all();
        drop(moved.wait_while(door, |door| !door.open));
    }
}

/// Opens when it is dropped, so a test that fails leaves no reply waiting.
pub(in crate::tests) struct Gate(Hold);

impl Gate {
    pub(in crate::tests) fn new() -> (Self, Hold) {
        let hold = Hold::default();
        (Self(hold.clone()), hold)
    }

    /// Waits until `wanted` replies are on their way.
    pub(in crate::tests) fn holds(&self, wanted: usize) {
        let (door, moved) = &*self.0.0;
        let door = door.lock().unwrap_or_else(PoisonError::into_inner);
        let limit = Duration::from_secs(15);
        let (door, _) = moved
            .wait_timeout_while(door, limit, |door| door.arrived < wanted)
            .unwrap_or_else(PoisonError::into_inner);
        let arrived = door.arrived;
        drop(door);
        assert!(
            arrived >= wanted,
            "request {} of {wanted} never came",
            arrived + 1
        );
    }
}

impl Drop for Gate {
    fn drop(&mut self) {
        let (door, moved) = &*self.0.0;
        door.lock().unwrap_or_else(PoisonError::into_inner).open = true;
        moved.notify_all();
    }
}
