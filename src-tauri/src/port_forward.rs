//! Tab-owned SSH TCP tunnels and read-only discovery of remote listeners.
use crate::{
    error::{AppError, Result},
    file_transfer::Control,
    session::ssh::SharedTransport,
};
use parking_lot::Mutex;
use russh::{client::Msg, Channel};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::ErrorKind,
    net::SocketAddr,
    pin::Pin,
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Arc, Weak,
    },
    task::{Context, Poll},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf},
    net::{TcpListener, TcpStream},
    sync::{mpsc, watch},
    task::JoinSet,
};

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Local,
    Remote,
    /// A SOCKS5 proxy on the local machine: every connection a client makes
    /// through it names its own far end, the way `ssh -D` works.
    Dynamic,
}

/// What to tell the user when a stop outlived its cleanup budget. A local or
/// dynamic forward listens here, so dropping the listener closes the port before
/// the connections already open finish; the old wording claimed the server had
/// not answered, which was wrong for those directions and made a closed port read
/// as a live one.
fn cleanup_pending_message(direction: &Direction) -> &'static str {
    match direction {
        Direction::Local | Direction::Dynamic => {
            "the listening port is closed; connections already open are still being cleaned up"
        }
        Direction::Remote => "the server has not acknowledged the tunnel yet; it is still stopping",
    }
}
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "bindings", serde(rename = "PortForwardSpec"))]
pub struct Spec {
    #[serde(default)]
    pub name: Option<String>,
    pub direction: Direction,
    pub listen_host: String,
    pub listen_port: u16,
    /// The far end a Local or Remote forward names. A Dynamic forward has
    /// none: each SOCKS5 client brings its own target in the CONNECT
    /// request. `default` alone — no `skip_serializing_if` — keeps this
    /// type out of specta-serde's phase split, whose renamed variants
    /// would land on `Snapshot`'s own exported name; a `None` therefore
    /// crosses the wire as `null` rather than an absent field.
    #[serde(default)]
    pub target_host: Option<String>,
    #[serde(default)]
    pub target_port: Option<u16>,
}

impl Spec {
    pub(crate) fn same_route(&self, other: &Self) -> bool {
        self.listen_port == other.listen_port && self.same_target(other)
    }

    pub(crate) fn same_target(&self, other: &Self) -> bool {
        self.direction == other.direction
            && self.listen_host == other.listen_host
            && self.target_host == other.target_host
            && self.target_port == other.target_port
    }
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum TargetConnection {
    Connected,
    Failed { error: String },
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "bindings", serde(rename = "PortForward"))]
pub struct Snapshot {
    pub id: String,
    pub owner: String,
    pub address: String,
    pub spec: Spec,
    pub requested_listen_port: u16,
    pub status: String,
    pub error: Option<String>,
    pub local_port_in_use: bool,
    pub target_connection: Option<TargetConnection>,
    pub connections: usize,
    pub sent_bytes: u64,
    pub received_bytes: u64,
}
struct Job {
    snapshot: Mutex<Snapshot>,
    transport: Weak<SharedTransport>,
    control: Control,
    done: watch::Sender<bool>,
    connections: AtomicUsize,
    sent: AtomicU64,
    received: AtomicU64,
    incoming: mpsc::Sender<Channel<Msg>>,
}
impl Job {
    fn snapshot(&self) -> Snapshot {
        let mut row = self.snapshot.lock().clone();
        row.connections = self.connections.load(Ordering::Relaxed);
        row.sent_bytes = self.sent.load(Ordering::Relaxed);
        row.received_bytes = self.received.load(Ordering::Relaxed);
        row
    }
    fn state(&self, status: &str, error: Option<String>) {
        let mut row = self.snapshot.lock();
        // A stop that starts while the worker is settling must not walk the row
        // back to `stopping`: the worker has written its last state and will
        // never write again, so the UI would disable the row for good.
        if matches!(row.status.as_str(), "error" | "stopped") && status == "stopping" {
            return;
        }
        // The row is what the user sees, and until now it was the only place a
        // tunnel's failure existed: nothing wrote it to the log, so a report
        // about a forward that never opened had nothing to look at.
        let id = row.id.clone();
        let owner = row.owner.clone();
        let address = row.address.clone();
        let reason = error.clone().unwrap_or_default();
        row.status = status.into();
        row.error = error;
        drop(row);
        match status {
            "error" => tracing::error!(
                tunnel_id = %id,
                owner = %owner,
                address = %address,
                "tunnel failed: {reason}"
            ),
            "stopped" => {
                tracing::info!(tunnel_id = %id, owner = %owner, address = %address, "tunnel stopped")
            }
            _ => {}
        }
    }
}
#[derive(Default)]
pub struct ForwardRoutes(Mutex<HashMap<(String, u16), Weak<Job>>>);
impl ForwardRoutes {
    pub fn dispatch(
        &self,
        address: &str,
        port: u32,
        channel: Channel<Msg>,
    ) -> std::result::Result<(), Channel<Msg>> {
        let job = u16::try_from(port).ok().and_then(|port| {
            self.0
                .lock()
                .get(&(address.into(), port))
                .and_then(Weak::upgrade)
        });
        match job {
            Some(job) if job.control.value() == 0 => {
                job.incoming.try_send(channel).map_err(|e| e.into_inner())
            }
            _ => Err(channel),
        }
    }
    fn insert(&self, host: &str, port: u16, job: &Arc<Job>) -> Result<()> {
        let mut routes = self.0.lock();
        let key = (host.into(), port);
        if routes.get(&key).and_then(Weak::upgrade).is_some() {
            return Err(AppError::new(
                "remote listener is already owned by another tunnel",
            ));
        }
        routes.insert(key, Arc::downgrade(job));
        Ok(())
    }
    fn remove(&self, host: &str, port: u16) {
        self.0.lock().remove(&(host.into(), port));
    }
}
#[derive(Default)]
struct Scans {
    active: HashMap<String, (String, Arc<Control>)>,
    early: HashMap<String, Instant>,
}
pub struct ScanRequest {
    id: String,
    scans: Arc<Mutex<Scans>>,
    control: Arc<Control>,
}
impl Drop for ScanRequest {
    fn drop(&mut self) {
        self.control.set(2);
        self.scans.lock().active.remove(&self.id);
    }
}
#[derive(Default)]
pub struct Forwards {
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    inspections: Arc<Mutex<Scans>>,
}
fn valid_host(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 253
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b':' | b'%' | b'_'))
}
/// Whether a spec can start: a valid listener host, and — for everything
/// but a Dynamic forward — a valid target host and a port from 1 to 65535.
/// `ssh_config` reuses it so an imported forward is guaranteed startable.
pub(crate) fn validate(spec: &Spec) -> Result<()> {
    // A Dynamic (SOCKS5) forward names no target: each client's CONNECT
    // request brings one, the way `ssh -D` works.
    let target_ok = spec.direction == Direction::Dynamic
        || (spec
            .target_host
            .as_deref()
            .is_some_and(|host| valid_host(host))
            && spec.target_port.is_some_and(|port| port != 0));
    if !valid_host(&spec.listen_host) || !target_ok {
        return Err(AppError::new(
            "enter valid listener and target hosts and a target port from 1 to 65535",
        ));
    }
    Ok(())
}
impl Forwards {
    pub fn start(
        &self,
        owner: &str,
        address: String,
        transport: Arc<SharedTransport>,
        spec: Spec,
    ) -> Result<Snapshot> {
        validate(&spec)?;
        let (sender, incoming) = mpsc::channel(32);
        let job = Arc::new(Job {
            snapshot: Mutex::new(Snapshot {
                id: uuid::Uuid::new_v4().to_string(),
                owner: owner.into(),
                address,
                requested_listen_port: spec.listen_port,
                spec,
                status: "starting".into(),
                error: None,
                local_port_in_use: false,
                target_connection: None,
                connections: 0,
                sent_bytes: 0,
                received_bytes: 0,
            }),
            transport: Arc::downgrade(&transport),
            control: Control::default(),
            done: watch::channel(false).0,
            connections: AtomicUsize::new(0),
            sent: AtomicU64::new(0),
            received: AtomicU64::new(0),
            incoming: sender,
        });
        let row = job.snapshot();
        if !self.has_room() {
            return Err(AppError::new(
                "tunnel limit reached (256 rows, 64 running); stop a running tunnel first",
            ));
        }
        self.jobs.lock().insert(row.id.clone(), job.clone());
        tauri::async_runtime::spawn(async move {
            let result = run(job.clone(), transport, incoming).await;
            job.state(
                if result.is_err() { "error" } else { "stopped" },
                result.err().map(|e| e.to_string()),
            );
            job.done.send_replace(true);
        });
        Ok(row)
    }
    /// Whether one more tunnel may start. Finished rows are only kept so the
    /// user can read why, so they do not count against the running limit — and
    /// they are not deleted here either: a failure's row is the only place its
    /// reason is shown, and the remove confirmation says as much.
    fn has_room(&self) -> bool {
        // Finished rows do not count against the running limit, and a start
        // must not delete one: a failure's row is the only place its reason is
        // shown, which is what the remove confirmation says. Only a full
        // register — the cap that would otherwise refuse every later tunnel,
        // including the forwards a profile restores on login — forces them out.
        if self.room_now() {
            return true;
        }
        self.prune_finished();
        self.room_now()
    }

