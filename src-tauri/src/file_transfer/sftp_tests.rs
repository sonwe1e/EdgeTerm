//! A wire-protocol fixture: replies may be short, reordered, dropped or failed.
//! Tests exercise the real RawSftpSession and the production copy/commit paths.
use super::*;
use bytes::{Buf, Bytes};
use parking_lot::Mutex;
use russh_sftp::protocol::{Attrs, Data, Handle, Version};

use std::pin::Pin;
use std::task::{Context as TaskContext, Poll};
use tokio::io::{AsyncWrite, ReadBuf};

#[path = "publication_tests.rs"]
mod publication;
pub(super) use publication::interrupt_at;

// Benchmark only. Observe when russh cannot accept more bytes from the
// subsystem writer. Never inspect the payload or infer TCP/server timings.
pub(super) struct MeasuredStream<S> {
    stream: S,
    directory: PathBuf,
    blocked: Option<Instant>,
}

impl<S> MeasuredStream<S> {
    pub(super) fn new(stream: S, directory: PathBuf) -> Self {
        Self {
            stream,
            directory,
            blocked: None,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for MeasuredStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for MeasuredStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let result = Pin::new(&mut self.stream).poll_write(cx, buf);
        if result.is_pending() {
            self.blocked.get_or_insert_with(Instant::now);
        } else if let Some(start) = self.blocked.take() {
            local::save_counts::record_wait(&self.directory, "ssh_backpressure", start);
        }
        result
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

#[tokio::test]
async fn waiting_for_other_channels_does_not_start_the_server_idle_timer() {
    let f = Fixture::new(Server {
        idle_timeout_ms: 30,
        ..Default::default()
    })
    .await;
    let job = f.job();
    let _busy = f.remote.requests.acquire_many(32).await.unwrap();
    let mut waiting = std::pin::pin!(f.remote.read("blocked", 0, 1, &job.control));
    assert!(
        tokio::time::timeout(Duration::from_millis(80), &mut waiting)
            .await
            .is_err()
    );
    job.control.set(1);
    assert_eq!(waiting.await.unwrap_err().code, "paused");
}

#[derive(Default)]
struct Server {
    files: HashMap<String, Vec<u8>>,
    dirs: std::collections::HashSet<String>,
    links: HashMap<String, String>,
    fail_write_at: Option<u64>,
    /// Reads at or past this offset fail once, mirroring `fail_write_at`
    /// for interrupted downloads.
    fail_read_at: Option<u64>,
    /// Mutate a source after serving its first sample, retaining its mtime.
    replace_after_read: Option<(String, Vec<u8>)>,
    stall_writes: bool,
    short_reads: bool,
    writes: Vec<u64>,
    /// Partial paths the server refuses to remove, for cleanup failures.
    refuse_remove: std::collections::HashSet<String>,
    pending: usize,
    peak: usize,
    /// Answers one request at a time and only then reads the next, sleeping
    /// the whole reply delay first: a single-threaded sftp-server, or a link
    /// that carries only so much per round trip. A request pipelined behind
    /// others therefore waits for all of them, which is the shape that used
    /// to be mistaken for a stalled request.
    serial: bool,
    /// Total silence after which the job declares this server stalled. The
    /// production value is 30 s; the fixture shortens it so a stall test stays
    /// fast, while the protocol deadline stays at production's value.
    idle_timeout_ms: u64,
    /// A rate limit the fixture's Remote paces with: the same shared
    /// bucket shape production builds from `Options::rate_limit_bps`.
    rate_limit_bps: Option<u64>,
    /// Arrival time and payload length of every data-bearing request, for
    /// burst/rate window checks.
    arrivals: Vec<(std::time::Instant, usize)>,
    /// Peak number of data requests answered concurrently (needs delay_ms).
    peak_data: usize,
    /// Data requests currently being answered, for `peak_data`.
    data_pending: usize,
    /// Write replies this server has scheduled but not yet delivered.
    pending_writes: usize,
    /// Holds WRITE replies until the test has observed the occupied window.
    write_gate: Option<Arc<Semaphore>>,
    /// Whether a close request arrived while a write reply was still
    /// undelivered — the signal that the close was pipelined behind the
    /// final writes instead of waiting for their acknowledgements.
    close_with_pending_write: bool,
    delay_ms: u64,
    lose_rename_reply: bool,
    /// Rejects the first mkdir of this path once, the way a server that has
    /// not finished an in-flight parent mkdir would.
    fail_mkdir_once: Option<String>,
    /// Creates this file just before the next rename request is handled, the
    /// way another writer can between a client's check and its rename.
    appear_before_rename: Option<(String, Vec<u8>)>,
    counts: HashMap<String, usize>,
    /// Directory handles that already delivered their one page of entries;
    /// the next readdir on them answers EOF, the way a server that sent the
    /// whole listing in one page does.
    read_dirs: std::collections::HashSet<String>,
    /// File handles a close has retired. A write or read arriving after its
    /// handle's close fails, the way a real sftp-server rejects a
    /// closed-handle request — a close the client sent while writes were
    /// still in flight kills those writes here.
    closed: std::collections::HashSet<String>,
    /// File handles the server currently holds open, by path and
    /// generation: the open-minus-close count a server itself tracks.
    /// Listing handles are deliberately absent — planning holds no file
    /// width — so a directory close never dents the count.
    open_files: HashMap<String, usize>,
    /// File handles open right now, and the peak of it: the concurrent
    /// file width the engine actually ran, as the server counts it.
    open_file_handles: usize,
    peak_open_file_handles: usize,
}

struct Fixture {
    state: Arc<Mutex<Server>>,
    remote: Arc<Remote>,
    root: PathBuf,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

impl Fixture {
    async fn new(server: Server) -> Self {
        let root = std::env::temp_dir().join(format!("edgeterm-wire-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let rate_limit = server.rate_limit_bps;
        // The production idle deadline is 30 s; a test that proves a stall is
        // caught cannot wait that long, so the fixture's default is 1 s.
        let idle_timeout = Duration::from_millis(if server.idle_timeout_ms == 0 {
            1000
        } else {
            server.idle_timeout_ms
        });
        let state = Arc::new(Mutex::new(server));
        let (client, stream) = tokio::io::duplex(2 * 1024 * 1024);
        let shared = state.clone();
        let task = tokio::spawn(async move {
            let (mut reader, writer) = tokio::io::split(stream);
            let writer = Arc::new(tokio::sync::Mutex::new(writer));
            while let Ok(length) = reader.read_u32().await {
                assert!(length < 1024 * 1024);
                let mut data = vec![0; length as usize];
                if reader.read_exact(&mut data).await.is_err() {
                    break;
                }
                let packet = Packet::try_from(&mut Bytes::from(data)).unwrap();
                let is_write = matches!(packet, Packet::Write(_));
                let is_data = matches!(packet, Packet::Read(_) | Packet::Write(_));
                let (serial, reply, delay, write_gate) = {
                    let mut server = shared.lock();
                    let serial = server.serial;
                    let (reply, delay) = response(&mut server, packet);
                    // A serial server never has two replies in flight, so there
                    // is nothing to count; the concurrent path tracks them here.
                    if !serial && delay > 0 {
                        server.pending += 1;
                        server.peak = server.peak.max(server.pending);
                        if is_write {
                            server.pending_writes += 1;
                        }
                        if is_data {
                            server.data_pending += 1;
                            server.peak_data = server.peak_data.max(server.data_pending);
                        }
                    }
                    (serial, reply, delay, server.write_gate.clone())
                };
                let Some(reply) = reply else {
                    continue;
                };
                if serial {
                    // One request at a time: the reply is written before the
                    // next request is even read, so a pipelined request's wait
                    // includes every request ahead of it. This is what a
                    // single-threaded sftp-server, and a link drained chunk by
                    // chunk, look like from the client.
                    if delay > 0 {
                        tokio::time::sleep(Duration::from_millis(delay)).await;
                    }
                    let bytes = Bytes::try_from(reply).unwrap();
                    let _ = writer.lock().await.write_all(&bytes).await;
                    continue;
                }
                let state = shared.clone();
                let writer = writer.clone();
                tokio::spawn(async move {
                    if is_write {
                        if let Some(gate) = write_gate {
                            // Closing the gate releases every reply, including
                            // replies scheduled after the test observed it.
                            let _ = gate.acquire().await;
                        }
                    }
                    if delay > 0 {
                        tokio::time::sleep(Duration::from_millis(delay)).await;
                        // Account for a reply before its bytes are written: a
                        // reply the client has received is one this task has
                        // already counted as delivered, so a close that finds
                        // a nonzero count really did overtake it.
                        let mut server = state.lock();
                        server.pending -= 1;
                        if is_write {
                            server.pending_writes -= 1;
                        }
                        if is_data {
                            server.data_pending -= 1;
                        }
                    }
                    let bytes = Bytes::try_from(reply).unwrap();
                    let _ = writer.lock().await.write_all(&bytes).await;
                });
            }
        });
        let raw = RawSftpSession::new(client);
        // Production's protocol deadline: a request's own wait must not decide
        // a stall, so the fixture never shortens this one — only the idle
        // watchdog above it is shortened.
        raw.set_timeout(REQUEST_TIMEOUT_SECS);
        raw.init().await.unwrap();
        let pacer = rate_limit.map(|rate| Arc::new(super::super::Pacer::new(rate)));
        // The production connect() shrinks its read/write lengths to the
        // pacer's slice; mirror that so paced tests exercise the same shape.
        let (read_len, write_len) = match &pacer {
            Some(p) => (p.slice(128 * 1024), p.slice(128 * 1024)),
            None => (128 * 1024, 128 * 1024),
        };
        let remote = Arc::new(Remote {
            raw,
            extensions: HashMap::new(),
            read_len,
            write_len,
            files: 4,
            requests: Arc::new(Semaphore::new(32)),
            buffers: Arc::new(Semaphore::new(32)),
            readback: 32,
            pacer,
            listings: Default::default(),
            last_response: Mutex::new(std::time::Instant::now()),
            idle_timeout,
            transport: None,
        });
        Self {
            state,
            remote,
            root,
            task,
        }
    }
    fn job(&self) -> Arc<Job> {
        super::super::test_job(self.root.clone())
    }
    fn count(&self, label: &str) -> usize {
        self.state.lock().counts.get(label).copied().unwrap_or(0)
    }
    fn upload(&self, bytes: &[u8]) -> Item {
        let path = self.root.join("source.bin");
        std::fs::write(&path, bytes).unwrap();
        Item {
            local: path.to_string_lossy().into(),
            remote: "/target".into(),
            upload: true,
            directory: false,
        }
    }
}

fn label(packet: &Packet) -> String {
    match packet {
        Packet::Open(_) => "open",
        Packet::Read(_) => "read",
        Packet::Write(_) => "write",
        Packet::Lstat(_) => "lstat",
        Packet::Stat(_) => "stat",
        Packet::FSetStat(_) => "fsetstat",
        Packet::SetStat(_) => "setstat",
        Packet::Fstat(_) => "fstat",
        Packet::Close(_) => "close",
        Packet::Rename(_) => "rename",
        Packet::Remove(_) => "remove",
        Packet::MkDir(_) => "mkdir",
        Packet::RmDir(_) => "rmdir",
        Packet::RealPath(_) => "realpath",
        Packet::OpenDir(_) => "opendir",
        Packet::ReadDir(_) => "readdir",
        Packet::Extended(p) => return p.request.clone(),
        _ => "other",
    }
    .into()
}

fn response(server: &mut Server, packet: Packet) -> (Option<Packet>, u64) {
    let id = packet.get_request_id();
    *server.counts.entry(label(&packet)).or_default() += 1;
    let mut delay = server.delay_ms;
    let reply = match packet {
        Packet::Init(_) => Packet::Version(Version {
            version: 3,
            extensions: HashMap::new(),
        }),
        Packet::Lstat(p) if server.links.contains_key(&p.path) => Packet::Attrs(Attrs {
            id,
            attrs: FileAttributes {
                permissions: Some(0o120777),
                ..FileAttributes::empty()
            },
        }),
        Packet::Lstat(p) if server.dirs.contains(&p.path) => Packet::Attrs(Attrs {
            id,
            attrs: FileAttributes {
                permissions: Some(0o040755),
                ..FileAttributes::empty()
            },
        }),
        Packet::Lstat(p) => match server.files.get(&p.path) {
            Some(data) => Packet::Attrs(Attrs {
                id,
                attrs: FileAttributes {
                    size: Some(data.len() as u64),
                    permissions: Some(0o100644),
                    mtime: Some(1),
                    ..FileAttributes::empty()
                },
            }),
            None => Packet::error(id, StatusCode::NoSuchFile),
        },
        Packet::Stat(p) => {
            let path = server.links.get(&p.path).unwrap_or(&p.path);
            if server.dirs.contains(path) {
                Packet::Attrs(Attrs {
                    id,
                    attrs: FileAttributes {
                        permissions: Some(0o040755),
                        ..FileAttributes::empty()
                    },
                })
            } else {
                Packet::Attrs(Attrs {
                    id,
                    attrs: FileAttributes {
                        size: Some(server.files[path].len() as u64),
                        permissions: Some(0o100644),
                        mtime: Some(1),
                        ..FileAttributes::empty()
                    },
                })
            }
        }
        Packet::Open(mut p) => {
            if let Some(path) = server.links.get(&p.filename) {
                p.filename = path.clone();
            }
            if p.pflags.contains(OpenFlags::EXCLUDE) && server.files.contains_key(&p.filename) {
                Packet::error(id, StatusCode::Failure)
            } else if p.pflags.contains(OpenFlags::CREATE) || server.files.contains_key(&p.filename)
            {
                server.files.entry(p.filename.clone()).or_default();
                // A new open of the same path is a new handle generation.
                server.closed.remove(&p.filename);
                *server.open_files.entry(p.filename.clone()).or_insert(0) += 1;
                server.open_file_handles += 1;
                server.peak_open_file_handles =
                    server.peak_open_file_handles.max(server.open_file_handles);
                Packet::Handle(Handle {
                    id,
                    handle: p.filename,
                })
            } else {
                Packet::error(id, StatusCode::NoSuchFile)
            }
        }
        Packet::Read(p) => {
            if server.closed.contains(&p.handle) {
                Packet::error(id, StatusCode::Failure)
            } else {
                let data = server.files.get(&p.handle).unwrap();
                let start = p.offset as usize;
                let count = if server.short_reads {
                    (p.len as usize).min(701)
                } else {
                    p.len as usize
                };
                if start >= data.len() {
                    Packet::error(id, StatusCode::Eof)
                } else if server.fail_read_at.is_some_and(|at| p.offset >= at) {
                    Packet::error(id, StatusCode::Failure)
                } else {
                    let sent = (start + count).min(data.len()) - start;
                    server.arrivals.push((std::time::Instant::now(), sent));
                    delay = server.delay_ms;
                    Packet::Data(Data {
                        id,
                        data: data[start..(start + count).min(data.len())].to_vec(),
                    })
                }
            }
        }
        Packet::Write(p) => {
            if server.closed.contains(&p.handle) {
                Packet::error(id, StatusCode::Failure)
            } else {
                server.writes.push(p.offset);
                server
                    .arrivals
                    .push((std::time::Instant::now(), p.data.len()));
                if server.fail_write_at.is_some_and(|at| p.offset >= at) {
                    Packet::error(id, StatusCode::Failure)
                } else {
                    let data = server.files.get_mut(&p.handle).unwrap();
                    let start = p.offset as usize;
                    data.resize(data.len().max(start + p.data.len()), 0);
                    data[start..start + p.data.len()].copy_from_slice(&p.data);
                    if server.stall_writes {
                        return (None, 0);
                    }
                    // Later chunks receive ACKs first, exercising contiguous checkpoints.
                    delay = server.delay_ms + if p.offset % (512 * 1024) == 0 { 12 } else { 1 };
                    Packet::error(id, StatusCode::Ok)
                }
            }
        }
        Packet::FSetStat(p) => {
            if server.closed.contains(&p.handle) {
                Packet::error(id, StatusCode::Failure)
            } else {
                if let Some(size) = p.attrs.size {
                    server
                        .files
                        .get_mut(&p.handle)
                        .unwrap()
                        .resize(size as usize, 0);
                }
                Packet::error(id, StatusCode::Ok)
            }
        }
        Packet::SetStat(_) => Packet::error(id, StatusCode::Ok),
        Packet::Close(p) => {
            server.close_with_pending_write = server.pending_writes > 0;
            if let Some(count) = server.open_files.get_mut(&p.handle) {
                *count -= 1;
                server.open_file_handles -= 1;
                if *count == 0 {
                    server.open_files.remove(&p.handle);
                }
            }
            server.closed.insert(p.handle);
            Packet::error(id, StatusCode::Ok)
        }
        Packet::OpenDir(p) => {
            if p.path == "/" || server.dirs.contains(&p.path) {
                // A fresh opendir delivers a fresh page: the one-page
                // marker is per handle generation, not per directory
                // forever (a real single-page server resends the page to
                // every new opendir, which is what a re-plan after a
                // restart relies on).
                server.read_dirs.remove(&p.path);
                Packet::Handle(Handle { id, handle: p.path })
            } else {
                Packet::error(id, StatusCode::NoSuchFile)
            }
        }
        Packet::ReadDir(p) => {
            if !server.read_dirs.insert(p.handle.clone()) {
                return (Some(Packet::error(id, StatusCode::Eof)), 0);
            }
            let dir = p.handle.trim_end_matches('/');
            let mut entries = Vec::new();
            let mut push = |name: &str, attrs: FileAttributes| {
                entries.push(russh_sftp::protocol::File {
                    filename: name.to_string(),
                    longname: String::new(),
                    attrs,
                });
            };
            for (path, data) in &server.files {
                if parent_of(path) == dir {
                    push(
                        path.rsplit('/').next().unwrap(),
                        FileAttributes {
                            size: Some(data.len() as u64),
                            permissions: Some(0o100644),
                            mtime: Some(1),
                            ..FileAttributes::empty()
                        },
                    );
                }
            }
            for path in &server.dirs {
                if parent_of(path) == dir {
                    push(
                        path.rsplit('/').next().unwrap(),
                        FileAttributes {
                            permissions: Some(0o040755),
                            mtime: Some(1),
                            ..FileAttributes::empty()
                        },
                    );
                }
            }
            for path in server.links.keys() {
                if parent_of(path) == dir {
                    push(
                        path.rsplit('/').next().unwrap(),
                        FileAttributes {
                            permissions: Some(0o120777),
                            ..FileAttributes::empty()
                        },
                    );
                }
            }
            if entries.is_empty() {
                Packet::error(id, StatusCode::Eof)
            } else {
                Packet::Name(russh_sftp::protocol::Name { id, files: entries })
            }
        }
        Packet::MkDir(p) => {
            if server.dirs.contains(&p.path) || server.files.contains_key(&p.path) {
                Packet::error(id, StatusCode::Failure)
            } else if server.fail_mkdir_once.as_deref() == Some(p.path.as_str()) {
                server.fail_mkdir_once = None;
                Packet::error(id, StatusCode::NoSuchFile)
            } else {
                // A real sftp-server refuses a directory whose parent has
                // not been created yet, so an ordering mistake in a
                // pipelined plan cannot slip through as a success.
                let parent_missing = match p.path.rsplit_once('/') {
                    Some(("", _)) => false,
                    Some((parent, _)) => !server.dirs.contains(parent),
                    None => false,
                };
                if parent_missing {
                    Packet::error(id, StatusCode::NoSuchFile)
                } else {
                    server.dirs.insert(p.path.clone());
                    Packet::error(id, StatusCode::Ok)
                }
            }
        }
        Packet::RealPath(p) => Packet::Name(russh_sftp::protocol::Name {
            id,
            files: vec![russh_sftp::protocol::File {
                filename: p.path.trim_end_matches('/').to_string(),
                longname: String::new(),
                attrs: FileAttributes::empty(),
            }],
        }),
        Packet::Rename(p) => {
            if let Some((path, data)) = server.appear_before_rename.take() {
                server.files.insert(path, data);
            }
            if server.files.contains_key(&p.newpath) {
                Packet::error(id, StatusCode::Failure)
            } else if let Some(data) = server.files.remove(&p.oldpath) {
                server.files.insert(p.newpath.clone(), data);
                if server.lose_rename_reply && p.newpath == "/target" {
                    server.lose_rename_reply = false;
                    return (None, 0);
                }
                Packet::error(id, StatusCode::Ok)
            } else {
                Packet::error(id, StatusCode::NoSuchFile)
            }
        }
        Packet::Extended(p) if p.request == "fsync@openssh.com" => {
            Packet::error(id, StatusCode::Ok)
        }
        Packet::Extended(p) if p.request == "posix-rename@openssh.com" => {
            let mut bytes = Bytes::from(p.data);
            let n = bytes.get_u32() as usize;
            let from = String::from_utf8(bytes.copy_to_bytes(n).to_vec()).unwrap();
            let n = bytes.get_u32() as usize;
            let to = String::from_utf8(bytes.copy_to_bytes(n).to_vec()).unwrap();
            if let Some((path, data)) = server.appear_before_rename.take() {
                server.files.insert(path, data);
            }
            let data = server.files.remove(&from).unwrap();
            server.files.insert(to, data);
            Packet::error(id, StatusCode::Ok)
        }
        Packet::Remove(p) => {
            if server.refuse_remove.contains(&p.filename) {
                // A partial the server will not let go: a read-only file, or a
                // permission the transfer's account lacks.
                Packet::error(id, StatusCode::Failure)
            } else if server.files.remove(&p.filename).is_some() {
                Packet::error(id, StatusCode::Ok)
            } else {
                Packet::error(id, StatusCode::NoSuchFile)
            }
        }
        other => panic!("unimplemented fixture packet: {other:?}"),
    };
    if matches!(reply, Packet::Data(_)) {
        if let Some((path, bytes)) = server.replace_after_read.take() {
            server.files.insert(path, bytes);
        }
    }
    (Some(reply), delay)
}

fn payload(size: usize) -> Vec<u8> {
    (0..size)
        .map(|n| (n.wrapping_mul(13) ^ (n >> 12)) as u8)
        .collect()
}

/// The directory that holds `path`, with the root kept as "/".
fn parent_of(path: &str) -> &str {
    match path.rsplit_once('/') {
        Some(("", _)) => "/",
        Some((parent, _)) => parent,
        None => "/",
    }
}

#[tokio::test]
async fn source_file_links_are_read_but_destination_links_are_not_replaced() {
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), b"linked contents".to_vec())]),
        links: HashMap::from([("/alias".into(), "/source".into())]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let target = f.root.join("download");
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/alias".into(),
        upload: false,
        directory: false,
    };
    copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(std::fs::read(target).unwrap(), b"linked contents");
    assert!(copy(
        &job,
        &f.remote,
        Item {
            upload: true,
            ..item
        },
        4,
        &Semaphore::new(2)
    )
    .await
    .unwrap_err()
    .message
    .contains("symlink"));
    assert_eq!(f.state.lock().files["/source"], b"linked contents");
}

#[tokio::test]
async fn upload_resumes_only_confirmed_prefix_after_out_of_order_acknowledgements() {
    let f = Fixture::new(Server {
        files: HashMap::from([("/target".into(), b"original".to_vec())]),
        fail_write_at: Some(4 * 1024 * 1024),
        ..Server::default()
    })
    .await;
    let bytes = payload(5 * 1024 * 1024 + 91);
    let item = f.upload(&bytes);
    let job = f.job();
    let large = Semaphore::new(2);
    assert!(copy(&job, &f.remote, item.clone(), 8, &large)
        .await
        .is_err());
    let cp = job.checkpoint(&job.key(&item)).unwrap();
    assert_eq!(cp.offset, 4 * 1024 * 1024);
    assert_eq!(cp.prefix_hash, local::digest(&bytes[..cp.offset as usize]));
    assert_eq!(f.state.lock().files["/target"], b"original");
    assert!(f.state.lock().peak > 1, "writes must be pipelined");
    f.state.lock().fail_write_at = None;
    f.state.lock().writes.clear();
    copy(&job, &f.remote, item.clone(), 8, &large)
        .await
        .unwrap();
    assert!(f
        .state
        .lock()
        .writes
        .iter()
        .all(|&offset| offset >= cp.offset));
    assert_eq!(f.state.lock().files["/target"], bytes);
    assert!(job.checkpoint(&job.key(&item)).unwrap().complete);
}

#[tokio::test]
async fn short_data_packets_are_completed_and_the_original_is_replaced_only_on_success() {
    let bytes = payload(300_007);
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), bytes.clone())]),
        short_reads: true,
        ..Server::default()
    })
    .await;
    let job = f.job();
    let target = f.root.join("target");
    std::fs::write(&target, b"old").unwrap();
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    copy(&job, &f.remote, item, 8, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(std::fs::read(target).unwrap(), bytes);
}

