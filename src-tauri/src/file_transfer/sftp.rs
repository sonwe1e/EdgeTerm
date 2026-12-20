use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::{
    stream::{self, FuturesOrdered, FuturesUnordered},
    FutureExt, StreamExt, TryStreamExt,
};
use parking_lot::Mutex;
use ring::digest::{Context, SHA256};
use russh_sftp::client::{error::Error, rawsession::Limits, RawSftpSession};
use russh_sftp::protocol::{FileAttributes, OpenFlags, Packet, StatusCode};
use tauri::Manager;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::{local, Checkpoint, Control, Failure, Item, Job, TransferResult};
use crate::commands::AppState;
use crate::diagnostics::Request;
use crate::session::{
    auth::AuthPrompter,
    ssh::{connect_sftp, SftpConnectOutcome, SharedTransport},
    transfer::{ensure_local_directory, plan_local_upload_checked, safe_local_child},
};

#[cfg(test)]
#[path = "sftp_tests.rs"]
mod tests;

/// How long a job tolerates a server that answers *nothing at all*. The
/// deadline is measured from the last replied request, not from the moment a
/// request was sent: a request on a slow link legitimately waits behind the
/// bytes ahead of it, so measuring from the send turns a slow link into a
/// retry loop — each attempt is cut off mid-pipeline, its prefix is read back
/// to verify the resume, and the fan-out is repeated, which is slower than
/// simply waiting. Only a genuinely silent server is a stall.
pub(super) const IDLE_TIMEOUT: Duration = Duration::from_secs(30);

/// The protocol layer's own per-request ceiling. russh-sftp measures it from
/// the moment a request is queued, so it has to be far above any plausible
/// backlog wait; the idle deadline above is what actually decides that a
/// server has stopped. SFTP servers answer every request or lose the
/// connection, so a single reply that never comes is a broken peer, not a slow
/// one. The fixture keeps this value too, so its regressions see production's
/// shape.
pub(super) const REQUEST_TIMEOUT_SECS: u64 = 600;

/// Bytes an SFTP DATA packet spends around its payload: the packet length,
/// the message type, the request id and the data length. A read may ask for
/// a server's whole advertised packet budget less exactly this, because the
/// reply that comes back is only this much larger than what was asked for
/// (russh-sftp serialises `Data` as the request id followed by the
/// length-prefixed payload, inside a length-prefixed, type-tagged packet).
pub(super) const DATA_FRAMING: u64 = 13;

/// Bytes a WRITE request is allowed to spend around its payload. The framing
/// itself is 25 — the packet length, the type, the request id, the handle,
/// the offset and the data length — but the handle belongs to the server and
/// its length is not this client's to choose, so the allowance stays a flat
/// kilobyte rather than the exact figure a known handle would permit.
pub(super) const WRITE_FRAMING: u64 = 1024;

impl From<Error> for Failure {
    fn from(e: Error) -> Self {
        let retry = matches!(
            &e,
            Error::Timeout | Error::IO(_) | Error::UnexpectedBehavior(_)
        ) || matches!(&e, Error::Status(s) if matches!(s.status_code, StatusCode::ConnectionLost | StatusCode::NoConnection));
        let code = match &e {
            Error::Timeout => "timeout",
            Error::Status(s) if s.status_code == StatusCode::PermissionDenied => "permission",
            _ if retry => "network",
            _ => "remote",
        };
        Failure::new(code, e, retry)
    }
}

type DirectoryListings = HashMap<String, HashSet<String>>;

/// One SFTP subsystem. A job may share its SSH transport and budgets
/// across several subsystems, each with its own handles and idle timer.
pub(super) struct Remote {
    raw: RawSftpSession,
    extensions: HashMap<String, String>,
    read_len: usize,
    write_len: usize,
    files: usize,
    requests: Arc<Semaphore>,
    /// Shared payload slots, held from before allocation until consumption.
    /// A file can use the entire window when siblings are waiting or done,
    /// without multiplying buffered payloads by the number of file lanes.
    buffers: Arc<Semaphore>,
    /// How many reads the verification read-back keeps in flight. It is the
    /// job's own request ceiling, not a smaller fixed number: a resumed
    /// prefix is re-read at the width it was written at, so a large one costs
    /// what it cost to transfer instead of a fixed fraction of that.
    readback: usize,
    /// The job's rate budget. Every content byte this Remote moves — the
    /// copy pipelines and the signature/hash read-backs alike — draws from
    /// it here, exactly once, at the point the data moves.
    pacer: Option<Arc<super::Pacer>>,
    /// Target-directory listings captured during planning, keyed by
    /// resolved parent path. A destination name its parent's listing does
    /// not hold lets a fresh upload skip its per-file probe; a parent
    /// without a listing (a download, a direct copy, an unlistable
    /// directory) keeps the probe.
    listings: Arc<Mutex<DirectoryListings>>,
    /// When the last reply arrived. Requests may queue behind one another on
    /// a slow link; only total silence counts against this.
    last_response: Mutex<Instant>,
    /// Total silence tolerated before the attempt is retried. A field, not a
    /// constant read here, so the wire fixture can shorten it and still prove
    /// a real stall is caught; production always uses [`IDLE_TIMEOUT`].
    idle_timeout: Duration,
    transport: Option<Arc<SharedTransport>>,
}
impl Drop for Remote {
    fn drop(&mut self) {
        let _ = self.raw.close_session();
    }
}
/// Both SFTP and tar transfers use this boundary so control-generated
/// timeout/pause/cancel failures receive the same end event as SSH failures.
pub(super) async fn dial_transfer(job: &Job) -> TransferResult<Arc<SharedTransport>> {
    let request = Request::begin("transfer_connect")
        .with_session(&job.session_id)
        .with_transfer(&job.id);
    let result = job.control.run(async {
        let prompt = AuthPrompter::background();
        match connect_sftp(&job.profile, &job.jumps, &prompt, &request)
            .await.map_err(Failure::connection)? {
            SftpConnectOutcome::Ready(conn) => Ok(conn.transport()),
            SftpConnectOutcome::HostKeyChanged(_) => Err(Failure::new(
                "hostKey", "host key changed; reconnect the session and review its host key before retrying", false)),
        }
    }).await;
    request.record_result(&result);
    result
}

/// The read and write payload sizes one job's session moves, from what the
/// server advertised and the configured chunk. Both are clamped by the packet
/// budget the server named, because russh-sftp refuses to send a packet
/// larger than it; the read side only has to leave room for a DATA reply's
/// framing, while the write side carries the server's handle as well. A
/// server that advertises nothing keeps the conservative 32 KiB defaults,
/// which is what a constrained network appliance is likely to enforce.
pub(super) fn wire_lengths(limits: Limits, chunk_kib: usize) -> (usize, usize) {
    let packet_len = limits.packet_len.unwrap_or(32 * 1024);
    let configured = chunk_kib * 1024;
    let read_len = configured
        .min(limits.read_len.unwrap_or(32 * 1024) as usize)
        .min(packet_len.saturating_sub(DATA_FRAMING) as usize);
    let write_len = configured
        .min(limits.write_len.unwrap_or(32 * 1024) as usize)
        .min(packet_len.saturating_sub(WRITE_FRAMING) as usize);
    (read_len, write_len)
}

/// The number of files one job copies concurrently: half the handles a
/// server says it holds, and the conservative historical ceiling on a
/// server that advertises nothing — it may be a constrained appliance,
/// and one that stays silent cannot be asked.
pub(super) fn file_width(configured: usize, limits: &Limits) -> usize {
    match limits.open_handles {
        Some(n) => configured.min((n / 2).max(1) as usize),
        None => configured.min(4),
    }
}

impl Remote {
    /// Production dial/handshake for one job's SFTP session; also the
    /// bridge the real-server acceptance tests use to reach the engine.
    pub(super) async fn connect(job: &Job) -> TransferResult<Arc<Self>> {
        job.control.check()?;
        job.phase("connecting");
        let existing = job.transport.lock().clone();
        let transport = match existing {
            Some(t) => t,
            None => dial_transfer(job).await?,
        };
        let stream = match job
            .control
            .run(async { transport.transfer_channel().await.map_err(Failure::network) })
            .await
        {
            Ok(s) => s,
            Err(e) => {
                *job.transport.lock() = None;
                return Err(e);
            }
        };
        *job.transport.lock() = Some(transport.clone());
        Self::from_stream(job, transport, stream, None)
            .await
            .map(Arc::new)
    }