    fn room_now(&self) -> bool {
        let jobs = self.jobs.lock();
        jobs.len() < 256 && jobs.values().filter(|job| !*job.done.borrow()).count() < 64
    }

    /// Drops the records of tunnels that have finished. Returns how many went,
    /// so a caller can say so if it needs to.
    fn prune_finished(&self) -> usize {
        let mut jobs = self.jobs.lock();
        let before = jobs.len();
        jobs.retain(|_, job| !*job.done.borrow());
        before - jobs.len()
    }

    pub fn list(&self) -> Vec<Snapshot> {
        let mut rows: Vec<_> = self
            .jobs
            .lock()
            .values()
            .map(|job| job.snapshot())
            .collect();
        rows.sort_by(|a, b| a.id.cmp(&b.id));
        rows
    }

    fn listening_local(&self, id: &str) -> Result<(Arc<Job>, Snapshot)> {
        let job = self
            .jobs
            .lock()
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::new("tunnel not found"))?;
        let row = job.snapshot();
        if row.spec.direction != Direction::Local
            || row.status != "listening"
            || job.control.value() != 0
        {
            return Err(AppError::new("the local tunnel is no longer listening"));
        }
        Ok((job, row))
    }

    pub fn listening_local_snapshot(&self, id: &str) -> Result<Snapshot> {
        self.listening_local(id).map(|(_, row)| row)
    }

    pub async fn check_target(&self, id: &str) -> Result<()> {
        let (job, row) = self.listening_local(id)?;
        let transport = job
            .transport
            .upgrade()
            .ok_or_else(|| AppError::new("SSH connection closed"))?;
        let origin = SocketAddr::from(([127, 0, 0, 1], 0));
        // The channel closes on drop. This checks the TCP destination without
        // sending an HTTP request or relying on traffic from the browser.
        connect_target(&job, &transport, &row.spec, origin).await?;
        Ok(())
    }

    pub async fn stop(&self, id: &str) -> Result<()> {
        let job = self
            .jobs
            .lock()
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::new("tunnel not found"))?;
        if *job.done.borrow() {
            return Ok(());
        }
        job.state("stopping", None);
        job.control.set(2);
        let direction = job.snapshot.lock().spec.direction;
        let mut done = job.done.subscribe();
        tokio::time::timeout(Duration::from_secs(10), async {
            while !*done.borrow_and_update() {
                if done.changed().await.is_err() {
                    break;
                }
            }
        })
        .await
        .map_err(|_| AppError::new(cleanup_pending_message(&direction)))?;
        Ok(())
    }
    pub fn remove(&self, id: &str) -> Result<()> {
        let mut jobs = self.jobs.lock();
        if jobs.get(id).is_some_and(|job| !*job.done.borrow()) {
            return Err(AppError::new("stop the tunnel before removing it"));
        }
        jobs.remove(id);
        Ok(())
    }
    pub fn close_session(&self, owner: &str) {
        for job in self
            .jobs
            .lock()
            .values()
            .filter(|job| job.snapshot.lock().owner == owner)
        {
            if !*job.done.borrow() {
                job.state("stopping", None);
                job.control.set(2);
            }
        }
        for (session, control) in self.inspections.lock().active.values() {
            if session == owner {
                control.set(2);
            }
        }
    }
    pub fn begin_scan(&self, owner: &str, id: &str) -> Result<ScanRequest> {
        if id.is_empty()
            || id.len() > 100
            || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        {
            return Err(AppError::new("invalid port discovery request id"));
        }
        let mut scans = self.inspections.lock();
        if scans.active.len() >= 8 || scans.active.contains_key(id) {
            return Err(AppError::new("too many active port discovery requests"));
        }
        scans
            .early
            .retain(|_, time| time.elapsed() < Duration::from_secs(30));
        let control = Arc::new(Control::default());
        if scans.early.remove(id).is_some() {
            control.set(2);
        }
        scans
            .active
            .insert(id.into(), (owner.into(), control.clone()));
        Ok(ScanRequest {
            id: id.into(),
            scans: self.inspections.clone(),
            control,
        })
    }
    pub fn cancel_scan(&self, id: &str) {
        let mut scans = self.inspections.lock();
        if let Some((_, control)) = scans.active.get(id) {
            control.set(2);
        } else if !id.is_empty() && id.len() <= 100 && scans.early.len() < 128 {
            scans.early.insert(id.into(), Instant::now());
        }
    }
}
async fn run(
    job: Arc<Job>,
    transport: Arc<SharedTransport>,
    mut incoming: mpsc::Receiver<Channel<Msg>>,
) -> Result<()> {
    let mut spec = job.snapshot.lock().spec.clone();
    if job.control.value() != 0 {
        return Ok(());
    }
    let mut remote_listener = None;
    let listener = match spec.direction {
        // A Dynamic forward listens locally like a Local one; only what an
        // accepted connection is bridged to differs.
        Direction::Local | Direction::Dynamic => {
            let bound = tokio::select! {
                _ = job.control.stopped() => return Ok(()),
                result = tokio::time::timeout(
                    Duration::from_secs(5),
                    TcpListener::bind((spec.listen_host.as_str(), spec.listen_port)),
                ) => result.map_err(|_| AppError::new("local listener binding timed out"))?,
            };
            let listener = bound.inspect_err(|error| {
                if error.kind() == ErrorKind::AddrInUse && spec.listen_port != 0 {
                    job.snapshot.lock().local_port_in_use = true;
                }
            })?;
            spec.listen_port = listener.local_addr()?.port();
            Some(listener)
        }
        Direction::Remote => {
            let lease = tokio::select! {_=job.control.stopped()=>return Ok(()),result=tokio::time::timeout(Duration::from_secs(8),transport.request_forward(&spec.listen_host,spec.listen_port))=>result.map_err(|_|AppError::new("remote listener request timed out"))??};
            spec.listen_port = lease.port;
            if let Err(error) =
                transport
                    .forward_routes()
                    .insert(&spec.listen_host, spec.listen_port, &job)
            {
                let _ = lease.close().await;
                return Err(error);
            }
            remote_listener = Some(lease);
            None
        }
    };
    job.snapshot.lock().spec = spec.clone();
    if job.control.value() == 0 {
        job.state("listening", None);
    }
    let mut flows = JoinSet::new();
    let mut closed = tokio::time::interval(Duration::from_millis(250));
    let mut result = Ok(());
    loop {
        tokio::select! {
            biased;
            _=job.control.stopped()=>{
                // A session that drops stops its tunnels through the same
                // control channel a reader's Stop uses, and this branch wins the
                // race with the tick below; asking the transport tells them apart.
                if let Err(error)=stop_result(transport.is_closed()){result=Err(error);}
                break;
            }
            _=closed.tick()=>{if transport.is_closed(){result=Err(AppError::new("SSH connection closed"));break;}},
            Some(_)=flows.join_next(),if !flows.is_empty()=>{},
            accepted=async {listener.as_ref().unwrap().accept().await},if listener.is_some()=>{
                match accepted {Ok((socket,origin))=>{if flows.len()>=32{drop(socket);continue;}let job=job.clone();let transport=transport.clone();let spec=spec.clone();flows.spawn(async move {
                    // A SOCKS5 client names its own far end per connection.
                    if spec.direction == Direction::Dynamic {
                        serve_socks5(job,transport,socket).await;
                        return;
                    }
                    if let Ok(channel) = connect_target(&job, &transport, &spec, origin).await {
                        bridge(job, channel, socket, &transport).await;
                    }
                });},Err(error)=>{result=Err(error.into());break;}}
            },
            Some(channel)=incoming.recv(),if listener.is_none()=>{
                let stream=channel.into_stream();
                if flows.len()>=32{drop(stream);continue;}let job=job.clone();let spec=spec.clone();let transport=transport.clone();flows.spawn(async move {
                    let (target_host,target_port)=match (&spec.target_host,spec.target_port) {(Some(host),Some(port))=>(host.clone(),port),_=>{job.snapshot.lock().error=Some("forward target is missing".into());return;}};
                    let socket=tokio::select!{_=job.control.stopped()=>return,result=tokio::time::timeout(Duration::from_secs(5),TcpStream::connect((target_host.as_str(),target_port)))=>result};
                    match socket {
                        Ok(Ok(socket))=>bridge(job,stream,socket,&transport).await,
                        Ok(Err(error))=>note_client_failure(&job,transport.is_closed(),&AppError::new(format!("cannot connect to local target: {error}"))),
                        Err(_)=>note_client_failure(&job,transport.is_closed(),&AppError::new("local target did not answer within 5 seconds")),
                    }
                });
            }
        }
    }
    drop(listener);
    job.control.set(2);
    while let Some(_) = flows.join_next().await {}
    if spec.direction == Direction::Remote {
        transport
            .forward_routes()
            .remove(&spec.listen_host, spec.listen_port);
        if !transport.is_closed() {
            if let Err(error) = remote_listener.take().unwrap().close().await {
                result = Err(error);
            }
        }
    }
    while let Ok(channel) = incoming.try_recv() {
        drop(channel.into_stream());
    }
    result
}