#[tokio::test]
async fn a_stalled_write_times_out_without_replacing_the_destination() {
    let f = Fixture::new(Server {
        files: HashMap::from([("/target".into(), b"old".to_vec())]),
        stall_writes: true,
        ..Server::default()
    })
    .await;
    let item = f.upload(b"new");
    let job = f.job();
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        copy(&job, &f.remote, item.clone(), 8, &Semaphore::new(2)),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(result.code, "timeout");
    assert_eq!(job.checkpoint(&job.key(&item)).unwrap().offset, 0);
    assert_eq!(f.state.lock().files["/target"], b"old");
}

/// The same pipeline against a server that answers one request at a time and
/// spends real time on each. A request's wait therefore grows with the backlog
/// ahead of it, while progress itself never stops. That wait used to be cut
/// off at a per-request deadline and reported as a stall, which turned a slow
/// server or link into a retry loop; the transfer must instead finish.
#[tokio::test]
async fn a_slow_serial_server_does_not_stall_a_pipelined_upload() {
    let f = Fixture::new(Server {
        serial: true,
        delay_ms: 250,
        ..Server::default()
    })
    .await;
    let bytes = payload(2 * 1024 * 1024);
    let item = f.upload(&bytes);
    let job = f.job();
    let started = std::time::Instant::now();
    copy(&job, &f.remote, item.clone(), 8, &Semaphore::new(2))
        .await
        .unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(30),
        "sixteen serialised replies at 250 ms each fit well inside this bound"
    );
    assert_eq!(f.state.lock().files["/target"], bytes);
    assert!(job.checkpoint(&job.key(&item)).unwrap().complete);
}

/// The download side of the same queue, where the backlog is server replies
/// rather than writes.
#[tokio::test]
async fn a_slow_serial_server_does_not_stall_a_pipelined_download() {
    let bytes = payload(2 * 1024 * 1024);
    let f = Fixture::new(Server {
        serial: true,
        delay_ms: 250,
        files: HashMap::from([("/source".into(), bytes.clone())]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let target = f.root.join("download");
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    let started = std::time::Instant::now();
    copy(&job, &f.remote, item, 8, &Semaphore::new(2))
        .await
        .unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(30),
        "the pipelined reads must outlive their own queue"
    );
    assert_eq!(std::fs::read(target).unwrap(), bytes);
}

#[tokio::test]
async fn pause_interrupts_a_stalled_write_and_resume_reuses_the_job() {
    let f = Fixture::new(Server {
        stall_writes: true,
        ..Server::default()
    })
    .await;
    let bytes = payload(600_001);
    let item = f.upload(&bytes);
    let job = f.job();
    let running_job = job.clone();
    let remote = f.remote.clone();
    let running_item = item.clone();
    let task = tokio::spawn(async move {
        copy(&running_job, &remote, running_item, 8, &Semaphore::new(2)).await
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        while f.state.lock().writes.is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    job.control.set(1);
    let error = tokio::time::timeout(Duration::from_millis(500), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(error.code, "paused");
    job.control.set(0);
    f.state.lock().stall_writes = false;
    copy(&job, &f.remote, item, 8, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(f.state.lock().files["/target"], bytes);
}

#[tokio::test]
async fn retry_reconciles_a_successful_rename_whose_reply_was_lost() {
    let f = Fixture::new(Server {
        files: HashMap::from([("/target".into(), b"old".to_vec())]),
        lose_rename_reply: true,
        ..Server::default()
    })
    .await;
    let item = f.upload(b"new contents");
    let job = f.job();
    let large = Semaphore::new(2);
    assert!(copy(&job, &f.remote, item.clone(), 8, &large)
        .await
        .is_err());
    assert_eq!(f.state.lock().files["/target"], b"new contents");
    f.state.lock().writes.clear();
    copy(&job, &f.remote, item.clone(), 8, &large)
        .await
        .unwrap();
    assert!(f.state.lock().writes.is_empty());
    assert!(!f
        .state
        .lock()
        .files
        .keys()
        .any(|name| name.ends_with(".backup")));
    assert!(job.checkpoint(&job.key(&item)).unwrap().complete);
}

#[tokio::test]
async fn posix_rename_replaces_the_target_without_touching_an_unowned_backup() {
    let mut f = Fixture::new(Server {
        files: HashMap::from([("/target".into(), b"old".to_vec())]),
        ..Server::default()
    })
    .await;
    Arc::get_mut(&mut f.remote)
        .unwrap()
        .extensions
        .insert("posix-rename@openssh.com".into(), "1".into());
    let item = f.upload(b"new contents");
    let job = f.job();
    let backup = format!("/.edgeterm-{}.backup", job.key(&item));
    f.state
        .lock()
        .files
        .insert(backup.clone(), b"unowned file".to_vec());
    copy(&job, &f.remote, item, 8, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(f.state.lock().files["/target"], b"new contents");
    assert_eq!(f.state.lock().files[&backup], b"unowned file");
}

#[tokio::test]
async fn source_changes_and_partial_tampering_block_resume() {
    let f = Fixture::new(Server {
        fail_write_at: Some(4 * 1024 * 1024),
        ..Server::default()
    })
    .await;
    let bytes = payload(5 * 1024 * 1024);
    let item = f.upload(&bytes);
    let job = f.job();
    let large = Semaphore::new(2);
    assert!(copy(&job, &f.remote, item.clone(), 8, &large)
        .await
        .is_err());
    let cp = job.checkpoint(&job.key(&item)).unwrap();
    f.state.lock().files.get_mut(&cp.temporary).unwrap()[12345] ^= 1;
    f.state.lock().fail_write_at = None;
    assert!(copy(&job, &f.remote, item.clone(), 8, &large)
        .await
        .unwrap_err()
        .message
        .contains("checkpoint changed"));
    std::fs::write(&item.local, b"changed").unwrap();
    assert!(copy(&job, &f.remote, item.clone(), 8, &large)
        .await
        .unwrap_err()
        .message
        .contains("source changed"));
    assert!(!f.state.lock().files.contains_key("/target"));
}

/// A batch may hold more large files than the two slots that transfer at
/// once. Waiting for a slot is a local wait: it must not be reported as a
/// timeout while the files ahead are still moving, and a cancel must still
/// interrupt it at once.
#[tokio::test]
async fn a_large_file_waiting_for_its_slot_is_not_a_timeout_and_still_cancels() {
    let f = Fixture::new(Server::default()).await;
    let bytes = payload(16 * 1024 * 1024 + 1);
    let item = f.upload(&bytes);
    let job = f.job();
    let large = Arc::new(Semaphore::new(2));
    let _first = large.clone().acquire_owned().await.unwrap();
    let _second = large.clone().acquire_owned().await.unwrap();
    let task = {
        let job = job.clone();
        let remote = f.remote.clone();
        let item = item.clone();
        let large = large.clone();
        tokio::spawn(async move { copy(&job, &remote, item, 8, &large).await })
    };
    // Long enough for the copy to reach the slot and settle there.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !task.is_finished(),
        "a large file must wait for a slot, not fail: {:?}",
        task.is_finished()
    );
    job.control.set(2);
    let error = tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .expect("cancel must interrupt the slot wait")
        .unwrap()
        .unwrap_err();
    assert_eq!(error.code, "cancelled");
}

/// The slot wait used to run inside the 30 s operation deadline, so a batch
/// with three or more large files failed the waiting one while the first two
/// were still legitimately transferring — and the retry repeated it. This must
/// actually wait out that deadline, so it is ignored by default and run
/// explicitly; see the commit's `Tests:` line.
#[tokio::test]
#[ignore = "waits out the old 30 s slot deadline; run explicitly with --ignored"]
async fn a_large_file_waiting_for_a_slot_outlives_the_old_deadline() {
    let f = Fixture::new(Server::default()).await;
    let bytes = payload(16 * 1024 * 1024 + 1);
    let item = f.upload(&bytes);
    let job = f.job();
    let large = Arc::new(Semaphore::new(2));
    let first = large.clone().acquire_owned().await.unwrap();
    let second = large.clone().acquire_owned().await.unwrap();
    let task = {
        let job = job.clone();
        let remote = f.remote.clone();
        let item = item.clone();
        let large = large.clone();
        tokio::spawn(async move { copy(&job, &remote, item, 8, &large).await })
    };
    tokio::time::sleep(Duration::from_secs(31)).await;
    assert!(
        !task.is_finished(),
        "the slot wait must outlive the old 30 s operation deadline"
    );
    drop(first);
    drop(second);
    task.await.unwrap().unwrap();
    assert_eq!(f.state.lock().files["/target"], bytes);
}

#[tokio::test]
async fn a_failed_file_does_not_block_other_files_in_the_batch() {
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), b"good".to_vec())]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let items = vec![
        Item {
            local: f.root.join("bad").to_string_lossy().into(),
            remote: "/missing".into(),
            upload: false,
            directory: false,
        },
        Item {
            local: f.root.join("good").to_string_lossy().into(),
            remote: "/source".into(),
            upload: false,
            directory: false,
        },
    ];
    assert!(copy_files(&job, &f.remote, items).await.is_err());
    assert_eq!(std::fs::read(f.root.join("good")).unwrap(), b"good");
    assert_eq!(job.snapshot.lock().failed_files.len(), 1);
    assert_eq!(job.snapshot.lock().completed_files, 1);
}

#[tokio::test]
async fn cancel_restores_an_original_moved_before_interrupted_commit() {
    let f = Fixture::new(Server {
        files: HashMap::from([("/target".into(), b"original".to_vec())]),
        stall_writes: true,
        ..Server::default()
    })
    .await;
    let item = f.upload(b"new");
    let job = f.job();
    assert!(copy(&job, &f.remote, item.clone(), 8, &Semaphore::new(2))
        .await
        .is_err());
    let mut cp = job.checkpoint(&job.key(&item)).unwrap();
    cp.committing = true;
    cp.owns_backup = true;
    {
        let mut state = f.state.lock();
        let old = state.files.remove("/target").unwrap();
        state.files.insert(cp.backup.clone(), old);
    }
    cleanup_remote(&f.remote, vec![cp.clone()], None)
        .await
        .unwrap();
    assert_eq!(f.state.lock().files["/target"], b"original");
    assert!(!f.state.lock().files.contains_key(&cp.temporary));
    assert!(!f.state.lock().files.contains_key(&cp.backup));
}

#[tokio::test]
async fn local_resume_discards_unconfirmed_tail_and_rejects_changed_destination() {
    let bytes = payload(300_007);
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), bytes.clone())]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let target = f.root.join("target");
    std::fs::write(&target, b"old").unwrap();
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    let key = job.key(&item);
    let temp = local::sibling(&target, &key, "part").unwrap();
    std::fs::write(&temp, [&bytes[..131072], b"unconfirmed tail"].concat()).unwrap();
    let cp = Checkpoint {
        key,
        item: item.clone(),
        source: f
            .remote
            .signature("/source", &job.control)
            .await
            .unwrap()
            .unwrap(),
        original: local::target_signature(&target).unwrap(),
        temporary: temp.to_string_lossy().into(),
        backup: String::new(),
        offset: 131072,
        prefix_hash: local::digest(&bytes[..131072]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    job.save(&cp).unwrap();
    std::fs::write(&target, b"external edit").unwrap();
    let error = copy(&job, &f.remote, item.clone(), 8, &Semaphore::new(2))
        .await
        .unwrap_err();
    assert!(error.message.contains("destination changed"));
    assert_eq!(std::fs::read(&target).unwrap(), b"external edit");
    assert_eq!(std::fs::read(temp).unwrap(), bytes);
}

#[tokio::test]
async fn upload_reader_preserves_the_signature_and_starts_at_the_checkpoint() {
    let f = Fixture::new(Server::default()).await;
    for size in [0, 17, 65536, 65537, 256 * 1024] {
        let bytes = payload(size);
        let item = f.upload(&bytes);
        let path = Path::new(&item.local);
        for offset in [0, size / 2, size] {
            let (signature, mut reader) = open_upload(path, offset as u64).unwrap();
            assert_eq!(signature, local::signature(path).unwrap());
            let mut actual = Vec::new();
            reader.read_to_end(&mut actual).await.unwrap();
            assert_eq!(actual, &bytes[offset..]);
        }
        assert!(open_upload(path, size as u64 + 1).is_err());
    }
}

#[tokio::test]
async fn sampled_upload_rechecks_the_source_before_publishing() {
    let gate = Arc::new(Semaphore::new(0));
    let f = Fixture::new(Server {
        write_gate: Some(gate.clone()),
        ..Server::default()
    })
    .await;
    let item = f.upload(b"before");
    let path = item.local.clone();
    let job = f.job();
    let large = Semaphore::new(2);
    let edit = async {
        tokio::time::timeout(Duration::from_secs(3), async {
            while f.state.lock().pending_writes == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        std::fs::write(path, b"edited").unwrap();
        gate.add_permits(1);
    };
    let (result, ()) = tokio::join!(copy(&job, &f.remote, item, 4, &large), edit);
    assert!(result
        .unwrap_err()
        .message
        .contains("source changed during transfer"));
    assert!(!f.state.lock().files.contains_key("/target"));
}

#[tokio::test]
async fn fresh_upload_takes_the_small_file_fast_path() {
    let mut f = Fixture::new(Server::default()).await;
    {
        let remote = Arc::get_mut(&mut f.remote).unwrap();
        remote
            .extensions
            .insert("fsync@openssh.com".into(), "1".into());
        remote
            .extensions
            .insert("posix-rename@openssh.com".into(), "1".into());
    }
    let item = f.upload(b"fast path");
    let job = f.job();
    copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(f.state.lock().files["/target"], b"fast path");
    // Five round trips per fresh file: probe the destination, create the
    // partial, write it, close it and rename it into place. Stat'ing the
    // partial this run just created, truncating a zero offset, probing for
    // a backup that cannot exist and flushing the server's disk are all
    // skipped on this path.
    assert_eq!(f.count("lstat"), 2);
    assert_eq!(f.count("open"), 1);
    assert_eq!(f.count("write"), 1);
    assert_eq!(f.count("close"), 1);
    // A fresh file is committed with the plain rename, which refuses an
    // existing target; posix-rename is kept for replacing a file that was
    // there when the transfer started.
    assert_eq!(f.count("rename"), 1);
    assert_eq!(f.count("posix-rename@openssh.com"), 0);
    assert_eq!(f.count("fsetstat"), 0);
    assert_eq!(f.count("fsync@openssh.com"), 0);
}

/// The close runs only after every write has been acknowledged. The
/// previous implementation queued the close beside the pipelined writes;
/// the write futures are lazy (they charge the pacer and take their
/// permit when first polled), so under pacing the close could reach the
/// server while writes were still waiting, and a real sftp-server then
/// failed the late writes against a closed handle. The fixture now
/// retires a handle at close and fails late writes, so a raced close
/// fails this test outright.
#[tokio::test]
async fn the_close_waits_for_every_write_acknowledgement() {
    let f = Fixture::new(Server {
        delay_ms: 2,
        ..Server::default()
    })
    .await;
    let bytes = payload(300_007);
    let item = f.upload(&bytes);
    let job = f.job();
    copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(f.state.lock().files["/target"], bytes);
    assert!(
        !f.state.lock().close_with_pending_write,
        "the close overlapped write replies still in flight"
    );
}

/// The same barrier under a low rate with a short final window: the last
/// pipeline window is not full, several write futures are still waiting
/// for budget when the end is reached, and the close must not overtake
/// them. The fixture fails any write that arrives after its close, so a
/// clean finish with intact content is the assertion.
#[tokio::test]
async fn a_paced_upload_with_a_short_final_window_commits_intact() {
    let rate = 64 * 1024u64;
    let f = Fixture::new(Server {
        rate_limit_bps: Some(rate),
        ..Server::default()
    })
    .await;
    let bytes = payload(150_003);
    let item = f.upload(&bytes);
    let job = f.job();
    copy(&job, &f.remote, item, 4, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(f.state.lock().files["/target"], bytes);
    assert!(f.count("close") >= 1);
}

/// A fresh small file journals twice: the checkpoint that claims the
/// partial, and the completion. The previous implementation wrote the
/// journal six times per file, and each write is a blocking disk call.
#[tokio::test]
async fn a_small_file_batch_journals_its_start_and_its_end_only() {
    let f = Fixture::new(Server::default()).await;
    let job = f.job();
    local::save_counts::register(&job.directory);
    let mut items = Vec::new();
    for n in 0..100 {
        let path = f.root.join(format!("small-{n}"));
        std::fs::write(&path, payload(4096)).unwrap();
        items.push(Item {
            local: path.to_string_lossy().into(),
            remote: format!("/small-{n}"),
            upload: true,
            directory: false,
        });
    }
    copy_files(&job, &f.remote, items).await.unwrap();
    let saves = local::save_counts::count(&job.directory);
    local::save_counts::clear(&job.directory);
    assert_eq!(saves, 200);
    assert_eq!(f.state.lock().files.len(), 100);
    assert_eq!(job.snapshot.lock().completed_files, 100);
}

#[tokio::test]
async fn new_files_at_one_mib_only_save_ownership_and_completion() {
    let bytes = payload(1024 * 1024);
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), bytes.clone())]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let download = Item {
        local: f.root.join("download").to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    for item in [f.upload(&bytes), download] {
        local::save_counts::register(&job.directory);
        copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
            .await
            .unwrap();
        let saves = local::save_counts::count(&job.directory);
        local::save_counts::clear(&job.directory);
        assert_eq!(saves, 2);
        let cp = job.checkpoint(&job.key(&item)).unwrap();
        assert!(cp.complete);
        assert_eq!(cp.offset, bytes.len() as u64);
        assert_eq!(cp.prefix_hash, local::digest(&bytes));
    }
    assert_eq!(std::fs::read(f.root.join("download")).unwrap(), bytes);
    assert_eq!(f.state.lock().files["/target"], bytes);
}

#[tokio::test]
async fn a_download_never_adopts_a_colliding_local_partial_on_retry() {
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), payload(4096))]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let target = f.root.join("download");
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    let key = job.key(&item);
    let part = local::sibling(&target, &key, "part").unwrap();
    std::fs::write(&part, b"unrelated").unwrap();
    for _ in 0..2 {
        copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
            .await
            .unwrap_err();
        assert!(!job.checkpoint(&key).is_some_and(|cp| cp.owns_temporary));
        assert_eq!(std::fs::read(&part).unwrap(), b"unrelated");
    }
}