    async fn from_stream(
        job: &Job,
        transport: Arc<SharedTransport>,
        stream: russh::ChannelStream<russh::client::Msg>,
        primary: Option<&Remote>,
    ) -> TransferResult<Self> {
        #[cfg(test)]
        let stream = tests::MeasuredStream::new(stream, job.directory.clone());
        let mut raw = RawSftpSession::new(stream);
        raw.set_timeout(REQUEST_TIMEOUT_SECS);
        let version = job
            .control
            .run(async { raw.init().await.map_err(Failure::from) })
            .await?;
        let mut limits = Limits::default();
        if version.extensions.contains_key("limits@openssh.com") {
            limits = job
                .control
                .run(async { raw.limits().await.map(Limits::from).map_err(Failure::from) })
                .await?;
            raw.set_limits(limits);
        }
        // Include packet framing and handle overhead, and stay conservative on
        // servers that don't advertise limits (network appliances in particular).
        let (read_len, write_len) = wire_lengths(limits, job.options.chunk_kib);
        if read_len == 0 || write_len == 0 {
            return Err(Failure::new(
                "limits",
                "server reported an unusable packet limit",
                false,
            ));
        }
        Ok(Self {
            raw,
            extensions: version.extensions,
            read_len: job.pace_slice(read_len),
            write_len: job.pace_slice(write_len),
            files: file_width(job.options.files, &limits),
            requests: primary
                .map(|r| r.requests.clone())
                .unwrap_or_else(|| Arc::new(Semaphore::new(job.options.requests))),
            buffers: primary
                .map(|r| r.buffers.clone())
                .unwrap_or_else(|| Arc::new(Semaphore::new(job.options.requests))),
            readback: job.options.requests,
            pacer: job.pacer.clone(),
            listings: primary.map(|r| r.listings.clone()).unwrap_or_default(),
            last_response: Mutex::new(Instant::now()),
            idle_timeout: IDLE_TIMEOUT,
            transport: Some(transport),
        })
    }
    // All subsystems use the primary's authenticated transport.
    // Keep the channels already accepted when MaxSessions or a slow server
    // prevents more. Never clear the working transport or start a new login.
    async fn additional_channels(&self, job: &Job, parallel: usize) -> TransferResult<Vec<Self>> {
        let mut extras = Vec::new();
        let Some(transport) = &self.transport else {
            return Ok(extras);
        };
        let target = job.options.sftp_channels.min(parallel);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        for _ in 1..target {
            let open = async {
                let stream = transport
                    .transfer_channel()
                    .await
                    .map_err(Failure::network)?;
                Self::from_stream(job, transport.clone(), stream, Some(self)).await
            };
            let result = tokio::select! {
                biased;
                _ = job.control.stopped() => { job.control.check()?; unreachable!() },
                result = tokio::time::timeout_at(deadline, open) => result,
            };
            match result {
                Ok(Ok(extra))
                    if extra.files >= parallel
                        && (!job.options.durable
                            || extra.extensions.contains_key("fsync@openssh.com")) =>
                {
                    extras.push(extra)
                }
                _ => {
                    job.control.check()?;
                    tracing::debug!(
                        requested = target,
                        available = 1 + extras.len(),
                        "continuing with fewer SFTP channels"
                    );
                    break;
                }
            }
        }
        Ok(extras)
    }

    /// Runs one SFTP exchange under the job's control and the idle deadline.
    /// Every reply moves the deadline, so a pipeline backlogged on a slow link
    /// keeps running; only a server that answers nothing at all is a stall.
    async fn exchange<T>(
        &self,
        control: &Control,
        future: impl Future<Output = TransferResult<T>>,
    ) -> TransferResult<T> {
        control.check()?;
        let started = Instant::now();
        tokio::select! {
            biased;
            _ = control.stopped() => { control.check()?; unreachable!() },
            _ = self.silent(control, started) => {
                control.check()?;
                Err(Failure::new(
                    "timeout",
                    format!(
                        "the transfer server did not answer for {} s",
                        self.idle_timeout.as_secs()
                    ),
                    true,
                ))
            }
            result = future => {
                *self.last_response.lock() = Instant::now();
                result
            }
        }
    }
    /// A commit-critical exchange that must not be cancelled between the two
    /// renames: pause and cancel are ignored for its duration, but a server
    /// that goes silent still bounds the wait. The old code left these raw
    /// calls on the protocol deadline alone, which now only bounds a single
    /// lost reply, not a commit that has to finish or be restored.
    async fn committed<T>(
        &self,
        future: impl Future<Output = TransferResult<T>>,
    ) -> TransferResult<T> {
        self.exchange(&Control::default(), future).await
    }
    /// Sleeps until the exchange is [`Remote::idle_timeout`] old, counting
    /// from whichever is later: the exchange's own start or the last reply
    /// anywhere. A job that starts a fresh exchange after a long failure must
    /// not inherit the old deadline, and one request must not postpone the
    /// deadline for a server that only answers *other* requests.
    async fn silent(&self, control: &Control, started: Instant) {
        loop {
            let quiet = (*self.last_response.lock()).max(started).elapsed();
            if quiet >= self.idle_timeout {
                return;
            }
            tokio::select! {
                biased;
                _ = control.stopped() => return,
                _ = tokio::time::sleep(self.idle_timeout - quiet) => {}
            }
        }
    }
    async fn attrs(&self, path: &str, control: &Control) -> TransferResult<Option<FileAttributes>> {
        self.exchange(control, async {
            match self.raw.lstat(path).await {
                Ok(v) => Ok(Some(v.attrs)),
                Err(Error::Status(s)) if s.status_code == StatusCode::NoSuchFile => Ok(None),
                Err(e) => Err(e.into()),
            }
        })
        .await
    }
    async fn open(
        &self,
        path: &str,
        flags: OpenFlags,
        control: &Control,
    ) -> TransferResult<String> {
        self.exchange(control, async {
            self.raw
                .open(path, flags, FileAttributes::empty())
                .await
                .map(|v| v.handle)
                .map_err(Failure::from)
        })
        .await
    }
    async fn close(&self, handle: &str) {
        let _ = tokio::time::timeout(Duration::from_secs(2), self.raw.close(handle)).await;
    }
    async fn buffer(&self, control: &Control) -> TransferResult<OwnedSemaphorePermit> {
        control.check()?;
        // Waiting for another file to consume a buffer is local backpressure,
        // not a silent-server timeout. Pause/cancel still wake it immediately.
        tokio::select! {
            biased;
            _ = control.stopped() => { control.check()?; unreachable!() },
            permit = self.buffers.clone().acquire_owned() => permit.map_err(Failure::network),
        }
    }
    // A different channel can hold the entire job-wide request budget.
    // Start the server silence deadline only when a request is ready to send.
    async fn request_slot(
        &self,
        control: &Control,
    ) -> TransferResult<tokio::sync::SemaphorePermit<'_>> {
        control.check()?;
        if let Ok(slot) = self.requests.try_acquire() {
            return Ok(slot);
        }
        tokio::select! {
            biased;
            _ = control.stopped() => { control.check()?; unreachable!() },
            slot = self.requests.acquire() => slot.map_err(Failure::network),
        }
    }
    async fn read(
        &self,
        handle: &str,
        offset: u64,
        count: usize,
        control: &Control,
    ) -> TransferResult<Vec<u8>> {
        let _permit = self.request_slot(control).await?;
        let mut result = Vec::new();
        // A short DATA packet is legal; only explicit EOF terminates a read.
        while result.len() < count {
            let size = (count - result.len()).min(self.read_len);
            // The charge is taken here, where this future is first
            // polled and the request actually goes out — creating a
            // pipeline of futures charges nothing until each one
            // runs, so the burst the server ever sees is bounded by
            // the bucket, not by the pipeline's depth.
            if let Some(pacer) = &self.pacer {
                super::paced(pacer, control, size as u64).await?;
            }
            let bytes = self
                .exchange(control, async {
                    self.raw
                        .read(handle, offset + result.len() as u64, size as u32)
                        .await
                        .map_err(Failure::from)
                })
                .await?;
            if bytes.data.is_empty() || bytes.data.len() > size {
                return Err(Failure::conflict(
                    "unexpected short or oversized remote file",
                ));
            }
            if let Some(pacer) = &self.pacer {
                pacer.refund((size - bytes.data.len()) as u64);
            }
            // A full DATA reply already owns exactly the buffer we need.
            // Allocate an assembly buffer only for split/short replies.
            if bytes.data.len() == count {
                return Ok(bytes.data);
            }
            if result.is_empty() {
                result.reserve_exact(count);
            }
            result.extend_from_slice(&bytes.data);
        }
        Ok(result)
    }
    async fn write(
        &self,
        handle: &str,
        offset: u64,
        bytes: Vec<u8>,
        job: &Job,
    ) -> TransferResult<()> {
        let control = &job.control;
        #[cfg(test)]
        let waiting = Instant::now();
        let _permit = self.request_slot(control).await?;
        // Charged as the write request — carrying its whole payload —
        // is about to go out.
        if let Some(pacer) = &self.pacer {
            super::paced(pacer, control, bytes.len() as u64).await?;
        }
        // Acquire after pacing, so a rate-limited job cannot reserve
        // another job's share of the interactive window while asleep.
        let _window = match &self.transport {
            Some(transport) => tokio::select! {
                biased;
                _ = control.stopped() => { control.check()?; unreachable!() },
                window = transport.upload_window.acquire(bytes.len()) => window,
            },
            None => None,
        };
        #[cfg(test)]
        local::save_counts::record_wait(&job.directory, "admission", waiting);
        #[cfg(test)]
        let sent = Instant::now();
        self.exchange(control, async {
            self.raw.write(handle, offset, bytes).await?;
            #[cfg(test)]
            local::save_counts::record_wait(&job.directory, "request_ack", sent);
            Ok(())
        })
        .await
    }
    async fn signature(
        &self,
        path: &str,
        control: &Control,
    ) -> TransferResult<Option<local::Signature>> {
        self.file_signature(path, control, false).await
    }
    async fn source_signature(
        &self,
        path: &str,
        control: &Control,
    ) -> TransferResult<Option<local::Signature>> {
        self.file_signature(path, control, true).await
    }
    async fn file_signature(
        &self,
        path: &str,
        control: &Control,
        follow_source: bool,
    ) -> TransferResult<Option<local::Signature>> {
        Ok(self
            .inspect_file(path, control, follow_source)
            .await?
            .map(|(signature, _)| signature))
    }
    /// Keep the initial sample when it contains the whole file. Downloads
    /// can write these already-paced bytes and still verify the source again
    /// before committing. Large files retain only their signature.
    async fn inspect_file(
        &self,
        path: &str,
        control: &Control,
        follow_source: bool,
    ) -> TransferResult<Option<(local::Signature, Option<Vec<u8>>)>> {
        let Some(mut meta) = self.attrs(path, control).await? else {
            return Ok(None);
        };
        if meta.is_symlink() && follow_source {
            meta = self
                .exchange(control, async {
                    self.raw
                        .stat(path)
                        .await
                        .map(|v| v.attrs)
                        .map_err(Failure::from)
                })
                .await?;
        }
        if meta.is_symlink() || meta.is_dir() {
            return Err(Failure::conflict(format!(
                "refusing to replace remote symlink or directory: {path}"
            )));
        }
        let size = meta
            .size
            .ok_or_else(|| Failure::conflict("server did not report file size"))?;
        let handle = self.open(path, OpenFlags::READ, control).await?;
        let result = async {
            let mut context = Context::new(&SHA256);
            let length = size.min(64 * 1024) as usize;
            let tail_offset = size.saturating_sub(length as u64);
            // The two sample windows are independent reads on one handle: a
            // server answers them in order and may answer them in either
            // order, so a slow link pays one round trip for both instead of
            // two. `hash` already pipelines reads on a single handle this
            // way, and a download takes this signature twice — once before
            // the copy and once to check the source did not move.
            let (head, tail) = if tail_offset == 0 {
                let head = self.read(&handle, 0, length, control).await?;
                (head, None)
            } else {
                let (head, tail) = tokio::join!(
                    self.read(&handle, 0, length, control),
                    self.read(&handle, tail_offset, length, control),
                );
                (head?, Some(tail?))
            };
            context.update(&head);
            // A file that fits in one sample has the same bytes at both ends.
            // They are still hashed twice, so the signature a checkpoint holds
            // is unchanged, but the second read would only fetch them again.
            context.update(tail.as_ref().unwrap_or(&head));
            Ok(Some((
                local::Signature {
                    size,
                    modified: meta.mtime.map(|v| v as u128),
                    sample: local::hex(context.finish().as_ref()),
                },
                if tail_offset == 0 { Some(head) } else { None },
            )))
        }
        .await;
        self.close(&handle).await;
        result
    }
    /// Re-reads a file this job already wrote and returns its digest: a
    /// resumed prefix, or a destination a recovery has to recognise. The
    /// reads ride the job's own request ceiling, because the prefix was
    /// transferred at that width — a narrower read-back makes a large resume
    /// pay several times over for verifying what it is about to append to.
    async fn hash(&self, path: &str, size: u64, control: &Control) -> TransferResult<String> {
        let handle = self.open(path, OpenFlags::READ, control).await?;
        let result = async {
            let mut context = Context::new(&SHA256);
            let mut next = 0;
            let mut reads = FuturesOrdered::new();
            loop {
                while reads.len() < self.readback && next < size {
                    let length = (size - next).min(self.read_len as u64) as usize;
                    reads.push_back(self.read(&handle, next, length, control));
                    next += length as u64;
                }
                let Some(bytes) = reads.next().await else {
                    break;
                };
                let bytes = bytes?;
                context.update(&bytes);
            }
            Ok(local::hex(context.finish().as_ref()))
        }
        .await;
        self.close(&handle).await;
        result
    }
    /// Creates a directory, reporting whether this call created it. A
    /// directory that already existed reports `false`: its contents are
    /// unknown to the plan, unlike a directory created a moment ago.
    async fn mkdir(&self, path: &str, control: &Control) -> TransferResult<bool> {
        // The mkdir is issued without a probing stat: creating a fresh
        // directory is the common case and costs one round trip. Servers
        // answer "failure" both for real errors and for an existing
        // directory, so only then is a stat spent to tell them apart.
        self.exchange(control, async {
            match self.raw.mkdir(path, FileAttributes::empty()).await {
                Ok(_) => Ok(true),
                Err(Error::Status(s)) if s.status_code == StatusCode::Failure => {
                    match self.raw.lstat(path).await {
                        Ok(v) if v.attrs.is_dir() && !v.attrs.is_symlink() => Ok(false),
                        Ok(_) => Err(Failure::conflict(format!(
                            "target is not a real directory: {path}"
                        ))),
                        Err(e) => Err(e.into()),
                    }
                }
                Err(e) => Err(e.into()),
            }
        })
        .await
    }
    async fn list(
        &self,
        path: &str,
        control: &Control,
    ) -> TransferResult<Vec<russh_sftp::protocol::File>> {
        let handle = self
            .exchange(control, async {
                self.raw
                    .opendir(path)
                    .await
                    .map(|v| v.handle)
                    .map_err(Failure::from)
            })
            .await?;
        let result = async {
            let mut entries = Vec::new();
            loop {
                let page = self
                    .exchange(control, async {
                        match self.raw.readdir(&handle).await {
                            Ok(v) => Ok(Some(v.files)),
                            Err(Error::Status(s)) if s.status_code == StatusCode::Eof => Ok(None),
                            Err(e) => Err(e.into()),
                        }
                    })
                    .await?;
                match page {
                    Some(mut files) => entries.append(&mut files),
                    None => break,
                }
            }
            Ok(entries)
        }
        .await;
        self.close(&handle).await;
        result
    }
    /// Records the planning listings, keyed by resolved parent path.
    fn set_listings(&self, listings: DirectoryListings) {
        *self.listings.lock() = listings;
    }
    /// Whether planning's listing of the destination's parent proves the
    /// destination does not exist yet. An unlisted parent keeps the
    /// per-file probe.
    fn listing_shows_absent(&self, path: &str) -> bool {
        let Some((parent, name)) = path.rsplit_once('/') else {
            return false;
        };
        let parent = if parent.is_empty() { "/" } else { parent };
        matches!(self.listings.lock().get(parent), Some(names) if !names.contains(name))
    }
}