async fn connect_target(
    job: &Job,
    transport: &SharedTransport,
    spec: &Spec,
    origin: SocketAddr,
) -> Result<russh::ChannelStream<Msg>> {
    let (Some(host), Some(port)) = (&spec.target_host, spec.target_port) else {
        return Err(AppError::new("forward target is missing"));
    };
    let origin_host = origin.ip().to_string();
    let result = tokio::select! {
        biased;
        _ = job.control.stopped() => return Err(AppError::new("the local tunnel stopped")),
        result = tokio::time::timeout(
            Duration::from_secs(5),
            transport.direct_tcpip(host, port, &origin_host, origin.port()),
        ) => result.unwrap_or_else(|_| Err(AppError::new("target connection timed out"))),
    };
    if transport.is_closed() {
        return Err(AppError::new("SSH connection closed"));
    }
    let mut row = job.snapshot.lock();
    if row.status != "listening" || job.control.value() != 0 {
        return Err(AppError::new("the local tunnel stopped"));
    }
    row.target_connection = Some(match &result {
        Ok(_) => TargetConnection::Connected,
        Err(error) => TargetConnection::Failed {
            error: error.to_string(),
        },
    });
    result
}
struct CountedStream<S> {
    stream: S,
    job: Arc<Job>,
    outgoing: bool,
}
impl<S: AsyncRead + Unpin> AsyncRead for CountedStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(cx, buffer)
    }
}
impl<S: AsyncWrite + Unpin> AsyncWrite for CountedStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let result = Pin::new(&mut self.stream).poll_write(cx, bytes);
        if let Poll::Ready(Ok(n)) = &result {
            let counter = if self.outgoing {
                &self.job.sent
            } else {
                &self.job.received
            };
            counter.fetch_add(*n as u64, Ordering::Relaxed);
        }
        result
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}
struct Connection(Arc<Job>);
impl Drop for Connection {
    fn drop(&mut self) {
        self.0.connections.fetch_sub(1, Ordering::Relaxed);
    }
}
async fn bridge(
    job: Arc<Job>,
    channel: russh::ChannelStream<Msg>,
    socket: TcpStream,
    transport: &SharedTransport,
) {
    job.connections.fetch_add(1, Ordering::Relaxed);
    let _connection = Connection(job.clone());
    let mut socket = CountedStream {
        stream: socket,
        job: job.clone(),
        outgoing: false,
    };
    let mut channel = CountedStream {
        stream: channel,
        job: job.clone(),
        outgoing: true,
    };
    tokio::select! {_=job.control.stopped()=>{},result=tokio::io::copy_bidirectional(&mut socket,&mut channel)=>{if let Err(error)=result {note_client_failure(&job,transport.is_closed(),&AppError::new(error.to_string()));}}}
    // russh ChannelStream owns ChannelCloseOnDrop; both halves are closed here.
}

/// One SOCKS5 client on a Dynamic forward: the greeting, a CONNECT request
/// naming the far end, then the same byte bridge a Local forward uses.
/// Only CONNECT is served — an SSH channel carries no UDP and no second
/// listener, so BIND and UDP ASSOCIATE are refused with SOCKS5 reply
/// codes, exactly as `ssh -D` refuses them.
async fn serve_socks5(job: Arc<Job>, transport: Arc<SharedTransport>, socket: TcpStream) {
    if let Err(error) = socks5(&job, &transport, socket).await {
        note_client_failure(&job, transport.is_closed(), &error);
    }
}

/// What stopping a tunnel through its control channel means. A deliberate stop
/// is the reader's own action and leaves the row saying so; the same channel is
/// what a session that went away uses, and that is a failure with a reason.
fn stop_result(transport_closed: bool) -> Result<()> {
    if transport_closed {
        Err(AppError::new("SSH connection closed"))
    } else {
        Ok(())
    }
}

/// Records a failed SOCKS5 client on the tunnel only when the tunnel itself is
/// gone. A Dynamic forward serves whoever connects: a port scanner, a client
/// that changes its mind, a request for a command SOCKS5 cannot carry. Reporting
/// any of those on the tunnel paints an error over a forward that is still
/// serving every other client.
fn note_client_failure(job: &Job, transport_closed: bool, error: &AppError) {
    if transport_closed {
        job.snapshot.lock().error = Some(error.to_string());
    } else {
        tracing::debug!(error = %error, "SOCKS5 client went away");
    }
}

const SOCKS_VERSION: u8 = 5;
/// "no authentication required", the only method `ssh -D` offers.
const SOCKS_NO_AUTH: u8 = 0x00;
const SOCKS_CONNECT: u8 = 0x01;

/// A SOCKS5 reply carrying `code` and a zero bound address: the bound
/// address is informational and clients ignore it.
fn socks_reply(code: u8) -> [u8; 10] {
    [SOCKS_VERSION, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]
}

