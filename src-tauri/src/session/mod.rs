pub mod auth;
pub mod cwd;
pub mod encoding;
pub mod exec;
#[cfg(all(test, windows))]
mod fixed_input_tests;
pub mod ftp;
pub mod history;
pub mod local;
pub mod locale;
pub mod output;
pub(crate) mod proxy;
pub mod recording;
pub mod reuse;
pub mod serial;
pub mod ssh;
mod start_directory;
pub mod telnet;
pub mod transfer;

use std::collections::HashMap;
use std::sync::Arc;

use encoding_rs::Encoding;
use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, oneshot, watch};

use self::output::{OutputChannel, OUTPUT_CHUNK};
use self::recording::Recorder;
use crate::error::{AppError, Result};
use crate::model::{DirListing, FileEntry, SessionInfo, SessionKind, SessionProfile};

pub const EVENT_STATE: &str = "session:state";

pub enum SftpRequest {
    Home,
    List {
        path: String,
    },
    ListLimited {
        path: String,
        limit: usize,
    },
    /// Read-only Filer image bytes on its already-initialized SFTP subsystem.
    /// The caller independently validates format and pixel dimensions.
    ReadPreview {
        path: String,
        limit: usize,
    },
    Mkdir {
        path: String,
    },
    /// Creates an empty file, refusing to touch one that already exists.
    CreateFile {
        path: String,
    },
    Remove {
        path: String,
        is_dir: bool,
        /// Set only after the user confirmed that a folder's contents go with
        /// it. Without it a folder must be empty, exactly as before.
        recursive: bool,
    },
    Chmod {
        path: String,
        mode: u32,
    },
    Rename {
        from: String,
        to: String,
    },
}

#[derive(Debug)]
pub enum SftpResponse {
    Listing(DirListing),
    Path(String),
    Bytes(Vec<u8>),
    Done,
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub transferred: u64,
    pub total: u64,
}

pub enum SessionCommand {
    Write(Vec<u8>),
    /// Binary protocol data that needs transport-level backpressure. The
    /// owner resolves `reply` only after the bytes have actually been written
    /// to the PTY, SSH channel, or serial port.
    WriteConfirmed {
        data: Vec<u8>,
        reply: oneshot::Sender<Result<()>>,
    },
    Resize {
        cols: u16,
        rows: u16,
    },
    Sftp {
        request: SftpRequest,
        reply: oneshot::Sender<Result<SftpResponse>>,
    },
    /// The working directory of the shell's foreground job, for the Filer.
    /// Local sessions ask the OS, SSH sessions ask the server; see `cwd`.
    QueryCwd {
        reply: oneshot::Sender<Result<String>>,
    },
    Close,
}

pub struct SessionHandle {
    /// The output stream UUID also names this particular connection for input.
    pub generation: String,
    pub info: SessionInfo,
    pub tx: mpsc::UnboundedSender<SessionCommand>,
    /// What the session's bytes are in; keyboard text is encoded to it by
    /// `write_text` (see `encoding`).
    pub encoding: &'static Encoding,
    /// Serial sessions use a blocking owner thread. Joining it during close
    /// guarantees that the OS device handle is gone before the command returns.
    pub owner_thread: Option<std::thread::JoinHandle<()>>,
}

/// The session starts that have not registered a `SessionHandle` yet, keyed by
/// the id the frontend minted. A close can then stop a handshake that would
/// otherwise run out its own deadline — 30 s per SSH hop — while the tab is
/// already gone.
type OpeningAttempts = Arc<Mutex<HashMap<String, Arc<watch::Sender<bool>>>>>;

#[derive(Default)]
pub struct SessionManager {
    sessions: Mutex<HashMap<String, SessionHandle>>,
    /// Attempts still dialling and authenticating; see [`SessionOpenGuard`].
    opening: OpeningAttempts,
}

impl SessionManager {
    pub fn insert(&self, handle: SessionHandle) {
        self.sessions.lock().insert(handle.info.id.clone(), handle);
    }

    pub fn remove(&self, id: &str) -> Option<SessionHandle> {
        self.sessions.lock().remove(id)
    }

    /// Registers a session start before anything is dialled, so `close_session`
    /// can stop it while its handshake is still in flight. A previous start
    /// under the same id — a reconnect racing the attempt it replaces — is
    /// cancelled too: only one attempt may dial for one id.
    pub fn begin_open(&self, id: &str) -> SessionOpenGuard {
        let (sender, receiver) = watch::channel(false);
        let sender = Arc::new(sender);
        let replaced = self.opening.lock().insert(id.to_string(), sender.clone());
        if let Some(previous) = replaced {
            previous.send_replace(true);
        }
        SessionOpenGuard {
            opening: self.opening.clone(),
            id: id.to_string(),
            sender,
            cancelled: receiver,
        }
    }

