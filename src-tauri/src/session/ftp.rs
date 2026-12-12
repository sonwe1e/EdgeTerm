use std::collections::HashSet;
use std::convert::TryFrom;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, SystemTime};

use parking_lot::Mutex;
use suppaftp::list::File as FtpFile;
use suppaftp::types::FileType;
use suppaftp::{FtpError, FtpStream, Mode, Status};
use tauri::AppHandle;
use tokio::sync::mpsc::UnboundedReceiver;

use super::{emit_state, join_remote, sort_entries, SessionCommand, SftpRequest, SftpResponse};
use crate::error::{err, AppError, Result};
use crate::model::{DirListing, FileEntry, SessionProfile};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const IO_TIMEOUT: Duration = Duration::from_secs(60);
const ENCODING_UNKNOWN: u8 = 0;
const ENCODING_UTF8: u8 = 1;
const ENCODING_GBK: u8 = 2;

pub struct FtpConnection {
    pub(crate) stream: FtpStream,
    home: String,
    listing: Arc<Mutex<Option<ListingRead>>>,
    /// Cleared once the server refuses MLSD as unknown or unimplemented, so
    /// later listings go straight to LIST instead of paying a passive data
    /// connection and a command round trip for a guaranteed failure.
    mlsd_supported: bool,
}

#[derive(Clone, Copy)]
enum ListingFormat {
    Mlsd,
    List,
    Names,
}

struct ListingRead {
    format: ListingFormat,
    base: String,
    limit: usize,
    result: mpsc::Sender<io::Result<Option<DirListing>>>,
}

impl FtpConnection {
    fn read_listing(
        &mut self,
        format: ListingFormat,
        base: &str,
        limit: usize,
    ) -> std::result::Result<DirListing, FtpError> {
        let (result, receiver) = mpsc::channel();
        *self.listing.lock() = Some(ListingRead {
            format,
            base: base.to_owned(),
            limit,
            result,
        });
        let command = match format {
            ListingFormat::Mlsd => self.stream.mlsd(None),
            ListingFormat::List => self.stream.list(None),
            ListingFormat::Names => self.stream.nlst(None),
        };
        self.listing.lock().take();
        command?;
        receiver
            .recv()
            .map_err(|_| FtpError::BadResponse)?
            .map_err(FtpError::ConnectionError)?
            .ok_or(FtpError::BadResponse)
    }
}

/// Establishes a standard, passive-mode FTP connection. It runs on a blocking
/// worker before the session owner thread is started so DNS, the welcome
/// response, and authentication never block Tauri's async runtime.
pub fn connect(profile: &SessionProfile) -> Result<FtpConnection> {
    connect_controlled(profile, None)
}

pub(crate) fn connect_controlled(
    profile: &SessionProfile,
    cancel: Option<&crate::file_transfer::Control>,
) -> Result<FtpConnection> {
    if let Some(cancel) = cancel {
        cancel.check().map_err(AppError::from)?;
    }
    let host = profile
        .host
        .as_deref()
        .map(str::trim)
        .filter(|host| !host.is_empty())
        .ok_or_else(|| AppError::new("ftp session is missing a host"))?
        .to_string();
    let port = profile.port.unwrap_or(21);
    let username = profile
        .username
        .as_deref()
        .map(str::trim)
        .filter(|username| !username.is_empty())
        .unwrap_or("anonymous")
        .to_string();
    let password = profile
        .password
        .clone()
        .filter(|password| !password.is_empty())
        .unwrap_or_else(|| {
            if username.eq_ignore_ascii_case("anonymous") {
                "anonymous@".to_string()
            } else {
                String::new()
            }
        });

    let proxy = profile.proxy.clone();
    let remote_control = match proxy.as_deref() {
        Some(proxy) => proxy_stream(proxy, &host, port)?,
        None => connect_control(&host, port)?,
    };
    // Register before waiting for a greeting or password reply: cancelling a
    // connecting job must wake those reads too, not only file data reads.
    let _network_guard = cancel
        .map(|control| control.socket(&remote_control))
        .transpose()
        .map_err(AppError::from)?;
    let remote_control_peer = remote_control.peer_addr()?;
    let use_extended_passive = if proxy.is_some() {
        host.contains(':')
    } else {
        remote_control_peer.is_ipv6()
    };
    let server_encoding = Arc::new(AtomicU8::new(ENCODING_UNKNOWN));
    let control = control_encoding_proxy(remote_control, server_encoding.clone())?;
    let _proxy_guard = cancel
        .map(|cancel| cancel.socket(&control))
        .transpose()
        .map_err(AppError::from)?;
    let listing = Arc::new(Mutex::new(None));
    let data_listing = listing.clone();
    let data_server_encoding = server_encoding.clone();
    let mut stream = FtpStream::connect_with_stream(control)
        .map_err(|error| {
            AppError::new(format!(
                "ftp server did not send a welcome response: {error}"
            ))
        })?
        .passive_stream_builder(move |advertised_address| {
            connect_data(
                proxy.as_deref().map(|gateway| (gateway, host.as_str())),
                passive_data_address(remote_control_peer, advertised_address),
                data_listing.lock().take(),
                data_server_encoding.clone(),
            )
        });
    if use_extended_passive {
        stream.set_mode(Mode::ExtendedPassive);
    }
    // Many servers behind NAT advertise an unroutable private address in PASV.
    // SuppaFTP's workaround normally replaces it with the control peer, but
    // the encoding proxy makes that peer 127.0.0.1. The passive stream builder
    // above therefore restores the original FTP server IP while retaining the
    // data port selected by PASV/EPSV.
    stream.set_passive_nat_workaround(true);
    stream.login(&username, &password).map_err(|error| {
        AppError::authentication_denied(format!(
            "ftp authentication failed for {username}: {error}"
        ))
    })?;
    stream.transfer_type(FileType::Binary).map_err(|error| {
        AppError::new(format!("ftp server refused binary transfer mode: {error}"))
    })?;
    let home = stream.pwd().map_err(|error| {
        AppError::new(format!(
            "ftp server did not report a working directory: {error}"
        ))
    })?;

    Ok(FtpConnection {
        stream,
        home,
        listing,
        mlsd_supported: true,
    })
}