/// A larger upload persists ownership, the final acknowledged prefix,
/// commit intent and completion. Neither ownership nor EOF is written twice.
#[tokio::test]
async fn a_multi_chunk_file_keeps_its_checkpoints() {
    let f = Fixture::new(Server::default()).await;
    let job = f.job();
    local::save_counts::register(&job.directory);
    let bytes = payload(1024 * 1024 + 1);
    let item = f.upload(&bytes);
    copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap();
    let saves = local::save_counts::count(&job.directory);
    local::save_counts::clear(&job.directory);
    assert_eq!(f.state.lock().files["/target"], bytes);
    assert_eq!(saves, 4);
    let checkpoint = job.checkpoint(&job.key(&item)).unwrap();
    assert_eq!(checkpoint.prefix_hash, local::digest(&bytes));
    assert!(checkpoint.complete);
}

#[tokio::test]
async fn download_at_checkpoint_boundary_saves_the_final_prefix_once() {
    let bytes = payload(4 * 1024 * 1024);
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), bytes.clone())]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let item = Item {
        local: f.root.join("download").to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    local::save_counts::register(&job.directory);
    copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap();
    let saves = local::save_counts::count(&job.directory);
    local::save_counts::clear(&job.directory);
    // Initial state, exclusive local creation, EOF, commit and completion.
    assert_eq!(saves, 5);
    assert_eq!(std::fs::read(&item.local).unwrap(), bytes);
    assert_eq!(
        job.checkpoint(&job.key(&item)).unwrap().prefix_hash,
        local::digest(&bytes)
    );
}

/// A coalesced journal does not record the commit, so a retry can find the
/// partial renamed away with the completion unsaved. The job counts the file
/// as done when the destination holds exactly the bytes this job wrote: the
/// same size and the same digest as the local source.
#[tokio::test]
async fn a_retry_counts_a_file_done_when_the_target_holds_what_the_job_wrote() {
    let f = Fixture::new(Server::default()).await;
    let bytes = b"the whole file".to_vec();
    let item = f.upload(&bytes);
    let job = f.job();
    let key = job.key(&item);
    // The state a crash between the rename and the completion save leaves:
    // the partial is gone, the destination holds the file, and the journal
    // still says the file is unfinished.
    f.state.lock().files.insert("/target".into(), bytes.clone());
    let cp = Checkpoint {
        key,
        item: item.clone(),
        source: local::signature(Path::new(&item.local)).unwrap(),
        original: None,
        temporary: format!("/.edgeterm-{}.part", job.key(&item)),
        backup: String::new(),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    job.save(&cp).unwrap();
    f.state.lock().writes.clear();
    copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap();
    assert!(f.state.lock().writes.is_empty(), "the file was rewritten");
    assert_eq!(f.state.lock().files["/target"], bytes);
    let done = job.checkpoint(&job.key(&item)).unwrap();
    assert!(done.complete && !done.owns_temporary);
    assert_eq!(done.offset, bytes.len() as u64);
    assert_eq!(done.prefix_hash, local::digest(&bytes));
}

/// The same recovery refuses when the destination holds anything else: a
/// destination this job never wrote is never adopted as its result.
#[tokio::test]
async fn a_retry_reports_a_conflict_when_the_target_is_not_what_the_job_wrote() {
    let f = Fixture::new(Server::default()).await;
    let item = f.upload(b"the whole file");
    let job = f.job();
    f.state
        .lock()
        .files
        .insert("/target".into(), b"someone else's file".to_vec());
    let cp = Checkpoint {
        key: job.key(&item),
        item: item.clone(),
        source: local::signature(Path::new(&item.local)).unwrap(),
        original: None,
        temporary: format!("/.edgeterm-{}.part", job.key(&item)),
        backup: String::new(),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    job.save(&cp).unwrap();
    let error = copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap_err();
    assert!(error.message.contains("remote partial disappeared"));
    assert_eq!(f.state.lock().files["/target"], b"someone else's file");
}

/// The download side of the same rule: the local partial is gone and the
/// local destination already holds the source's bytes.
#[tokio::test]
async fn a_download_retry_counts_a_file_done_when_the_target_holds_the_source() {
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), b"download me".to_vec())]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let target = f.root.join("target");
    std::fs::write(&target, b"download me").unwrap();
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    let key = job.key(&item);
    let cp = Checkpoint {
        key: key.clone(),
        item: item.clone(),
        source: f
            .remote
            .signature("/source", &job.control)
            .await
            .unwrap()
            .unwrap(),
        original: None,
        temporary: local::sibling(&target, &key, "part")
            .unwrap()
            .to_string_lossy()
            .into(),
        backup: String::new(),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    job.save(&cp).unwrap();
    copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"download me");
    let done = job.checkpoint(&key).unwrap();
    assert!(done.complete && !done.owns_temporary);
    assert_eq!(done.offset, 11);
    assert_eq!(done.prefix_hash, local::digest(b"download me"));
    // Two reads sample the source signature and one verifies the recovery;
    // no data transfer happened.
    assert_eq!(f.count("read"), 3);
    copy(&job, &f.remote, item, 4, &Semaphore::new(2))
        .await
        .unwrap();
    assert!(!Path::new(&done.temporary).exists());
}

/// A journal save is a blocking disk write. Run inside an async fn it holds
/// the runtime thread, so every other task on that thread (other files of the
/// batch, the session's own IO) waits for it. The saves are slowed to 100 ms
/// here and a ticker task measures the longest time it was kept from running.
#[tokio::test]
async fn journal_saves_do_not_block_the_async_runtime() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    let f = Fixture::new(Server::default()).await;
    let item = f.upload(b"small file");
    let job = f.job();
    local::slow_saves::register(&job.directory, Duration::from_millis(100));

    let stop = Arc::new(AtomicBool::new(false));
    let ticker = {
        let stop = stop.clone();
        tokio::spawn(async move {
            let mut worst = Duration::ZERO;
            let mut last = Instant::now();
            while !stop.load(Ordering::Relaxed) {
                tokio::time::sleep(Duration::from_millis(2)).await;
                let now = Instant::now();
                worst = worst.max(now - last);
                last = now;
            }
            worst
        })
    };
    let result = copy(&job, &f.remote, item, 4, &Semaphore::new(2)).await;
    stop.store(true, Ordering::Relaxed);
    let worst = ticker.await.unwrap();
    local::slow_saves::clear(&job.directory);

    result.unwrap();
    assert_eq!(f.state.lock().files["/target"], b"small file");
    assert!(
        worst < Duration::from_millis(50),
        "a journal save held the runtime for {worst:?}"
    );
}

/// The commit checks that the destination is still absent, then renames. A
/// file another writer creates in between must not be replaced: with
/// posix-rename (which overwrites) that check-then-rename left a window, so a
/// fresh upload now uses the plain rename, which refuses an existing target.
#[tokio::test]
async fn a_target_created_during_commit_is_not_overwritten_by_a_fresh_upload() {
    let mut f = Fixture::new(Server {
        appear_before_rename: Some(("/target".into(), b"someone else".to_vec())),
        ..Server::default()
    })
    .await;
    Arc::get_mut(&mut f.remote)
        .unwrap()
        .extensions
        .insert("posix-rename@openssh.com".into(), "1".into());
    let item = f.upload(b"mine");
    let job = f.job();
    let error = copy(&job, &f.remote, item, 4, &Semaphore::new(2))
        .await
        .unwrap_err();
    assert_eq!(error.code, "conflict");
    assert_eq!(f.state.lock().files["/target"], b"someone else");
}

/// The initial source sample already contains a small file's entire content.
/// Reuse it for the download but still take the final signature, with exactly
/// the same digest as existing recovery journals.
#[tokio::test]
async fn throughput_small_download_reuses_the_initial_sample() {
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), b"download me".to_vec())]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let target = f.root.join("download");
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"download me");
    // The first signature supplies the data; the second verifies the source.
    assert_eq!(f.count("read"), 2);
    assert_eq!(f.count("lstat"), 2);
    assert_eq!(f.count("open"), 2);

    // The stored signature is the one the sampled bytes have always produced:
    // SHA-256 over the sample taken twice.
    let stored = job.checkpoint(&job.key(&item)).unwrap().source;
    let mut context = Context::new(&SHA256);
    context.update(b"download me");
    context.update(b"download me");
    assert_eq!(stored.sample, local::hex(context.finish().as_ref()));
}

#[tokio::test]
async fn sampled_download_still_rejects_a_source_changed_before_commit() {
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), b"before".to_vec())]),
        replace_after_read: Some(("/source".into(), b"after!".to_vec())),
        ..Server::default()
    })
    .await;
    let target = f.root.join("download");
    std::fs::write(&target, b"original destination").unwrap();
    let job = f.job();
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    let error = copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap_err();
    assert_eq!(error.code, "conflict");
    assert!(error.message.contains("source changed during transfer"));
    assert_eq!(std::fs::read(target).unwrap(), b"original destination");
    assert!(!job.checkpoint(&job.key(&item)).unwrap().complete);
}

#[tokio::test]
async fn sampled_download_handles_empty_files_and_the_sample_boundary() {
    for size in [0, 64 * 1024, 64 * 1024 + 1] {
        let bytes = payload(size);
        let f = Fixture::new(Server {
            files: HashMap::from([("/source".into(), bytes.clone())]),
            short_reads: true,
            ..Server::default()
        })
        .await;
        let target = f.root.join("download");
        let item = Item {
            local: target.to_string_lossy().into(),
            remote: "/source".into(),
            upload: false,
            directory: false,
        };
        copy(&f.job(), &f.remote, item, 4, &Semaphore::new(2))
            .await
            .unwrap();
        assert_eq!(std::fs::read(target).unwrap(), bytes);
        assert_eq!(f.count("open"), if size <= 64 * 1024 { 2 } else { 3 });
    }
}