pub async fn run(job: &Arc<Job>) -> TransferResult<()> {
    let remote = Remote::connect(job).await?;
    job.phase("scanning");
    let files = plan(job, &remote).await?;
    copy_files(job, &remote, files).await
}

/// Moves the planned files; the real-server acceptance tests share this
/// entry point with `run`.
pub(super) async fn copy_files(job: &Job, remote: &Remote, files: Vec<Item>) -> TransferResult<()> {
    // `requests` is the job-wide ceiling on SFTP data requests in flight,
    // so the file lanes can never multiply past it: with files=16 and
    // requests=1 the job runs one file at one request, exactly like the
    // option says.
    let parallel = remote
        .files
        .min(files.len())
        .min(job.options.requests.max(1))
        .max(1);
    // Lazy chunk producers share Remote's payload slots. A lane that is
    // waiting for a large-file slot, disk I/O, or commit reserves no window;
    // the remaining files can use it without increasing the job's ceiling.
    let extras = remote.additional_channels(job, parallel).await?;
    let count = extras.len() + 1;
    job.snapshot.lock().sftp_channels_used = Some(count);
    let large = Semaphore::new(2);
    let run = |channel: usize, item| {
        let owner = if channel == 0 {
            remote
        } else {
            &extras[channel - 1]
        };
        let large = &large;
        async move {
            let result = copy(job, owner, item, job.options.requests.max(1), large).await;
            (channel, result)
        }
    };
    let mut pending = files.into_iter();
    let mut active = FuturesUnordered::new();
    let mut failures = Vec::new();
    let mut retired = HashSet::new();
    for lane in 0..parallel {
        if let Some(item) = pending.next() {
            active.push(run(lane % count, item));
        }
    }
    job.phase("transferring");
    while let Some((channel, result)) = active.next().await {
        if let Err(e) = result {
            // Keep new files off a failing subsystem while in-flight commits drain.
            if e.retryable && channel != 0 {
                retired.insert(channel);
            }
            if !e.stopped() {
                failures.push(e);
            }
        }
        // Drain existing workers on pause/cancel. Dropping another file's
        // in-progress rename would leave the destination state ambiguous.
        if job.control.value() == 0 {
            if let Some(item) = pending.next() {
                let next = if retired.contains(&channel) {
                    0
                } else {
                    channel
                };
                active.push(run(next, item));
            }
        }
    }
    job.control.check()?;
    if let Some(error) = failures.iter().find(|e| e.retryable).or(failures.first()) {
        Err(error.clone())
    } else {
        Ok(())
    }
}

/// How many directory creations, parent resolutions or remote size lookups
/// stay in flight at once during planning. OpenSSH's sftp-server (and most
/// servers) process one channel's requests in order, so a parent is created
/// before the children behind it arrive; `create_directories` still recovers
/// on a server that does not.
const PLAN_WINDOW: usize = 8;

/// Creates the planned directories parents-first, keeping a window of
/// mkdirs in flight. A child whose parent mkdir is still in flight fails
/// on a server that processes requests out of order. Drain each batch while
/// retaining every failure, then retry those directories in parent-first
/// order before opening the next batch. Returns the directories this call
/// actually created; a directory that already existed is not returned,
/// because its contents are unknown to the plan.
async fn create_directories(
    job: &Job,
    remote: &Remote,
    directories: &[String],
) -> TransferResult<HashSet<String>> {
    let mut created = HashSet::new();
    for batch in directories.chunks(PLAN_WINDOW) {
        job.control.check()?;
        let mut creates = FuturesOrdered::new();
        for path in batch {
            creates.push_back(async move {
                remote
                    .mkdir(path, &job.control)
                    .await
                    .map(|made| (path.clone(), made))
                    .map_err(|e| (path, e))
            });
        }
        let mut failed = Vec::new();
        while let Some(result) = creates.next().await {
            match result {
                Ok((path, true)) => {
                    created.insert(path);
                }
                // A directory that already existed: its contents are
                // unknown, so its files keep their destination probe.
                Ok((_, false)) => {}
                Err((path, e)) => {
                    if e.stopped() {
                        return Err(e);
                    }
                    failed.push(path);
                }
            }
        }
        // Draining must retain ALL failures. Retry in the plan's parent-first
        // order, including children that failed while their parent was absent.
        for path in failed {
            if remote.mkdir(path, &job.control).await? {
                created.insert(path.to_string());
            }
        }
    }
    Ok(created)
}