// SuppaFTP runs on blocking workers. Both sockets must use the proxy, and
// PASV only supplies the port. The control peer here is the gateway itself.
fn proxy_stream(proxy: &str, host: &str, port: u16) -> io::Result<TcpStream> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .enable_time()
        .build()?;
    let socket = runtime
        .block_on(async {
            tokio::time::timeout(
                CONNECT_TIMEOUT,
                super::proxy::connect(Some(proxy), host, port),
            )
            .await
            .map_err(|_| {
                io::Error::new(io::ErrorKind::TimedOut, "FTP proxy connection timed out")
            })?
        })?
        .into_std()?;
    socket.set_nonblocking(false)?;
    configure_socket(&socket)?;
    Ok(socket)
}

fn connect_control(host: &str, port: u16) -> Result<TcpStream> {
    let addresses: Vec<SocketAddr> = (host, port).to_socket_addrs()?.collect();
    if addresses.is_empty() {
        return Err(AppError::new(format!(
            "ftp host {host} did not resolve to an address"
        )));
    }

    let mut last_error = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) {
            Ok(stream) => {
                configure_socket(&stream)?;
                return Ok(stream);
            }
            Err(error) => last_error = Some(error),
        }
    }

    Err(AppError::new(format!(
        "cannot connect to ftp server {host}:{port}: {}",
        last_error
            .map(|error| error.to_string())
            .unwrap_or_else(|| "unknown connection error".to_string())
    )))
}

fn connect_data(
    proxy: Option<(&str, &str)>,
    address: SocketAddr,
    listing: Option<ListingRead>,
    server_encoding: Arc<AtomicU8>,
) -> std::result::Result<TcpStream, FtpError> {
    let stream = match proxy {
        Some((gateway, host)) => proxy_stream(gateway, host, address.port()),
        None => TcpStream::connect_timeout(&address, CONNECT_TIMEOUT).and_then(|stream| {
            configure_socket(&stream)?;
            Ok(stream)
        }),
    };
    match listing {
        Some(listing) => listing_decode_proxy(stream, server_encoding, listing)
            .map_err(FtpError::ConnectionError),
        None => stream.map_err(FtpError::ConnectionError),
    }
}

fn passive_data_address(control_peer: SocketAddr, advertised_address: SocketAddr) -> SocketAddr {
    SocketAddr::new(control_peer.ip(), advertised_address.port())
}

/// Translates control replies and path-bearing commands without changing the
/// public SuppaFTP API. The encoding remains unknown while traffic is ASCII.
/// Seeing valid non-ASCII UTF-8 selects UTF-8; invalid UTF-8 selects GBK.
fn control_encoding_proxy(
    remote: TcpStream,
    server_encoding: Arc<AtomicU8>,
) -> std::io::Result<TcpStream> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let client = TcpStream::connect(listener.local_addr()?)?;
    let (proxy, _) = listener.accept()?;
    configure_socket(&client)?;

    // The application-side client retains its command timeout. Proxy workers
    // may stay idle for the whole session and therefore must not inherit it.
    remote.set_read_timeout(None)?;
    proxy.set_read_timeout(None)?;

    let proxy_reader = proxy.try_clone()?;
    let mut proxy_writer = proxy;
    let mut remote_writer = remote.try_clone()?;
    let remote_encoding = server_encoding.clone();

    std::thread::Builder::new()
        .name("edgeterm-ftp-control-out".to_string())
        .spawn(move || {
            let mut reader = BufReader::new(proxy_reader);
            loop {
                let mut line = Vec::new();
                match reader.read_until(b'\n', &mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let encoded = encode_control_bytes(&line, &server_encoding);
                        if remote_writer.write_all(&encoded).is_err()
                            || remote_writer.flush().is_err()
                        {
                            break;
                        }
                    }
                }
            }
            let _ = remote_writer.shutdown(Shutdown::Write);
        })?;

    std::thread::Builder::new()
        .name("edgeterm-ftp-control-in".to_string())
        .spawn(move || {
            let mut reader = BufReader::new(remote);
            loop {
                let mut line = Vec::new();
                match reader.read_until(b'\n', &mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let decoded = decode_protocol_bytes(&line, &remote_encoding);
                        if proxy_writer.write_all(&decoded).is_err()
                            || proxy_writer.flush().is_err()
                        {
                            break;
                        }
                    }
                }
            }
            let _ = proxy_writer.shutdown(Shutdown::Write);
        })?;

    Ok(client)
}