async fn read_exact<R: AsyncRead + Unpin>(reader: &mut R, buffer: &mut [u8]) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(5), reader.read_exact(buffer))
        .await
        .map_err(|_| AppError::new("SOCKS5 client stopped responding"))?
        // tokio's read_exact reports the filled length on success; the
        // length is the buffer's own, so only the outcome matters here.
        .map(|_| ())
        .map_err(AppError::from)
}

async fn socks_handshake<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut S,
) -> Result<(String, u16)> {
    let mut greeting = [0u8; 2];
    read_exact(socket, &mut greeting).await?;
    if greeting[0] != SOCKS_VERSION {
        return Err(AppError::new("client is not speaking SOCKS5"));
    }
    let mut methods = vec![0u8; greeting[1] as usize];
    read_exact(socket, &mut methods).await?;
    if !methods.contains(&SOCKS_NO_AUTH) {
        let _ = socket.write_all(&[SOCKS_VERSION, 0xff]).await;
        return Err(AppError::new(
            "SOCKS5 client did not offer unauthenticated access",
        ));
    }
    socket.write_all(&[SOCKS_VERSION, SOCKS_NO_AUTH]).await?;
    let mut request = [0u8; 4];
    read_exact(socket, &mut request).await?;
    if request[0] != SOCKS_VERSION {
        return Err(AppError::new("SOCKS5 request version is not 5"));
    }
    // UDP ASSOCIATE can legitimately specify a zero port. Reject the
    // unsupported command before applying CONNECT destination rules.
    if request[1] != SOCKS_CONNECT {
        let _ = socket.write_all(&socks_reply(0x07)).await;
        return Err(AppError::new(
            "SOCKS5 client asked for a command other than CONNECT",
        ));
    }
    match read_target(socket, request[3]).await {
        Ok(target) => Ok(target),
        Err(error) => {
            let _ = socket.write_all(&socks_reply(0x08)).await;
            Err(error)
        }
    }
}

async fn socks5(job: &Arc<Job>, transport: &SharedTransport, mut socket: TcpStream) -> Result<()> {
    let target = socks_handshake(&mut socket).await?;
    let origin = socket.peer_addr()?;
    let channel = match tokio::time::timeout(
        Duration::from_secs(5),
        transport.direct_tcpip(&target.0, target.1, &origin.ip().to_string(), origin.port()),
    )
    .await
    {
        Ok(Ok(channel)) => channel,
        Ok(Err(error)) => {
            let _ = socket.write_all(&socks_reply(0x01)).await;
            return Err(error.into());
        }
        Err(_) => {
            let _ = socket.write_all(&socks_reply(0x01)).await;
            return Err(AppError::new("target connection timed out"));
        }
    };
    socket.write_all(&socks_reply(0x00)).await?;
    bridge(job.clone(), channel, socket, transport).await;
    Ok(())
}

/// The DST.ADDR and DST.PORT of a SOCKS5 request. IPv4 and IPv6 arrive as
/// raw bytes; a domain name arrives length-prefixed. Any other address
/// type is refused with "address type not supported".
async fn read_target<R: AsyncRead + Unpin>(
    reader: &mut R,
    address_type: u8,
) -> Result<(String, u16)> {
    let host = match address_type {
        0x01 => {
            let mut raw = [0u8; 4];
            read_exact(reader, &mut raw).await?;
            std::net::Ipv4Addr::from(raw).to_string()
        }
        0x03 => {
            let mut length = [0u8; 1];
            read_exact(reader, &mut length).await?;
            let mut raw = vec![0u8; length[0] as usize];
            read_exact(reader, &mut raw).await?;
            String::from_utf8(raw)
                .map_err(|_| AppError::new("SOCKS5 domain name is not valid UTF-8"))?
        }
        0x04 => {
            let mut raw = [0u8; 16];
            read_exact(reader, &mut raw).await?;
            std::net::Ipv6Addr::from(raw).to_string()
        }
        _ => return Err(AppError::new("SOCKS5 address type is not supported")),
    };
    let mut raw = [0u8; 2];
    read_exact(reader, &mut raw).await?;
    let port = u16::from_be_bytes(raw);
    if port == 0 {
        return Err(AppError::new("SOCKS5 target port is 0"));
    }
    Ok((host, port))
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPort {
    pub host: String,
    pub port: u16,
    pub process: Option<String>,
}
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "bindings", serde(rename = "PortDiscovery"))]
pub struct Discovery {
    pub status: &'static str,
    pub ports: Vec<ListeningPort>,
    pub truncated: bool,
}
const SCAN:&str="if [ \"$(uname -s 2>/dev/null)\" != Linux ]; then printf '!unsupported\\n'; elif command -v ss >/dev/null 2>&1; then printf '!ss\\n'; LC_ALL=C ss -H -ltnp; elif command -v netstat >/dev/null 2>&1; then printf '!netstat\\n'; LC_ALL=C netstat -ltnp; else printf '!unsupported\\n'; fi";
fn endpoint(value: &str) -> Option<(String, u16)> {
    let (host, port) = value.rsplit_once(':')?;
    let port: u16 = port.parse().ok()?;
    if port == 0 {
        return None;
    }
    Some((host.trim_matches(['[', ']']).into(), port))
}
fn parse_scan(text: &str) -> Discovery {
    if text.starts_with("!unsupported") {
        return Discovery {
            status: "unsupported",
            ports: vec![],
            truncated: false,
        };
    }
    let ss = text.starts_with("!ss");
    let mut ports = Vec::new();
    let mut truncated = false;
    for line in text.lines().skip(1) {
        let fields: Vec<_> = line.split_whitespace().collect();
        let index = if ss { 3 } else { 3 };
        if fields.len() <= index
            || (!ss && fields.first().is_none_or(|value| !value.starts_with("tcp")))
        {
            continue;
        }
        if let Some((host, port)) = endpoint(fields[index]) {
            if ports.len() >= 2048 {
                truncated = true;
                break;
            }
            let process = if ss {
                fields
                    .get(5..)
                    .filter(|v| !v.is_empty())
                    .map(|v| v.join(" "))
            } else {
                fields.get(6).filter(|v| **v != "-").map(|v| v.to_string())
            };
            ports.push(ListeningPort {
                host,
                port,
                process,
            });
        }
    }
    ports.sort_by(|a, b| (a.port, &a.host).cmp(&(b.port, &b.host)));
    ports.dedup_by(|a, b| a.host == b.host && a.port == b.port);
    Discovery {
        status: "ok",
        ports,
        truncated,
    }
}
pub async fn discover(request: ScanRequest, transport: Arc<SharedTransport>) -> Result<Discovery> {
    let text = crate::session::exec::run(
        transport,
        SCAN,
        &request.control,
        256 * 1024,
        Duration::from_secs(6),
    )
    .await?;
    Ok(parse_scan(&text))
}

#[cfg(test)]
mod tests {

    /// A Dynamic forward serves whoever connects. A client that is not speaking
    /// SOCKS5 says nothing about the tunnel, and reporting it would paint an
    /// error over a forward that is still serving everyone else.
    #[test]
    fn a_stop_after_the_connection_was_lost_says_why() {
        assert!(
            stop_result(false).is_ok(),
            "a deliberate stop is the reader's own action, not a failure"
        );
        assert_eq!(
            stop_result(true)
                .expect_err("a lost connection is a failure")
                .to_string(),
            "SSH connection closed"
        );
    }

