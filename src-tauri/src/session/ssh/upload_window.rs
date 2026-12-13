use parking_lot::Mutex;
use tokio::sync::{Semaphore, SemaphorePermit};
use tokio::time::{timeout_at, Duration, Instant};

// Eight default SFTP writes. Budget bytes across jobs on a single connection
// so small writes still run in parallel and larger chunks cost more.
const INTERACTIVE_BYTES: usize = 1024 * 1024;
const INPUT_GRACE: Duration = Duration::from_millis(750);

/// Only new uploads compete for this window. Already sent requests drain
/// normally and terminal input itself never waits for a permit.
pub(crate) struct UploadWindow {
    until: Mutex<Option<Instant>>,
    bytes: Semaphore,
}

impl Default for UploadWindow {
    fn default() -> Self {
        Self {
            until: Mutex::new(None),
            bytes: Semaphore::new(INTERACTIVE_BYTES),
        }
    }
}

impl UploadWindow {
    pub(crate) fn note_input(&self) {
        *self.until.lock() = Some(Instant::now() + INPUT_GRACE);
    }

    /// The caller holds the permit until the server acknowledges the write.
    /// After a pause in typing, restore the job's normal window even when
    /// all interactive slots are still waiting on a high-latency server.
    pub(crate) async fn acquire(&self, len: usize) -> Option<SemaphorePermit<'_>> {
        let cost = len.min(INTERACTIVE_BYTES) as u32;
        loop {
            let until = (*self.until.lock())?;
            if Instant::now() >= until {
                return None;
            }
            if let Ok(permit) = timeout_at(until, self.bytes.acquire_many(cost)).await {
                return Some(permit.expect("the upload window is never closed"));
            }
            // Another shell may have extended the deadline during the wait.
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;

    #[tokio::test]
    async fn input_limits_writes_on_only_its_transport_and_acks_return_bytes() {
        let window = UploadWindow::default();
        assert!(window.acquire(131072).await.is_none());
        window.note_input();
        let first = window.acquire(131072).await.unwrap();
        let rest = window.acquire(INTERACTIVE_BYTES - 131072).await.unwrap();
        assert!(window.acquire(1).now_or_never().is_none());
        assert!(UploadWindow::default().acquire(1).await.is_none());
        drop(first);
        let replacement = window.acquire(131072).now_or_never().unwrap().unwrap();
        assert!(window.acquire(1).now_or_never().is_none());
        drop((replacement, rest));
        assert_eq!(window.bytes.available_permits(), INTERACTIVE_BYTES);
    }

    #[tokio::test]
    async fn a_waiter_resumes_after_typing_stops_even_without_an_ack() {
        let window = UploadWindow::default();
        window.note_input();
        let _pending = window.acquire(INTERACTIVE_BYTES).await.unwrap();
        *window.until.lock() = Some(Instant::now() + Duration::from_millis(10));
        let next = tokio::time::timeout(Duration::from_secs(2), window.acquire(1))
            .await
            .unwrap();
        assert!(next.is_none());
    }
}