/// SuppaFTP 6.2.1 tolerates invalid UTF-8, but its lossy conversion has already
/// discarded the original filename bytes before the application sees them.
/// Read the original listing on the data socket, one line at a time. SuppaFTP
/// receives EOF on its loopback socket and consumes the final control reply.
/// File transfers continue to use the data socket directly.
fn listing_decode_proxy(
    remote: io::Result<TcpStream>,
    server_encoding: Arc<AtomicU8>,
    listing: ListingRead,
) -> std::io::Result<TcpStream> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let client = TcpStream::connect(listener.local_addr()?)?;
    let (proxy, _) = listener.accept()?;
    let remote = match remote {
        Ok(stream) => stream,
        Err(error) => {
            // SuppaFTP sends the listing command before connecting the data
            // socket. A server returning 502 may already have closed its PASV
            // port. Returning EOF here lets the library consume that control
            // reply before attempting LIST or NLST on the same connection.
            let _ = listing.result.send(Err(error));
            return Ok(client);
        }
    };
    // The actual data socket has an inactivity timeout. The loopback socket
    // only signals completion, so a healthy long transfer can stay silent.

    std::thread::Builder::new()
        .name("edgeterm-ftp-list-decode".to_string())
        .spawn(move || {
            let mut reader = BufReader::new(remote);
            let parsed = parse_listing(
                &mut reader,
                &listing.base,
                listing.format,
                listing.limit,
                &server_encoding,
            );
            // FTP servers stream one data transfer per listing. Drain after a
            // preview or parse failure so the next command sees its own reply.
            let drained = io::copy(&mut reader, &mut io::sink());
            let _ = listing.result.send(drained.and(parsed));
            let _ = proxy.shutdown(Shutdown::Write);
        })?;

    Ok(client)
}

fn decode_protocol_bytes(raw: &[u8], server_encoding: &AtomicU8) -> Vec<u8> {
    match server_encoding.load(Ordering::Acquire) {
        ENCODING_GBK => return encoding_rs::GBK.decode(raw).0.into_owned().into_bytes(),
        ENCODING_UTF8 => return String::from_utf8_lossy(raw).into_owned().into_bytes(),
        _ => {}
    }

    if std::str::from_utf8(raw).is_ok() {
        if raw.iter().any(|byte| !byte.is_ascii()) {
            let _ = server_encoding.compare_exchange(
                ENCODING_UNKNOWN,
                ENCODING_UTF8,
                Ordering::AcqRel,
                Ordering::Acquire,
            );
        }
        raw.to_vec()
    } else {
        server_encoding.store(ENCODING_GBK, Ordering::Release);
        encoding_rs::GBK.decode(raw).0.into_owned().into_bytes()
    }
}

fn encode_control_bytes(utf8: &[u8], server_encoding: &AtomicU8) -> Vec<u8> {
    if server_encoding.load(Ordering::Acquire) != ENCODING_GBK {
        return utf8.to_vec();
    }
    let text = String::from_utf8_lossy(utf8);
    encoding_rs::GBK.encode(&text).0.into_owned()
}

fn configure_socket(stream: &TcpStream) -> std::io::Result<()> {
    stream.set_read_timeout(Some(IO_TIMEOUT))?;
    stream.set_write_timeout(Some(IO_TIMEOUT))?;
    stream.set_nodelay(true)?;
    Ok(())
}

/// FTP has no interactive terminal. The single owner thread serializes all
/// control-channel and data-channel commands for the dedicated FTP file pane.
pub fn spawn(
    app: AppHandle,
    id: String,
    mut connection: FtpConnection,
    mut rx: UnboundedReceiver<SessionCommand>,
) -> Result<()> {
    std::thread::Builder::new()
        .name(format!("edgeterm-ftp-{id}"))
        .spawn(move || {
            // `open_session` marks the optimistic tab connected only after the
            // manager has inserted its command handle. Emitting that state
            // from this immediately-started thread would let Filer race the
            // insertion and fail its first Home request.
            let mut close_requested = false;
            while let Some(command) = rx.blocking_recv() {
                match command {
                    SessionCommand::Sftp { request, reply } => {
                        let _ = reply.send(run_ftp(&mut connection, request));
                    }
                    SessionCommand::Close => {
                        close_requested = true;
                        break;
                    }
                    // Standard FTP is a file protocol, not an interactive
                    // terminal, so keyboard input and resize events do not map
                    // to protocol commands.
                    SessionCommand::Write(_) | SessionCommand::Resize { .. } => {}
                    other => {
                        super::reject_unsupported(other, crate::model::SessionKind::Ftp);
                    }
                }
            }

            let _ = connection.stream.quit();
            // The frontend already knows about a close it asked for; see
            // `emit_state`. The channel closing without a Close command means
            // the whole manager is gone, and nobody is listening either.
            if !close_requested {
                emit_state(&app, &id, "closed", None);
            }
        })
        .map_err(err)?;
    Ok(())
}