#[tokio::test]
async fn sampled_download_resumes_the_confirmed_prefix_and_discards_its_tail() {
    let bytes = payload(64 * 1024);
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), bytes.clone())]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let target = f.root.join("download");
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    let key = job.key(&item);
    let partial = local::sibling(&target, &key, "part").unwrap();
    let mut partial_bytes = bytes[..4096].to_vec();
    partial_bytes.extend_from_slice(b"unconfirmed tail");
    std::fs::write(&partial, partial_bytes).unwrap();
    let cp = Checkpoint {
        key: key.clone(),
        item: item.clone(),
        source: f
            .remote
            .source_signature("/source", &job.control)
            .await
            .unwrap()
            .unwrap(),
        original: None,
        temporary: partial.to_string_lossy().into(),
        backup: String::new(),
        offset: 4096,
        prefix_hash: local::digest(&bytes[..4096]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    job.save(&cp).unwrap();
    copy(&job, &f.remote, item, 4, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(std::fs::read(target).unwrap(), bytes);
    assert!(job.checkpoint(&key).unwrap().complete);
    assert!(!partial.exists());
    // One sample to build the saved checkpoint, one reread of the remote prefix
    // the resume is about to build on, and two in the resumed copy.
    assert_eq!(f.count("read"), 4);
}

/// Uploads a real folder to a real SFTP server through the production
/// connect, plan and copy paths, and prints the time of each phase. It needs
/// a server, so it is ignored by default:
///
/// ```text
/// EDGETERM_BENCH_ADDR=127.0.0.1:2300 EDGETERM_BENCH_USER=me \
/// EDGETERM_BENCH_KEY=/path/to/key EDGETERM_BENCH_SOURCE=/path/to/folder \
/// EDGETERM_BENCH_REMOTE=/remote/empty/dir \
/// cargo test --lib benchmark_real_server_folder_upload -- --ignored --nocapture
/// ```
///
/// The remote directory should not exist yet or be empty. Host keys go to a
/// scratch file, not the user's known_hosts. It prints numbers and asserts
/// only that every file arrived; run it with a release build for figures.
#[tokio::test]
#[ignore = "needs a real SFTP server; see the doc comment for the environment"]
async fn benchmark_real_server_folder_upload() {
    let var = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set"));
    let address = var("EDGETERM_BENCH_ADDR");
    let (host, port) = address
        .rsplit_once(':')
        .expect("EDGETERM_BENCH_ADDR is host:port");
    let scratch = std::env::temp_dir().join(format!("edgeterm-bench-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&scratch).unwrap();
    let transport = crate::session::ssh::test_transport(
        host,
        port.parse().expect("numeric port"),
        &var("EDGETERM_BENCH_USER"),
        &var("EDGETERM_BENCH_KEY"),
        &scratch.join("known_hosts"),
    )
    .await;
    let source = PathBuf::from(var("EDGETERM_BENCH_SOURCE"));
    let files = walk_count(&source);
    let job = super::super::test_job_items(
        scratch.clone(),
        vec![Item {
            local: source.to_string_lossy().into(),
            remote: var("EDGETERM_BENCH_REMOTE"),
            upload: true,
            directory: true,
        }],
    );
    *job.transport.lock() = Some(transport);

    let started = std::time::Instant::now();
    let mut remote = Remote::connect(&job).await.unwrap();
    // Optional: force the number of files in flight, to see how the time
    // scales with it. The job's own options are left alone.
    if let Ok(files) = std::env::var("EDGETERM_BENCH_FILES") {
        Arc::get_mut(&mut remote).unwrap().files = files.parse().expect("numeric files");
    }
    let connected = started.elapsed();
    let started = std::time::Instant::now();
    let items = plan(&job, &remote).await.unwrap();
    let planned = started.elapsed();
    let started = std::time::Instant::now();
    copy_files(&job, &remote, items).await.unwrap();
    let copied = started.elapsed();
    eprintln!(
        "real server upload of {files} files: files in flight={}, connect={connected:?}, plan={planned:?}, copy={copied:?}, plan+copy={:?}",
        remote.files,
        planned + copied
    );
    std::fs::remove_dir_all(&scratch).unwrap();
}

fn walk_count(dir: &Path) -> usize {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk_count(&path)
            } else {
                1
            }
        })
        .sum()
}

/// A real-server benchmark for tiny files, image-sized files and large files.
/// EdgeTerm and rclone use the same fixtures and verification. This test is
/// intentionally opt-in, writes only into a unique child of an explicitly
/// supplied disposable remote directory, and NEVER cleans up that remote
/// child (the operator must inspect the results before removing it).
///
/// Run one `(workload, direction)` per invocation with `--ignored --nocapture`;
/// repeat against the same server and settings with fresh, unique targets.
/// See scripts/README.md for the complete environment contract and examples.
#[test]
#[ignore = "requires an explicitly acknowledged, isolated OpenSSH benchmark server"]
fn benchmark_real_server_transfer_matrix() {
    // Keep the original single-thread baseline reproducible. The desktop
    // runtime also lets the SSH driver run in parallel with disk work.
    let workers: usize = std::env::var("EDGETERM_BENCH_WORKERS")
        .map(|value| value.parse().expect("numeric worker count"))
        .unwrap_or(1);
    let mut runtime = match workers {
        1 => tokio::runtime::Builder::new_current_thread(),
        2..=4 => {
            let mut runtime = tokio::runtime::Builder::new_multi_thread();
            runtime.worker_threads(workers);
            runtime
        }
        _ => panic!("EDGETERM_BENCH_WORKERS must be 1–4"),
    };
    runtime
        .enable_all()
        .build()
        .unwrap()
        .block_on(bench_transfer(workers));
}

async fn bench_transfer(workers: usize) {
    let var = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name} is required"));
    assert_eq!(
        var("EDGETERM_BENCH_ISOLATED"),
        "1",
        "run only against a disposable, isolated OpenSSH benchmark account"
    );
    let workload = var("EDGETERM_BENCH_CASE");
    assert!(
        matches!(workload.as_str(), "tiny" | "small" | "single" | "four"),
        "EDGETERM_BENCH_CASE must be tiny, small, single or four"
    );
    let direction = var("EDGETERM_BENCH_DIRECTION");
    assert!(
        matches!(direction.as_str(), "upload" | "download"),
        "EDGETERM_BENCH_DIRECTION must be upload or download"
    );
    let base = var("EDGETERM_BENCH_REMOTE_BASE");
    let base = base.trim_end_matches('/');
    assert!(
        base.starts_with('/')
            && !base.is_empty()
            && !base.split('/').any(|part| part == "." || part == "..")
            && !base.chars().any(|c| matches!(c, '\\' | '\n' | '\r')),
        "EDGETERM_BENCH_REMOTE_BASE must be an existing, isolated absolute POSIX directory"
    );
    let (host, port) = var("EDGETERM_BENCH_ADDR")
        .rsplit_once(':')
        .map(|(host, port)| (host.to_owned(), port.parse::<u16>().expect("numeric port")))
        .expect("EDGETERM_BENCH_ADDR must be host:port");
    let files = std::env::var("EDGETERM_BENCH_FILES")
        .ok()
        .map(|v| v.parse::<usize>().expect("numeric EDGETERM_BENCH_FILES"))
        .unwrap_or(16);
    let requests = std::env::var("EDGETERM_BENCH_REQUESTS")
        .ok()
        .map(|v| v.parse::<usize>().expect("numeric EDGETERM_BENCH_REQUESTS"))
        .unwrap_or(32);
    let chunk_kib = std::env::var("EDGETERM_BENCH_CHUNK_KIB")
        .ok()
        .map(|v| {
            v.parse::<usize>()
                .expect("numeric EDGETERM_BENCH_CHUNK_KIB")
        })
        .unwrap_or(128);
    let sftp_channels = std::env::var("EDGETERM_BENCH_CHANNELS")
        .ok()
        .map(|v| v.parse::<usize>().expect("numeric EDGETERM_BENCH_CHANNELS"))
        .unwrap_or(1);
    let options = super::super::Options {
        files,
        requests,
        chunk_kib,
        sftp_channels,
        ..Default::default()
    };
    options.validate().unwrap();

    let run_id = uuid::Uuid::new_v4().to_string();
    let remote_path = format!("{base}/edgeterm-bench-{run_id}");
    // Print the exact operator-owned target BEFORE any SFTP mutation. If
    // seeding, planning or verification panics, the failed test log still
    // identifies the unique remote directory that may need manual cleanup.
    println!(
        "EDGETERM_SFTP_BENCH_TARGET run_id={run_id} remote_path={remote_path} workload={workload} direction={direction}"
    );
    std::io::Write::flush(&mut std::io::stdout()).unwrap();
    let scratch = BenchScratch::new();
    let source = scratch.0.join("source");
    let expected = bench_prepare(&source, &workload);
    let expected_bytes: u64 = expected.iter().map(|f| f.size).sum();

    // A download needs a remote source. Seed it by the production SFTP copy
    // path OUTSIDE every measured interval; do not count seeding as download.
    if direction == "download" {
        let seed_root = scratch.0.join("seed-journal");
        let seed = super::super::test_job_items(
            seed_root,
            vec![Item {
                local: source.to_string_lossy().into(),
                remote: remote_path.clone(),
                upload: true,
                directory: true,
            }],
        );
        *seed.transport.lock() = Some(
            crate::session::ssh::test_transport(
                &host,
                port,
                &var("EDGETERM_BENCH_USER"),
                &var("EDGETERM_BENCH_KEY"),
                &scratch.0.join("known_hosts"),
            )
            .await,
        );
        let seed_remote = Remote::connect(&seed).await.unwrap();
        bench_check_remote_base(&seed_remote, base, &seed.control).await;
        assert!(
            seed_remote
                .attrs(&remote_path, &seed.control)
                .await
                .unwrap()
                .is_none(),
            "refusing to seed over an existing remote path"
        );
        let items = plan(&seed, &seed_remote).await.unwrap();
        assert_eq!(items.len(), expected.len(), "seeding omitted files");
        copy_files(&seed, &seed_remote, items).await.unwrap();
        drop(seed_remote);
        drop(seed);
    }

    let download = scratch.0.join("download");
    if direction == "download" {
        std::fs::create_dir(&download).unwrap();
    }
    let local_path = if direction == "upload" {
        &source
    } else {
        &download
    };
    let job = super::super::test_job_items(
        scratch.0.join("measured-journal"),
        vec![Item {
            local: local_path.to_string_lossy().into(),
            remote: remote_path.clone(),
            upload: direction == "upload",
            directory: true,
        }],
    );
    // test_job_items supplies production defaults. Override only the two
    // explicitly measured concurrency knobs, before the Arc is shared.
    let mut job = job;
    Arc::get_mut(&mut job).unwrap().options = options.clone();

    let started = Instant::now();
    *job.transport.lock() = Some(
        crate::session::ssh::test_transport(
            &host,
            port,
            &var("EDGETERM_BENCH_USER"),
            &var("EDGETERM_BENCH_KEY"),
            &scratch.0.join("known_hosts"),
        )
        .await,
    );
    let ssh_ms = bench_ms(started.elapsed());
    let started = Instant::now();
    let remote = Remote::connect(&job).await.unwrap();
    let sftp_ms = bench_ms(started.elapsed());
    let effective_files = remote.files;
    bench_check_remote_base(&remote, base, &job.control).await;
    if direction == "upload" {
        assert!(
            remote
                .attrs(&remote_path, &job.control)
                .await
                .unwrap()
                .is_none(),
            "refusing to upload over an existing remote path"
        );
    }
    let mut record = serde_json::json!({
        "schema": 2,
        "workers": workers,
        "run_id": run_id,
        "commit": std::env::var("EDGETERM_BENCH_COMMIT").ok(),
        "release_build": !cfg!(debug_assertions),
        "server_label": std::env::var("EDGETERM_BENCH_SERVER_LABEL")
            .unwrap_or_else(|_| "fixture".into()),
        "workload": workload,
        "direction": direction,
        "remote_path": remote_path,
        "local_scratch_path": scratch.0.to_string_lossy(),
        "local_scratch_filesystem": "not_detected",
        "files_expected": expected.len(),
        "bytes_expected": expected_bytes,
        "remote_cleanup_required": true
    });
    let mut error = None;
    let elapsed_ms;
    let mib = expected_bytes as f64 / (1024.0 * 1024.0);
    if let Some(exe) = std::env::var_os("EDGETERM_BENCH_RCLONE") {
        // Preflight and verification still use the fixture transport. rclone
        // opens its own connection, pinned to the very same fixture key.
        let version = tokio::process::Command::new(&exe)
            .arg("version")
            .output()
            .await
            .unwrap();
        assert!(version.status.success());
        record["engine"] = "rclone".into();
        record["version"] = String::from_utf8_lossy(&version.stdout)
            .lines()
            .next()
            .unwrap()
            .into();
        let mut command = tokio::process::Command::new(exe);
        for (key, _) in std::env::vars_os() {
            if key
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("RCLONE_")
            {
                command.env_remove(key);
            }
        }
        let target = format!(":sftp:{remote_path}");
        command
            .args([
                "copy",
                "--config=",
                "--sftp-host",
                &host,
                "--sftp-port",
                &port.to_string(),
                "--sftp-user",
                &var("EDGETERM_BENCH_USER"),
                "--sftp-key-file",
                &var("EDGETERM_BENCH_KEY"),
                "--sftp-known-hosts-file",
            ])
            .arg(scratch.0.join("known_hosts"));
        let tuned = std::env::var("EDGETERM_BENCH_RCLONE_TUNED").as_deref() == Ok("1");
        record["rclone_tuned"] = tuned.into();
        if tuned {
            // OpenSSH-specific test preset. rclone's concurrency is per file.
            command.args([
                "--transfers=16",
                "--sftp-concurrency=32",
                "--sftp-chunk-size=128Ki",
            ]);
        }
        if direction == "upload" {
            command.arg(local_path).arg(target);
        } else {
            command.arg(target).arg(local_path);
        }
        let started = Instant::now();
        let status = command.kill_on_drop(true).status().await.unwrap();
        elapsed_ms = bench_ms(started.elapsed());
        if !status.success() {
            error = Some(format!("rclone copy: {status}"));
        }
    } else {
        record["engine"] = "edgeterm".into();
        let echo = std::env::var("EDGETERM_BENCH_ECHO").unwrap_or_default();
        let mut probe = if matches!(echo.as_str(), "1" | "interactive" | "separate") {
            record["echo_mode"] = echo.clone().into();
            let transport = if echo == "separate" {
                // The shell would already be connected when the user starts
                // a transfer. The timed SSH login belongs to the file job.
                crate::session::ssh::test_transport(
                    &host,
                    port,
                    &var("EDGETERM_BENCH_USER"),
                    &var("EDGETERM_BENCH_KEY"),
                    &scratch.0.join("known_hosts"),
                )
                .await
            } else {
                job.transport.lock().clone().unwrap()
            };
            let channel = transport.command_channel().await.unwrap();
            channel.exec(false, "cat").await.unwrap();
            let mut stream = channel.into_stream();
            let mut idle = Vec::new();
            bench_echo(&mut stream, &mut idle, 21, None).await;
            record["echo_idle_ms"] = bench_latency(&mut idle[1..]);
            Some((transport, stream))
        } else {
            None
        };
        let started = Instant::now();
        let items = plan(&job, &remote).await.unwrap();
        let planned_ms = bench_ms(started.elapsed());
        let planned_files = items.len();
        let mut samples = Vec::new();
        local::save_counts::register(&job.directory);
        let started = Instant::now();
        let copy = copy_files(&job, &remote, items);
        let copied = if let Some((transport, stream)) = &mut probe {
            let input = (echo != "1").then_some(transport.as_ref());
            tokio::select! {
                result = copy => result,
                _ = bench_echo(stream, &mut samples, usize::MAX, input) => unreachable!(),
            }
        } else {
            copy.await
        };
        let copied_ms = bench_ms(started.elapsed());
        let intervals = local::save_counts::intervals(&job.directory);
        let mut waits: Vec<_> = intervals
            .iter()
            .filter(|row| row.0 == "journal")
            .map(|row| bench_ms(row.2 - row.1))
            .collect();
        if direction == "upload" {
            record_upload_activity(&mut record, &intervals, copied_ms);
        }
        record["journal_wait_ms"] = bench_latency(&mut waits);
        record["journal_wait_ms"]["sum"] = waits.iter().sum::<f64>().into();
        local::save_counts::clear(&job.directory);
        elapsed_ms = ssh_ms + sftp_ms + planned_ms + copied_ms;
        if probe.is_some() {
            record["echo_copy_ms"] = bench_latency(&mut samples);
        }
        let snapshot = job.snapshot.lock().clone();
        if let Err(e) = copied {
            error = Some(e.to_string());
        } else if planned_files != expected.len()
            || snapshot.total_files != expected.len()
            || snapshot.completed_files != expected.len()
            || snapshot.total != expected_bytes
            || snapshot.transferred != expected_bytes
        {
            error = Some(format!(
                "work mismatch: planned={planned_files}, total_files={}, completed={}, bytes={}/{expected_bytes}",
                snapshot.total_files, snapshot.completed_files, snapshot.transferred
            ));
        }
        record["files_planned"] = planned_files.into();
        record["files_reported_total"] = snapshot.total_files.into();
        record["files_completed"] = snapshot.completed_files.into();
        record["bytes_reported_total"] = snapshot.total.into();
        record["bytes_reported"] = snapshot.transferred.into();
        record["configured"] = serde_json::json!({ "files": files, "requests": requests, "chunk_kib": options.chunk_kib, "channels": sftp_channels });
        record["effective"] = serde_json::json!({
            "files_ceiling": effective_files, "channels":snapshot.sftp_channels_used, "read_bytes": remote.read_len, "write_bytes": remote.write_len
        });
        record["time_ms"] = serde_json::json!({
            "ssh": ssh_ms, "sftp": sftp_ms, "plan": planned_ms, "copy": copied_ms
        });
    }
    // Both engines must pass the same full read-back before reporting speed.
    let started = Instant::now();
    let mut verified = 0usize;
    if error.is_none() {
        for file in &expected {
            let actual = if direction == "upload" {
                let path = format!("{remote_path}/{}", file.name);
                match remote.attrs(&path, &job.control).await {
                    Ok(Some(attrs))
                        if attrs.size == Some(file.size)
                            && !attrs.is_symlink()
                            && !attrs.is_dir() =>
                    {
                        remote
                            .hash(&path, file.size, &job.control)
                            .await
                            .map_err(|e| e.to_string())
                    }
                    Ok(attrs) => Err(format!(
                        "unexpected remote size for {path}: {:?}",
                        attrs.and_then(|attrs| attrs.size)
                    )),
                    Err(e) => Err(e.to_string()),
                }
            } else {
                let path = download.join(&file.name);
                match std::fs::symlink_metadata(&path) {
                    Ok(meta) if meta.is_file() && meta.len() == file.size => {
                        bench_sha256(&path).map_err(|e| e.to_string())
                    }
                    Ok(meta) => Err(format!(
                        "unexpected local size for {}: {}",
                        file.name,
                        meta.len()
                    )),
                    Err(e) => Err(e.to_string()),
                }
            };
            match actual {
                Ok(hash) if hash == file.sha256 => verified += 1,
                Ok(_) => {
                    error = Some(format!("SHA-256 mismatch: {}", file.name));
                    break;
                }
                Err(e) => {
                    error = Some(format!("verify {}: {e}", file.name));
                    break;
                }
            }
        }
    }
    let verify_ms = bench_ms(started.elapsed());
    let passed = error.is_none() && verified == expected.len();
    record["captured_unix_ms"] = serde_json::json!(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis());
    record["files_sha256_verified"] = verified.into();
    record["status"] = if passed { "pass" } else { "fail" }.into();
    record["error"] = error.into();
    let timing = &mut record["time_ms"];
    timing["total"] = elapsed_ms.into();
    timing["verify_excluded"] = verify_ms.into();
    let rate = |ms: f64| serde_json::json!((passed && ms > 0.0).then(|| mib * 1000.0 / ms));
    let mut rates = serde_json::json!({"total": rate(elapsed_ms)});
    if let Some(copy) = timing["copy"].as_f64() {
        rates["copy"] = rate(copy);
        rates["plan_copy"] = rate(copy + timing["plan"].as_f64().unwrap());
    }
    record["throughput_mib_s"] = rates;
    let line = serde_json::to_string(&record).unwrap();
    println!("EDGETERM_SFTP_BENCH_JSON {line}");
    if let Ok(path) = std::env::var("EDGETERM_BENCH_OUTPUT") {
        let mut output = std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(path)
            .unwrap();
        std::io::Write::write_all(&mut output, format!("{line}\n").as_bytes()).unwrap();
    }
    assert!(
        passed,
        "benchmark transfer or SHA-256 check failed: {record}"
    );
}