/// The size of every planned file the journal and the local disk did not
/// already answer. Each one costs a round trip, and a flat batch of a hundred
/// files would otherwise spend a hundred of them before the first byte moves;
/// the answers are independent, so [`PLAN_WINDOW`] of them are in flight at
/// once. Results come back in the order the paths were given and the first
/// failure in that order is the one reported, exactly as a sequential loop
/// would.
async fn remote_sizes(
    remote: &Remote,
    control: &Control,
    paths: &[&str],
) -> TransferResult<Vec<Option<u64>>> {
    let mut sizes = Vec::with_capacity(paths.len());
    let mut asked = FuturesOrdered::new();
    let mut next = 0;
    loop {
        control.check()?;
        while asked.len() < PLAN_WINDOW && next < paths.len() {
            let path = paths[next];
            asked.push_back(async move {
                remote
                    .attrs(path, control)
                    .await
                    .map(|attrs| attrs.and_then(|attrs| attrs.size))
            });
            next += 1;
        }
        let Some(size) = asked.next().await else {
            break;
        };
        sizes.push(size?);
    }
    Ok(sizes)
}

/// Expands the job's items into the list of files to move, freezing it in
/// the journal before the first byte; the real-server acceptance tests
/// share this entry point with `run`.
pub(super) async fn plan(job: &Job, remote: &Remote) -> TransferResult<Vec<Item>> {
    let frozen = job.plan.lock().clone();
    if let Some(plan) = frozen {
        let mut sizes = Vec::with_capacity(plan.len());
        for item in &plan {
            job.control.check()?;
            sizes.push(match job.checkpoint(&job.key(item)) {
                Some(checkpoint) => Some(checkpoint.source.size),
                None if item.upload => Some(std::fs::metadata(&item.local)?.len()),
                None => None,
            });
        }
        let gaps: Vec<usize> = sizes
            .iter()
            .enumerate()
            .filter(|(_, size)| size.is_none())
            .map(|(index, _)| index)
            .collect();
        let answered = {
            let paths: Vec<&str> = gaps.iter().map(|&i| plan[i].remote.as_str()).collect();
            remote_sizes(remote, &job.control, &paths).await?
        };
        for (gap, size) in gaps.into_iter().zip(answered) {
            // A server that reports no size at all leaves the gap as it was,
            // which the check below turns into the same conflict a sequential
            // lookup reported.
            sizes[gap] = size;
        }
        let sizes: Vec<u64> = sizes
            .into_iter()
            .enumerate()
            .map(|(index, size)| {
                size.ok_or_else(|| {
                    Failure::conflict(format!("source size unavailable: {}", plan[index].remote))
                })
            })
            .collect::<TransferResult<Vec<u64>>>()?;
        job.prime_resumed_progress(&plan, &sizes);
        return Ok(plan);
    }
    let mut files = Vec::new();
    // Each planned file's size, or `None` while the server still has to be
    // asked: the walk below knows a size the moment it sees a listing or the
    // local disk, and the remaining ones are collected over a window once the
    // walk is done.
    let mut sizes: Vec<Option<u64>> = Vec::new();
    // Directories this plan creates. They are empty by construction, so
    // their files need no destination listing.
    let mut created = HashSet::new();
    for item in &job.items {
        job.control.check()?;
        let directory = item.directory || (item.upload && std::fs::metadata(&item.local)?.is_dir());
        if !directory {
            sizes.push(if item.upload {
                Some(std::fs::metadata(&item.local)?.len())
            } else {
                None
            });
            files.push(item.clone());
            continue;
        }
        if item.upload {
            let root = PathBuf::from(&item.local);
            let dest = item.remote.clone();
            let control = job.control.clone();
            let plan = tokio::task::spawn_blocking(move || {
                plan_local_upload_checked(&root, &dest, || control.check().map_err(Into::into))
            })
            .await
            .map_err(Failure::local)?
            .map_err(Failure::local)?;
            create_directories(job, remote, &plan.directories)
                .await?
                .into_iter()
                .for_each(|path| {
                    created.insert(path);
                });
            for file in plan.files {
                sizes.push(Some(file.size));
                files.push(Item {
                    local: file.local.to_string_lossy().into(),
                    remote: file.remote,
                    upload: true,
                    directory: false,
                });
            }
        } else {
            let mut directories = vec![(item.remote.clone(), PathBuf::from(&item.local))];
            while let Some((path, local)) = directories.pop() {
                job.control.check()?;
                ensure_local_directory(&local).map_err(Failure::local)?;
                for entry in remote.list(&path, &job.control).await? {
                    if matches!(entry.filename.as_str(), "." | "..") {
                        continue;
                    }
                    let child =
                        safe_local_child(&local, &entry.filename).map_err(Failure::conflict)?;
                    let remote_child = crate::session::join_remote(&path, &entry.filename);
                    // Directory links must never create a cycle or escape the tree.
                    let mut attrs = entry.attrs;
                    if attrs.is_symlink() {
                        attrs = match remote
                            .exchange(&job.control, async {
                                remote
                                    .raw
                                    .stat(&remote_child)
                                    .await
                                    .map(|v| v.attrs)
                                    .map_err(Failure::from)
                            })
                            .await
                        {
                            Ok(attrs) if !attrs.is_dir() => attrs,
                            Ok(_) => continue,
                            Err(error) => return Err(error),
                        };
                    }
                    if attrs.is_dir() {
                        directories.push((remote_child, child));
                    } else {
                        sizes.push(Some(attrs.size.unwrap_or(0)));
                        files.push(Item {
                            local: child.to_string_lossy().into(),
                            remote: remote_child,
                            upload: false,
                            directory: false,
                        });
                    }
                }
            }
        }
    }
    // Every size still unknown is a remote file's, and each one costs a round
    // trip: a flat batch of a hundred would otherwise spend a hundred of them
    // before the first byte moved, and a restarted job pays the same for the
    // files it never started.
    {
        let gaps: Vec<usize> = sizes
            .iter()
            .enumerate()
            .filter(|(_, size)| size.is_none())
            .map(|(index, _)| index)
            .collect();
        let answered = {
            let paths: Vec<&str> = gaps.iter().map(|&i| files[i].remote.as_str()).collect();
            remote_sizes(remote, &job.control, &paths).await?
        };
        for (gap, size) in gaps.into_iter().zip(answered) {
            sizes[gap] = size;
        }
    }
    // Duplicate destinations in one batch are rejected before any file is written.
    let mut destinations = std::collections::HashSet::new();
    // Resolve every distinct parent up front and in parallel: a project
    // with many folders would otherwise pay one round-trip latency per
    // folder before the first byte moves.
    let mut unique_parents = Vec::new();
    {
        let mut seen = std::collections::HashSet::new();
        for item in &files {
            let (parent, _) = item
                .remote
                .rsplit_once('/')
                .unwrap_or((".", item.remote.as_str()));
            let parent = if parent.is_empty() { "/" } else { parent };
            if seen.insert(parent.to_string()) {
                unique_parents.push(parent.to_string());
            }
        }
    }
    let mut parents = HashMap::new();
    {
        let mut queue = unique_parents.into_iter();
        let mut resolves = FuturesOrdered::new();
        loop {
            job.control.check()?;
            while resolves.len() < PLAN_WINDOW {
                let Some(parent) = queue.next() else { break };
                resolves.push_back(async move {
                    remote
                        .exchange(&job.control, async {
                            remote.raw.realpath(&parent).await.map_err(Failure::from)
                        })
                        .await
                        .map(|resolved| (parent, resolved))
                });
            }
            let Some(result) = resolves.next().await else {
                break;
            };
            let (parent, resolved) = result?;
            let path = resolved
                .files
                .first()
                .ok_or_else(|| Failure::conflict("remote parent could not be resolved"))?
                .filename
                .clone();
            parents.insert(parent, path);
        }
    }
    for item in &mut files {
        job.control.check()?;
        item.local = local::normalize(&item.local)?;
        let (parent, name) = item
            .remote
            .rsplit_once('/')
            .unwrap_or((".", item.remote.as_str()));
        let parent = if parent.is_empty() { "/" } else { parent };
        let resolved = parents
            .get(parent)
            .ok_or_else(|| Failure::conflict("remote parent could not be resolved"))?;
        item.remote = crate::session::join_remote(resolved, name);
        let target = super::target_key(&job.profile, item);
        if !destinations.insert(target) {
            return Err(Failure::conflict("batch contains duplicate destinations"));
        }
    }
    // Read every distinct target parent this plan did not just create,
    // once, in a window. The listing answers each file's destination
    // probe: a name the listing does not hold is a fresh upload target.
    let mut wanted = Vec::new();
    {
        let mut seen = HashSet::new();
        for item in &files {
            if !item.upload {
                continue;
            }
            let (parent, _) = item
                .remote
                .rsplit_once('/')
                .unwrap_or((".", item.remote.as_str()));
            let parent = if parent.is_empty() { "/" } else { parent };
            if !created.contains(parent) && seen.insert(parent.to_string()) {
                wanted.push(parent.to_string());
            }
        }
    }
    if !wanted.is_empty() || !created.is_empty() {
        let mut listings: DirectoryListings = HashMap::new();
        let mut queue = wanted.into_iter();
        let mut lists = FuturesOrdered::new();
        loop {
            job.control.check()?;
            while lists.len() < PLAN_WINDOW {
                let Some(parent) = queue.next() else { break };
                lists.push_back(async move {
                    let entries = remote.list(&parent, &job.control).await;
                    (parent, entries)
                });
            }
            let Some((parent, entries)) = lists.next().await else {
                break;
            };
            match entries {
                Ok(entries) => {
                    listings.insert(
                        parent,
                        entries.into_iter().map(|entry| entry.filename).collect(),
                    );
                }
                // A parent that cannot be listed keeps the per-file probe
                // for its files instead of failing the whole plan.
                Err(e) if e.stopped() => return Err(e),
                Err(_) => {}
            }
        }
        // A directory this plan created is empty by construction, so its
        // files need no listing of their own.
        for path in created {
            listings.entry(path).or_default();
        }
        remote.set_listings(listings);
    }
    for (item, size) in files.iter().zip(sizes) {
        job.progress(&job.key(item), 0, size.unwrap_or(0), false);
    }
    // Freeze the expanded plan before the first byte moves, so restart
    // recovery replays exactly this list.
    job.save_plan(&files)?;
    *job.plan.lock() = Some(files.clone());
    Ok(files)
}