fn run_ftp(connection: &mut FtpConnection, request: SftpRequest) -> Result<SftpResponse> {
    match request {
        SftpRequest::Home => Ok(SftpResponse::Path(connection.home.clone())),
        SftpRequest::List { path } => list_directory(connection, &path).map(SftpResponse::Listing),
        SftpRequest::ListLimited { path, limit } => {
            list_directory_limited(connection, &path, limit).map(SftpResponse::Listing)
        }
        SftpRequest::ReadPreview { .. } => Err(AppError::invalid_input(
            "image preview requires an SSH or SFTP session",
        )),
        SftpRequest::Mkdir { path } => {
            connection.stream.mkdir(path)?;
            Ok(SftpResponse::Done)
        }
        SftpRequest::CreateFile { path } => {
            // FTP has no exclusive create; STOR silently truncates, so probe
            // first. Servers without SIZE answer with an error, which we treat
            // as "not there" — the same trade-off a plain upload makes.
            if connection.stream.size(&path).is_ok() {
                return Err(AppError::new(format!("{path} already exists")));
            }
            connection.stream.put_file(&path, &mut std::io::empty())?;
            Ok(SftpResponse::Done)
        }
        SftpRequest::Remove {
            path,
            is_dir,
            recursive,
        } => {
            if is_dir && recursive {
                remove_tree(connection, &path)?;
            } else if is_dir {
                connection.stream.rmdir(path)?;
            } else {
                connection.stream.rm(path)?;
            }
            Ok(SftpResponse::Done)
        }
        SftpRequest::Chmod { .. } => Err(AppError::invalid_input("permissions require SFTP")),
        SftpRequest::Rename { from, to } => {
            connection.stream.rename(from, to)?;
            Ok(SftpResponse::Done)
        }
    }
}

pub(crate) fn list_directory(connection: &mut FtpConnection, path: &str) -> Result<DirListing> {
    list_directory_limited(connection, path, usize::MAX)
}

pub(crate) fn list_directory_limited(
    connection: &mut FtpConnection,
    path: &str,
    limit: usize,
) -> Result<DirListing> {
    Ok(list_directory_with_types(connection, path, limit)?.0)
}

/// [`list_directory`], plus whether the listing reported each entry's type.
/// MLSD and a parsed LIST do; the NLST fallback knows names alone, which a
/// recursive delete refuses because a folder and a folder link are
/// indistinguishable there.
fn list_directory_with_types(
    connection: &mut FtpConnection,
    path: &str,
    limit: usize,
) -> Result<(DirListing, bool)> {
    connection
        .stream
        .cwd(if path.is_empty() { "." } else { path })?;
    let base = connection.stream.pwd()?;

    let mlsd_listing = if connection.mlsd_supported {
        match connection.read_listing(ListingFormat::Mlsd, &base, limit) {
            Ok(listing) => Some(listing),
            Err(error) => {
                if mlsd_unsupported(&error) {
                    connection.mlsd_supported = false;
                }
                None
            }
        }
    } else {
        None
    };
    let (mut listing, types_known) = match mlsd_listing.or_else(|| {
        connection
            .read_listing(ListingFormat::List, &base, limit)
            .ok()
    }) {
        Some(listing) => (listing, true),
        None => {
            let mut listing = connection.read_listing(ListingFormat::Names, &base, limit)?;
            probe_names(connection, &mut listing)?;
            (listing, false)
        }
    };
    sort_entries(&mut listing.entries);
    Ok((listing, types_known))
}

/// One entry of a folder being deleted: enough to decide between removing the
/// entry itself and descending into it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct TreeEntry {
    path: String,
    is_dir: bool,
    is_symlink: bool,
}

/// The FTP operations one recursive delete needs. It is a boundary so the
/// walk's order and its refusal to follow links can be tested against an
/// in-memory tree, without an FTP server to talk to.
trait DeleteIo {
    /// The entries directly inside `folder`.
    fn list(&mut self, folder: &str) -> Result<Vec<TreeEntry>>;
    /// Removes one file or link.
    fn remove_file(&mut self, path: &str) -> Result<()>;
    /// Removes one folder, which is empty by the time the walk asks.
    fn remove_dir(&mut self, folder: &str) -> Result<()>;
}

impl DeleteIo for FtpConnection {
    fn list(&mut self, folder: &str) -> Result<Vec<TreeEntry>> {
        let (listing, types_known) = list_directory_with_types(self, folder, usize::MAX)?;
        if !types_known {
            // Without entry types a folder link looks exactly like a folder, and
            // the walk would descend through the link. Refuse instead of
            // risking the deletion of whatever it points at.
            return Err(AppError::new(format!(
                "cannot delete {folder} recursively: this FTP server's listing does not say which entries are folders"
            )));
        }
        listing
            .entries
            .into_iter()
            .map(|entry| {
                if !crate::session::is_plain_name(&entry.name) {
                    return Err(AppError::new(format!(
                        "cannot delete {folder} recursively: the server listed an unusable name ({})",
                        entry.name
                    )));
                }
                Ok(TreeEntry {
                    path: entry.path,
                    is_dir: entry.is_dir,
                    is_symlink: entry.is_symlink,
                })
            })
            .collect::<Result<Vec<_>>>()
    }

    fn remove_file(&mut self, path: &str) -> Result<()> {
        self.stream.rm(path)?;
        Ok(())
    }

    fn remove_dir(&mut self, folder: &str) -> Result<()> {
        // Listing a folder leaves the working directory inside it, and a server
        // commonly refuses RMD of its own working directory.
        self.stream.cwd(parent_remote(folder))?;
        self.stream.rmdir(folder)?;
        Ok(())
    }
}

/// Removes `root` and everything below it through the connection's own
/// primitives; see [`remove_bottom_up`] for the order.
fn remove_tree(connection: &mut FtpConnection, root: &str) -> Result<()> {
    if is_remote_root(root) {
        return Err(AppError::new(format!(
            "refusing to delete {root}: it is the server root"
        )));
    }
    remove_bottom_up(connection, root)
}