    /// Stops a session start that has not finished, if one is still running
    /// under `id`. A close names a tab that may only be *connecting*, and that
    /// attempt has no `SessionHandle` to remove.
    pub fn cancel_open(&self, id: &str) {
        // The registration is cloned out before it is signalled, so a woken
        // attempt never runs under this lock.
        let attempt = self.opening.lock().get(id).cloned();
        if let Some(attempt) = attempt {
            attempt.send_replace(true);
        }
    }

    /// Stops a session start that has not finished and takes the live handle,
    /// if there is one: one close has to reach a tab that is still connecting
    /// as well as one that already registered. The caller sends the `Close`
    /// command and does the rest of the per-session cleanup, which belongs to
    /// the command layer's other stores.
    pub fn close(&self, id: &str) -> Option<SessionHandle> {
        self.cancel_open(id);
        self.remove(id)
    }

    /// A live owner may accept new session-scoped work. Already-registered
    /// background work has its own lifetime and does not consult this probe.
    pub fn is_open(&self, id: &str) -> bool {
        self.sessions
            .lock()
            .get(id)
            .is_some_and(|handle| !handle.tx.is_closed())
    }

    pub fn list(&self) -> Vec<SessionInfo> {
        self.sessions
            .lock()
            .values()
            .map(|h| h.info.clone())
            .collect()
    }

    pub fn send(&self, id: &str, cmd: SessionCommand) -> Result<()> {
        let guard = self.sessions.lock();
        Self::dispatch(Self::handle(&guard, id)?, cmd)
    }

    /// Keyboard and paste text, encoded the way the session expects it.
    pub fn write_text<'a>(
        &self,
        id: &str,
        text: impl Into<std::borrow::Cow<'a, str>>,
    ) -> Result<()> {
        let guard = self.sessions.lock();
        let handle = Self::handle(&guard, id)?;
        let bytes = encoding::encode_input(handle.encoding, text);
        Self::dispatch(handle, SessionCommand::Write(bytes))
    }

    /// Validate the entire reviewed set before queueing the first write. Reconnect
    /// cannot swap a handle between validation and dispatch. The owner can still
    /// exit mid-dispatch, so callers must never retry the batch on failure.
    pub fn write_fixed(&self, targets: &[(String, String)], text: &str) -> Result<()> {
        let guard = self.sessions.lock();
        let mut seen = std::collections::HashSet::new();
        if targets.is_empty() {
            return Err(AppError::new("no fixed recipients"));
        }
        for (id, generation) in targets {
            let handle = Self::handle(&guard, id)?;
            if generation.is_empty()
                || handle.generation != *generation
                || handle.tx.is_closed()
                || !seen.insert(id)
            {
                return Err(AppError::new("fixed recipient changed or unavailable"));
            }
        }
        for (id, _) in targets {
            let handle = Self::handle(&guard, id)?;
            let bytes = encoding::encode_input(handle.encoding, text);
            Self::dispatch(handle, SessionCommand::Write(bytes))?;
        }
        Ok(())
    }

    fn handle<'a>(
        guard: &'a HashMap<String, SessionHandle>,
        id: &str,
    ) -> Result<&'a SessionHandle> {
        guard
            .get(id)
            .ok_or_else(|| AppError::new(format!("session {id} is not open")))
    }

    fn dispatch(handle: &SessionHandle, cmd: SessionCommand) -> Result<()> {
        handle
            .tx
            .send(cmd)
            .map_err(|_| AppError::new(format!("session {} has terminated", handle.info.id)))
    }

    /// Sends one bounded binary chunk and waits until the owning session has
    /// actually written it. Unlike the ordinary keyboard-input path, this
    /// applies backpressure so a large protocol transfer cannot accumulate in
    /// the unbounded command channel.
    pub async fn write_confirmed(&self, id: &str, data: Vec<u8>) -> Result<()> {
        let (reply, response) = oneshot::channel();
        self.send(id, SessionCommand::WriteConfirmed { data, reply })?;
        response
            .await
            .map_err(|_| AppError::new(format!("session {id} closed before writing binary data")))?
    }

    /// Round-trips an SFTP request through the owning session task.
    pub async fn sftp(&self, id: &str, request: SftpRequest) -> Result<SftpResponse> {
        let (reply, rx) = oneshot::channel();
        self.send(id, SessionCommand::Sftp { request, reply })?;
        rx.await
            .map_err(|_| AppError::new("session closed before the request completed"))?
    }

    /// Round-trips a working-directory query through the owning session.
    pub async fn query_cwd(&self, id: &str) -> Result<String> {
        let (reply, rx) = oneshot::channel();
        self.send(id, SessionCommand::QueryCwd { reply })?;
        rx.await
            .map_err(|_| AppError::new("session closed before the request completed"))?
    }
}

/// One session start, registered with [`SessionManager::begin_open`] until it
/// either registers a `SessionHandle` or fails. Dropping it — on every path,
/// including cancellation — takes the registration back out.
pub struct SessionOpenGuard {
    opening: OpeningAttempts,
    id: String,
    sender: Arc<watch::Sender<bool>>,
    cancelled: watch::Receiver<bool>,
}