    #[test]
    fn a_start_keeps_a_finished_row_while_there_is_room() {
        let forwards = Forwards::default();
        let job = Arc::new(job_fixture("finished"));
        job.done.send_replace(true);
        forwards.jobs.lock().insert("finished".into(), job);

        assert!(
            forwards.has_room(),
            "a finished row does not use the running limit"
        );
        assert_eq!(
            forwards.jobs.lock().len(),
            1,
            "the reason must stay readable until the reader removes the row"
        );
    }

    #[test]
    fn a_full_register_still_makes_room() {
        let forwards = Forwards::default();
        for index in 0..256 {
            let job = Arc::new(job_fixture(&format!("finished-{index}")));
            job.done.send_replace(true);
            forwards
                .jobs
                .lock()
                .insert(format!("finished-{index}"), job);
        }

        assert!(
            forwards.has_room(),
            "the cap must not refuse every later tunnel"
        );
        assert!(
            forwards.jobs.lock().is_empty(),
            "a register that is full drops its finished rows"
        );
    }

    #[test]
    fn a_bad_socks_client_does_not_mark_the_tunnel() {
        let job = job_fixture("dynamic-bad-client");
        let error = AppError::new("client is not speaking SOCKS5");

        note_client_failure(&job, false, &error);
        assert!(
            job.snapshot.lock().error.is_none(),
            "one client's mistake is not the tunnel's"
        );

        // A closed transport is the tunnel's own failure and must be reported.
        note_client_failure(&job, true, &error);
        assert_eq!(
            job.snapshot.lock().error.as_deref(),
            Some("client is not speaking SOCKS5")
        );
    }

    fn job_fixture(id: &str) -> Job {
        Job {
            snapshot: Mutex::new(Snapshot {
                id: id.into(),
                owner: "s-1".into(),
                address: "127.0.0.1:8080".into(),
                spec: Spec {
                    name: None,
                    direction: Direction::Local,
                    listen_host: "127.0.0.1".into(),
                    listen_port: 8080,
                    target_host: Some("example.test".into()),
                    target_port: Some(80),
                },
                requested_listen_port: 8080,
                status: "starting".into(),
                error: None,
                local_port_in_use: false,
                target_connection: None,
                connections: 0,
                sent_bytes: 0,
                received_bytes: 0,
            }),
            transport: Weak::new(),
            control: Control::default(),
            done: watch::channel(false).0,
            connections: AtomicUsize::new(0),
            sent: AtomicU64::new(0),
            received: AtomicU64::new(0),
            incoming: mpsc::channel(1).0,
        }
    }

    /// A stop that outlives its cleanup budget has to say what is actually true:
    /// for a local or dynamic forward the port is already closed, while a remote
    /// one waits on the server.
    #[test]
    fn a_slow_stop_reports_the_state_of_that_direction() {
        let local = cleanup_pending_message(&Direction::Local);
        let dynamic = cleanup_pending_message(&Direction::Dynamic);
        let remote = cleanup_pending_message(&Direction::Remote);
        assert!(local.contains("listening port is closed"), "{local}");
        assert_eq!(local, dynamic, "both listen on this machine");
        assert!(!remote.contains("listening port is closed"), "{remote}");
        assert!(remote.contains("server has not acknowledged"), "{remote}");
    }

    /// A tunnel that never opened used to reach the user as one row inside a
    /// popover, and nowhere else. The log is what a report is read against.
    #[test]
    fn a_tunnel_failure_reaches_the_log() {
        let dir =
            std::env::temp_dir().join(format!("edgeterm-tunnel-log-{}", uuid::Uuid::new_v4()));
        let logs = dir.join("logs");
        let (subscriber, guard) = crate::diagnostics::build(&logs).unwrap();
        let job = job_fixture("t-9");
        {
            let _default = tracing::subscriber::set_default(subscriber);
            job.state("starting", None);
            job.state("error", Some("bind 127.0.0.1:8080: access denied".into()));
            job.state("stopping", None);
        }
        drop(guard);
        let content: String = std::fs::read_dir(&logs)
            .unwrap()
            .map(|entry| std::fs::read_to_string(entry.unwrap().path()).unwrap())
            .collect();
        assert!(content.contains("t-9"), "{content}");
        assert!(
            content.contains("s-1"),
            "the owning session should identify it: {content}"
        );
        assert!(content.contains("access denied"), "{content}");
        assert!(
            content.contains("ERROR"),
            "a failure logs at error level: {content}"
        );
        std::fs::remove_dir_all(dir).ok();
    }

    /// Records of finished tunnels are what the user reads; they must not be the
    /// thing that stops the next tunnel. Reconnecting a profile enough times
    /// used to fill the 256-row cap and refuse every later tunnel, including the
    /// ones the login itself was restoring.
    #[test]
    fn finished_tunnels_are_pruned_before_the_limit() {
        let manager = Forwards::default();
        {
            let mut jobs = manager.jobs.lock();
            for index in 0..256 {
                let job = job_fixture(&format!("done-{index}"));
                job.state("stopped", None);
                job.done.send_replace(true);
                jobs.insert(job.snapshot().id.clone(), std::sync::Arc::new(job));
            }
            let live = job_fixture("live-1");
            live.state("listening", None);
            jobs.insert(live.snapshot().id.clone(), std::sync::Arc::new(live));
        }
        assert_eq!(manager.list().len(), 257);

        // The predicate `start` asks before adding a row: with 256 finished
        // records it must still let the next tunnel through, and the prune it
        // performs is what makes that true.
        assert!(
            manager.has_room(),
            "finished records must not block a new tunnel"
        );
        let left = manager.list();
        assert_eq!(left.len(), 1, "only the running tunnel survives");
        assert_eq!(left[0].id, "live-1");
    }