/// Deletes a whole tree, children before their folder.
///
/// FTP has no recursive delete, and both listing and RMD are relative to the
/// control channel's working directory, which a listing changes — hence the
/// two phases: every folder is listed first (nothing else the walk does touches
/// the server), then files and links are removed, then the folders from the
/// deepest one up. Links are never listed through: they are removed as files.
///
/// The entry and depth bounds (`MAX_RECURSIVE_DELETE_*`) turn a server whose
/// listing repeats a folder into a clear error instead of a walk that never
/// ends. The first failure aborts and names the entry it happened on: a
/// half-deleted tree is reported as a failure, never as a finished delete.
fn remove_bottom_up(io: &mut impl DeleteIo, root: &str) -> Result<()> {
    let max_entries = crate::session::MAX_RECURSIVE_DELETE_ENTRIES;
    let max_depth = crate::session::MAX_RECURSIVE_DELETE_DEPTH;
    let mut folders: Vec<(String, usize)> = vec![(root.to_string(), 0)];
    let mut files: Vec<String> = Vec::new();
    let mut visited = HashSet::new();
    let mut index = 0;
    while index < folders.len() {
        let (folder, depth) = folders[index].clone();
        index += 1;
        if !visited.insert(folder.clone()) {
            return Err(AppError::new(format!(
                "cannot delete {root}: the server listed {folder} twice, which looks like a link cycle"
            )));
        }
        if depth > max_depth {
            return Err(AppError::new(format!(
                "cannot delete {root}: it is nested more than {max_depth} folders deep"
            )));
        }
        for entry in io.list(&folder)? {
            if entry.is_dir && !entry.is_symlink {
                folders.push((entry.path, depth + 1));
            } else {
                files.push(entry.path);
            }
            if files.len() + folders.len() > max_entries {
                return Err(AppError::new(format!(
                    "cannot delete {root}: it holds more than {max_entries} entries"
                )));
            }
        }
    }

    for file in &files {
        io.remove_file(file)
            .map_err(|error| crate::session::delete_failed(error, file))?;
    }
    for (folder, _) in folders.iter().rev() {
        io.remove_dir(folder)
            .map_err(|error| crate::session::delete_failed(error, folder))?;
    }
    Ok(())
}

/// A path naming the server's root, or the current directory itself. The Filer
/// offers none of these for deletion, but a recursive delete refuses them
/// however it is called.
fn is_remote_root(path: &str) -> bool {
    let trimmed = path.trim_end_matches('/');
    trimmed.is_empty() || matches!(trimmed, "." | "..")
}

/// The folder holding `path`, used to move the working directory out of a
/// folder before removing it. `/` is its own parent; a bare name's parent is
/// the working directory.
fn parent_remote(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) => "/",
        Some(index) => &trimmed[..index],
        None if trimmed.is_empty() => "/",
        None => ".",
    }
}

/// A 500 / 502 reply means the server does not implement MLSD at all (vsftpd,
/// for one, answers `500 Unknown command`). Anything else — a dropped data
/// connection, a timeout, a per-directory refusal — may be transient, so the
/// next listing tries MLSD again.
fn mlsd_unsupported(error: &FtpError) -> bool {
    matches!(
        error,
        FtpError::UnexpectedResponse(response)
            if matches!(
                response.status,
                Status::BadCommand | Status::NotImplemented | Status::CommandNotImplemented
            )
    )
}

fn parse_listing(
    mut input: impl BufRead,
    base: &str,
    format: ListingFormat,
    limit: usize,
    encoding: &AtomicU8,
) -> io::Result<Option<DirListing>> {
    const MAX_LINE: usize = 64 * 1024;
    let mut listing = DirListing {
        path: base.to_owned(),
        entries: Vec::new(),
        truncated: false,
    };
    let mut raw = Vec::new();
    loop {
        raw.clear();
        let count = input
            .by_ref()
            .take(MAX_LINE as u64 + 1)
            .read_until(b'\n', &mut raw)?;
        if count == 0 {
            return Ok(Some(listing));
        }
        if count > MAX_LINE {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "FTP directory listing line exceeds 64 KiB",
            ));
        }
        let raw = raw.strip_suffix(b"\n").unwrap_or(&raw);
        let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
        if raw.is_empty() {
            continue;
        }
        let decoded = decode_protocol_bytes(raw, encoding);
        let line = std::str::from_utf8(&decoded).expect("decoded text is UTF-8");
        let file = match format {
            ListingFormat::Mlsd => {
                let facts = line.split_once(' ').map_or(line, |(facts, _)| facts);
                if facts.split(';').any(|fact| {
                    fact.eq_ignore_ascii_case("type=cdir") || fact.eq_ignore_ascii_case("type=pdir")
                }) {
                    continue;
                }
                FtpFile::from_mlsx_line(line).map(|file| entry_from_file(base, &file))
            }
            ListingFormat::List => {
                if line
                    .get(..6)
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case("total "))
                {
                    continue;
                }
                FtpFile::try_from(line).map(|file| entry_from_file(base, &file))
            }
            ListingFormat::Names => Ok(entry_from_name(base, line)),
        };
        let entry = match file {
            Ok(Some(entry)) => entry,
            Ok(None) => continue,
            Err(_) => return Ok(None),
        };
        if listing.entries.len() == limit {
            listing.entries.clear();
            listing.truncated = true;
            return Ok(Some(listing));
        }
        listing.entries.push(entry);
    }
}