type UploadReader = Box<dyn AsyncRead + Unpin + Send>;

enum CopySource {
    Upload(UploadReader),
    Download(Option<Vec<u8>>),
}

// Read the sample and position the source on the blocking pool. Keep one
// open file per active upload, or only its bytes for files up to 64 KiB.
// The path is still independently verified immediately before commit.
fn open_upload(path: &Path, offset: u64) -> TransferResult<(local::Signature, UploadReader)> {
    use std::io::{Seek, SeekFrom};
    let mut file = std::fs::File::open(path)?;
    let (signature, contents) = local::inspect_file(&mut file)?;
    if offset > signature.size {
        return Err(Failure::conflict(
            "source changed or checkpoint exceeds source size",
        ));
    }
    let reader: UploadReader = if let Some(bytes) = contents {
        let mut cursor = std::io::Cursor::new(bytes);
        cursor.set_position(offset);
        Box::new(cursor)
    } else {
        file.seek(SeekFrom::Start(offset))?;
        Box::new(tokio::fs::File::from_std(file))
    };
    Ok((signature, reader))
}

async fn copy(
    job: &Job,
    remote: &Remote,
    item: Item,
    depth: usize,
    large: &Semaphore,
) -> TransferResult<()> {
    let key = job.key(&item);
    let outcome = async {
        job.control.check()?;
        if item.upload && job.options.durable && !remote.extensions.contains_key("fsync@openssh.com") {
            return Err(Failure::new("unsupported", "this SFTP server does not support durable uploads (fsync); disable Durable writes to transfer without it", false));
        }
        let _target_lock = job.lock_target(&item).await?;
        let checkpoint = job.checkpoint(&key);
        let (source, input) = if item.upload {
            let offset = checkpoint.as_ref().map_or(0, |cp| cp.offset);
            let path = item.local.clone();
            let (signature, reader) = tokio::task::spawn_blocking(move || open_upload(Path::new(&path), offset))
                .await.map_err(Failure::local)??;
            job.control.check()?;
            (signature, CopySource::Upload(reader))
        } else {
            let (signature, contents) = remote
                .inspect_file(&item.remote, &job.control, true)
                .await?
                .ok_or_else(|| Failure::conflict("source disappeared"))?;
            (signature, CopySource::Download(contents))
        };
        // Waiting for one of the two large-file slots is a local wait, not a
        // request: on a slow link the files ahead of it legitimately transfer
        // for minutes, and a fixed operation deadline here failed this file
        // while the job was making progress. Pause and cancel still interrupt
        // the wait.
        let _large = if source.size >= 16 * 1024 * 1024 {
            Some(tokio::select! {
                _ = job.control.stopped() => { job.control.check()?; unreachable!() },
                permit = large.acquire() => permit.map_err(Failure::network)?,
            })
        } else {
            None
        };
        // Whether this run resumes a journaled file or starts a fresh one,
        // and whether that fresh file journals only its start and its end.
        let resumed = checkpoint.is_some();
        let mut coalesced = false;
        let mut cp = if let Some(cp) = checkpoint {
            if cp.source != source {
                return Err(Failure::conflict(format!(
                    "source changed; start a new transfer: {}",
                    item.local
                )));
            }
            cp
        } else {
            let original = if item.upload {
                // Planning listed the destination's parent; a name the
                // listing does not hold needs no probe of its own.
                if remote.listing_shows_absent(&item.remote) {
                    None
                } else {
                    remote.signature(&item.remote, &job.control).await?
                }
            } else {
                local::target_signature(Path::new(&item.local))?
            };
            let (temporary, backup) = if item.upload {
                let parent = item.remote.rsplit_once('/').map(|v| v.0).unwrap_or(".");
                (
                    format!("{parent}/.edgeterm-{key}.part"),
                    format!("{parent}/.edgeterm-{key}.backup"),
                )
            } else {
                (
                    local::sibling(Path::new(&item.local), &key, "part")?
                        .to_string_lossy()
                        .into(),
                    String::new(),
                )
            };
            // Below the 4 MiB prefix interval only EOF and commit intent
            // can be skipped. Bound crash replay to 1 MiB per new file.
            // Overwrites and resumes always persist each transition.
            coalesced = original.is_none() && source.size <= 1024 * 1024;
            if coalesced && !item.upload && Path::new(&temporary).try_exists()? {
                return Err(Failure::conflict("local partial already exists"));
            }
            let cp = Checkpoint {
                key: key.clone(),
                item: item.clone(),
                source: source.clone(),
                original,
                temporary,
                backup,
                offset: 0,
                prefix_hash: local::digest(&[]),
                complete: false,
                committing: false,
                // Ownership is recorded before the partial exists: the
                // exclusive open below can only create it, never adopt one,
                // and a crash can no longer leave an owned `.part` the
                // journal never recorded.
                owns_temporary: item.upload || coalesced,
                owns_backup: false,
            };
            // Persist ownership before creating the partial; unknown partials
            // are never adopted based on their filename or size alone.
            job.save_async(&cp).await?;
            cp
        };
        job.progress(&key, cp.offset, source.size, cp.complete);
        if cp.complete {
            return Ok(());
        }
        let mut handle: Option<String> = None;
        if item.upload {
            if !resumed {
                // The initial checkpoint already carries the claim. A second
                // durable save here would persist precisely the same state.
                let opened = remote
                    .open(
                        &cp.temporary,
                        OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                        &job.control,
                    )
                    .await;
                let h = match opened {
                    Ok(h) => h,
                    Err(error) => {
                        // The exclusive open did not create our partial.
                        cp.owns_temporary = false;
                        job.save_async(&cp).await?;
                        return Err(error);
                    }
                };
                // The write path keeps this handle: closing the placeholder
                // only to reopen it costs two round trips per file.
                handle = Some(h);
            }
        } else if !cp.owns_temporary || !resumed {
            // A coalesced checkpoint already recorded ownership of the
            // partial; the file itself still has to exist before the write
            // path opens it. A resumed partial is left exactly as it is.
            if let Err(error) = local::create_partial(Path::new(&cp.temporary)) {
                if cp.owns_temporary {
                    cp.owns_temporary = false;
                    job.save_async(&cp).await?;
                }
                return Err(error);
            }
            if !cp.owns_temporary {
                cp.owns_temporary = true;
                job.save_async(&cp).await?;
            }
        }
        if cp.committing && recover_commit(job, remote, &mut cp).await? {
            return Ok(());
        }
        match input {
            CopySource::Upload(reader) => upload(job, remote, &mut cp, depth, handle, coalesced, reader).await?,
            CopySource::Download(contents) => download(job, remote, &mut cp, depth, coalesced, contents).await?,
        }
        // A recovery path can finish the file inside the transfer itself: the
        // journal did not record the commit, and the destination already holds
        // exactly the bytes this job wrote.
        if cp.complete {
            return Ok(());
        }
        let current = if item.upload {
            Some(local::signature(Path::new(&item.local))?)
        } else {
            remote.source_signature(&item.remote, &job.control).await?
        };
        if current.as_ref() != Some(&cp.source) {
            return Err(Failure::conflict("source changed during transfer"));
        }
        commit(job, remote, &mut cp, coalesced).await
    }
    .await;
    if let Err(e) = &outcome {
        if !e.stopped() {
            job.failure(
                if item.upload {
                    &item.remote
                } else {
                    &item.local
                },
                e,
            );
        }
    }
    outcome
}