impl SessionOpenGuard {
    /// Resolves as soon as `close_session` asks this attempt to stop. The
    /// caller races it against the attempt itself, so a dial stuck in its own
    /// deadline is abandoned instead of waited out.
    pub async fn cancelled(&mut self) {
        if *self.cancelled.borrow() {
            return;
        }
        // The guard holds the sender, so the channel never closes: a change to
        // `true` is the only way this returns.
        let _ = self.cancelled.changed().await;
    }
}

impl Drop for SessionOpenGuard {
    fn drop(&mut self) {
        let mut opening = self.opening.lock();
        // A newer attempt under the same id may already own the registration;
        // removing it here would orphan that attempt's cancellation.
        if opening
            .get(&self.id)
            .is_some_and(|current| Arc::ptr_eq(current, &self.sender))
        {
            opening.remove(&self.id);
        }
    }
}

// --- events -----------------------------------------------------------------

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "bindings", derive(tauri_specta::Event))]
#[cfg_attr(feature = "bindings", tauri_specta(event_name = "session:state"))]
pub(crate) struct StateEvent {
    id: String,
    state: String,
    message: Option<String>,
}

/// Reports a change the session went through on its own: it came up, or the
/// peer / device / shell ended it. A close the frontend requested through
/// `close_session` is deliberately *not* reported: the frontend records that
/// state itself when the command returns, and it may reconnect under the
/// same session id right away, so a late "closed" from the old session would
/// otherwise be taken for the new one going down.
pub fn emit_state(app: &AppHandle, id: &str, state: &str, message: Option<String>) {
    log_state(id, state, message.as_deref());
    if matches!(state, "closed" | "error") {
        if let Some(managed) = app.try_state::<crate::commands::AppState>() {
            managed.port_forwards.close_session(id);
        }
    }
    let _ = app.emit(
        EVENT_STATE,
        StateEvent {
            id: id.to_string(),
            state: state.to_string(),
            message,
        },
    );
}

/// Records a session's own state change in the diagnostics log. The frontend
/// shows it and nothing else did: the request that opened the session finished
/// at connect time, so a drop ten minutes later left no trace to look at.
pub(crate) fn log_state(id: &str, state: &str, message: Option<&str>) {
    let message = message.unwrap_or("");
    match state {
        "error" => tracing::error!(session_id = %id, state, message, "session failed"),
        _ => tracing::info!(session_id = %id, state, message, "session state"),
    }
}

/// Coalesces small writes so a flood of output does not turn into a flood of
/// IPC messages. Callers must `flush` whenever their read loop goes idle.
/// Every byte pushed also goes to the session's recording, when the profile
/// asked for one (see `recording`); dropping the pump ends the recording.
///
/// Bytes leave as raw IPC payloads on the per-session channel the frontend
/// opened with `open_session` — no base64 detour, so the webview receives an
/// ArrayBuffer it can hand straight to xterm.js.
pub struct OutputPump {
    output: OutputChannel,
    buf: Vec<u8>,
    recorder: Option<Recorder>,
    deadline: Option<tokio::time::Instant>,
}

impl OutputPump {
    const MAX: usize = OUTPUT_CHUNK;

    pub fn new(output: OutputChannel, recorder: Option<Recorder>) -> Self {
        Self {
            output,
            buf: Vec::new(),
            recorder,
            deadline: None,
        }
    }

    pub fn push(&mut self, bytes: &[u8]) {
        if bytes.is_empty() || self.is_closed() {
            return;
        }
        if let Some(recorder) = &self.recorder {
            recorder.write(bytes);
        }
        self.buf.extend_from_slice(bytes);
        // A fixed deadline from the first byte, not an idle timer reset by
        // every small packet. Continuous small writes must still be shown.
        self.deadline.get_or_insert_with(|| {
            tokio::time::Instant::now() + std::time::Duration::from_millis(8)
        });
        if self.buf.len() >= Self::MAX {
            self.flush();
        }
    }