fn entry_from_file(base: &str, file: &FtpFile) -> Option<FileEntry> {
    let name = file.name();
    if name.is_empty() || matches!(name, "." | "..") {
        return None;
    }

    Some(FileEntry {
        name: name.to_string(),
        path: join_remote(base, name),
        is_dir: file.is_directory(),
        is_symlink: file.is_symlink(),
        size: file.size() as u64,
        modified: system_time_to_unix(file.modified()),
        // LIST/MLSD permissions are optional and server-specific. SuppaFTP's
        // parser fills defaults when facts are absent, so reporting them here
        // would make guessed permissions look authoritative.
        permissions: None,
        owner: file.uid().map(|uid| uid.to_string()),
        group: file.gid().map(|gid| gid.to_string()),
    })
}

/// Last-resort listing for servers without MLSD and with a nonstandard LIST
/// format. NLST supplies names; CWD probes distinguish directories from files.
fn entry_from_name(base: &str, raw_name: &str) -> Option<FileEntry> {
    let trimmed = raw_name.trim_end_matches('/');
    let name = trimmed.rsplit('/').next().unwrap_or(trimmed);
    if name.is_empty() || matches!(name, "." | "..") {
        return None;
    }
    Some(FileEntry {
        name: name.to_owned(),
        path: if trimmed.starts_with('/') {
            trimmed.to_owned()
        } else {
            join_remote(base, name)
        },
        is_dir: false,
        is_symlink: false,
        size: 0,
        modified: None,
        permissions: None,
        owner: None,
        group: None,
    })
}

fn probe_names(connection: &mut FtpConnection, listing: &mut DirListing) -> Result<()> {
    for entry in &mut listing.entries {
        entry.is_dir = connection.stream.cwd(&entry.path).is_ok();
        if entry.is_dir {
            connection.stream.cwd(&listing.path)?;
        } else {
            entry.size = connection.stream.size(&entry.path).unwrap_or(0) as u64;
        }
        entry.modified = connection
            .stream
            .mdtm(&entry.path)
            .ok()
            .map(|value| value.and_utc().timestamp());
    }
    Ok(())
}

fn system_time_to_unix(time: SystemTime) -> Option<i64> {
    time.duration_since(SystemTime::UNIX_EPOCH)
        .ok()
        .and_then(|duration| i64::try_from(duration.as_secs()).ok())
}

fn is_remote_directory(ftp: &mut FtpStream, path: &str) -> bool {
    let Ok(original) = ftp.pwd() else {
        return false;
    };
    if ftp.cwd(path).is_err() {
        return false;
    }
    let _ = ftp.cwd(&original);
    true
}