async fn download(
    job: &Job,
    remote: &Remote,
    cp: &mut Checkpoint,
    depth: usize,
    coalesced: bool,
    contents: Option<Vec<u8>>,
) -> TransferResult<()> {
    crate::session::transfer::validate_local_file_target(Path::new(&cp.temporary))
        .map_err(Failure::conflict)?;
    // The partial is gone: either the commit already replaced the target and
    // crashed before journaling the completion, or something removed it. Only
    // the first counts as done — see `recover_renamed_download`.
    if !Path::new(&cp.temporary).try_exists()? {
        if recover_renamed_download(job, remote, cp).await? {
            return Ok(());
        }
        // A crash can also precede the first exclusive create.
        if cp.offset != 0 || local::target_signature(Path::new(&cp.item.local))? != cp.original {
            return Err(Failure::conflict("local partial disappeared"));
        }
        local::create_partial(Path::new(&cp.temporary))?;
    }
    let mut hash = if cp.offset == 0 {
        Context::new(&SHA256)
    } else {
        local::prefix_async(Path::new(&cp.temporary), cp.offset, &job.control).await?
    };
    if local::hex(hash.clone().finish().as_ref()) != cp.prefix_hash {
        return Err(Failure::conflict("local partial content changed"));
    }
    if cp.offset > 0 {
        // The remote half of the same prefix. Without this, a source rewritten
        // in place inside the bytes already on disk is spliced onto them: the
        // commit's size, second-resolution mtime and head/tail sample all
        // still agree, so the mixed file is committed as a success. The upload
        // direction already re-reads its own partial this way.
        job.phase("verifying resume prefix");
        if remote
            .hash(&cp.item.remote, cp.offset, &job.control)
            .await?
            != cp.prefix_hash
        {
            return Err(Failure::conflict("source prefix changed"));
        }
    }
    let mut target = tokio::fs::OpenOptions::new()
        .write(true)
        .open(&cp.temporary)
        .await?;
    target.set_len(cp.offset).await?;
    target.seek(std::io::SeekFrom::Start(cp.offset)).await?;
    let handle = if contents.is_none() {
        Some(
            remote
                .open(&cp.item.remote, OpenFlags::READ, &job.control)
                .await?,
        )
    } else {
        None
    };
    let result = async {
        if let Some(bytes) = contents {
            // The sample has already crossed the wire and drawn from the
            // job's rate budget. Only the unconfirmed suffix is written.
            let remaining = bytes
                .get(cp.offset as usize..)
                .ok_or_else(|| Failure::conflict("checkpoint exceeds source size"))?;
            job.control
                .run(async { target.write_all(remaining).await.map_err(Failure::from) })
                .await?;
            hash.update(remaining);
            cp.offset = cp.source.size;
            job.progress(&cp.key, cp.offset, cp.source.size, false);
        }
        let mut reads = FuturesOrdered::new();
        let mut next = cp.offset;
        let mut saved = cp.offset;
        loop {
            while reads.len() < depth && next < cp.source.size {
                let length = (cp.source.size - next).min(remote.read_len as u64) as usize;
                let offset = next;
                let handle = handle.as_deref().expect("unsampled download has a handle");
                reads.push_back(async move {
                    let permit = remote.buffer(&job.control).await?;
                    let bytes = remote.read(handle, offset, length, &job.control).await?;
                    Ok::<_, Failure>((bytes, permit))
                });
                next += length as u64;
            }
            let Some(answer) = reads.next().await else {
                break;
            };
            let (bytes, permit) = answer?;
            job.control
                .run(async { target.write_all(&bytes).await.map_err(Failure::from) })
                .await?;
            hash.update(&bytes);
            cp.offset += bytes.len() as u64;
            drop(bytes);
            drop(permit);
            job.progress(&cp.key, cp.offset, cp.source.size, false);
            // The final sync_all and checkpoint below cover the last chunk,
            // including files ending exactly on a checkpoint boundary.
            if cp.offset < cp.source.size && cp.offset - saved >= 4 * 1024 * 1024 {
                job.control
                    .run(async { target.sync_data().await.map_err(Failure::from) })
                    .await?;
                cp.prefix_hash = local::hex(hash.clone().finish().as_ref());
                if !coalesced {
                    job.save_async(cp).await?;
                }
                #[cfg(test)]
                tests::interrupt_at("prefix");
                saved = cp.offset;
            }
        }
        // Empty files need a durable checkpoint as well.
        job.control
            .run(async { target.sync_all().await.map_err(Failure::from) })
            .await?;
        cp.prefix_hash = local::hex(hash.finish().as_ref());
        if !coalesced {
            job.save_async(cp).await
        } else {
            Ok(())
        }
    }
    .await;
    if let Some(handle) = handle {
        remote.close(&handle).await;
    }
    result
}

async fn upload(
    job: &Job,
    remote: &Remote,
    cp: &mut Checkpoint,
    depth: usize,
    fresh_handle: Option<String>,
    coalesced: bool,
    source: UploadReader,
) -> TransferResult<()> {
    let hash = if cp.offset == 0 {
        Context::new(&SHA256)
    } else {
        local::prefix_async(Path::new(&cp.item.local), cp.offset, &job.control).await?
    };
    if local::hex(hash.clone().finish().as_ref()) != cp.prefix_hash {
        return Err(Failure::conflict("source prefix changed"));
    }
    // A handle from this run's placeholder open proves the partial is a
    // fresh, zero-length file this job owns; re-statting it and truncating
    // it back to the offset it was created at would both be extra round
    // trips on every small-file upload.
    let fresh = fresh_handle.is_some() && cp.offset == 0;
    let handle = match fresh_handle {
        Some(h) if cp.offset == 0 => h,
        _ => {
            match remote.attrs(&cp.temporary, &job.control).await? {
                Some(meta) => {
                    // A partial this job never claimed is not a resume: at
                    // offset zero nothing has been written, so appending to a
                    // file somebody else put there would truncate it.
                    if !cp.owns_temporary && cp.offset == 0 {
                        return Err(Failure::conflict(
                            "a partial this job does not own is already there",
                        ));
                    }
                    if meta.is_symlink() || meta.is_dir() || meta.size.unwrap_or(0) < cp.offset {
                        return Err(Failure::conflict("remote partial is invalid"));
                    }
                    if cp.offset > 0 {
                        job.phase("verifying resume prefix");
                        if remote.hash(&cp.temporary, cp.offset, &job.control).await?
                            != cp.prefix_hash
                        {
                            return Err(Failure::conflict("remote partial checkpoint changed"));
                        }
                    }
                    remote
                        .open(&cp.temporary, OpenFlags::WRITE, &job.control)
                        .await?
                }
                None => {
                    // The partial is gone. Either this job already renamed it
                    // into place and crashed before journaling the completion —
                    // the destination then holds exactly the bytes this job
                    // wrote, see `recover_renamed_partial` — or nothing here was
                    // ever written.
                    if recover_renamed_partial(job, remote, cp).await? {
                        return Ok(());
                    }
                    // Ownership is journalled before the placeholder is created,
                    // so a first open that failed on a retryable error leaves a
                    // checkpoint naming a partial that does not exist; refusing
                    // here would turn one transient fault into a permanent
                    // conflict. Starting over is safe at offset zero, and
                    // EXCLUDE keeps the create-only rule, so a file that
                    // appeared meanwhile is never adopted.
                    if cp.offset != 0 {
                        return Err(Failure::conflict("remote partial disappeared"));
                    }
                    // The destination may hold something only in two shapes:
                    // nothing, or the file this job set out to replace. An
                    // overwrite upload always starts with the latter, and
                    // refusing it would turn the ordinary case into a
                    // permanent conflict; anything else belongs to someone
                    // else, and starting over would put this job's bytes in
                    // its place.
                    if remote.signature(&cp.item.remote, &job.control).await? != cp.original {
                        return Err(Failure::conflict("remote partial disappeared"));
                    }
                    // Recreating is creating: the claim has to be back before
                    // the file exists, or cleanup skips what is now this job's.
                    if !cp.owns_temporary {
                        cp.owns_temporary = true;
                        job.save_async(&cp).await?;
                    }
                    let opened = remote
                        .open(
                            &cp.temporary,
                            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                            &job.control,
                        )
                        .await;
                    match opened {
                        Ok(handle) => handle,
                        Err(error) => {
                            if cp.owns_temporary {
                                cp.owns_temporary = false;
                                let _ = job.save_async(&cp).await;
                            }
                            return Err(error);
                        }
                    }
                }
            }
        }
    };
    let result = async {
        if !fresh {
            // Resume: drop any unconfirmed tail beyond the checkpointed
            // prefix before appending to it.
            remote
                .exchange(&job.control, async {
                    remote
                        .raw
                        .fsetstat(
                            &handle,
                            FileAttributes {
                                size: Some(cp.offset),
                                ..FileAttributes::empty()
                            },
                        )
                        .await
                        .map(|_| ())
                        .map_err(Failure::from)
                })
                .await?;
        }
        // Only writes ride this pipeline. Each write future is lazy — it
        // charges the pacer and takes its request permit when first polled
        // — so a close queued beside them could be polled and sent while
        // earlier writes were still waiting for budget or a permit, and a
        // real sftp-server then fails the late writes against a closed
        // handle. The close (and the durable fsync) therefore run only
        // after every write above has been acknowledged.
        let mut writes = upload_chunks(
            job,
            remote,
            &handle,
            source,
            cp.offset..cp.source.size,
            hash,
            depth,
        );
        let mut saved = cp.offset;
        while let Some((end, prefix, permit)) = writes.try_next().await? {
            // try_buffered only advances after all preceding ACKs, even
            // if the server acknowledged later offsets first.
            cp.offset = end;
            drop(permit);
            job.progress(&cp.key, cp.offset, cp.source.size, false);
            if cp.offset - saved >= 4 * 1024 * 1024 || cp.offset == cp.source.size {
                cp.prefix_hash = local::hex(prefix.finish().as_ref());
                if !coalesced {
                    job.save_async(cp).await?;
                }
                saved = cp.offset;
            }
        }
        // fsync waits for the server's disk on every file; it is opt-in so
        // small-file batches are not paced by it. Unsupported servers are
        // rejected before writing; never silently weaken this option.
        if job.options.durable {
            remote
                .exchange(&job.control, async {
                    remote
                        .raw
                        .fsync(&handle)
                        .await
                        .map(|_| ())
                        .map_err(Failure::from)
                })
                .await?;
        }
        remote
            .exchange(&job.control, async {
                remote
                    .raw
                    .close(&handle)
                    .await
                    .map(|_| ())
                    .map_err(Failure::from)
            })
            .await?;
        // Every nonempty write loop saved the final acknowledged prefix
        // before fsync/close. Empty files and fully resumed files already
        // have that prefix in their initial or recovered checkpoint.
        Ok(())
    }
    .await;
    if result.is_err() {
        remote.close(&handle).await;
    }
    result
}