    /// A blocking PTY read must flush before the next read. Move full or
    /// mostly full buffers straight to the output sink. For small replies
    /// reuse the scratch space rather than pinning 32 KiB per key in IPC.
    fn flush_pty_read(&mut self, scratch: &mut Vec<u8>, read: usize) {
        if self.buf.is_empty() && read >= scratch.len() / 2 && !self.is_closed() {
            if let Some(recorder) = &self.recorder {
                recorder.write(&scratch[..read]);
            }
            let next = vec![0; scratch.len()];
            self.buf = std::mem::replace(scratch, next);
            self.buf.truncate(read);
        } else {
            self.push(&scratch[..read]);
        }
        self.flush();
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    pub fn flush(&mut self) {
        while !self.buf.is_empty() {
            let count = self.output.send(&mut self.buf);
            if count == 0 {
                break;
            }
        }
        if self.is_closed() {
            self.buf.clear();
        }
        if self.buf.is_empty() {
            self.deadline = None;
        }
    }

    pub fn is_closed(&self) -> bool {
        self.output.is_closed()
    }

    /// Stop transport reads when one pending batch cannot be delivered.
    /// Control commands stay outside this gate, including Close and writes.
    pub fn can_read(&self) -> bool {
        !self.is_closed() && self.buf.len() < Self::MAX
    }

    pub async fn ready(&self) {
        if self.buf.len() < Self::MAX {
            if let Some(deadline) = self.deadline {
                tokio::time::sleep_until(deadline).await;
            }
        }
        self.output.writable().await;
    }

    pub fn wait_readable(&mut self) -> bool {
        while !self.can_read() && !self.is_closed() {
            self.output.wait_writable();
            self.flush();
        }
        !self.is_closed()
    }

    /// Drain the last partial batch on natural EOF. Explicit close cancels
    /// the credit wait through OutputStreams before closing the transport.
    pub async fn finish(&mut self) {
        while !self.is_empty() && !self.is_closed() {
            self.output.writable().await;
            self.flush();
        }
    }

    pub fn finish_blocking(&mut self) {
        while !self.is_empty() && !self.is_closed() {
            self.output.wait_writable();
            self.flush();
        }
    }
}

// --- helpers shared by the backends ----------------------------------------

/// Answers the request-reply commands a backend cannot serve, so the caller
/// gets an error instead of a dropped reply channel.
pub fn reject_unsupported(cmd: SessionCommand, kind: SessionKind) {
    match cmd {
        SessionCommand::Sftp { reply, .. } => {
            let _ = reply.send(Err(AppError::new(format!(
                "{:?} sessions have no remote filesystem",
                kind
            ))));
        }
        SessionCommand::QueryCwd { reply } => {
            let _ = reply.send(Err(AppError::new(format!(
                "{:?} sessions have no shell working directory",
                kind
            ))));
        }
        SessionCommand::WriteConfirmed { reply, .. } => {
            let _ = reply.send(Err(AppError::new(format!(
                "{:?} session does not accept binary terminal data",
                kind
            ))));
        }
        _ => {}
    }
}

/// Normalises a possibly-relative remote path into an absolute one.
pub fn join_remote(base: &str, name: &str) -> String {
    if name.starts_with('/') {
        return name.to_string();
    }
    if base.is_empty() || base == "/" {
        format!("/{name}")
    } else if base.ends_with('/') {
        format!("{base}{name}")
    } else {
        format!("{base}/{name}")
    }
}

/// Expands a leading `~` in a user-typed local path: `~` alone, and `~/…` or
/// `~\…` — both separators, so a Windows user's `~\.ssh\id_ed25519` and a Unix
/// user's `~/.ssh/id_ed25519` name the same file. `~user` is not expanded (this
/// app has no passwd lookup), and neither is anything when no home directory is
/// known. A bare `~`, `~/` or `~\` is the home directory itself, with no
/// trailing separator — the expanded value also appears in error messages, and
/// `C:\Users\me\` reads worse than `C:\Users\me` there. A rest is joined as a
/// path rather than by string concatenation, so either separator still names
/// the same file on Windows.
pub(crate) fn expand_tilde_with(path: &str, home: Option<&std::path::Path>) -> String {
    let Some(home) = home else {
        return path.to_string();
    };
    let Some(rest) = path.strip_prefix('~') else {
        return path.to_string();
    };
    if !(rest.is_empty() || rest.starts_with(['/', '\\'])) {
        return path.to_string();
    }
    let rest = rest.trim_start_matches(['/', '\\']);
    if rest.is_empty() {
        return home.to_string_lossy().into_owned();
    }
    home.join(rest).to_string_lossy().into_owned()
}

/// [`expand_tilde_with`] against this account's home directory. Used wherever
/// the user may type `~`: a private key path, a Filer location.
pub(crate) fn expand_tilde(path: &str) -> String {
    let home = dirs::home_dir();
    expand_tilde_with(path, home.as_deref())
}

/// How many entries one recursive delete may touch, and how deep it may
/// descend. Both are guards against a server whose listing invents entries
/// endlessly — a child that is its own parent, a link reported as its target —
/// so such a session fails with a clear error instead of walking until the
/// operation deadline. Real folder trees stay far below both.
pub(crate) const MAX_RECURSIVE_DELETE_ENTRIES: usize = 250_000;
pub(crate) const MAX_RECURSIVE_DELETE_DEPTH: usize = 128;

/// Adds the entry a recursive delete failed on to the error's message, keeping
/// the code so the front end can still tell a permission refusal from a
/// timeout.
pub(crate) fn delete_failed(mut error: AppError, path: &str) -> AppError {
    error.message = format!("cannot delete {path}: {}", error.message);
    error
}

/// Whether a listing entry's name can be used to build a path below the folder
/// being deleted. A server that answers with `..` or `a/b` must not be able to
/// steer a recursive delete outside the tree the user selected.
pub(crate) fn is_plain_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains('/')
}