// One outstanding byte on a second SSH channel. This measures transport
// responsiveness, not keyboard-to-paint time. Ignore any unfinished last ping.
async fn bench_echo(
    stream: &mut (impl AsyncRead + tokio::io::AsyncWrite + Unpin),
    samples: &mut Vec<f64>,
    count: usize,
    input: Option<&SharedTransport>,
) {
    for _ in 0..count {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let started = Instant::now();
        if let Some(transport) = input {
            transport.upload_window.note_input();
        }
        tokio::time::timeout(Duration::from_secs(10), async {
            stream.write_all(b"x").await.unwrap();
            stream.flush().await.unwrap();
            assert_eq!(stream.read_u8().await.unwrap(), b'x');
        })
        .await
        .expect("no reply from SSH echo channel");
        samples.push(bench_ms(started.elapsed()));
    }
}

// Merge overlapping waits across file lanes before comparing them to wall
// time. A write includes admission and waiting for its ACK, not just wire I/O.
fn covered_ms(intervals: &[local::save_counts::Interval], phases: &[&str]) -> f64 {
    let mut ranges: Vec<_> = intervals
        .iter()
        .filter(|row| phases.contains(&row.0))
        .map(|row| (row.1, row.2))
        .collect();
    ranges.sort_unstable();
    let mut until = None;
    let mut total = Duration::ZERO;
    for (start, end) in ranges {
        let previous = until.unwrap_or(start);
        total += end.saturating_duration_since(start.max(previous));
        until = Some(previous.max(end));
    }
    bench_ms(total)
}

fn record_upload_activity(
    record: &mut serde_json::Value,
    intervals: &[local::save_counts::Interval],
    copied_ms: f64,
) {
    let write = covered_ms(intervals, &["write"]);
    let combined = covered_ms(intervals, &["write", "journal"]);
    let mut activity = serde_json::json!({
        "journal_without_write_ms": (combined-write).max(0.0),
        "neither_ms": (copied_ms-combined).max(0.0),
    });
    for phase in [
        "journal",
        "write",
        "buffer",
        "read_hash",
        "admission",
        "request_ack",
        "ssh_backpressure",
    ] {
        let mut times: Vec<_> = intervals
            .iter()
            .filter(|row| row.0 == phase)
            .map(|row| bench_ms(row.2 - row.1))
            .collect();
        let mut stats = bench_latency(&mut times);
        stats["covered_ms"] = covered_ms(intervals, &[phase]).into();
        stats["mean_pending"] = (times.iter().sum::<f64>() / copied_ms).into();
        activity[phase] = stats;
    }
    record["upload_activity"] = activity;
}

#[test]
fn upload_activity_counts_concurrent_waits_once() {
    let t = Instant::now();
    let ms = |n| t + Duration::from_millis(n);
    let spans = [
        ("write", ms(3), ms(8)),
        ("journal", ms(6), ms(10)),
        ("write", ms(1), ms(4)),
        ("write", ms(4), ms(5)),
        ("write", ms(11), ms(12)),
    ];
    let mut row = serde_json::json!({});
    record_upload_activity(&mut row, &spans, 13.0);
    let activity = &row["upload_activity"];
    assert_eq!(activity["write"]["covered_ms"], 8.0);
    assert_eq!(activity["journal_without_write_ms"], 2.0);
    assert_eq!(activity["neither_ms"], 3.0);
}

fn bench_latency(samples: &mut [f64]) -> serde_json::Value {
    samples.sort_by(f64::total_cmp);
    let n = samples.len();
    serde_json::json!({
        "count": n,
        "p50": samples.get(n.saturating_sub(1) / 2),
        "p95": samples.get((95 * n).div_ceil(100).saturating_sub(1)),
        "max": samples.last()
    })
}

#[test]
fn echo_reports_nearest_rank_and_no_synthetic_samples() {
    let empty = bench_latency(&mut []);
    assert_eq!(empty["count"], 0);
    assert!(empty["p95"].is_null());
    let mut samples: Vec<_> = (1..=20).rev().map(f64::from).collect();
    let stats = bench_latency(&mut samples);
    assert_eq!(stats["p50"], 10.0);
    assert_eq!(stats["p95"], 19.0);
    assert_eq!(stats["max"], 20.0);
}