/// Hash in source order before giving the buffer to SFTP. Only a small
/// digest state travels back through the ordered ACK queue. Keep the slot
/// until consumption, even for replies buffered behind an earlier offset.
fn upload_chunks<'a>(
    job: &'a Job,
    remote: &'a Remote,
    handle: &'a str,
    source: impl AsyncRead + Unpin + Send + 'a,
    range: std::ops::Range<u64>,
    hash: Context,
    depth: usize,
) -> stream::BoxStream<'a, TransferResult<(u64, Context, OwnedSemaphorePermit)>> {
    let size = range.end;
    stream::try_unfold(
        (source, range.start, hash),
        move |(mut source, offset, mut hash)| async move {
            if offset == size {
                return Ok::<_, Failure>(None);
            }
            #[cfg(test)]
            let waiting = Instant::now();
            let permit = remote.buffer(&job.control).await?;
            #[cfg(test)]
            local::save_counts::record_wait(&job.directory, "buffer", waiting);
            #[cfg(test)]
            let reading = Instant::now();
            let length = (size - offset).min(remote.write_len as u64) as usize;
            let mut bytes = vec![0; length];
            job.control
                .run(async {
                    source
                        .read_exact(&mut bytes)
                        .await
                        .map(|_| ())
                        .map_err(Failure::from)
                })
                .await?;
            hash.update(&bytes);
            #[cfg(test)]
            local::save_counts::record_wait(&job.directory, "read_hash", reading);
            Ok(Some((
                (offset, bytes, hash.clone(), permit),
                (source, offset + length as u64, hash),
            )))
        },
    )
    .boxed()
    .map_ok(move |(offset, bytes, prefix, permit)| {
        async move {
            let end = offset + bytes.len() as u64;
            #[cfg(test)]
            let writing = Instant::now();
            remote.write(handle, offset, bytes, job).await?;
            #[cfg(test)]
            local::save_counts::record_wait(&job.directory, "write", writing);
            Ok((end, prefix, permit))
        }
        .boxed()
    })
    .try_buffered(depth)
    .boxed()
}

/// A coalesced journal does not record the commit, so a retry can find the
/// partial renamed away with the completion unsaved. The job counts the file
/// as done when the destination holds exactly the bytes this job wrote: the
/// same size and the same digest as the local source. Anything else — a
/// destination that never appeared, a different size, different bytes — is
/// `false`, and the caller reports the partial as disappeared.
async fn recover_renamed_partial(
    job: &Job,
    remote: &Remote,
    cp: &mut Checkpoint,
) -> TransferResult<bool> {
    let Some(meta) = remote.attrs(&cp.item.remote, &job.control).await? else {
        return Ok(false);
    };
    if meta.is_symlink() || meta.is_dir() || meta.size != Some(cp.source.size) {
        return Ok(false);
    }
    verify_renamed_file(job, remote, cp).await
}

/// The download side of `recover_renamed_partial`: the local partial is gone,
/// so the file counts as done when the local destination already holds the
/// source's bytes.
async fn recover_renamed_download(
    job: &Job,
    remote: &Remote,
    cp: &mut Checkpoint,
) -> TransferResult<bool> {
    let Ok(meta) = std::fs::symlink_metadata(&cp.item.local) else {
        return Ok(false);
    };
    if !meta.is_file() || meta.len() != cp.source.size {
        return Ok(false);
    }
    verify_renamed_file(job, remote, cp).await
}

async fn verify_renamed_file(
    job: &Job,
    remote: &Remote,
    cp: &mut Checkpoint,
) -> TransferResult<bool> {
    let context =
        local::prefix_async(Path::new(&cp.item.local), cp.source.size, &job.control).await?;
    let digest = local::hex(context.finish().as_ref());
    if remote
        .hash(&cp.item.remote, cp.source.size, &job.control)
        .await?
        != digest
    {
        return Ok(false);
    }
    cp.prefix_hash = digest;
    cp.offset = cp.source.size;
    cp.owns_temporary = false;
    cp.complete = true;
    job.save_async(cp).await?;
    job.progress(&cp.key, cp.source.size, cp.source.size, true);
    Ok(true)
}

async fn recover_commit(job: &Job, remote: &Remote, cp: &mut Checkpoint) -> TransferResult<bool> {
    if cp.item.upload {
        if remote.attrs(&cp.temporary, &job.control).await?.is_some() {
            return Ok(false);
        }
        if remote
            .attrs(&cp.item.remote, &job.control)
            .await?
            .and_then(|m| m.size)
            != Some(cp.source.size)
            || remote
                .hash(&cp.item.remote, cp.source.size, &job.control)
                .await?
                != cp.prefix_hash
        {
            return Err(Failure::conflict(
                "cannot verify the result of the interrupted remote commit",
            ));
        }
    } else {
        if Path::new(&cp.temporary).exists() {
            return Ok(false);
        }
        if std::fs::metadata(&cp.item.local)?.len() != cp.source.size
            || local::hex(
                local::prefix_async(Path::new(&cp.item.local), cp.source.size, &job.control)
                    .await?
                    .finish()
                    .as_ref(),
            ) != cp.prefix_hash
        {
            return Err(Failure::conflict(
                "cannot verify the result of the interrupted local commit",
            ));
        }
    }
    remove_backup(remote, cp, &job.control).await?;
    cp.complete = true;
    job.save_async(cp).await?;
    job.progress(&cp.key, cp.source.size, cp.source.size, true);
    Ok(true)
}

async fn commit(
    job: &Job,
    remote: &Remote,
    cp: &mut Checkpoint,
    coalesced: bool,
) -> TransferResult<()> {
    job.control.check()?;
    // A recovery path can mark the file complete inside the transfer itself.
    if cp.complete {
        return Ok(());
    }
    job.phase("committing");
    if cp.item.upload {
        let current = remote.signature(&cp.item.remote, &job.control).await?;
        // When nothing was ever moved out of the way, no backup can exist
        // and the lookup would only cost a round trip per file.
        let backup = if cp.original.is_none() && !cp.owns_backup {
            None
        } else {
            remote.signature(&cp.backup, &job.control).await?
        };
        let recovering_backup = cp.committing
            && cp.owns_backup
            && current.is_none()
            && backup == cp.original
            && backup.is_some();
        if !recovering_backup && current != cp.original {
            return Err(Failure::conflict(
                "remote destination changed during transfer",
            ));
        }
        // Preserve the destination's permission bits when replacing it. A
        // destination that never existed has nothing to preserve, so the
        // stat is skipped entirely on the fresh-upload fast path.
        if cp.original.is_some() || recovering_backup {
            if let Some(meta) = remote
                .attrs(
                    if recovering_backup {
                        &cp.backup
                    } else {
                        &cp.item.remote
                    },
                    &job.control,
                )
                .await?
            {
                if let Some(permissions) = meta.permissions {
                    remote
                        .exchange(&job.control, async {
                            remote
                                .raw
                                .setstat(
                                    &cp.temporary,
                                    FileAttributes {
                                        permissions: Some(permissions),
                                        ..FileAttributes::empty()
                                    },
                                )
                                .await
                                .map(|_| ())
                                .map_err(Failure::from)
                        })
                        .await?;
                }
            }
        }
        cp.committing = true;
        // A coalesced journal does not record the commit: a crash before the
        // rename is redone from scratch, and a crash after it is recognised
        // by the destination holding this job's bytes (see
        // `recover_renamed_partial`).
        if !coalesced {
            job.save_async(cp).await?;
        }
        // A destination that did not exist when the transfer started must not
        // be replaced by anything that appears before the rename. posix-rename
        // overwrites, so the check above would leave a window; the plain
        // rename refuses an existing target. Replacing a file this transfer
        // saw (or recovering its backup) still uses posix-rename.
        let fresh = cp.original.is_none() && !recovering_backup;
        if !fresh && remote.extensions.contains_key("posix-rename@openssh.com") {
            let mut data = Vec::new();
            for path in [&cp.temporary, &cp.item.remote] {
                data.extend_from_slice(&(path.len() as u32).to_be_bytes());
                data.extend_from_slice(path.as_bytes());
            }
            remote
                .exchange(&job.control, async {
                    match remote
                        .raw
                        .extended("posix-rename@openssh.com", data)
                        .await?
                    {
                        Packet::Status(s) if s.status_code == StatusCode::Ok => Ok(()),
                        Packet::Status(s) => Err(Error::Status(s).into()),
                        _ => Err(Failure::new("protocol", "invalid rename response", false)),
                    }
                })
                .await?;
        } else {
            if current.is_some() {
                if backup.is_some() {
                    return Err(Failure::conflict("remote backup already exists"));
                }
                cp.owns_backup = true;
                job.save_async(cp).await?;
                remote
                    .exchange(&job.control, async {
                        remote
                            .raw
                            .rename(&cp.item.remote, &cp.backup)
                            .await
                            .map(|_| ())
                            .map_err(Failure::from)
                    })
                    .await?;
            }
            // Do not cancel between the two renames: finish or restore the old
            // file. A silent server still bounds the wait (see `committed`).
            if let Err(e) = remote
                .committed(async {
                    remote
                        .raw
                        .rename(&cp.temporary, &cp.item.remote)
                        .await
                        .map(|_| ())
                        .map_err(Failure::from)
                })
                .await
            {
                if current.is_some() || recovering_backup {
                    let target_missing = remote
                        .committed(async {
                            match remote.raw.lstat(&cp.item.remote).await {
                                Err(Error::Status(s))
                                    if s.status_code == StatusCode::NoSuchFile =>
                                {
                                    Ok(true)
                                }
                                _ => Ok(false),
                            }
                        })
                        .await
                        .unwrap_or(false);
                    if target_missing {
                        let _ = remote
                            .committed(async {
                                remote
                                    .raw
                                    .rename(&cp.backup, &cp.item.remote)
                                    .await
                                    .map(|_| ())
                                    .map_err(Failure::from)
                            })
                            .await;
                    }
                }
                // A refused rename of a fresh upload usually means the target
                // appeared meanwhile; say so instead of a bare server error.
                if fresh && remote.attrs(&cp.item.remote, &job.control).await?.is_some() {
                    return Err(Failure::conflict(
                        "remote destination changed during transfer",
                    ));
                }
                return Err(e);
            }
        }
        remove_backup(remote, cp, &job.control).await?;
        cp.complete = true;
        job.save_async(cp).await?;
    } else {
        if local::target_signature(Path::new(&cp.item.local))? != cp.original {
            return Err(Failure::conflict(
                "local destination changed during transfer",
            ));
        }
        if cp.original.is_some() {
            std::fs::set_permissions(
                &cp.temporary,
                std::fs::metadata(&cp.item.local)?.permissions(),
            )?;
        }
        cp.committing = true;
        if !coalesced {
            job.save_async(cp).await?;
        }
        #[cfg(test)]
        tests::interrupt_at("before-rename");
        local::replace(Path::new(&cp.temporary), Path::new(&cp.item.local))?;
        #[cfg(test)]
        tests::interrupt_at("after-rename");
        cp.complete = true;
        job.save_async(cp).await?;
    }
    job.progress(&cp.key, cp.source.size, cp.source.size, true);
    Ok(())
}