    /// A tunnel that ends while Stop is being pressed must keep its final state:
    /// `stopping` never clears, and the UI treats it as active forever.
    #[test]
    fn a_settled_tunnel_keeps_its_final_state() {
        let settled = job_fixture("t-1");
        settled.state("listening", None);
        settled.state("error", Some("connection reset".into()));
        settled.state("stopping", None);
        let snapshot = settled.snapshot();
        assert_eq!(
            snapshot.status, "error",
            "the final state must survive a late stop"
        );
        assert_eq!(snapshot.error.as_deref(), Some("connection reset"));

        // A stop on a tunnel that has not settled still shows as stopping.
        let live = job_fixture("t-2");
        live.state("listening", None);
        live.state("stopping", None);
        assert_eq!(live.snapshot().status, "stopping");
    }

    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    async fn settled(manager: &Forwards, id: &str) -> Snapshot {
        tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                let row = manager.list().into_iter().find(|row| row.id == id).unwrap();
                if row.status != "starting" && row.status != "stopping" {
                    return row;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("tunnel must settle")
    }
    #[tokio::test]
    #[ignore = "dedicated loopback OpenSSH fixture"]
    async fn real_network_disconnect_closes_listeners_and_drops_remote_allocation() {
        let var = |key: &str| std::env::var(key).unwrap();
        let address = var("EDGETERM_REAL_SSH_ADDR");
        let (host, port) = address.rsplit_once(':').unwrap();
        let port = port.parse().unwrap();
        let root =
            std::env::temp_dir().join(format!("edgeterm-forward-cut-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let proxy_port = listener.local_addr().unwrap().port();
        let cut = Arc::new(Control::default());
        let proxy = tokio::spawn({
            let cut = cut.clone();
            let host = host.to_string();
            async move {
                let (mut client, _) = listener.accept().await.unwrap();
                let mut server = TcpStream::connect((host.as_str(), port)).await.unwrap();
                tokio::select! {_=cut.stopped()=>{},_=tokio::io::copy_bidirectional(&mut client,&mut server)=>{}}
            }
        });
        let transport = crate::session::ssh::test_transport(
            "127.0.0.1",
            proxy_port,
            &var("EDGETERM_REAL_SSH_USER"),
            &var("EDGETERM_REAL_SSH_KEY"),
            &root.join("known_hosts_proxy"),
        )
        .await;
        let manager = Forwards::default();
        let spec = Spec {
            name: None,
            direction: Direction::Remote,
            listen_host: "127.0.0.1".into(),
            listen_port: 0,
            target_host: Some("127.0.0.1".into()),
            target_port: Some(port),
        };
        let remote = manager
            .start(
                "remote-owner",
                address.clone(),
                transport.clone(),
                spec.clone(),
            )
            .unwrap();
        let remote = settled(&manager, &remote.id).await;
        assert_eq!(remote.status, "listening");
        let local = manager
            .start(
                "local-owner",
                address.clone(),
                transport.clone(),
                Spec {
                    direction: Direction::Local,
                    ..spec
                },
            )
            .unwrap();
        let local = settled(&manager, &local.id).await;
        assert_eq!(local.status, "listening");
        let mut socket = TcpStream::connect(("127.0.0.1", local.spec.listen_port))
            .await
            .unwrap();
        let mut banner = [0; 4];
        tokio::time::timeout(Duration::from_secs(3), socket.read_exact(&mut banner))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&banner, b"SSH-");
        cut.set(2);
        proxy.await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if manager.list().iter().all(|row| row.status == "error") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("both tunnel workers must observe the real transport disconnect");
        assert_eq!(settled(&manager, &local.id).await.status, "error");
        assert_eq!(settled(&manager, &remote.id).await.status, "error");
        assert!(TcpStream::connect(("127.0.0.1", local.spec.listen_port))
            .await
            .is_err());
        let probe = crate::session::ssh::test_transport(
            host,
            port,
            &var("EDGETERM_REAL_SSH_USER"),
            &var("EDGETERM_REAL_SSH_KEY"),
            &root.join("known_hosts_probe"),
        )
        .await;
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if probe
                    .direct_tcpip("127.0.0.1", remote.spec.listen_port, "127.0.0.1", 0)
                    .await
                    .is_err()
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("sshd must release the disconnected transport's remote listener");
        assert_eq!(
            crate::session::exec::run(
                probe.clone(),
                "printf alive",
                &Control::default(),
                1024,
                Duration::from_secs(2)
            )
            .await
            .unwrap(),
            "alive"
        );
        drop(probe);
        drop(transport);
        std::fs::remove_dir_all(root).unwrap();
        println!("real SSH network cut: local listener closed, remote allocation released, dedicated sshd still healthy");
    }
    #[tokio::test]
    #[ignore = "dedicated loopback OpenSSH fixture"]
    async fn real_bidirectional_tunnels_discovery_stop_and_sibling_isolation() {
        let var = |key: &str| std::env::var(key).unwrap();
        let address = var("EDGETERM_REAL_SSH_ADDR");
        let (host, port) = address.rsplit_once(':').unwrap();
        let root = std::env::temp_dir().join(format!("edgeterm-forward-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let transport = crate::session::ssh::test_transport(
            host,
            port.parse().unwrap(),
            &var("EDGETERM_REAL_SSH_USER"),
            &var("EDGETERM_REAL_SSH_KEY"),
            &root.join("known_hosts"),
        )
        .await;
        let echo = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let echo_port = echo.local_addr().unwrap().port();
        let echo_task = tokio::spawn(async move {
            let mut children = JoinSet::new();
            loop {
                tokio::select! {accepted=echo.accept()=>{let(mut socket,_)=accepted.unwrap();children.spawn(async move{let mut bytes=[0u8;8192];loop{let n=socket.read(&mut bytes).await.unwrap_or(0);if n==0{break;}if socket.write_all(&bytes[..n]).await.is_err(){break;}}});},Some(_)=children.join_next(),if !children.is_empty()=>{}}
            }
        });
        let manager = Forwards::default();
        let remote = manager
            .start(
                "remote-owner",
                address.clone(),
                transport.clone(),
                Spec {
                    name: None,
                    direction: Direction::Remote,
                    listen_host: "127.0.0.1".into(),
                    listen_port: 0,
                    target_host: Some("127.0.0.1".into()),
                    target_port: Some(echo_port),
                },
            )
            .unwrap();
        let remote = settled(&manager, &remote.id).await;
        assert_eq!(remote.status, "listening", "{:?}", remote.error);
        assert_ne!(remote.spec.listen_port, 0);
        let scan = discover(
            manager.begin_scan("remote-owner", "scan").unwrap(),
            transport.clone(),
        )
        .await
        .unwrap();
        assert_eq!(scan.status, "ok");
        assert!(
            scan.ports.iter().any(|p| p.port == remote.spec.listen_port),
            "real ss must discover the remote tunnel listener"
        );
        let local = manager
            .start(
                "local-owner",
                address.clone(),
                transport.clone(),
                Spec {
                    name: None,
                    direction: Direction::Local,
                    listen_host: "127.0.0.1".into(),
                    listen_port: 0,
                    target_host: Some("127.0.0.1".into()),
                    target_port: Some(remote.spec.listen_port),
                },
            )
            .unwrap();
        let local = settled(&manager, &local.id).await;
        assert_eq!(local.status, "listening", "{:?}", local.error);
        assert!(local.target_connection.is_none());
        let mut socket = TcpStream::connect(("127.0.0.1", local.spec.listen_port))
            .await
            .unwrap();
        let payload: Vec<_> = (0..32768).map(|i| (i % 251) as u8).collect();
        socket.write_all(&payload).await.unwrap();
        let mut returned = vec![0; payload.len()];
        tokio::time::timeout(Duration::from_secs(5), socket.read_exact(&mut returned))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(returned, payload);
        let rows = manager.list();
        assert_eq!(
            rows.iter()
                .find(|row| row.id == local.id)
                .unwrap()
                .target_connection,
            Some(TargetConnection::Connected),
        );
        for id in [&local.id, &remote.id] {
            let row = rows.iter().find(|r| &r.id == id).unwrap();
            assert_eq!(row.sent_bytes, payload.len() as u64);
            assert_eq!(row.received_bytes, payload.len() as u64);
            assert_eq!(row.connections, 1);
        }
        let conflict = manager
            .start(
                "conflict",
                address.clone(),
                transport.clone(),
                Spec {
                    listen_port: local.spec.listen_port,
                    ..local.spec.clone()
                },
            )
            .unwrap();
        let conflict = settled(&manager, &conflict.id).await;
        assert_eq!(conflict.status, "error");
        assert!(conflict.local_port_in_use);
        assert_eq!(conflict.requested_listen_port, local.spec.listen_port);
        assert!(conflict.error.is_some());
        let denied = manager
            .start(
                "denied",
                address.clone(),
                transport.clone(),
                Spec {
                    name: None,
                    direction: Direction::Remote,
                    listen_host: "127.0.0.1".into(),
                    listen_port: port.parse().unwrap(),
                    target_host: Some("127.0.0.1".into()),
                    target_port: Some(echo_port),
                },
            )
            .unwrap();
        let denied = settled(&manager, &denied.id).await;
        assert_eq!(denied.status, "error");
        assert!(denied.error.is_some());
        assert!(manager.remove(&local.id).is_err());
        manager.close_session("local-owner");
        let stopped = settled(&manager, &local.id).await;
        assert_eq!(stopped.status, "stopped");
        assert!(TcpStream::connect(("127.0.0.1", local.spec.listen_port))
            .await
            .is_err());
        let mut byte = [0];
        let ended = tokio::time::timeout(Duration::from_secs(2), socket.read(&mut byte))
            .await
            .unwrap();
        assert!(ended.is_err() || ended.unwrap() == 0);
        assert_eq!(settled(&manager, &remote.id).await.status, "listening");
        let channel = transport
            .direct_tcpip("127.0.0.1", remote.spec.listen_port, "127.0.0.1", 0)
            .await
            .unwrap();
        let mut stream = channel;
        stream.write_all(b"sibling alive").await.unwrap();
        let mut bytes = [0; 13];
        tokio::time::timeout(Duration::from_secs(5), stream.read_exact(&mut bytes))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&bytes, b"sibling alive");
        drop(stream);
        manager.stop(&remote.id).await.unwrap();
        assert_eq!(settled(&manager, &remote.id).await.status, "stopped");
        assert!(transport
            .direct_tcpip("127.0.0.1", remote.spec.listen_port, "127.0.0.1", 0)
            .await
            .is_err());
        let diagnostic = manager
            .start(
                "local-owner",
                address,
                transport.clone(),
                Spec {
                    listen_port: 0,
                    ..local.spec.clone()
                },
            )
            .unwrap();
        assert_eq!(settled(&manager, &diagnostic.id).await.status, "listening");
        assert!(manager.check_target(&diagnostic.id).await.is_err());
        let unavailable = settled(&manager, &diagnostic.id).await;
        assert_eq!(unavailable.status, "listening");
        assert!(unavailable.error.is_none());
        assert!(matches!(
            unavailable.target_connection,
            Some(TargetConnection::Failed { .. })
        ));
        let restarted = manager
            .start(
                "remote-owner",
                remote.address.clone(),
                transport.clone(),
                remote.spec.clone(),
            )
            .unwrap();
        assert_eq!(settled(&manager, &restarted.id).await.status, "listening");
        manager.check_target(&diagnostic.id).await.unwrap();
        assert_eq!(
            settled(&manager, &diagnostic.id).await.target_connection,
            Some(TargetConnection::Connected)
        );
        for id in [&diagnostic.id, &restarted.id] {
            manager.stop(id).await.unwrap();
            manager.remove(id).unwrap();
        }
        let alive = crate::session::exec::run(
            transport.clone(),
            "printf alive",
            &Control::default(),
            1024,
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        assert_eq!(alive, "alive");
        manager.remove(&local.id).unwrap();
        manager.remove(&remote.id).unwrap();
        manager.remove(&conflict.id).unwrap();
        manager.remove(&denied.id).unwrap();
        assert!(manager.list().is_empty());
        println!("real L/R TCP roundtrip: {} bytes each way; discovered remote port {}; owner stop and sibling exec passed",payload.len(),remote.spec.listen_port);
        echo_task.abort();
        let _ = echo_task.await;
        drop(transport);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    #[ignore = "dedicated loopback OpenSSH fixture"]
    async fn real_dynamic_forward_serves_a_socks5_client_and_refuses_udp() {
        let var = |key: &str| std::env::var(key).unwrap();
        let address = var("EDGETERM_REAL_SSH_ADDR");
        let (host, port) = address.rsplit_once(':').unwrap();
        let root =
            std::env::temp_dir().join(format!("edgeterm-forward-dyn-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let transport = crate::session::ssh::test_transport(
            host,
            port.parse().unwrap(),
            &var("EDGETERM_REAL_SSH_USER"),
            &var("EDGETERM_REAL_SSH_KEY"),
            &root.join("known_hosts"),
        )
        .await;
        let echo = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let echo_port = echo.local_addr().unwrap().port();
        let echo_task = tokio::spawn(async move {
            let mut children = JoinSet::new();
            loop {
                tokio::select! {accepted=echo.accept()=>{let(mut socket,_)=accepted.unwrap();children.spawn(async move{let mut bytes=[0u8;8192];loop{let n=socket.read(&mut bytes).await.unwrap_or(0);if n==0{break;}if socket.write_all(&bytes[..n]).await.is_err(){break;}}});},Some(_)=children.join_next(),if !children.is_empty()=>{}}
            }
        });
        let manager = Forwards::default();
        let socks = manager
            .start(
                "dyn-owner",
                address.clone(),
                transport.clone(),
                Spec {
                    name: None,
                    direction: Direction::Dynamic,
                    listen_host: "127.0.0.1".into(),
                    listen_port: 0,
                    target_host: None,
                    target_port: None,
                },
            )
            .unwrap();
        let socks = settled(&manager, &socks.id).await;
        assert_eq!(socks.status, "listening", "{:?}", socks.error);
        let mut client = TcpStream::connect(("127.0.0.1", socks.spec.listen_port))
            .await
            .unwrap();
        // Greeting: one method, no authentication.
        client.write_all(&[5, 1, 0]).await.unwrap();
        let mut method = [0u8; 2];
        tokio::time::timeout(Duration::from_secs(3), client.read_exact(&mut method))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(method, [5, 0]);
        // CONNECT to the loopback echo server through the tunnel.
        let mut request = vec![5, 1, 0, 1, 127, 0, 0, 1];
        request.extend_from_slice(&echo_port.to_be_bytes());
        client.write_all(&request).await.unwrap();
        let mut reply = [0u8; 10];
        tokio::time::timeout(Duration::from_secs(3), client.read_exact(&mut reply))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply[1], 0, "SOCKS5 CONNECT must succeed: {reply:?}");
        let payload: Vec<_> = (0..16384).map(|i| (i % 251) as u8).collect();
        client.write_all(&payload).await.unwrap();
        let mut returned = vec![0; payload.len()];
        tokio::time::timeout(Duration::from_secs(5), client.read_exact(&mut returned))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(returned, payload);
        drop(client);
        // UDP ASSOCIATE is refused with "command not supported", as ssh -D does.
        // It has to be asked on its own connection: once CONNECT succeeds this
        // socket is a byte pipe, so anything written here reaches the target and
        // comes back as data rather than as a SOCKS reply.
        {
            let mut udp = TcpStream::connect(("127.0.0.1", socks.spec.listen_port))
                .await
                .unwrap();
            udp.write_all(&[5, 1, 0]).await.unwrap();
            let mut method = [0u8; 2];
            tokio::time::timeout(Duration::from_secs(3), udp.read_exact(&mut method))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(method, [5, 0]);
            udp.write_all(&[5, 3, 0, 1, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
            let mut refused = [0u8; 10];
            tokio::time::timeout(Duration::from_secs(3), udp.read_exact(&mut refused))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                refused[1], 0x07,
                "UDP ASSOCIATE must be refused: {refused:?}"
            );
        }
        let row = settled(&manager, &socks.id).await;
        assert_eq!(row.sent_bytes, payload.len() as u64);
        assert_eq!(row.received_bytes, payload.len() as u64);
        manager.stop(&socks.id).await.unwrap();
        assert_eq!(settled(&manager, &socks.id).await.status, "stopped");
        assert!(TcpStream::connect(("127.0.0.1", socks.spec.listen_port))
            .await
            .is_err());
        manager.remove(&socks.id).unwrap();
        echo_task.abort();
        let _ = echo_task.await;
        drop(transport);
        std::fs::remove_dir_all(root).unwrap();
        println!("real SOCKS5 dynamic forward: {} bytes each way through a CONNECT; UDP ASSOCIATE refused", payload.len());
    }
    #[test]
    fn listener_parser_handles_ipv4_ipv6_missing_process_and_headers() {
        let result=parse_scan("!ss\nLISTEN 0 128 127.0.0.1:8080 0.0.0.0:* users:((\"test\",pid=3,fd=4))\nLISTEN 0 128 [::]:22 [::]:*\nLISTEN 0 128 :::80 :::*\nbad\n");
        assert_eq!(result.ports.len(), 3);
        assert_eq!(result.ports[0].host, "::");
        assert_eq!(result.ports[0].port, 22);
        assert!(result.ports[0].process.is_none());
        assert_eq!(result.ports[2].port, 8080);
        assert!(result.ports[2].process.as_ref().unwrap().contains("pid=3"));
        let old=parse_scan("!netstat\nActive Internet connections\nProto Recv-Q Send-Q Local Address Foreign Address State PID/Program name\ntcp 0 0 0.0.0.0:3000 0.0.0.0:* LISTEN -\n");
        assert_eq!(old.ports.len(), 1);
        assert_eq!(old.ports[0].port, 3000);
        assert_eq!(parse_scan("!unsupported\n").status, "unsupported");
    }
    #[test]
    fn hosts_and_zero_target_are_validated() {
        let mut spec = Spec {
            name: None,
            direction: Direction::Local,
            listen_host: "127.0.0.1".into(),
            listen_port: 0,
            target_host: Some("::1".into()),
            target_port: Some(80),
        };
        assert!(validate(&spec).is_ok());
        spec.target_host = Some("a;id".into());
        assert!(validate(&spec).is_err());
        spec.target_host = Some("localhost".into());
        spec.target_port = Some(0);
        assert!(validate(&spec).is_err());
        // A Dynamic forward names no target at all.
        let mut dynamic = Spec {
            name: None,
            direction: Direction::Dynamic,
            listen_host: "127.0.0.1".into(),
            listen_port: 1080,
            target_host: None,
            target_port: None,
        };
        assert!(validate(&dynamic).is_ok());
        dynamic.listen_host = "a;id".into();
        assert!(validate(&dynamic).is_err());
    }
    #[tokio::test]
    async fn socks5_negotiates_only_offered_methods_and_refuses_non_connect_commands() {
        for method in 1..=u8::MAX {
            let (mut client, mut server) = tokio::io::duplex(32);
            client.write_all(&[5, 1, method]).await.unwrap();
            client.shutdown().await.unwrap();
            assert!(socks_handshake(&mut server).await.is_err());
            let mut reply = [0; 2];
            client.read_exact(&mut reply).await.unwrap();
            assert_eq!(reply, [5, 0xff]);
        }
        for command in 0..=u8::MAX {
            let (mut client, mut server) = tokio::io::duplex(32);
            client
                .write_all(&[5, 2, 2, 0, 5, command, 0, 1, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
            client.shutdown().await.unwrap();
            assert!(socks_handshake(&mut server).await.is_err());
            let mut reply = [0; 12];
            client.read_exact(&mut reply).await.unwrap();
            assert_eq!(reply[..2], [5, 0]);
            let code = if command == SOCKS_CONNECT { 8 } else { 7 };
            assert_eq!(reply[2..], socks_reply(code), "command {command}");
        }
    }

    #[tokio::test]
    async fn socks5_reads_ipv4_ipv6_and_domain_targets() {
        // The address type is read by the caller and passed in, so these
        // streams hold only DST.ADDR and DST.PORT.
        let mut ipv4: &[u8] = &[10, 0, 0, 7, 0x00, 0x50];
        assert_eq!(
            read_target(&mut ipv4, 0x01).await.unwrap(),
            ("10.0.0.7".to_string(), 80)
        );
        let mut domain: &[u8] = &[
            10, b'e', b'x', b'a', b'm', b'p', b'l', b'e', b'.', b'd', b'e', 0x01, 0xbb,
        ];
        assert_eq!(
            read_target(&mut domain, 0x03).await.unwrap(),
            ("example.de".to_string(), 443)
        );
        let mut ipv6: &[u8] = &[
            0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x1f, 0x90,
        ];
        assert_eq!(
            read_target(&mut ipv6, 0x04).await.unwrap(),
            ("2001:db8::1".to_string(), 8080)
        );
        let mut unsupported: &[u8] = &[1, 2, 3, 4, 0, 80];
        assert!(read_target(&mut unsupported, 0x02).await.is_err());
        let mut zero: &[u8] = &[1, 2, 3, 4, 0, 0];
        assert!(read_target(&mut zero, 0x01).await.is_err());
    }
    #[test]
    fn socks5_reply_carries_the_code_and_a_zero_bound_address() {
        assert_eq!(socks_reply(0x00), [5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
        assert_eq!(socks_reply(0x05), [5, 5, 0, 1, 0, 0, 0, 0, 0, 0]);
    }
    // The route key is the exact requested listen host, so a server that
    // reports the listener under any other string would silently drop every
    // forwarded connection. OpenSSH echoes the requested address back in the
    // forwarded-tcpip open even when GatewayPorts rewrites the bind, which
    // this locks in for the address families the UI permits beyond the plain
    // 127.0.0.1 covered above.
    #[tokio::test]
    #[ignore = "dedicated loopback OpenSSH fixture"]
    async fn real_remote_forward_routes_wildcard_and_ipv6_loopback_listeners() {
        let var = |key: &str| std::env::var(key).unwrap();
        let address = var("EDGETERM_REAL_SSH_ADDR");
        let (host, port) = address.rsplit_once(':').unwrap();
        let root =
            std::env::temp_dir().join(format!("edgeterm-forward-af-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let transport = crate::session::ssh::test_transport(
            host,
            port.parse().unwrap(),
            &var("EDGETERM_REAL_SSH_USER"),
            &var("EDGETERM_REAL_SSH_KEY"),
            &root.join("known_hosts"),
        )
        .await;
        let echo = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let echo_port = echo.local_addr().unwrap().port();
        let echo_task = tokio::spawn(async move {
            let mut children = JoinSet::new();
            loop {
                tokio::select! {accepted=echo.accept()=>{let(mut socket,_)=accepted.unwrap();children.spawn(async move{let mut bytes=[0u8;8192];loop{let n=socket.read(&mut bytes).await.unwrap_or(0);if n==0{break;}if socket.write_all(&bytes[..n]).await.is_err(){break;}}});},Some(_)=children.join_next(),if !children.is_empty()=>{}}
            }
        });
        let manager = Forwards::default();
        for requested in ["0.0.0.0", "::1"] {
            let row = manager
                .start(
                    "af-owner",
                    address.clone(),
                    transport.clone(),
                    Spec {
                        name: None,
                        direction: Direction::Remote,
                        listen_host: requested.into(),
                        listen_port: 0,
                        target_host: Some("127.0.0.1".into()),
                        target_port: Some(echo_port),
                    },
                )
                .unwrap();
            let row = settled(&manager, &row.id).await;
            assert_eq!(row.status, "listening", "{requested}: {:?}", row.error);
            // GatewayPorts=no rewrites the wildcard to a loopback bind, so the
            // server-side probe connects over IPv4 loopback for 0.0.0.0 and
            // IPv6 loopback for ::1.
            let connect_host = if requested == "::1" {
                "::1"
            } else {
                "127.0.0.1"
            };
            let mut direct = transport
                .direct_tcpip(connect_host, row.spec.listen_port, "127.0.0.1", 0)
                .await
                .unwrap_or_else(|error| panic!("{requested}: direct connect failed: {error}"));
            let payload: Vec<u8> = (0..256u32).map(|i| (i % 251) as u8).collect();
            direct.write_all(&payload).await.unwrap();
            let mut returned = vec![0; payload.len()];
            tokio::time::timeout(Duration::from_secs(5), direct.read_exact(&mut returned))
                .await
                .unwrap_or_else(|_| panic!("{requested}: echo never returned"))
                .unwrap();
            assert_eq!(returned, payload, "{requested}: relayed bytes must match");
            manager.stop(&row.id).await.unwrap();
            assert_eq!(settled(&manager, &row.id).await.status, "stopped");
            manager.remove(&row.id).unwrap();
        }
        echo_task.abort();
        let _ = echo_task.await;
        drop(transport);
        std::fs::remove_dir_all(root).unwrap();
        println!("real R forwards on 0.0.0.0 and ::1 relayed 256/256 bytes through the reported listener address");
    }
}