/// MKD fails when the folder already exists, which is expected when merging
/// into a remote tree, so an existing directory is accepted after a CWD probe.
pub(crate) fn ensure_remote_directory(ftp: &mut FtpStream, path: &str) -> Result<()> {
    match ftp.mkdir(path) {
        Ok(()) => Ok(()),
        Err(_) if is_remote_directory(ftp, path) => Ok(()),
        Err(error) => Err(AppError::new(format!(
            "cannot create remote folder {path}: {error}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        control_encoding_proxy, decode_protocol_bytes, encode_control_bytes, entry_from_file,
        is_remote_root, mlsd_unsupported, parent_remote, parse_listing, passive_data_address,
        remove_bottom_up, DeleteIo, ListingFormat, TreeEntry, ENCODING_GBK, ENCODING_UNKNOWN,
    };
    use crate::error::{AppError, Result};
    use std::sync::atomic::{AtomicU8, Ordering};
    use std::sync::Arc;
    use std::{io::BufRead, io::BufReader, io::Write, net::TcpListener, net::TcpStream};
    use suppaftp::list::File as FtpFile;
    use suppaftp::types::Response;
    use suppaftp::{FtpError, Status};

    /// An in-memory tree standing in for an FTP server. The walk is tested
    /// through the same `DeleteIo` boundary a live connection implements, so
    /// what is proved here is the order and the link rule, not the wire
    /// protocol.
    #[derive(Default)]
    struct FakeTree {
        entries: Vec<TreeEntry>,
        /// Answer every listing with the folder itself, the way a server that
        /// reports a link as its own target would.
        cycle: bool,
        files_removed: Vec<String>,
        dirs_removed: Vec<String>,
        listings: Vec<String>,
        fail_remove: Option<String>,
    }

    impl FakeTree {
        fn new(entries: Vec<TreeEntry>) -> Self {
            Self {
                entries,
                ..Self::default()
            }
        }

        fn entry(path: &str, is_dir: bool, is_symlink: bool) -> TreeEntry {
            TreeEntry {
                path: path.to_string(),
                is_dir,
                is_symlink,
            }
        }
    }

    impl DeleteIo for FakeTree {
        fn list(&mut self, folder: &str) -> Result<Vec<TreeEntry>> {
            self.listings.push(folder.to_string());
            if self.cycle {
                return Ok(vec![Self::entry(folder, true, false)]);
            }
            let prefix = format!("{}/", folder.trim_end_matches('/'));
            Ok(self
                .entries
                .iter()
                .filter(|entry| entry.path.starts_with(&prefix))
                .filter(|entry| !entry.path[prefix.len()..].contains('/'))
                .cloned()
                .collect())
        }

        fn remove_file(&mut self, path: &str) -> Result<()> {
            if self.fail_remove.as_deref() == Some(path) {
                return Err(AppError::new("permission denied"));
            }
            let entry = self
                .entries
                .iter()
                .find(|entry| entry.path == path)
                .expect("the walk only removes entries a listing reported");
            assert!(
                !entry.is_dir || entry.is_symlink,
                "{path} is a folder and must be removed with RMD, not unlinked"
            );
            self.files_removed.push(path.to_string());
            Ok(())
        }

        fn remove_dir(&mut self, folder: &str) -> Result<()> {
            if self.fail_remove.as_deref() == Some(folder) {
                return Err(AppError::new("permission denied"));
            }
            // A real server refuses a non-empty folder. Checking it here is
            // what makes the children-first rule observable.
            let prefix = format!("{}/", folder.trim_end_matches('/'));
            let remains = self
                .entries
                .iter()
                .filter(|entry| entry.path.starts_with(&prefix))
                .any(|entry| {
                    !self.files_removed.iter().any(|file| file == &entry.path)
                        && !self.dirs_removed.iter().any(|dir| dir == &entry.path)
                });
            assert!(!remains, "{folder} was removed while it still had children");
            self.dirs_removed.push(folder.to_string());
            Ok(())
        }
    }

    #[test]
    fn a_recursive_delete_removes_files_and_links_before_their_folders() {
        let mut tree = FakeTree::new(vec![
            FakeTree::entry("/root/top.txt", false, false),
            FakeTree::entry("/root/folder", true, false),
            FakeTree::entry("/root/folder/leaf.txt", false, false),
            FakeTree::entry("/root/folder/deep", true, false),
            FakeTree::entry("/root/folder/deep/notes.txt", false, false),
            // A link that points at a folder: removed as a file, never listed
            // through.
            FakeTree::entry("/root/link", true, true),
            FakeTree::entry("/outside/precious.txt", false, false),
        ]);

        remove_bottom_up(&mut tree, "/root").expect("recursive delete");

        assert_eq!(
            tree.dirs_removed,
            ["/root/folder/deep", "/root/folder", "/root"],
            "folders go children first"
        );
        tree.files_removed.sort();
        assert_eq!(
            tree.files_removed,
            [
                "/root/folder/deep/notes.txt",
                "/root/folder/leaf.txt",
                "/root/link",
                "/root/top.txt",
            ]
        );
        assert!(
            !tree.listings.iter().any(|folder| folder == "/root/link"),
            "a link is never listed through"
        );
        assert!(
            !tree
                .files_removed
                .iter()
                .any(|path| path.starts_with("/outside")),
            "nothing outside the selected folder is touched"
        );
    }

    #[test]
    fn a_failed_entry_names_its_path_and_stops_the_walk() {
        let mut tree = FakeTree::new(vec![
            FakeTree::entry("/root/a.txt", false, false),
            FakeTree::entry("/root/b.txt", false, false),
        ]);
        tree.fail_remove = Some("/root/b.txt".into());

        let error = remove_bottom_up(&mut tree, "/root").expect_err("the delete must fail");

        assert!(
            error.to_string().contains("cannot delete /root/b.txt"),
            "the failing entry is named: {error}"
        );
        assert!(error.to_string().contains("permission denied"), "{error}");
        assert!(
            tree.dirs_removed.is_empty(),
            "no folder is removed after a file failed"
        );
    }

    #[test]
    fn a_listing_that_repeats_a_folder_is_refused_as_a_cycle() {
        let mut tree = FakeTree {
            cycle: true,
            ..FakeTree::default()
        };

        let error = remove_bottom_up(&mut tree, "/root").expect_err("a cycle is refused");

        assert!(error.to_string().contains("link cycle"), "{error}");
        assert!(tree.files_removed.is_empty());
        assert!(tree.dirs_removed.is_empty());
    }

    #[test]
    fn only_plain_listing_names_can_extend_a_tree_path() {
        for name in ["notes.txt", "资料", "a b"] {
            assert!(crate::session::is_plain_name(name), "{name:?} is a name");
        }
        for name in ["", ".", "..", "../escape", "a/b", "/etc/passwd"] {
            assert!(!crate::session::is_plain_name(name), "{name:?} is not");
        }
    }

    #[test]
    fn the_server_root_is_never_deleted_recursively() {
        for root in ["/", "", ".", "..", "///"] {
            assert!(is_remote_root(root), "{root:?} names a root");
        }
        assert!(!is_remote_root("/home/me"));
    }

    #[test]
    fn a_folder_is_removed_from_its_parent_not_from_inside_itself() {
        assert_eq!(parent_remote("/home/me/folder"), "/home/me");
        assert_eq!(parent_remote("/folder/"), "/");
        assert_eq!(parent_remote("/"), "/");
        assert_eq!(parent_remote("folder"), ".");
    }

    #[test]
    fn parses_mlsd_entries_into_remote_listing() {
        let lines = b"type=cdir;modify=20260812120000; .\r\ntype=dir;modify=20260810112233; projects\r\ntype=file;size=42;modify=20260811123456; notes.txt\r\n";
        let listing = parse_listing(
            &lines[..],
            "/home/test",
            ListingFormat::Mlsd,
            2,
            &AtomicU8::new(ENCODING_UNKNOWN),
        )
        .expect("read MLSD")
        .expect("valid MLSD listing");
        assert!(!listing.truncated, "exactly at the threshold");
        let entries = listing.entries;

        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, "/home/test/projects");
        assert!(entries[0].is_dir);
        assert_eq!(entries[1].path, "/home/test/notes.txt");
        assert_eq!(entries[1].size, 42);
    }

    #[test]
    fn oversized_nlst_stops_before_probing_entries_or_parsing_the_remaining_stream() {
        let mut input = &b".\r\n..\r\none\r\n/two\r\nthree\r\nfour\r\n"[..];
        let listing = parse_listing(
            &mut input,
            "/dir",
            ListingFormat::Names,
            2,
            &AtomicU8::new(ENCODING_UNKNOWN),
        )
        .unwrap()
        .unwrap();
        assert!(listing.truncated);
        assert!(listing.entries.is_empty());
        assert_eq!(input, b"four\r\n");
    }

    #[test]
    fn listing_rejects_overlong_unterminated_lines() {
        let bytes = vec![b'x'; 128 * 1024];
        let mut input = bytes.as_slice();
        let error = parse_listing(
            &mut input,
            "/dir",
            ListingFormat::Names,
            2,
            &AtomicU8::new(ENCODING_UNKNOWN),
        )
        .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        assert!(input.len() > 32 * 1024);
    }

    #[test]
    fn parses_posix_ftp_list_entry() {
        let file = FtpFile::try_from("-rw-r--r-- 1 1000 1000 8192 Nov 5 2018 archive file.txt")
            .expect("POSIX LIST entry");
        let entry = entry_from_file("/pub", &file).expect("visible file");

        assert_eq!(entry.name, "archive file.txt");
        assert_eq!(entry.path, "/pub/archive file.txt");
        assert_eq!(entry.size, 8192);
        assert!(!entry.is_dir);
    }

    #[test]
    fn directory_decoder_preserves_utf8_and_converts_gbk() {
        let utf8_encoding = AtomicU8::new(ENCODING_UNKNOWN);
        let utf8 = "资料/测试.txt".as_bytes();
        assert_eq!(decode_protocol_bytes(utf8, &utf8_encoding), utf8);

        // GBK bytes for “资料/测试.txt”.
        let gbk_encoding = AtomicU8::new(ENCODING_UNKNOWN);
        let gbk = b"\xd7\xca\xc1\xcf/\xb2\xe2\xca\xd4.txt";
        assert_eq!(
            String::from_utf8(decode_protocol_bytes(gbk, &gbk_encoding)).unwrap(),
            "资料/测试.txt"
        );
        assert_eq!(gbk_encoding.load(Ordering::Acquire), ENCODING_GBK);
        assert_eq!(
            encode_control_bytes("CWD 资料\r\n".as_bytes(), &gbk_encoding),
            b"CWD \xd7\xca\xc1\xcf\r\n"
        );
    }

    #[test]
    fn control_proxy_decodes_replies_and_encodes_commands() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket.write_all(b"220 ready\r\n").unwrap();
            socket
                .write_all(b"257 \"/\xd7\xca\xc1\xcf\" is current directory\r\n")
                .unwrap();
            let mut command = Vec::new();
            BufReader::new(socket)
                .read_until(b'\n', &mut command)
                .unwrap();
            command
        });

        let encoding = Arc::new(AtomicU8::new(ENCODING_UNKNOWN));
        let remote = TcpStream::connect(address).unwrap();
        let mut client = control_encoding_proxy(remote, encoding.clone()).unwrap();
        let mut reader = BufReader::new(client.try_clone().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert_eq!(line, "220 ready\r\n");
        line.clear();
        reader.read_line(&mut line).unwrap();
        assert_eq!(line, "257 \"/资料\" is current directory\r\n");
        assert_eq!(encoding.load(Ordering::Acquire), ENCODING_GBK);

        client.write_all("CWD 资料\r\n".as_bytes()).unwrap();
        client.flush().unwrap();
        assert_eq!(server.join().unwrap(), b"CWD \xd7\xca\xc1\xcf\r\n");
    }

    #[test]
    fn passive_data_connection_uses_the_real_control_host() {
        let control_peer = "203.0.113.9:21".parse().unwrap();
        let proxy_peer = "127.0.0.1:49152".parse().unwrap();
        assert_eq!(
            passive_data_address(control_peer, proxy_peer),
            "203.0.113.9:49152".parse().unwrap()
        );
    }

    #[test]
    fn mlsd_refusal_is_remembered_but_transient_failures_are_not() {
        let refused = |status: Status| {
            FtpError::UnexpectedResponse(Response::new(status, b"500 Unknown command.".to_vec()))
        };
        assert!(mlsd_unsupported(&refused(Status::BadCommand)));
        assert!(mlsd_unsupported(&refused(Status::NotImplemented)));
        assert!(mlsd_unsupported(&refused(Status::CommandNotImplemented)));

        // A per-directory refusal or a broken data connection must not
        // disable MLSD for the rest of the session.
        assert!(!mlsd_unsupported(&refused(Status::FileUnavailable)));
        assert!(!mlsd_unsupported(&FtpError::ConnectionError(
            std::io::Error::new(std::io::ErrorKind::TimedOut, "data connection timed out")
        )));
    }
}