/// Removes the local partial behind each checkpoint, returning the ones that
/// are really gone and how many could not be removed.
///
/// One file the OS will not release must not strand the rest of the batch: the
/// failure is counted, and its checkpoint keeps `owns_temporary`, so the journal
/// still records a partial that is really there. A file that is already gone
/// counts as cleaned.
pub(super) fn remove_local_partials(
    checkpoints: Vec<Checkpoint>,
    remove: impl Fn(&Path) -> std::io::Result<()>,
) -> (Vec<Checkpoint>, usize) {
    let mut cleaned = Vec::new();
    let mut failed = 0;
    for mut cp in checkpoints {
        match remove(Path::new(&cp.temporary)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => {
                failed += 1;
                continue;
            }
        }
        cp.owns_temporary = false;
        cleaned.push(cp);
    }
    (cleaned, failed)
}

/// Combines the two halves of a cleanup so neither outcome is dropped: a batch
/// can leave local partials behind *and* fail remotely, and the user has to hear
/// about both to know what is still on disk.
pub(super) fn combine_cleanup(
    local_failures: usize,
    remote: TransferResult<()>,
) -> TransferResult<()> {
    match (remote, local_failures) {
        (Ok(()), 0) => Ok(()),
        (Ok(()), count) => Err(Failure::local(format!(
            "{count} local partial file(s) could not be removed; they are retained in the transfer journal"
        ))),
        (Err(error), 0) => Err(error),
        (Err(error), count) => Err(Failure::local(format!(
            "{error}; {count} local partial file(s) are also still on disk"
        ))),
    }
}

pub async fn cleanup(job: &Job) -> TransferResult<()> {
    let checkpoints: Vec<_> = job.checkpoints.lock().values().cloned().collect();
    let mut remote_paths = Vec::new();
    let mut local_paths = Vec::new();
    for cp in checkpoints {
        if cp.complete || !cp.owns_temporary {
            continue;
        }
        if cp.item.upload {
            remote_paths.push(cp);
        } else {
            local_paths.push(cp);
        }
    }
    // `remove_file` is generic over `AsRef<Path>`; naming the path pins it to the
    // signature the helper takes.
    let (cleaned, local_failures) =
        remove_local_partials(local_paths, |path| std::fs::remove_file(path));
    for cp in cleaned {
        job.save_async(&cp).await?;
    }
    if remote_paths.is_empty() {
        return combine_cleanup(local_failures, Ok(()));
    }
    // Cancellation never starts a new authentication conversation just to clean
    // a partial. Retain the journal and report the exact cleanup limitation.
    let current = job
        .app
        .as_ref()
        .and_then(|app| app.state::<AppState>().ssh_transports.get(&job.session_id));
    let transport = current
        .or_else(|| job.transport.lock().clone())
        .ok_or_else(|| {
            Failure::local("remote partials retained; reconnect and cancel again to clean them")
        })?;
    let remote_outcome = tokio::time::timeout(Duration::from_secs(5), async {
        let stream = transport
            .transfer_channel()
            .await
            .map_err(Failure::network)?;
        let raw = RawSftpSession::new(stream);
        raw.set_timeout(3);
        let extensions = raw.init().await?.extensions;
        let remote = Remote {
            raw,
            extensions,
            read_len: 31 * 1024,
            write_len: 31 * 1024,
            files: 1,
            requests: Arc::new(Semaphore::new(8)),
            buffers: Arc::new(Semaphore::new(8)),
            readback: 8,
            // Cleanup only removes partials; it reads no file content, and
            // a stopped job's control would interrupt any paced wait anyway.
            pacer: None,
            listings: Default::default(),
            last_response: Mutex::new(Instant::now()),
            idle_timeout: IDLE_TIMEOUT,
            transport: Some(transport),
        };
        cleanup_remote(&remote, remote_paths, Some(job)).await
    })
    .await
    .unwrap_or_else(|_| {
        Err(Failure::local(
            "remote cleanup timed out; partial paths are retained in the transfer journal",
        ))
    });
    combine_cleanup(local_failures, remote_outcome)
}

async fn remove_backup(
    remote: &Remote,
    cp: &mut Checkpoint,
    control: &Control,
) -> TransferResult<()> {
    if cp.owns_backup {
        if let Some(backup) = remote.signature(&cp.backup, control).await? {
            if Some(backup) != cp.original {
                return Err(Failure::conflict(
                    "backup changed; retained for manual recovery",
                ));
            }
            remote
                .exchange(control, async {
                    remote
                        .raw
                        .remove(&cp.backup)
                        .await
                        .map(|_| ())
                        .map_err(Failure::from)
                })
                .await?;
        }
        cp.owns_backup = false;
    }
    Ok(())
}

async fn cleanup_remote(
    remote: &Remote,
    checkpoints: Vec<Checkpoint>,
    job: Option<&Job>,
) -> TransferResult<()> {
    let control = Control::default();
    let mut failures: Vec<String> = Vec::new();
    for mut cp in checkpoints {
        if cp.committing && cp.owns_backup {
            let current = remote.signature(&cp.item.remote, &control).await?;
            if current.is_none() {
                if remote.signature(&cp.backup, &control).await? != cp.original
                    || cp.original.is_none()
                {
                    return Err(Failure::conflict(
                        "cannot verify the original backup; retained for manual recovery",
                    ));
                }
                remote
                    .exchange(&control, async {
                        remote
                            .raw
                            .rename(&cp.backup, &cp.item.remote)
                            .await
                            .map(|_| ())
                            .map_err(Failure::from)
                    })
                    .await?;
                cp.owns_backup = false;
            } else if current != cp.original
                && (current.as_ref().map(|s| s.size) != Some(cp.source.size)
                    || remote
                        .hash(&cp.item.remote, cp.source.size, &control)
                        .await?
                        != cp.prefix_hash)
            {
                return Err(Failure::conflict(
                    "destination changed during commit; backup and partial retained",
                ));
            }
            remove_backup(remote, &mut cp, &control).await?;
        }
        let removed = remote
            .exchange(&control, async {
                match remote.raw.remove(&cp.temporary).await {
                    Ok(_) => Ok(()),
                    Err(Error::Status(s)) if s.status_code == StatusCode::NoSuchFile => Ok(()),
                    Err(e) => Err(e.into()),
                }
            })
            .await;
        // One partial the server will not release must not strand the rest:
        // the journal keeps owning it, so the next cleanup tries it again.
        if let Err(error) = removed {
            failures.push(format!("{}: {error}", cp.temporary));
            continue;
        }
        cp.owns_temporary = false;
        if let Some(job) = job {
            if let Err(error) = job.save_async(&cp).await {
                failures.push(format!("{}: {error}", cp.temporary));
            }
        }
    }
    if failures.is_empty() {
        return Ok(());
    }
    Err(Failure::local(format!(
        "could not remove {} remote partial(s): {}",
        failures.len(),
        failures.join("; ")
    )))
}