struct BenchScratch(PathBuf);
impl BenchScratch {
    fn new() -> Self {
        // On Linux, the default /tmp can be tmpfs. Callers measuring real
        // disk I/O may place this fixture on a representative local volume.
        let base = std::env::var_os("EDGETERM_BENCH_LOCAL_TEMP_BASE")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let base = base
            .canonicalize()
            .expect("benchmark local scratch base must exist");
        assert!(
            base.is_dir(),
            "benchmark local scratch base must be a directory"
        );
        let path = base.join(format!("edgeterm-bench-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for BenchScratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct BenchFile {
    name: String,
    size: u64,
    sha256: String,
}

fn bench_prepare(root: &Path, workload: &str) -> Vec<BenchFile> {
    let sizes: Vec<(String, u64)> = match workload {
        "tiny" => (0..1024)
            .map(|i| (format!("project/dir-{:02}/file-{i:04}.bin", i / 32), 4096))
            .collect(),
        "small" => (0..512)
            .map(|i| {
                (
                    format!("images/album-{:02}/frame-{i:04}.bin", i / 16),
                    1024 * 1024,
                )
            })
            .collect(),
        "single" => vec![("large/single.bin".into(), 512 * 1024 * 1024)],
        "four" => (0..4)
            .map(|i| (format!("large/part-{i}.bin"), 128 * 1024 * 1024))
            .collect(),
        _ => unreachable!("workload was validated"),
    };
    sizes
        .into_iter()
        .enumerate()
        .map(|(index, (name, size))| {
            let path = root.join(&name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let mut writer = std::io::BufWriter::new(std::fs::File::create(path).unwrap());
            let mut sha = Context::new(&SHA256);
            let mut value = (index as u64 + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15);
            let mut buffer = vec![0u8; 64 * 1024];
            let mut left = size;
            while left > 0 {
                let n = left.min(buffer.len() as u64) as usize;
                for byte in &mut buffer[..n] {
                    value ^= value << 13;
                    value ^= value >> 7;
                    value ^= value << 17;
                    *byte = value as u8;
                }
                std::io::Write::write_all(&mut writer, &buffer[..n]).unwrap();
                sha.update(&buffer[..n]);
                left -= n as u64;
            }
            std::io::Write::flush(&mut writer).unwrap();
            BenchFile {
                name,
                size,
                sha256: local::hex(sha.finish().as_ref()),
            }
        })
        .collect()
}

fn bench_sha256(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut sha = Context::new(&SHA256);
    let mut buffer = [0u8; 256 * 1024];
    loop {
        let read = std::io::Read::read(&mut file, &mut buffer)?;
        if read == 0 {
            break;
        }
        sha.update(&buffer[..read]);
    }
    Ok(local::hex(sha.finish().as_ref()))
}

fn bench_ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

/// A benchmark must never quietly create a missing base or follow a symlink
/// as its parent. `Remote::attrs` uses SFTP LSTAT rather than STAT, so links
/// can be rejected without first following them.
fn bench_is_real_directory(attrs: Option<&FileAttributes>) -> bool {
    matches!(attrs, Some(attrs) if attrs.is_dir() && !attrs.is_symlink())
}

async fn bench_check_remote_base(remote: &Remote, base: &str, control: &Control) {
    let attrs = remote.attrs(base, control).await.unwrap();
    assert!(
        bench_is_real_directory(attrs.as_ref()),
        "benchmark remote base must already exist as a real directory, not a file or symlink: {base}"
    );
}

#[test]
fn benchmark_remote_base_must_exist_as_a_real_directory() {
    let make = |permissions| FileAttributes {
        permissions: Some(permissions),
        ..FileAttributes::empty()
    };
    assert!(!bench_is_real_directory(None));
    assert!(bench_is_real_directory(Some(&make(0o040755))));
    assert!(!bench_is_real_directory(Some(&make(0o100644))));
    assert!(!bench_is_real_directory(Some(&make(0o120777))));
    assert!(!bench_is_real_directory(Some(&FileAttributes::empty())));
}

#[tokio::test]
async fn durable_option_restores_the_per_file_fsync() {
    let mut f = Fixture::new(Server::default()).await;
    Arc::get_mut(&mut f.remote)
        .unwrap()
        .extensions
        .insert("fsync@openssh.com".into(), "1".into());
    let item = f.upload(b"contents");
    let mut job = f.job();
    Arc::get_mut(&mut job).unwrap().options.durable = true;
    copy(&job, &f.remote, item, 4, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(f.count("fsync@openssh.com"), 1);
}

#[tokio::test]
async fn empty_files_upload_through_the_fast_path() {
    let f = Fixture::new(Server::default()).await;
    let item = f.upload(b"");
    let job = f.job();
    copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(f.state.lock().files["/target"], b"");
    assert_eq!(f.count("write"), 0);
    assert!(job.checkpoint(&job.key(&item)).unwrap().complete);
}

#[tokio::test]
async fn replanned_uploads_tolerate_directories_that_already_exist() {
    let f = Fixture::new(Server::default()).await;
    let root = f.root.join("project");
    std::fs::create_dir_all(root.join("pkg/deep")).unwrap();
    std::fs::write(root.join("pkg/deep/mod.py"), b"first").unwrap();
    let item = Item {
        local: root.to_string_lossy().into(),
        remote: "/site".into(),
        upload: true,
        directory: true,
    };
    let job = super::super::test_job_items(f.root.clone(), vec![item.clone()]);
    let files = plan(&job, &f.remote).await.unwrap();
    copy_files(&job, &f.remote, files).await.unwrap();
    assert_eq!(f.state.lock().files["/site/pkg/deep/mod.py"], b"first");
    // A second run recreates the plan over the existing tree; every mkdir
    // now fails with "already exists" and must be recognised as such.
    std::fs::write(root.join("pkg/deep/mod.py"), b"second").unwrap();
    let job = super::super::test_job_items(f.root.clone(), vec![item]);
    let files = plan(&job, &f.remote).await.unwrap();
    copy_files(&job, &f.remote, files).await.unwrap();
    assert_eq!(f.state.lock().files["/site/pkg/deep/mod.py"], b"second");
    for dir in ["/site", "/site/pkg", "/site/pkg/deep"] {
        assert!(f.state.lock().dirs.contains(dir), "{dir} must exist");
    }
}

/// Planning reads each target directory once, and a directory this plan
/// just created is empty by construction. A fresh upload therefore pays
/// no destination probe per file; only the commit-time check remains.
#[tokio::test]
async fn a_fresh_tree_upload_skips_the_per_file_destination_probe() {
    let f = Fixture::new(Server::default()).await;
    let root = f.root.join("project");
    std::fs::create_dir_all(root.join("pkg/deep")).unwrap();
    std::fs::write(root.join("pkg/deep/mod.py"), b"first").unwrap();
    std::fs::write(root.join("top.txt"), b"second").unwrap();
    let item = Item {
        local: root.to_string_lossy().into(),
        remote: "/site".into(),
        upload: true,
        directory: true,
    };
    let job = super::super::test_job_items(f.root.clone(), vec![item]);
    let files = plan(&job, &f.remote).await.unwrap();
    copy_files(&job, &f.remote, files).await.unwrap();
    assert_eq!(f.state.lock().files["/site/pkg/deep/mod.py"], b"first");
    assert_eq!(f.state.lock().files["/site/top.txt"], b"second");
    // Two files: the previous implementation stat'ed each destination
    // twice (the probe plus the commit check). The plan's listings answer
    // the probe, so one commit-time stat per file is all that is left.
    assert_eq!(f.count("lstat"), 2);
}

/// A target directory that already exists is read once during planning;
/// that listing then answers the destination probe for every file in it.
#[tokio::test]
async fn an_existing_target_directory_is_listed_once_instead_of_probed_per_file() {
    let f = Fixture::new(Server::default()).await;
    {
        let mut state = f.state.lock();
        state.dirs.insert("/site".into());
        state
            .files
            .insert("/site/keep.bin".into(), b"keep".to_vec());
    }
    let root = f.root.join("project");
    std::fs::create_dir_all(root.join("pkg")).unwrap();
    for n in 0..3 {
        std::fs::write(root.join(format!("mod-{n}.py")), payload(4096)).unwrap();
        std::fs::write(root.join(format!("pkg/inner-{n}.py")), payload(4096)).unwrap();
    }
    let item = Item {
        local: root.to_string_lossy().into(),
        remote: "/site".into(),
        upload: true,
        directory: true,
    };
    let job = super::super::test_job_items(f.root.clone(), vec![item]);
    let files = plan(&job, &f.remote).await.unwrap();
    copy_files(&job, &f.remote, files).await.unwrap();
    assert_eq!(f.state.lock().files.len(), 7);
    // /site already existed, so its mkdir fails and one lstat confirms it
    // is a directory; /site/pkg was created by this plan and counts as
    // empty. One listing of /site replaces six destination probes.
    assert_eq!(f.count("opendir"), 1);
    assert_eq!(f.count("lstat"), 7);
}

#[tokio::test]
async fn a_deferred_parent_mkdir_is_retried_once() {
    let f = Fixture::new(Server {
        fail_mkdir_once: Some("/site/pkg".into()),
        ..Server::default()
    })
    .await;
    let root = f.root.join("project");
    std::fs::create_dir_all(root.join("pkg")).unwrap();
    std::fs::write(root.join("pkg/mod.py"), b"retry").unwrap();
    let item = Item {
        local: root.to_string_lossy().into(),
        remote: "/site".into(),
        upload: true,
        directory: true,
    };
    let job = super::super::test_job_items(f.root.clone(), vec![item]);
    let files = plan(&job, &f.remote).await.unwrap();
    copy_files(&job, &f.remote, files).await.unwrap();
    assert_eq!(f.state.lock().files["/site/pkg/mod.py"], b"retry");
    assert!(f.state.lock().dirs.contains("/site/pkg"));
}

#[tokio::test]
#[ignore = "repeatable simulated-latency benchmark; run with --ignored --nocapture"]
async fn benchmark_pipeline_at_20ms_rtt() {
    for depth in [1, 8, 32] {
        let f = Fixture::new(Server {
            delay_ms: 20,
            ..Server::default()
        })
        .await;
        let item = f.upload(&payload(8 * 1024 * 1024));
        let job = f.job();
        let started = std::time::Instant::now();
        copy(&job, &f.remote, item, depth, &Semaphore::new(2))
            .await
            .unwrap();
        eprintln!(
            "upload 8MiB, depth={depth}, elapsed={:?}, peak_inflight={}",
            started.elapsed(),
            f.state.lock().peak
        );
        let download = Item {
            local: f.root.join("download").to_string_lossy().into(),
            remote: "/target".into(),
            upload: false,
            directory: false,
        };
        let started = std::time::Instant::now();
        copy(&job, &f.remote, download, depth, &Semaphore::new(2))
            .await
            .unwrap();
        eprintln!(
            "download 8MiB, depth={depth}, elapsed={:?}",
            started.elapsed()
        );
    }
    for files in [1, 4] {
        let mut f = Fixture::new(Server {
            delay_ms: 20,
            ..Server::default()
        })
        .await;
        Arc::get_mut(&mut f.remote).unwrap().files = files;
        let job = f.job();
        let mut items = Vec::new();
        for n in 0..24 {
            let path = f.root.join(format!("small-{n}"));
            std::fs::write(&path, payload(4096)).unwrap();
            items.push(Item {
                local: path.to_string_lossy().into(),
                remote: format!("/small-{n}"),
                upload: true,
                directory: false,
            });
        }
        let started = std::time::Instant::now();
        copy_files(&job, &f.remote, items).await.unwrap();
        eprintln!(
            "upload 24 x 4KiB, file_concurrency={files}, elapsed={:?}",
            started.elapsed()
        );
    }
}

/// The bulk-small-file shape at the concurrency the setting now allows:
/// 500 files in a nested tree at a 20 ms round trip, swept over the file
/// widths the bound permits. Fixture evidence only — a simulated server
/// that answers out of order and never processes serially, not a real one.
#[tokio::test]
#[ignore = "repeatable simulated-latency benchmark; run with --ignored --nocapture"]
async fn benchmark_500_files_at_20ms_rtt() {
    for files in [4, 8, 16, 32] {
        let mut f = Fixture::new(Server {
            delay_ms: 20,
            ..Server::default()
        })
        .await;
        {
            let remote = Arc::get_mut(&mut f.remote).unwrap();
            remote.files = files;
        }
        let root = f.root.join("project");
        for d in 0..50 {
            let dir = root.join(format!("pkg-{d}"));
            std::fs::create_dir_all(&dir).unwrap();
            for n in 0..10 {
                std::fs::write(dir.join(format!("mod-{n}.py")), payload(4096)).unwrap();
            }
        }
        let job = super::super::test_job_items(
            f.root.clone(),
            vec![Item {
                local: root.to_string_lossy().into(),
                remote: "/site".into(),
                upload: true,
                directory: true,
            }],
        );
        let started = std::time::Instant::now();
        let items = plan(&job, &f.remote).await.unwrap();
        let planned = started.elapsed();
        let started = std::time::Instant::now();
        copy_files(&job, &f.remote, items).await.unwrap();
        let copied = started.elapsed();
        assert_eq!(f.state.lock().files.len(), 500);
        assert_eq!(f.state.lock().dirs.len(), 51);
        eprintln!(
            "upload 500 x 4KiB in 51 dirs, file_concurrency={files}: plan={planned:?}, copy={copied:?}, total={:?}",
            planned + copied
        );
    }
}

/// The same bulk shape against the serial fixture: the whole reply delay
/// is slept before one request at a time is answered — the shape of a
/// single-threaded sftp-server draining a pipelined backlog. Width stops
/// buying time once the server itself is the bottleneck; these numbers
/// say where that wall sits. Two widths take a few minutes at 20 ms.
#[tokio::test]
#[ignore = "repeatable simulated-latency benchmark; run with --ignored --nocapture"]
async fn benchmark_500_files_serial_server_at_20ms_rtt() {
    for files in [4, 16] {
        let mut f = Fixture::new(Server {
            delay_ms: 20,
            serial: true,
            ..Server::default()
        })
        .await;
        {
            let remote = Arc::get_mut(&mut f.remote).unwrap();
            remote.files = files;
        }
        let root = f.root.join("project");
        for d in 0..50 {
            let dir = root.join(format!("pkg-{d}"));
            std::fs::create_dir_all(&dir).unwrap();
            for n in 0..10 {
                std::fs::write(dir.join(format!("mod-{n}.py")), payload(4096)).unwrap();
            }
        }
        let job = super::super::test_job_items(
            f.root.clone(),
            vec![Item {
                local: root.to_string_lossy().into(),
                remote: "/site".into(),
                upload: true,
                directory: true,
            }],
        );
        let started = std::time::Instant::now();
        let items = plan(&job, &f.remote).await.unwrap();
        let planned = started.elapsed();
        let started = std::time::Instant::now();
        copy_files(&job, &f.remote, items).await.unwrap();
        let copied = started.elapsed();
        assert_eq!(f.state.lock().files.len(), 500);
        assert_eq!(f.state.lock().dirs.len(), 51);
        eprintln!(
            "upload 500 x 4KiB in 51 dirs, serial server, file_concurrency={files}: plan={planned:?}, copy={copied:?}, total={:?}",
            planned + copied
        );
    }
}

#[tokio::test]
async fn audit_mkdir_recovers_every_failed_descendant_in_a_full_window() {
    let f = Fixture::new(Server {
        fail_mkdir_once: Some("/site".into()),
        ..Server::default()
    })
    .await;
    let dirs: Vec<String> = (0..10)
        .map(|n| format!("/site{}", "/child".repeat(n)))
        .collect();
    create_directories(&f.job(), &f.remote, &dirs)
        .await
        .unwrap();
    for dir in dirs {
        assert!(f.state.lock().dirs.contains(&dir), "missing {dir}");
    }
}

#[tokio::test]
async fn audit_durable_upload_refuses_a_server_without_fsync_before_writing() {
    let f = Fixture::new(Server::default()).await;
    let item = f.upload(b"must be flushed");
    let mut job = f.job();
    Arc::get_mut(&mut job).unwrap().options.durable = true;
    let error = copy(&job, &f.remote, item, 1, &Semaphore::new(2))
        .await
        .unwrap_err();
    assert_eq!(error.code, "unsupported");
    assert!(f.state.lock().files.is_empty());
}

#[tokio::test]
async fn audit_zero_checkpoint_resume_discards_unconfirmed_tail() {
    let f = Fixture::new(Server {
        fail_write_at: Some(0),
        ..Server::default()
    })
    .await;
    let item = f.upload(b"data");
    let job = f.job();
    assert!(copy(&job, &f.remote, item.clone(), 1, &Semaphore::new(2))
        .await
        .is_err());
    let cp = job.checkpoint(&job.key(&item)).unwrap();
    assert_eq!(cp.offset, 0);
    {
        let mut state = f.state.lock();
        state.fail_write_at = None;
        state
            .files
            .insert(cp.temporary, b"unconfirmed trailing bytes".to_vec());
    }
    copy(&job, &f.remote, item, 1, &Semaphore::new(2))
        .await
        .unwrap();
    assert_eq!(f.state.lock().files["/target"], b"data");
}

/// Models the user-reported case: dragging a small project folder (many small
/// files in nested directories) to a remote with real round-trip latency.
#[tokio::test]
#[ignore = "repeatable simulated-latency benchmark; run with --ignored --nocapture"]
async fn benchmark_small_file_batch_at_20ms_rtt() {
    for files in [4, 8] {
        let mut f = Fixture::new(Server {
            delay_ms: 20,
            ..Server::default()
        })
        .await;
        {
            let remote = Arc::get_mut(&mut f.remote).unwrap();
            remote.files = files;
            remote
                .extensions
                .insert("fsync@openssh.com".into(), "1".into());
            remote
                .extensions
                .insert("posix-rename@openssh.com".into(), "1".into());
        }
        let root = f.root.join("project");
        for d in 0..10 {
            let dir = root.join(format!("pkg-{d}"));
            std::fs::create_dir_all(&dir).unwrap();
            for n in 0..5 {
                std::fs::write(dir.join(format!("mod-{n}.py")), payload(4096)).unwrap();
            }
        }
        let job = super::super::test_job_items(
            f.root.clone(),
            vec![Item {
                local: root.to_string_lossy().into(),
                remote: "/site".into(),
                upload: true,
                directory: true,
            }],
        );
        let started = std::time::Instant::now();
        let items = plan(&job, &f.remote).await.unwrap();
        let planned = started.elapsed();
        let started = std::time::Instant::now();
        copy_files(&job, &f.remote, items).await.unwrap();
        let copied = started.elapsed();
        assert_eq!(f.state.lock().files.len(), 50);
        assert_eq!(f.state.lock().dirs.len(), 11);
        eprintln!(
            "upload 50 x 4KiB in 11 dirs, file_concurrency={files}: plan={planned:?}, copy={copied:?}, total={:?}",
            planned + copied
        );
    }
}

// --- rate limiting, at the engine entry the production paths use --------------

/// Polls `probe` until it returns `Some`, or panics with `what` after `limit`.
async fn wait_for<T>(limit: Duration, what: &str, mut probe: impl FnMut() -> Option<T>) -> T {
    let deadline = tokio::time::Instant::now() + limit;
    loop {
        if let Some(value) = probe() {
            return value;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for {what}");
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Every data payload that arrived by each point in time fits the token
/// bucket's contract: cumulative bytes ≤ burst + rate × elapsed, with one
/// slice of slack for the request/reserve boundary.
fn arrivals_within_budget(
    arrivals: &[(std::time::Instant, usize)],
    rate: u64,
    burst: u64,
) -> Result<(), String> {
    let Some((start, _)) = arrivals.first() else {
        return Ok(());
    };
    let slack = rate / 10 + 4096;
    let mut cumulative = 0usize;
    for (time, length) in arrivals {
        cumulative += length;
        let elapsed = time.saturating_duration_since(*start).as_secs_f64();
        let allowance = burst as f64 + rate as f64 * elapsed + slack as f64;
        if cumulative as f64 > allowance {
            return Err(format!(
                "{cumulative} bytes had arrived {elapsed:.3}s in: the allowance is {allowance:.0}"
            ));
        }
    }
    Ok(())
}

/// A job whose options and journal directory line up with a fixed id, for
/// restart-recovery tests that read the journal back through a manager.
fn named_job(root: &Path, id: &str, items: Vec<Item>) -> Arc<Job> {
    let mut job = super::super::test_job_items(root.to_path_buf(), items);
    let mutable = Arc::get_mut(&mut job).unwrap();
    mutable.id = id.into();
    mutable.directory = root.join(id);
    job
}

#[tokio::test]
async fn resumed_download_counts_unstarted_files_before_copying() {
    let f = Fixture::new(Server {
        files: HashMap::from([
            ("/first".into(), b"abc".to_vec()),
            ("/second".into(), b"1234567".to_vec()),
        ]),
        ..Server::default()
    })
    .await;
    let items: Vec<Item> = ["first", "second"]
        .iter()
        .map(|name| Item {
            local: local::normalize(&f.root.join(name).to_string_lossy()).unwrap(),
            remote: format!("/{name}"),
            upload: false,
            directory: false,
        })
        .collect();
    let job = f.job();
    *job.plan.lock() = Some(items.clone());
    let planned = plan(&job, &f.remote).await.unwrap();
    assert_eq!(job.snapshot.lock().total, 10);
    assert_eq!(job.snapshot.lock().total_files, 2);
    copy_files(&job, &f.remote, planned).await.unwrap();
    assert_eq!(std::fs::read(f.root.join("first")).unwrap(), b"abc");
    assert_eq!(std::fs::read(f.root.join("second")).unwrap(), b"1234567");
}

fn paced_copy_options() -> super::super::Options {
    super::super::Options {
        requests: 4,
        ..Default::default()
    }
}

#[tokio::test]
async fn rate_limited_upload_paces_payload_within_burst_and_rate() {
    let rate = 256 * 1024u64;
    let bytes = payload(512 * 1024);
    let f = Fixture::new(Server {
        rate_limit_bps: Some(rate),
        ..Server::default()
    })
    .await;
    let item = f.upload(&bytes);
    let job = f.job();
    let started = std::time::Instant::now();
    copy(&job, &f.remote, item.clone(), 1, &Semaphore::new(2))
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(f.state.lock().files["/target"], bytes);
    // 512 KiB at 256 KiB/s minus the 256 KiB burst is one second of true
    // waiting on the data path, and the window check below holds at every
    // arrival, not just on the total.
    assert!(
        elapsed >= Duration::from_millis(950),
        "upload finished in {elapsed:?} despite the {rate} B/s limit"
    );
    assert!(elapsed < Duration::from_secs(6), "upload took {elapsed:?}");
    let arrivals = f.state.lock().arrivals.clone();
    arrivals_within_budget(&arrivals, rate, rate)
        .inspect_err(|e| eprintln!("window violation: {e}"))
        .unwrap();
}

#[tokio::test]
async fn rate_limited_download_paces_payload_within_burst_and_rate() {
    let rate = 256 * 1024u64;
    let bytes = payload(512 * 1024);
    let f = Fixture::new(Server {
        rate_limit_bps: Some(rate),
        files: HashMap::from([("/source".into(), bytes.clone())]),
        ..Server::default()
    })
    .await;
    let target = f.root.join("target");
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    let job = f.job();
    let started = std::time::Instant::now();
    copy(&job, &f.remote, item, 1, &Semaphore::new(2))
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(std::fs::read(&target).unwrap(), bytes);
    // The source sample (head and tail) rides the same budget, so the
    // budgeted payload is ~640 KiB: at least (640−256)/256 = 1.5 s.
    assert!(
        elapsed >= Duration::from_millis(1400),
        "download finished in {elapsed:?} despite the {rate} B/s limit"
    );
    assert!(
        elapsed < Duration::from_secs(7),
        "download took {elapsed:?}"
    );
    let arrivals = f.state.lock().arrivals.clone();
    arrivals_within_budget(&arrivals, rate, rate)
        .inspect_err(|e| eprintln!("window violation: {e}"))
        .unwrap();
}

/// A paced job's long-run throughput sits at its limit, not merely under
/// it: a clean upload charges exactly its wire payload once, so the wall
/// time matches the budget's own arithmetic — and would roughly double if
/// the same bytes were charged on a second path as well.
#[tokio::test]
async fn a_paced_upload_reaches_its_configured_limit() {
    let rate = 256 * 1024u64;
    let bytes = payload(1024 * 1024);
    let f = Fixture::new(Server {
        rate_limit_bps: Some(rate),
        ..Server::default()
    })
    .await;
    let item = f.upload(&bytes);
    let job = f.job();
    let started = std::time::Instant::now();
    copy(&job, &f.remote, item, 1, &Semaphore::new(2))
        .await
        .unwrap();
    let elapsed = started.elapsed().as_secs_f64();
    assert_eq!(f.state.lock().files["/target"], bytes);
    // Wire payload: the 1 MiB of data writes. The source signature reads
    // local disk only, and the commit is protocol messages, so the theory
    // is (1 MiB − the 256 KiB burst) at 256 KiB/s = 3 s.
    let theory = (1024 * 1024 - 256 * 1024) as f64 / rate as f64;
    assert!(
        elapsed >= theory * 0.85 && elapsed <= theory * 1.5,
        "1 MiB at {rate} B/s took {elapsed:.3}s; theory {theory:.2}s — the payload is not being charged exactly once"
    );
    let arrivals = f.state.lock().arrivals.clone();
    arrivals_within_budget(&arrivals, rate, rate)
        .inspect_err(|e| eprintln!("window violation: {e}"))
        .unwrap();
}

/// The download twin: the wire payload is the data plus the head/tail
/// signature samples the remote read-back moves, charged once each.
#[tokio::test]
async fn a_paced_download_reaches_its_configured_limit() {
    let rate = 256 * 1024u64;
    let bytes = payload(512 * 1024);
    let f = Fixture::new(Server {
        rate_limit_bps: Some(rate),
        files: HashMap::from([("/source".into(), bytes.clone())]),
        ..Server::default()
    })
    .await;
    let target = f.root.join("target");
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    let job = f.job();
    let started = std::time::Instant::now();
    copy(&job, &f.remote, item, 1, &Semaphore::new(2))
        .await
        .unwrap();
    let elapsed = started.elapsed().as_secs_f64();
    assert_eq!(std::fs::read(&target).unwrap(), bytes);
    // Wire payload: 512 KiB of data + 128 KiB of remote signature samples
    // = 640 KiB; (640 − 256 burst) at 256 KiB/s = 1.5 s.
    let theory = (640 * 1024 - 256 * 1024) as f64 / rate as f64;
    assert!(
        elapsed >= theory * 0.85 && elapsed <= theory * 1.6,
        "512 KiB + samples at {rate} B/s took {elapsed:.3}s; theory {theory:.2}s — the payload is not being charged exactly once"
    );
    let arrivals = f.state.lock().arrivals.clone();
    arrivals_within_budget(&arrivals, rate, rate)
        .inspect_err(|e| eprintln!("window violation: {e}"))
        .unwrap();
}

#[tokio::test]
async fn pause_and_resume_of_a_paced_job_resumes_progress_at_once() {
    let rate = 64 * 1024u64;
    let f = Fixture::new(Server {
        rate_limit_bps: Some(rate),
        ..Server::default()
    })
    .await;
    // Four files over four lanes (requests=4 → one request each): several
    // workers have charged slices and are waiting when the pause lands.
    let items: Vec<_> = (0..4)
        .map(|n| {
            let path = f.root.join(format!("source{n}"));
            std::fs::write(&path, payload(256 * 1024)).unwrap();
            Item {
                local: path.to_string_lossy().into(),
                remote: format!("/target{n}"),
                upload: true,
                directory: false,
            }
        })
        .collect();
    let mut job = f.job();
    Arc::get_mut(&mut job).unwrap().options = paced_copy_options();
    let running = {
        let job = job.clone();
        let remote = f.remote.clone();
        let items = items.clone();
        tokio::spawn(async move { copy_files(&job, &remote, items).await })
    };
    let moved = wait_for(Duration::from_secs(5), "first progress", || {
        let transferred = job.snapshot.lock().transferred;
        (transferred > 0).then_some(transferred)
    })
    .await;
    job.control.set(1);
    let stopped = tokio::time::timeout(Duration::from_secs(3), running)
        .await
        .expect("pause stops the workers")
        .unwrap()
        .unwrap_err();
    assert_eq!(stopped.code, "paused");
    // The pause interrupted rate settles mid-wait; a resumed job must move
    // again immediately — inherited debt would stall it for tens of
    // seconds (4 lanes × 256 KiB at 64 KiB/s).
    job.control.set(0);
    let resumed = {
        let job = job.clone();
        let remote = f.remote.clone();
        let items = items.clone();
        tokio::spawn(async move { copy_files(&job, &remote, items).await })
    };
    let grew = wait_for(Duration::from_millis(2500), "progress after resume", || {
        let transferred = job.snapshot.lock().transferred;
        (transferred > moved).then_some(transferred)
    })
    .await;
    assert!(grew > moved);
    job.control.set(2);
    let _ = tokio::time::timeout(Duration::from_secs(3), resumed).await;
}

#[tokio::test]
async fn cancel_during_a_rate_settle_returns_promptly() {
    let f = Fixture::new(Server {
        rate_limit_bps: Some(1024),
        ..Server::default()
    })
    .await;
    let item = f.upload(&payload(128 * 1024));
    let job = f.job();
    let running = {
        let job = job.clone();
        let remote = f.remote.clone();
        let item = item.clone();
        tokio::spawn(async move { copy(&job, &remote, item, 1, &Semaphore::new(2)).await })
    };
    wait_for(Duration::from_secs(5), "first progress", || {
        let transferred = job.snapshot.lock().transferred;
        (transferred > 0).then_some(transferred)
    })
    .await;
    job.control.set(2);
    let error = tokio::time::timeout(Duration::from_secs(2), running)
        .await
        .expect("cancel leaves the rate wait promptly")
        .unwrap()
        .unwrap_err();
    assert_eq!(error.code, "cancelled");
}

/// A resume whose prefix read-back moves 4 MiB shares the rate budget: at
/// 1 MiB/s the verify alone costs ~3 s, while an unlimited fixture does the
/// same job in a fraction of a second.
#[tokio::test]
async fn resume_prefix_readback_shares_the_rate_budget() {
    let bytes = payload(5 * 1024 * 1024 + 91);
    let journal_root =
        std::env::temp_dir().join(format!("edgeterm-restart-{}", uuid::Uuid::new_v4()));
    // The source lives beside the journal, not inside either fixture: the
    // interrupted run and the resumed run must name the very same local
    // path, or the checkpoint's key would not match and nothing would
    // resume.
    let source_dir = journal_root.with_extension("src");
    std::fs::create_dir_all(&source_dir).unwrap();
    std::fs::write(source_dir.join("source"), &bytes).unwrap();
    let make_item = || Item {
        local: source_dir.join("source").to_string_lossy().into(),
        remote: "/target".into(),
        upload: true,
        directory: false,
    };
    // 1. An unlimited run interrupted at 4 MiB journals a real checkpoint.
    let plain = Fixture::new(Server {
        fail_write_at: Some(4 * 1024 * 1024),
        ..Server::default()
    })
    .await;
    let id = "readback-paced";
    let job = named_job(&journal_root, id, vec![make_item()]);
    std::fs::create_dir_all(journal_root.join(id)).unwrap();
    local::save_json(
        &journal_root.join(id).join("job.json"),
        &super::super::journal_json(
            id,
            &job.profile,
            &[make_item()],
            &super::super::Options::default(),
        ),
    )
    .unwrap();
    // The production sequence plans (freezing plan.json beside job.json)
    // before the first byte moves; a checkpoint without that plan is not
    // claimable after the restart. The planned row — its local path
    // normalized — is exactly what copy_files hands to copy.
    let planned = plan(&job, &plain.remote).await.unwrap();
    assert!(copy(
        &job,
        &plain.remote,
        planned[0].clone(),
        4,
        &Semaphore::new(2)
    )
    .await
    .is_err());
    let cp = job.checkpoint(&job.key(&planned[0])).unwrap();
    assert_eq!(cp.offset, 4 * 1024 * 1024);
    let partial = cp.temporary.clone();
    let partial_bytes = plain.state.lock().files[&partial].clone();
    drop(job);
    drop(plain);

    // 2. The same journal, resumed on a paced fixture: the 4 MiB prefix
    //    read-back rides the budget.
    let rate = 1024 * 1024u64;
    let paced = Fixture::new(Server {
        rate_limit_bps: Some(rate),
        files: HashMap::from([(partial.clone(), partial_bytes)]),
        ..Server::default()
    })
    .await;
    let manager = super::super::Transfers::with_root(journal_root.clone());
    let journal = manager.read_persisted(id).unwrap();
    // The resumed run transfers the frozen plan's own (normalized) row.
    let resumed_item = journal.plan.as_ref().unwrap()[0].clone();
    let resumed = manager
        .rebuild(
            journal.id,
            "session".into(),
            journal.items.clone(),
            // The resumed job runs the journal's own frozen plan, exactly
            // as the production `adopt` path hands it over.
            journal.plan.clone(),
            journal.options,
            job_profile(),
            Vec::new(),
            None,
            journal_root.join(id),
            "target".into(),
            journal.checkpoints,
            tauri::ipc::Channel::new(|_| Ok(())),
            None,
        )
        .unwrap();
    let started = std::time::Instant::now();
    copy(&resumed, &paced.remote, resumed_item, 4, &Semaphore::new(2))
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(paced.state.lock().files["/target"], bytes);
    // 4 MiB read-back + ~1 MiB remaining at 1 MiB/s minus the 1 MiB burst.
    assert!(
        elapsed >= Duration::from_millis(3800),
        "the prefix read-back was not paced: {elapsed:?}"
    );
    assert!(elapsed < Duration::from_secs(12), "resume took {elapsed:?}");
    let arrivals = paced.state.lock().arrivals.clone();
    arrivals_within_budget(&arrivals, rate, rate)
        .inspect_err(|e| eprintln!("window violation: {e}"))
        .unwrap();
    let _ = std::fs::remove_dir_all(&journal_root);
    let _ = std::fs::remove_dir_all(&source_dir);
}

/// Unsent lanes must not reserve a fixed share of the request window. Gate
/// replies so this tests occupancy rather than an elapsed-time speed claim.
async fn assert_upload_window_is_used(sizes: &[usize]) {
    let gate = Arc::new(Semaphore::new(0));
    let f = Fixture::new(Server {
        write_gate: Some(gate.clone()),
        idle_timeout_ms: 10_000,
        ..Server::default()
    })
    .await;
    let items: Vec<_> = sizes
        .iter()
        .enumerate()
        .map(|(n, &size)| {
            let path = f.root.join(format!("source-{n}"));
            std::fs::write(&path, payload(size)).unwrap();
            Item {
                local: path.to_string_lossy().into(),
                remote: format!("/target-{n}"),
                upload: true,
                directory: false,
            }
        })
        .collect();
    let job = f.job();
    let running = {
        let job = job.clone();
        let remote = f.remote.clone();
        tokio::spawn(async move { copy_files(&job, &remote, items).await })
    };
    let filled = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if f.state.lock().pending_writes == 32 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await;
    let occupied = f.state.lock().pending_writes;
    gate.close();
    tokio::time::timeout(Duration::from_secs(20), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    for (n, &size) in sizes.iter().enumerate() {
        assert_eq!(f.state.lock().files[&format!("/target-{n}")], payload(size));
    }
    assert_eq!(job.snapshot.lock().completed_files, sizes.len());
    assert!(f.state.lock().peak_data <= 32);
    assert!(
        filled.is_ok(),
        "idle file lanes stranded the request window: occupied {occupied} of 32"
    );
}

#[tokio::test]
async fn throughput_large_file_slots_share_the_entire_window() {
    assert_upload_window_is_used(&[16 * 1024 * 1024; 4]).await;
}

#[tokio::test]
async fn throughput_short_files_do_not_strand_the_long_files_window() {
    assert_upload_window_is_used(&[4 * 1024, 4 * 1024, 4 * 1024, 8 * 1024 * 1024]).await;
}

#[tokio::test]
async fn throughput_upload_sends_ready_bytes_while_the_source_waits() {
    let f = Fixture::new(Server::default()).await;
    let job = f.job();
    let handle = f
        .remote
        .open(
            "/target",
            OpenFlags::CREATE | OpenFlags::WRITE,
            &job.control,
        )
        .await
        .unwrap();
    let bytes = payload(256 * 1024);
    // A controlled reader provides one chunk, then waits until that chunk
    // reaches the wire before supplying the rest. The production upload
    // pipeline must not wait to read its entire window before sending.
    let (mut writer, reader) = tokio::io::duplex(128 * 1024);
    let running = {
        let remote = f.remote.clone();
        let job = job.clone();
        tokio::spawn(async move {
            let mut chunks = upload_chunks(
                &job,
                &remote,
                &handle,
                reader,
                0..256 * 1024,
                Context::new(&SHA256),
                2,
            );
            let mut acknowledged = Vec::new();
            while let Some((end, prefix, _permit)) = chunks.try_next().await.unwrap() {
                acknowledged.push((end, local::hex(prefix.finish().as_ref())));
            }
            remote.close(&handle).await;
            acknowledged
        })
    };
    writer.write_all(&bytes[..128 * 1024]).await.unwrap();
    let sent = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if !f.state.lock().writes.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await;
    writer.write_all(&bytes[128 * 1024..]).await.unwrap();
    drop(writer);
    let acknowledged = tokio::time::timeout(Duration::from_secs(3), running)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        acknowledged,
        vec![
            (128 * 1024, local::digest(&bytes[..128 * 1024])),
            (256 * 1024, local::digest(&bytes)),
        ]
    );
    assert_eq!(f.state.lock().files["/target"], bytes);
    assert!(
        sent.is_ok(),
        "a pending source read held back a ready write"
    );
    assert_eq!(f.remote.buffers.available_permits(), 32);
}

#[tokio::test]
async fn payload_slots_bound_allocations_and_waits_are_cancellable() {
    let f = Fixture::new(Server::default()).await;
    let job = f.job();
    let held = f
        .remote
        .buffers
        .clone()
        .acquire_many_owned(32)
        .await
        .unwrap();
    let item = f.upload(&payload(256 * 1024));
    let running = {
        let remote = f.remote.clone();
        let job = job.clone();
        tokio::spawn(async move { copy_files(&job, &remote, vec![item]).await })
    };
    wait_for(Duration::from_secs(2), "upload to open its partial", || {
        (f.count("open") > 0).then_some(())
    })
    .await;
    assert!(
        f.state.lock().writes.is_empty(),
        "payload bypassed its memory budget"
    );
    job.control.set(2);
    let error = tokio::time::timeout(Duration::from_secs(2), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(error.code, "cancelled");
    assert!(!f.state.lock().files.contains_key("/target"));
    drop(held);
    assert_eq!(f.remote.buffers.available_permits(), 32);
}

/// The `requests` option is the job-wide ceiling on data requests in
/// flight: files=16/requests=1 never runs more than one, and the default
/// configuration runs its pipelined width without exceeding 32.
#[tokio::test]
async fn data_request_peak_respects_the_requests_ceiling() {
    let f = Fixture::new(Server {
        delay_ms: 1,
        ..Server::default()
    })
    .await;
    let items: Vec<_> = (0..6)
        .map(|n| {
            let path = f.root.join(format!("source{n}"));
            std::fs::write(&path, payload(4 * 1024)).unwrap();
            Item {
                local: path.to_string_lossy().into(),
                remote: format!("/narrow{n}"),
                upload: true,
                directory: false,
            }
        })
        .collect();
    let mut narrow = f.job();
    {
        let options = &mut Arc::get_mut(&mut narrow).unwrap().options;
        options.files = 16;
        options.requests = 1;
    }
    copy_files(&narrow, &f.remote, items).await.unwrap();
    assert_eq!(
        f.state.lock().peak_data,
        1,
        "requests=1 must cap the whole job at one data request in flight"
    );
    assert_eq!(f.state.lock().files.len(), 6);

    let wide_items: Vec<_> = (0..6)
        .map(|n| {
            let path = f.root.join(format!("wide{n}"));
            std::fs::write(&path, payload(64 * 1024)).unwrap();
            Item {
                local: path.to_string_lossy().into(),
                remote: format!("/wide{n}"),
                upload: true,
                directory: false,
            }
        })
        .collect();
    let mut wide = f.job();
    {
        let options = &mut Arc::get_mut(&mut wide).unwrap().options;
        options.files = 16;
        options.requests = 32;
    }
    copy_files(&wide, &f.remote, wide_items).await.unwrap();
    let peak = f.state.lock().peak_data;
    assert!(peak >= 2, "the default width must still pipeline: {peak}");
    assert!(peak <= 32, "requests=32 exceeded: {peak}");
}

/// The file width is what the server sees as concurrently open file
/// handles: files=4 keeps at most four handles open at once across a
/// batch, and a batch deep enough really does overlap its files.
#[tokio::test]
async fn concurrently_open_file_handles_respect_the_configured_width() {
    let mut f = Fixture::new(Server {
        delay_ms: 1,
        ..Server::default()
    })
    .await;
    {
        let remote = Arc::get_mut(&mut f.remote).unwrap();
        remote.files = 4;
    }
    let items: Vec<_> = (0..12)
        .map(|n| {
            let path = f.root.join(format!("width{n}"));
            std::fs::write(&path, payload(4 * 1024)).unwrap();
            Item {
                local: path.to_string_lossy().into(),
                remote: format!("/width{n}"),
                upload: true,
                directory: false,
            }
        })
        .collect();
    copy_files(&f.job(), &f.remote, items).await.unwrap();
    let peak = f.state.lock().peak_open_file_handles;
    assert!(peak >= 2, "the width must actually overlap files: {peak}");
    assert!(peak <= 4, "files=4 exceeded: {peak}");
    assert_eq!(f.state.lock().files.len(), 12);
}

fn job_profile() -> crate::model::SessionProfile {
    serde_json::from_value(
        serde_json::json!({"name":"t", "kind":"sftp", "host":"fixture", "username":"u"}),
    )
    .unwrap()
}

/// A directory upload interrupted mid-file leaves a journal a fresh
/// manager can rebuild and finish: planned children are attributed, the
/// confirmed prefix is resumed, and every file lands byte for byte.
#[tokio::test]
async fn restart_recovery_finishes_an_interrupted_directory_upload() {
    let source =
        std::env::temp_dir().join(format!("edgeterm-restart-dir-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(source.join("pkg")).unwrap();
    let a = payload(5 * 1024 * 1024 + 91);
    let b = payload(4096);
    std::fs::write(source.join("pkg/a"), &a).unwrap();
    std::fs::write(source.join("b"), &b).unwrap();
    let item = Item {
        local: source.to_string_lossy().into(),
        remote: "/site".into(),
        upload: true,
        directory: true,
    };

    let root =
        std::env::temp_dir().join(format!("edgeterm-restart-journal-{}", uuid::Uuid::new_v4()));
    let id = "restart-dir-upload";
    let mut first = named_job(&root, id, vec![item.clone()]);
    {
        let job = Arc::get_mut(&mut first).unwrap();
        job.options = paced_copy_options();
    }
    std::fs::create_dir_all(root.join(id)).unwrap();
    local::save_json(
        &root.join(id).join("job.json"),
        &super::super::journal_json(id, &first.profile, &[item.clone()], &first.options),
    )
    .unwrap();
    let f = Fixture::new(Server {
        fail_write_at: Some(4 * 1024 * 1024),
        ..Server::default()
    })
    .await;
    let planned = plan(&first, &f.remote).await.unwrap();
    assert!(copy_files(&first, &f.remote, planned).await.is_err());
    let checkpointed: Vec<_> = first.checkpoints.lock().keys().cloned().collect();
    assert!(!checkpointed.is_empty(), "the interruption must journal");
    drop(first);

    // A "restart": a fresh manager over the same journal root.
    f.state.lock().fail_write_at = None;
    let manager = super::super::Transfers::with_root(root.clone());
    let listed = manager.discover();
    assert!(
        listed
            .iter()
            .any(|found| found.id == id && !found.unrecognized),
        "the interrupted job must be listed: {listed:?}"
    );
    let journal = manager.read_persisted(id).unwrap();
    let resumed = manager
        .rebuild(
            journal.id,
            "session".into(),
            journal.items.clone(),
            // The resumed job runs the journal's own frozen plan, exactly
            // as the production `adopt` path hands it over.
            journal.plan.clone(),
            journal.options,
            job_profile(),
            Vec::new(),
            None,
            root.join(id),
            "site".into(),
            journal.checkpoints,
            tauri::ipc::Channel::new(|_| Ok(())),
            None,
        )
        .unwrap();
    let files = plan(&resumed, &f.remote).await.unwrap();
    copy_files(&resumed, &f.remote, files).await.unwrap();
    let server = f.state.lock();
    assert_eq!(server.files["/site/pkg/a"], a);
    assert_eq!(server.files["/site/b"], b);
    drop(server);
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&source);
}

/// The download twin: a directory interrupted mid-file resumes from its
/// confirmed prefix, and the final local tree matches byte for byte.
#[tokio::test]
async fn restart_recovery_finishes_an_interrupted_directory_download() {
    let a = payload(5 * 1024 * 1024 + 91);
    let b = payload(4096);
    let f = Fixture::new(Server {
        files: HashMap::from([
            ("/srv/pkg/a".into(), a.clone()),
            ("/srv/b".into(), b.clone()),
        ]),
        dirs: ["/srv".to_string(), "/srv/pkg".to_string()]
            .into_iter()
            .collect(),
        fail_read_at: Some(4 * 1024 * 1024),
        ..Server::default()
    })
    .await;
    let target = std::env::temp_dir().join(format!("edgeterm-restart-dl-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&target).unwrap();
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/srv".into(),
        upload: false,
        directory: true,
    };
    let root =
        std::env::temp_dir().join(format!("edgeterm-restart-journal-{}", uuid::Uuid::new_v4()));
    let id = "restart-dir-download";
    let mut first = named_job(&root, id, vec![item.clone()]);
    {
        let job = Arc::get_mut(&mut first).unwrap();
        job.options = paced_copy_options();
    }
    std::fs::create_dir_all(root.join(id)).unwrap();
    local::save_json(
        &root.join(id).join("job.json"),
        &super::super::journal_json(id, &first.profile, &[item.clone()], &first.options),
    )
    .unwrap();
    let planned = plan(&first, &f.remote).await.unwrap();
    assert!(copy_files(&first, &f.remote, planned).await.is_err());
    let checkpointed: Vec<_> = first.checkpoints.lock().keys().cloned().collect();
    assert!(!checkpointed.is_empty());
    drop(first);

    f.state.lock().fail_read_at = None;
    let manager = super::super::Transfers::with_root(root.clone());
    let journal = manager.read_persisted(id).unwrap();
    let resumed = manager
        .rebuild(
            journal.id,
            "session".into(),
            journal.items.clone(),
            // The resumed job runs the journal's own frozen plan, exactly
            // as the production `adopt` path hands it over.
            journal.plan.clone(),
            journal.options,
            job_profile(),
            Vec::new(),
            None,
            root.join(id),
            "srv".into(),
            journal.checkpoints,
            tauri::ipc::Channel::new(|_| Ok(())),
            None,
        )
        .unwrap();
    let files = plan(&resumed, &f.remote).await.unwrap();
    copy_files(&resumed, &f.remote, files).await.unwrap();
    assert_eq!(std::fs::read(target.join("pkg/a")).unwrap(), a);
    assert_eq!(std::fs::read(target.join("b")).unwrap(), b);
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&target);
}

/// A same-length change to the source after the restart is refused, and
/// the interrupted run's own checkpoint state is left in place.
#[tokio::test]
async fn restart_recovery_refuses_a_same_length_source_change() {
    let bytes = payload(5 * 1024 * 1024 + 91);
    let make_item = |root: &Path| Item {
        local: root.join("source").to_string_lossy().into(),
        remote: "/target".into(),
        upload: true,
        directory: false,
    };
    let f = Fixture::new(Server {
        fail_write_at: Some(4 * 1024 * 1024),
        ..Server::default()
    })
    .await;
    std::fs::write(f.root.join("source"), &bytes).unwrap();
    let root =
        std::env::temp_dir().join(format!("edgeterm-restart-tamper-{}", uuid::Uuid::new_v4()));
    let id = "restart-tamper";
    let first = named_job(&root, id, vec![make_item(&f.root)]);
    std::fs::create_dir_all(root.join(id)).unwrap();
    local::save_json(
        &root.join(id).join("job.json"),
        &super::super::journal_json(id, &first.profile, &[make_item(&f.root)], &first.options),
    )
    .unwrap();
    // Freeze the plan first, exactly as run_job does; a checkpoint without
    // a saved plan must not be claimed by the restart below. copy_files
    // transfers the plan's own normalized row, so the checkpoint journals
    // exactly that row.
    let planned = plan(&first, &f.remote).await.unwrap();
    assert!(
        copy(&first, &f.remote, planned[0].clone(), 4, &Semaphore::new(2))
            .await
            .is_err()
    );
    drop(first);
    // Same length, different bytes.
    let mut tampered = bytes.clone();
    tampered[..8].copy_from_slice(&b"tampered"[..8]);
    std::fs::write(f.root.join("source"), &tampered).unwrap();
    f.state.lock().fail_write_at = None;
    let manager = super::super::Transfers::with_root(root.clone());
    let journal = manager.read_persisted(id).unwrap();
    let resumed_item = journal.plan.as_ref().unwrap()[0].clone();
    let resumed = manager
        .rebuild(
            journal.id,
            "session".into(),
            journal.items.clone(),
            // The resumed job runs the journal's own frozen plan, exactly
            // as the production `adopt` path hands it over.
            journal.plan.clone(),
            journal.options,
            job_profile(),
            Vec::new(),
            None,
            root.join(id),
            "target".into(),
            journal.checkpoints,
            tauri::ipc::Channel::new(|_| Ok(())),
            None,
        )
        .unwrap();
    let error = copy(&resumed, &f.remote, resumed_item, 4, &Semaphore::new(2))
        .await
        .unwrap_err();
    assert!(error.message.contains("source changed"), "{error:?}");
    // Nothing was committed over the original state.
    assert!(!f.state.lock().files.contains_key("/target"));
    let _ = std::fs::remove_dir_all(&root);
}

/// A read may ask for the server's whole packet budget less the DATA
/// framing. The previous implementation subtracted a flat kilobyte from both
/// directions, so a server that advertises a 32 KiB packet threw away a
/// kilobyte of every read; `authorized_keys` already accounts for the exact
/// 13 bytes a DATA reply spends around its payload.
#[test]
fn read_lengths_leave_room_for_only_the_data_framing() {
    let advertised = Limits {
        packet_len: Some(32 * 1024),
        read_len: Some(64 * 1024),
        write_len: Some(64 * 1024),
        open_handles: Some(0),
    };
    let (read, write) = super::wire_lengths(advertised, 128);
    assert_eq!(read, 32 * 1024 - super::DATA_FRAMING as usize);
    // A WRITE carries the server's handle, whose length is not this client's
    // to choose, so the write side keeps the wider allowance.
    assert_eq!(write, 32 * 1024 - super::WRITE_FRAMING as usize);

    // A server that advertises nothing keeps the conservative defaults, and
    // the read side gains the same kilobyte from them.
    let (read, write) = super::wire_lengths(Limits::default(), 128);
    assert_eq!(read, 32 * 1024 - super::DATA_FRAMING as usize);
    assert_eq!(write, 32 * 1024 - super::WRITE_FRAMING as usize);

    // A chunk below the packet budget is still the chunk.
    let (read, _) = super::wire_lengths(advertised, 16);
    assert_eq!(read, 16 * 1024);

    // A packet budget that cannot hold a DATA reply reports zero, which
    // `connect` turns into an unusable-limits failure.
    let (read, _) = super::wire_lengths(
        Limits {
            packet_len: Some(8),
            ..advertised
        },
        128,
    );
    assert_eq!(read, 0);
}

/// The concurrent-file width follows what the server advertised: half
/// the handles it says it holds, and the conservative four on a server
/// that says nothing, however wide the setting is.
#[test]
fn file_width_follows_the_advertised_handle_budget() {
    let advertised = Limits {
        open_handles: Some(8),
        ..Limits::default()
    };
    assert_eq!(super::file_width(16, &advertised), 4);
    assert_eq!(
        super::file_width(
            16,
            &Limits {
                open_handles: Some(64),
                ..advertised
            }
        ),
        16
    );
    // A setting narrower than the budget stays the setting.
    assert_eq!(super::file_width(2, &advertised), 2);
    // The protocol reads zero as "no limit", but the engine parses every
    // advertised count as one file per two handles, so zero runs one file.
    assert_eq!(
        super::file_width(
            16,
            &Limits {
                open_handles: Some(0),
                ..advertised
            }
        ),
        1
    );
    // Silence keeps the historical ceiling instead of the full width.
    assert_eq!(super::file_width(16, &Limits::default()), 4);
}

/// The two sample windows of a signature are independent reads on one
/// handle. They used to be awaited one after the other, so a signature cost
/// two round trips on a slow link — and a download takes it twice, once
/// before the copy and once to check the source did not move.
#[tokio::test]
async fn a_signature_samples_both_windows_in_one_round_trip() {
    let bytes = payload(256 * 1024);
    let f = Fixture::new(Server {
        delay_ms: 20,
        files: HashMap::from([("/source".into(), bytes.clone())]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let signature = f
        .remote
        .source_signature("/source", &job.control)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(signature.size, bytes.len() as u64);
    // Both windows are outstanding at once, which is only possible if the
    // second read was issued before the first reply came back; awaiting them
    // one after the other leaves a peak of one.
    assert_eq!(f.state.lock().peak_data, 2);
    assert_eq!(f.count("read"), 2);
    // The digest is unchanged: the head window first, the tail window second.
    let mut context = Context::new(&SHA256);
    context.update(&bytes[..64 * 1024]);
    context.update(&bytes[bytes.len() - 64 * 1024..]);
    assert_eq!(signature.sample, local::hex(context.finish().as_ref()));
}

/// A resumed file's prefix is re-read to verify it before anything is
/// appended. The read-back used a fixed window of eight, so a large prefix
/// was verified at a quarter of the width it was transferred at — on a slow
/// link that costs several times what the transfer itself did. The window is
/// now the job's own request ceiling.
#[tokio::test]
async fn a_resume_prefix_is_verified_at_the_jobs_request_width() {
    let f = Fixture::new(Server {
        delay_ms: 20,
        fail_write_at: Some(4 * 1024 * 1024),
        ..Server::default()
    })
    .await;
    let bytes = payload(6 * 1024 * 1024 + 91);
    let item = f.upload(&bytes);
    let job = f.job();
    let large = Semaphore::new(2);
    assert!(copy(&job, &f.remote, item.clone(), 8, &large)
        .await
        .is_err());
    assert_eq!(
        job.checkpoint(&job.key(&item)).unwrap().offset,
        4 * 1024 * 1024
    );
    // The interrupted run's own writes already reached the depth this test
    // asks for (8), so a peak above that can only have come from the
    // verification: 4 MiB at the fixture's 128 KiB read is 32 reads, and the
    // old window of eight never let more than eight be in flight.
    assert!(f.state.lock().peak_data <= 8);
    // The server stops refusing the write, so the resumed run can finish; the
    // read-back that verifies the 4 MiB prefix runs before it appends.
    f.state.lock().fail_write_at = None;
    copy(&job, &f.remote, item.clone(), 8, &large)
        .await
        .unwrap();
    assert_eq!(f.state.lock().files["/target"], bytes);
    assert!(job.checkpoint(&job.key(&item)).unwrap().complete);
    let peak = f.state.lock().peak_data;
    assert!(
        peak > 8,
        "the prefix read-back did not fill the pipeline: {peak}"
    );
}

/// A flat batch's sizes are asked of the server over a window. Each one is a
/// round trip, and a batch of a hundred files would otherwise spend a hundred
/// of them before the first byte moved — and a restarted job pays the same
/// for the files it never started.
#[tokio::test]
async fn a_flat_batch_plans_its_sizes_over_a_window() {
    let sources: HashMap<String, Vec<u8>> = (0..16)
        .map(|n| (format!("/file-{n}"), payload(4096)))
        .collect();
    let f = Fixture::new(Server {
        delay_ms: 20,
        files: sources,
        ..Server::default()
    })
    .await;
    let items: Vec<Item> = (0..16)
        .map(|n| Item {
            local: f.root.join(format!("file-{n}")).to_string_lossy().into(),
            remote: format!("/file-{n}"),
            upload: false,
            directory: false,
        })
        .collect();
    let job = super::super::test_job_items(f.root.clone(), items);
    let started = std::time::Instant::now();
    let planned = plan(&job, &f.remote).await.unwrap();
    // What the window promises is measured below by the server's own count of
    // concurrent size lookups, not by the clock. Sixteen lookups at 20 ms are
    // two waves when they overlap and sixteen when they do not, but a
    // contended CI box has been measured at 171 ms for the overlapping case,
    // so a tight wall-clock bound tests the runner rather than the code. This
    // bound only fails a plan that never finishes.
    assert!(
        started.elapsed() < Duration::from_secs(30),
        "planning took {:?}",
        started.elapsed()
    );
    assert_eq!(planned.len(), 16);
    assert_eq!(job.snapshot.lock().total, 16 * 4096u64);
    let peak = f.state.lock().peak;
    assert!(
        peak >= PLAN_WINDOW,
        "the size lookups did not fill the window of {PLAN_WINDOW}: {peak}"
    );
}

/// A first open that failed on a retryable error leaves the journal naming a
/// partial that was never created. The retry starts over instead of turning one
/// transient fault into a conflict this file can never recover from.
#[tokio::test]
async fn a_retry_starts_over_when_the_partial_was_never_created() {
    let f = Fixture::new(Server::default()).await;
    let bytes = b"the whole file".to_vec();
    let item = f.upload(&bytes);
    let job = f.job();
    let cp = Checkpoint {
        key: job.key(&item),
        item: item.clone(),
        source: local::signature(Path::new(&item.local)).unwrap(),
        original: None,
        temporary: format!("/.edgeterm-{}.part", job.key(&item)),
        backup: String::new(),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    job.save(&cp).unwrap();
    // The server holds no partial at all: that is the state a failed first
    // open leaves behind.
    assert!(!f.state.lock().files.contains_key(&cp.temporary));

    copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .unwrap();

    assert_eq!(f.state.lock().files["/target"], bytes);
    assert!(job.checkpoint(&job.key(&item)).unwrap().complete);
}

/// One remote partial the server will not let go must not stop the others:
/// the rest of the batch is still cleaned, and the journal keeps owning the one
/// that stayed so the next attempt tries it again.
#[tokio::test]
async fn a_partial_the_server_will_not_release_does_not_strand_the_rest() {
    let f = Fixture::new(Server::default()).await;
    let item = f.upload(b"payload");
    let source = local::signature(std::path::Path::new(&item.local)).unwrap();
    let make = |temporary: &str| Checkpoint {
        key: format!("k-{temporary}"),
        item: item.clone(),
        source: source.clone(),
        original: None,
        temporary: temporary.to_string(),
        backup: String::new(),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    {
        let mut state = f.state.lock();
        state.files.insert("/.stuck.part".into(), b"x".to_vec());
        state.files.insert("/.fine.part".into(), b"x".to_vec());
        state.refuse_remove.insert("/.stuck.part".into());
    }

    let error = cleanup_remote(
        &f.remote,
        vec![make("/.stuck.part"), make("/.fine.part")],
        None,
    )
    .await
    .expect_err("the refused partial is reported");
    assert!(
        format!("{error:?}").contains("/.stuck.part"),
        "the report names the partial that stayed: {error:?}"
    );
    let files = f.state.lock().files.clone();
    assert!(
        files.contains_key("/.stuck.part"),
        "left for the next cleanup"
    );
    assert!(!files.contains_key("/.fine.part"), "the rest was cleaned");
}

/// A source rewritten in place inside the bytes already downloaded is spliced
/// onto them otherwise: the length, the second-resolution mtime and the
/// head/tail sample all still agree, so the mixed file commits as a success.
#[tokio::test]
async fn a_resumed_download_rejects_a_source_changed_inside_its_prefix() {
    // Large enough that the downloaded prefix reaches past the head/tail
    // sample the commit compares: the change has to land where nothing else
    // looks.
    let bytes = payload(5 * 1024 * 1024);
    let offset = 3 * 1024 * 1024;
    let f = Fixture::new(Server {
        files: HashMap::from([("/source".into(), bytes.clone())]),
        ..Server::default()
    })
    .await;
    let job = f.job();
    let target = f.root.join("download");
    let item = Item {
        local: target.to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    let key = job.key(&item);
    let partial = local::sibling(&target, &key, "part").unwrap();
    std::fs::write(&partial, &bytes[..offset]).unwrap();
    let cp = Checkpoint {
        key: key.clone(),
        item: item.clone(),
        source: f
            .remote
            .source_signature("/source", &job.control)
            .await
            .unwrap()
            .unwrap(),
        original: None,
        temporary: partial.to_string_lossy().into(),
        backup: String::new(),
        offset: offset as u64,
        prefix_hash: local::digest(&bytes[..offset]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    job.save(&cp).unwrap();
    // The same length, changed only inside the already-downloaded region and
    // outside the head and tail the commit samples.
    let mut tampered = bytes.clone();
    tampered[1_500_000..1_500_008].copy_from_slice(b"tampered");
    f.state
        .lock()
        .files
        .insert("/source".into(), tampered.clone());

    let error = copy(&job, &f.remote, item, 4, &Semaphore::new(2))
        .await
        .expect_err("the mixed file must not be committed");
    assert!(
        format!("{error:?}").contains("source prefix changed"),
        "the refusal names the prefix: {error:?}"
    );
    assert!(!target.exists(), "nothing is committed");
}

/// The claim on a partial is journalled before the open creates it, and given
/// back when the open fails: a path this job never created must not be removed
/// by its cleanup.
#[tokio::test]
async fn a_failed_placeholder_open_does_not_claim_the_file_it_found() {
    let f = Fixture::new(Server::default()).await;
    let bytes = b"the whole file".to_vec();
    let item = f.upload(&bytes);
    let job = f.job();
    let temporary = format!("/.edgeterm-{}.part", job.key(&item));
    // Someone else's file already sits where the placeholder would go, so the
    // create-only open fails.
    f.state
        .lock()
        .files
        .insert(temporary.clone(), b"not ours".to_vec());

    assert!(copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .is_err());
    let cp = job.checkpoint(&job.key(&item)).unwrap();
    assert!(
        !cp.owns_temporary,
        "the claim is given back when nothing was created"
    );
    assert_eq!(
        f.state.lock().files[&temporary],
        b"not ours"[..],
        "the file that was already there is left alone"
    );
}

/// The ordinary overwrite upload: the destination already holds the file this
/// job set out to replace. A first open that failed leaves no partial, and the
/// retry has to start over — the destination being present is expected here,
/// because it is the job's own `original`.
#[tokio::test]
async fn a_retry_starts_over_when_the_destination_is_the_one_it_meant_to_replace() {
    let f = Fixture::new(Server::default()).await;
    let bytes = b"the new file".to_vec();
    let item = f.upload(&bytes);
    let job = f.job();
    let original = f
        .remote
        .source_signature("/target", &job.control)
        .await
        .unwrap_or(None);
    // The file already there when the job started.
    f.state
        .lock()
        .files
        .insert("/target".into(), b"the old file".to_vec());
    let original = match original {
        Some(signature) => Some(signature),
        None => f
            .remote
            .source_signature("/target", &job.control)
            .await
            .unwrap(),
    };
    let cp = Checkpoint {
        key: job.key(&item),
        item: item.clone(),
        source: local::signature(Path::new(&item.local)).unwrap(),
        original,
        temporary: format!("/.edgeterm-{}.part", job.key(&item)),
        backup: String::new(),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    job.save(&cp).unwrap();

    copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .expect("the retry starts over instead of conflicting");

    assert_eq!(f.state.lock().files["/target"], bytes);
    assert!(job.checkpoint(&job.key(&item)).unwrap().complete);
}

/// Recreating a partial is creating one: the claim has to be back on, or the
/// cleanup skips a file this job made.
#[tokio::test]
async fn a_recreated_partial_is_claimed_again() {
    let f = Fixture::new(Server {
        // The write after the recreate fails, so the job stops with the partial
        // still on the server and its claim observable.
        fail_write_at: Some(0),
        ..Server::default()
    })
    .await;
    let bytes = b"payload".to_vec();
    let item = f.upload(&bytes);
    let job = f.job();
    let temporary = format!("/.edgeterm-{}.part", job.key(&item));
    let cp = Checkpoint {
        key: job.key(&item),
        item: item.clone(),
        source: local::signature(Path::new(&item.local)).unwrap(),
        original: None,
        temporary: temporary.clone(),
        backup: String::new(),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        // What a failed first open leaves behind.
        owns_temporary: false,
        owns_backup: false,
    };
    job.save(&cp).unwrap();

    assert!(copy(&job, &f.remote, item.clone(), 4, &Semaphore::new(2))
        .await
        .is_err());
    assert!(f.state.lock().files.contains_key(&temporary));
    assert!(
        job.checkpoint(&job.key(&item)).unwrap().owns_temporary,
        "the recreated partial belongs to this job again"
    );
}

/// A resume never truncates a partial the journal does not own.
#[tokio::test]
async fn a_resume_leaves_a_partial_it_does_not_own_alone() {
    let f = Fixture::new(Server::default()).await;
    let bytes = b"payload".to_vec();
    let item = f.upload(&bytes);
    let job = f.job();
    let temporary = format!("/.edgeterm-{}.part", job.key(&item));
    f.state
        .lock()
        .files
        .insert(temporary.clone(), b"someone else's".to_vec());
    let cp = Checkpoint {
        key: job.key(&item),
        item: item.clone(),
        source: local::signature(Path::new(&item.local)).unwrap(),
        original: None,
        temporary: temporary.clone(),
        backup: String::new(),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: false,
        owns_backup: false,
    };
    job.save(&cp).unwrap();

    let error = copy(&job, &f.remote, item, 4, &Semaphore::new(2))
        .await
        .expect_err("refused");
    assert!(format!("{error:?}").contains("does not own"), "{error:?}");
    assert_eq!(
        f.state.lock().files[&temporary],
        b"someone else's"[..],
        "the foreign partial is untouched"
    );
}