/// Sorts a listing the way the panels show it by default: folders first,
/// then names case-insensitively (byte-ish order — `file10` before `file2`).
/// The web side passes this order through untouched at the default sort and
/// only re-orders with its collator once the user picks one. The lowercased
/// key is computed once per entry (`sort_by_cached_key`) rather than twice
/// per comparison — a large directory paid tens of thousands of throwaway
/// `String`s otherwise.
pub fn sort_entries(entries: &mut [FileEntry]) {
    entries.sort_by_cached_key(|entry| (!entry.is_dir, entry.name.to_lowercase()));
}

pub fn make_info(id: &str, profile: &SessionProfile) -> SessionInfo {
    SessionInfo {
        id: id.to_string(),
        profile_id: if profile.id.is_empty() {
            None
        } else {
            Some(profile.id.clone())
        },
        name: profile.name.clone(),
        kind: profile.kind,
        protocol: profile.protocol().to_string(),
        address: profile.address(),
        color: profile.color.clone(),
        supports_remote_files: matches!(
            profile.kind,
            SessionKind::Ssh | SessionKind::Ftp | SessionKind::Sftp
        ),
        recording: None,
        legacy_algorithms: Vec::new(),
        shared_connection: false,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    /// A session that drops ten minutes after connecting used to leave nothing
    /// behind: the request that opened it had already finished.
    #[test]
    fn a_session_state_change_reaches_the_log() {
        let root =
            std::env::temp_dir().join(format!("edgeterm-state-log-{}", uuid::Uuid::new_v4()));
        let logs = root.join("logs");
        let (subscriber, guard) = crate::diagnostics::build(&logs).unwrap();
        {
            let _default = tracing::subscriber::set_default(subscriber);
            super::log_state("tab-9", "error", Some("connection reset by peer"));
            super::log_state("tab-9", "closed", None);
            super::recording::log_failure("tab-9", "C:/recordings/tab-9.log", "disk full");
        }
        drop(guard);
        let content: String = std::fs::read_dir(&logs)
            .unwrap()
            .map(|entry| std::fs::read_to_string(entry.unwrap().path()).unwrap())
            .collect();
        assert!(content.contains("tab-9"), "{content}");
        assert!(content.contains("connection reset by peer"), "{content}");
        assert!(content.contains("disk full"), "{content}");
        assert!(
            content.contains("ERROR"),
            "failures log at error level: {content}"
        );
        std::fs::remove_dir_all(root).ok();
    }

    /// Explicit smoke test of a real ConPTY/Unix PTY, separate from the
    /// deterministic suite because process startup depends on the host.
    #[test]
    #[ignore = "spawns a real local shell; run explicitly for transport validation"]
    fn native_pty_output_survives_a_stalled_consumer() {
        use super::output::OutputStreams;
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::{Read, Write};
        use std::time::Duration;

        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 100,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let mut cmd = if cfg!(windows) {
            let mut cmd = CommandBuilder::new("cmd.exe");
            cmd.args([
                "/D",
                "/Q",
                "/C",
                "for /L %i in (1,1,30000) do @echo native-flow-marker-%i",
            ]);
            cmd
        } else {
            let mut cmd = CommandBuilder::new("sh");
            cmd.args(["-c", "i=0; while [ \"$i\" -lt 30000 ]; do i=$((i+1)); printf 'native-flow-marker-%s\\n' \"$i\"; done"]);
            cmd
        };
        cmd.env("TERM", "xterm-256color");
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = Some(pair.master.take_writer().unwrap());
        let mut master = Some(pair.master);
        let streams = OutputStreams::default();
        let (sent, received) = std::sync::mpsc::channel();
        let output = streams
            .open("pty", "pty".into(), move |bytes| sent.send(bytes).is_ok())
            .unwrap();
        let worker = std::thread::spawn(move || {
            let mut pump = OutputPump::new(output, None);
            let mut bytes = vec![0; 32 * 1024];
            while pump.wait_readable() {
                match reader.read(&mut bytes) {
                    Ok(0) => break,
                    Ok(n) => pump.flush_pty_read(&mut bytes, n),
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            pump.finish_blocking();
        });
        let mut captured = Vec::new();
        let mut acknowledged = 0;
        let mut stalls = 0;
        let started = std::time::Instant::now();
        let mut exit_status = None;
        loop {
            match received.recv_timeout(Duration::from_millis(100)) {
                Ok(bytes) => {
                    captured.extend(bytes);
                    // ConPTY asks the attached terminal for its initial
                    // cursor position before allowing the shell to print.
                    // xterm answers this in the app; this headless consumer
                    // must answer it as well.
                    if cfg!(windows) && captured.ends_with(b"\x1b[6n") {
                        writer.as_mut().unwrap().write_all(b"\x1b[1;1R").unwrap();
                        writer.as_mut().unwrap().flush().unwrap();
                    }
                    // Deliberately exhaust an entire session window before
                    // returning any credit, then hold it a little longer.
                    if captured.len() - acknowledged >= 512 * 1024 {
                        std::thread::sleep(Duration::from_millis(30));
                        streams.acknowledge("pty", captured.len() as u64);
                        acknowledged = captured.len();
                        stalls += 1;
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                Err(_) if started.elapsed() < Duration::from_secs(30) => {
                    if exit_status.is_none() {
                        exit_status = child.try_wait().unwrap();
                    }
                    if exit_status.is_some() {
                        // ConPTY owns a console host as well as the child;
                        // close that host after the child exits to yield EOF.
                        writer.take();
                        master.take();
                    }
                }
                Err(error) => {
                    streams.close_session("pty");
                    let _ = child.kill();
                    panic!("native PTY stalled after {} bytes: {error}", captured.len());
                }
            }
        }
        streams.acknowledge("pty", captured.len() as u64);
        worker.join().unwrap();
        assert!(exit_status
            .unwrap_or_else(|| child.wait().unwrap())
            .success());
        let text = String::from_utf8_lossy(&captured);
        assert!(
            stalls > 0,
            "must exercise backpressure, not just a small banner"
        );
        assert_eq!(text.matches("native-flow-marker-").count(), 30000);
        assert!(text.contains("native-flow-marker-30000"));
    }

    #[test]
    fn large_pty_reads_move_storage_and_small_reads_reuse_scratch() {
        let streams = output::OutputStreams::default();
        let (tx, rx) = std::sync::mpsc::channel();
        let output = streams
            .open("pty", "one".into(), move |bytes| tx.send(bytes).is_ok())
            .unwrap();
        let mut pump = OutputPump::new(output, None);
        let mut buf = vec![42; 32 * 1024];
        let original = buf.as_ptr();
        pump.flush_pty_read(&mut buf, 1);
        assert_eq!(rx.recv().unwrap(), [42]);
        assert_eq!(buf.as_ptr(), original);
        pump.flush_pty_read(&mut buf, 24 * 1024);
        let sent = rx.recv().unwrap();
        assert_eq!(sent.as_ptr(), original);
        assert_eq!(sent, vec![42; 24 * 1024]);
        assert_eq!(buf.len(), 32 * 1024);
    }

    #[tokio::test]
    async fn output_pump_preserves_order_across_slow_consumption_and_final_partial_batch() {
        use super::output::OutputStreams;
        let streams = OutputStreams::default();
        let delivered = Arc::new(Mutex::new(Vec::new()));
        let capture = delivered.clone();
        let channel = move |bytes: Vec<u8>| {
            assert!(bytes.len() <= OUTPUT_CHUNK);
            capture.lock().extend(bytes);
            true
        };
        let mut pump =
            OutputPump::new(streams.open("test", "token".into(), channel).unwrap(), None);
        let input: Vec<u8> = (0..2 * 1024 * 1024 + 17).map(|i| (i % 251) as u8).collect();
        for part in input.chunks(32 * 1024) {
            if !pump.can_read() {
                let consumed = delivered.lock().len() as u64;
                streams.acknowledge("token", consumed);
                pump.flush();
                assert!(pump.can_read());
            }
            pump.push(part);
            pump.flush();
            assert!(pump.buf.len() <= OUTPUT_CHUNK);
        }
        let consumed = delivered.lock().len() as u64;
        streams.acknowledge("token", consumed);
        pump.finish().await;
        assert_eq!(*delivered.lock(), input);
    }

    #[test]
    fn a_partial_pty_credit_keeps_the_suffix_ahead_of_the_next_read() {
        let streams = output::OutputStreams::default();
        let (tx, rx) = std::sync::mpsc::channel();
        let channel = streams
            .open("tab", "pty".into(), move |bytes| tx.send(bytes).is_ok())
            .unwrap();
        let mut pump = OutputPump::new(channel, None);
        let size = 32 * 1024;
        let mut scratch = vec![1; size];
        for _ in 0..16 {
            pump.flush_pty_read(&mut scratch, size);
            assert_eq!(rx.try_recv().unwrap().len(), size);
        }
        streams.acknowledge("pty", 11);
        scratch.fill(2);
        pump.flush_pty_read(&mut scratch, size);
        assert_eq!(rx.try_recv().unwrap(), vec![2; 11]);
        scratch.fill(3);
        pump.flush_pty_read(&mut scratch, size);
        assert!(rx.try_recv().is_err());
        streams.acknowledge("pty", 512 * 1024 + 11);
        pump.flush();
        assert_eq!(
            rx.try_recv().unwrap(),
            [vec![2; size - 11], vec![3; size]].concat()
        );
        assert!(pump.is_empty());
    }

    #[tokio::test]
    async fn one_byte_fragments_are_batched_and_eof_preserves_every_byte() {
        use super::output::OutputStreams;
        let streams = OutputStreams::default();
        let delivered = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
        let capture = delivered.clone();
        let channel = move |bytes: Vec<u8>| {
            capture.lock().push(bytes);
            true
        };
        let mut pump = OutputPump::new(
            streams
                .open("fragments", "fragments".into(), channel)
                .unwrap(),
            None,
        );
        let input: Vec<u8> = (0..20000).map(|n| (n % 256) as u8).collect();
        for byte in &input {
            pump.push(&[*byte]);
        }
        assert!(
            delivered.lock().is_empty(),
            "small packets must not flush per byte"
        );
        pump.finish().await;
        let batches = delivered.lock();
        assert_eq!(batches.len(), 1);
        assert_eq!(batches.concat(), input);
        assert_eq!(OutputPump::MAX, 65536);
    }
    #[tokio::test]
    async fn small_packets_keep_the_first_flush_deadline() {
        use super::output::OutputStreams;
        let streams = OutputStreams::default();
        let output = streams.open("small", "small".into(), |_| true).unwrap();
        let mut pump = OutputPump::new(output, None);
        pump.push(b"one");
        let deadline = pump.deadline;
        assert!(
            deadline
                .unwrap()
                .saturating_duration_since(tokio::time::Instant::now())
                <= std::time::Duration::from_millis(8)
        );
        for _ in 0..100 {
            pump.push(b"two");
        }
        assert_eq!(pump.deadline, deadline);
        tokio::time::timeout(std::time::Duration::from_secs(1), pump.ready())
            .await
            .unwrap();
        pump.flush();
        assert!(pump.is_empty());
        assert!(pump.deadline.is_none());
    }

    #[tokio::test]
    async fn cancellation_releases_an_eof_waiting_for_credits() {
        use super::output::OutputStreams;
        let streams = OutputStreams::default();
        let output = streams.open("eof", "eof".into(), |_| true).unwrap();
        let mut pump = OutputPump::new(output, None);
        while pump.can_read() {
            pump.push(&vec![0; OUTPUT_CHUNK]);
        }
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(10), pump.finish())
                .await
                .is_err()
        );
        streams.close_session("eof");
        tokio::time::timeout(std::time::Duration::from_secs(1), pump.finish())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn confirmed_binary_write_waits_for_the_session_owner() {
        let manager = Arc::new(SessionManager::default());
        let (tx, mut rx) = mpsc::unbounded_channel();
        manager.insert(SessionHandle {
            generation: "confirmed".into(),
            info: SessionInfo {
                id: "confirmed-write".into(),
                profile_id: None,
                name: "test".into(),
                kind: SessionKind::Ssh,
                protocol: "ssh".into(),
                address: "example.test:22".into(),
                color: None,
                supports_remote_files: true,
                recording: None,
                legacy_algorithms: Vec::new(),
                shared_connection: false,
            },
            tx,
            encoding: encoding_rs::UTF_8,
            owner_thread: None,
        });

        let write_task = tokio::spawn({
            let manager = manager.clone();
            async move {
                manager
                    .write_confirmed("confirmed-write", vec![1, 2, 3, 4])
                    .await
            }
        });

        let command = rx.recv().await.expect("write command");
        let SessionCommand::WriteConfirmed { data, reply } = command else {
            panic!("expected a confirmed write command");
        };
        assert_eq!(data, vec![1, 2, 3, 4]);
        assert!(
            !write_task.is_finished(),
            "the caller must remain blocked until the owner finishes writing"
        );

        reply.send(Ok(())).expect("acknowledge write");
        write_task
            .await
            .expect("write task should not panic")
            .expect("confirmed write should succeed");
    }

    #[tokio::test]
    async fn text_is_encoded_for_the_session_it_goes_to() {
        let manager = SessionManager::default();
        let (tx, mut rx) = mpsc::unbounded_channel();
        manager.insert(SessionHandle {
            generation: "original".into(),
            info: SessionInfo {
                id: "gbk".into(),
                profile_id: None,
                name: "test".into(),
                kind: SessionKind::Ssh,
                protocol: "ssh".into(),
                address: "example.test:22".into(),
                color: None,
                supports_remote_files: true,
                recording: None,
                legacy_algorithms: Vec::new(),
                shared_connection: false,
            },
            tx,
            encoding: encoding_rs::GBK,
            owner_thread: None,
        });

        manager.write_text("gbk", "ls 你好\r").expect("write");
        let SessionCommand::Write(bytes) = rx.recv().await.expect("write command") else {
            panic!("expected a plain write");
        };
        assert_eq!(bytes, b"ls \xc4\xe3\xba\xc3\r".to_vec());

        assert!(manager.write_text("missing", "x").is_err());

        let target = ("gbk".to_string(), "original".to_string());
        let reviewed = [target.clone(), ("peer".into(), "peer-1".into())];
        assert!(manager.write_fixed(&reviewed, "missing peer").is_err());
        assert!(manager
            .write_fixed(&[target.clone(), target.clone()], "duplicate")
            .is_err());
        assert!(rx.try_recv().is_err());
        manager
            .write_fixed(std::slice::from_ref(&target), "你好")
            .unwrap();
        assert!(
            matches!(rx.try_recv(), Ok(SessionCommand::Write(data)) if data == b"\xc4\xe3\xba\xc3")
        );
        let mut replacement = manager.remove("gbk").unwrap();
        replacement.generation = "reconnected".into();
        manager.insert(replacement);
        assert!(manager.write_fixed(&[target], "late").is_err());
        assert!(rx.try_recv().is_err());
    }

    /// A close names a tab that may still be connecting: the registration made
    /// by `begin_open` is what lets it stop the handshake, and every exit path
    /// has to take that registration back out.
    #[tokio::test]
    async fn a_closed_attempt_is_told_to_stop_and_its_registration_is_taken_back() {
        let manager = SessionManager::default();
        let mut opening = manager.begin_open("connecting");
        manager.cancel_open("connecting");
        tokio::time::timeout(std::time::Duration::from_secs(1), opening.cancelled())
            .await
            .expect("the close must reach the attempt before its handshake deadline");
        drop(opening);
        assert!(
            manager.opening.lock().is_empty(),
            "the registration must be taken back when the attempt ends"
        );

        // A newer attempt under the same id cancels the older one — a
        // reconnect must not queue behind the attempt it replaces — and the
        // older attempt's drop must leave the newer registration in place.
        let mut older = manager.begin_open("reconnecting");
        let mut newer = manager.begin_open("reconnecting");
        tokio::time::timeout(std::time::Duration::from_secs(1), older.cancelled())
            .await
            .expect("a replaced attempt is cancelled");
        drop(older);
        assert!(
            manager.opening.lock().contains_key("reconnecting"),
            "the newer attempt still owns the id"
        );
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(20), newer.cancelled())
                .await
                .is_err(),
            "the newer attempt must not be cancelled by the older one"
        );
        drop(newer);
        assert!(manager.opening.lock().is_empty());

        // Closing something that never opened cancels nothing, which is the
        // ordinary case of closing an already-closed tab.
        manager.cancel_open("never-opened");
        assert!(manager.opening.lock().is_empty());
    }

    /// A close has to reach both kinds of tab through one step: a still
    /// connecting attempt is cancelled, and a live handle is taken so the
    /// caller can send it `Close`. `close_session` calls exactly this.
    #[tokio::test]
    async fn closing_takes_the_handle_and_cancels_a_connecting_attempt() {
        let manager = SessionManager::default();
        let mut opening = manager.begin_open("connecting");
        assert!(
            manager.close("connecting").is_none(),
            "no handle exists before the session is up"
        );
        tokio::time::timeout(std::time::Duration::from_secs(1), opening.cancelled())
            .await
            .expect("the close must cancel the attempt that was still connecting");
        drop(opening);
        assert!(manager.opening.lock().is_empty());

        let (tx, mut rx) = mpsc::unbounded_channel();
        manager.insert(SessionHandle {
            generation: "live".into(),
            info: SessionInfo {
                id: "live".into(),
                profile_id: None,
                name: "test".into(),
                kind: SessionKind::Ssh,
                protocol: "ssh".into(),
                address: "example.test:22".into(),
                color: None,
                supports_remote_files: true,
                recording: None,
                legacy_algorithms: Vec::new(),
                shared_connection: false,
            },
            tx,
            encoding: encoding_rs::UTF_8,
            owner_thread: None,
        });
        let handle = manager.close("live").expect("the live handle comes back");
        assert_eq!(handle.info.id, "live");
        assert!(!manager.is_open("live"), "the close takes the handle out");
        handle
            .tx
            .send(SessionCommand::Close)
            .expect("the handle still owns the command channel");
        assert!(matches!(rx.recv().await, Some(SessionCommand::Close)));
    }

    #[test]
    fn tilde_expansion_takes_both_separators_and_leaves_other_paths_alone() {
        let home = if cfg!(windows) {
            std::path::Path::new(r"C:\Users\me")
        } else {
            std::path::Path::new("/home/me")
        };
        // `~`, `~/` and `~\` name the home directory itself, with no trailing
        // separator: that value also ends up in error messages.
        for bare in ["~", "~/", r"~\"] {
            assert_eq!(
                expand_tilde_with(bare, Some(home)),
                home.to_string_lossy().into_owned(),
                "{bare}"
            );
        }
        let nested = home.join("nested").to_string_lossy().into_owned();
        assert_eq!(expand_tilde_with("~/nested", Some(home)), nested);
        assert_eq!(expand_tilde_with(r"~\nested", Some(home)), nested);
        assert_eq!(expand_tilde_with("~me/nested", Some(home)), "~me/nested");
        assert_eq!(
            expand_tilde_with("/absolute/nested", Some(home)),
            "/absolute/nested"
        );
        assert_eq!(
            expand_tilde_with("relative/nested", Some(home)),
            "relative/nested"
        );
        // Without a known home the path is left exactly as typed, so the error
        // the user gets names what they entered.
        assert_eq!(expand_tilde_with("~", None), "~");
        assert_eq!(expand_tilde_with("~/nested", None), "~/nested");
        assert_eq!(expand_tilde_with(r"~\nested", None), r"~\nested");
    }
}
