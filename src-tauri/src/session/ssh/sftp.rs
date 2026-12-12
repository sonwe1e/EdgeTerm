use super::*;
use crate::error::ErrorCode;
use russh_sftp::client::{error::Error as SftpError, rawsession::Limits, RawSftpSession};
use russh_sftp::protocol::{FileAttributes, StatusCode};

pub(super) struct BrowseSftp {
    raw: RawSftpSession,
    max_read: u32,
}

/// How often an SFTP-only session, which has no channel to read from, checks
/// that its transport is still alive so a dropped connection is reported.
pub(super) const SFTP_HEALTH_INTERVAL: Duration = Duration::from_secs(5);

/// How long a server gets to accept or refuse the sftp subsystem; see
/// `ensure_sftp`. A refusal arrives at once, but a *yes* can legitimately
/// take seconds: one lost packet on a lossy path costs seconds of TCP
/// retransmit, a high-latency path spends a noticeable slice of its budget
/// on the round trip alone, and a loaded sshd forks the subsystem under
/// pressure. The old 5 s bound cut exactly those servers off on every
/// Filer and transfer connect — while their terminals, which wait without
/// a deadline, merely opened slowly. 15 s still bounds a genuinely stuck
/// server and stays inside the lazy bring-up's overall budget
/// ([`SFTP_INIT_TIMEOUT`]).
pub(super) const SFTP_SUBSYSTEM_TIMEOUT: Duration = Duration::from_secs(15);

/// An SSH transport that carries only the SFTP subsystem: a file-transfer
/// session with no shell channel or PTY. See `spawn_sftp`.
pub struct SftpConnection {
    pub(super) transport: Arc<SharedTransport>,
}

impl SftpConnection {
    /// The transports that could only connect on legacy algorithms.
    pub fn legacy_algorithms(&self) -> &[LegacyAlgorithms] {
        self.transport.legacy_algorithms()
    }

    /// The transport this session runs on; see [`SshConnection::transport`].
    pub fn transport(&self) -> Arc<SharedTransport> {
        self.transport.clone()
    }
}

pub enum SftpConnectOutcome {
    Ready(SftpConnection),
    HostKeyChanged(HostKeyChange),
}

/// Opens an SFTP-only session: the same SSH handshake and authentication as a
/// shell session, but no channel is requested up front. The SFTP subsystem is
/// opened lazily on the first file request, exactly as it is for a shell
/// session's Filer.
pub async fn connect_sftp(
    profile: &SessionProfile,
    jumps: &[SessionProfile],
    prompter: &AuthPrompter<'_>,
    request: &Request,
) -> Result<SftpConnectOutcome> {
    match connect_handle(
        profile,
        jumps,
        prompter,
        Dial::session(),
        request,
        super::transport::HANDSHAKE_TIMEOUT,
    )
    .await?
    {
        HandleOutcome::Ready(Transport {
            forwards,
            handle,
            hops,
            legacy,
        }) => Ok(SftpConnectOutcome::Ready(SftpConnection {
            transport: Arc::new(SharedTransport {
                forwards,
                handle: Arc::new(handle),
                hops: Some(hops),
                legacy,
                endpoint: Endpoint::of(profile),
            }),
        })),
        HandleOutcome::HostKeyChanged(change) => Ok(SftpConnectOutcome::HostKeyChanged(change)),
    }
}

/// A file session on a transport that is already authenticated; the SFTP
/// counterpart of [`connect_on`]. The UI offers Duplicate SSH Channel on
/// shell tabs only, so nothing asks for this yet.
pub fn connect_sftp_on(
    transport: Arc<SharedTransport>,
    profile: &SessionProfile,
) -> Result<SftpConnection> {
    transport.carries(profile)?;
    Ok(SftpConnection { transport })
}

/// Drives an SFTP-only session. There is no shell channel to pump, so the loop
/// serves file requests off the SFTP subsystem and periodically checks that the
/// transport is still up. Like the other file backends it does not announce
/// "connected" itself — the frontend records that when `open_session` returns,
/// after the manager has the command handle, so the file pane's first request
/// cannot race the insertion (see `emit_state`).
pub fn spawn_sftp(
    app: AppHandle,
    id: String,
    conn: SftpConnection,
    mut rx: UnboundedReceiver<SessionCommand>,
) {
    tauri::async_runtime::spawn(async move {
        let SftpConnection { transport } = conn;
        let handle = transport.handle.clone();
        let sftp = Arc::new(tokio::sync::Mutex::new(None));
        // Set when the frontend asked for the close; see `emit_state`.
        let mut close_requested = false;

        loop {
            tokio::select! {
                cmd = rx.recv() => {
                    match cmd {
                        Some(SessionCommand::Sftp { request, reply }) => {
                            let transport = transport.clone();
                            let slot = sftp.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = reply.send(browse_sftp(transport, slot, request).await);
                            });
                        }
                        Some(SessionCommand::Close) | None => {
                            close_requested = true;
                            break;
                        }
                        // A file-only session has no terminal, so keyboard
                        // input and resize map to nothing and binary terminal
                        // data is rejected, matching the other file backends.
                        Some(other) => crate::session::reject_unsupported(other, crate::model::SessionKind::Sftp),
                    }
                }
                _ = tokio::time::sleep(SFTP_HEALTH_INTERVAL) => {
                    if handle.is_closed() {
                        break;
                    }
                }
            }
        }

        if !close_requested {
            emit_state(&app, &id, "closed", None);
        }
        // See the shell session's end: the transport may still carry other
        // tabs, and closes itself once none are left.
        drop(handle);
        drop(transport);
    });
}

/// How long the server gets to answer a working-directory query; `grep`
/// over `/proc/*/environ` takes milliseconds, so this only bounds a stuck
/// login shell.
pub(super) const REMOTE_CWD_TIMEOUT: Duration = Duration::from_secs(5);

/// Asks the server for the working directory of the shell's foreground job
/// (see `session::cwd`) over a fresh exec channel of the same connection.
pub(super) async fn remote_cwd(handle: Arc<Handle<Client>>, token: &str) -> Result<String> {
    let query = async {
        let mut channel = handle.channel_open_session().await?;
        // `sh` takes the script on stdin, so the user's login shell — which
        // sshd runs the command line through, and which may be csh or fish
        // — never has to parse POSIX syntax.
        channel.exec(true, "sh").await?;
        // The token is minted locally, never supplied by terminal output.
        let script = format!(
            "edgeterm_token='{}'\n{}",
            token,
            crate::session::cwd::REMOTE_CWD_SCRIPT
        );
        channel.data_bytes(script.into_bytes()).await?;
        channel.eof().await?;
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut status = None;
        // OpenSSH sends exit-status before eof and close, but not every
        // server keeps that order; close (or a dropped channel) is the end.
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
                ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        Ok::<_, AppError>((stdout, stderr, status))
    };
    let (stdout, stderr, status) = tokio::time::timeout(REMOTE_CWD_TIMEOUT, query)
        .await
        .map_err(|_| {
            AppError::new(format!(
                "the server did not answer the working-directory query within {}s",
                REMOTE_CWD_TIMEOUT.as_secs()
            ))
        })??;
    crate::session::cwd::parse_remote_cwd(
        &String::from_utf8_lossy(&stdout),
        &String::from_utf8_lossy(&stderr),
        status,
    )
}

/// How long one SFTP request may take. Browsing and single-entry operations
/// answer in milliseconds; the deadline only bounds a stuck server.
pub(super) const SFTP_OPERATION_TIMEOUT: Duration = Duration::from_secs(30);

/// Image previews may copy up to 16 MiB. Keep the previous dedicated image
/// read's deadline without applying it to normal directory operations.
const SFTP_PREVIEW_TIMEOUT: Duration = Duration::from_secs(45);

/// A recursive delete is one request that legitimately walks a whole tree, one
/// round trip per entry, so it gets its own, longer deadline. Aborting it at
/// the browsing deadline would leave the tree half deleted.
pub(super) const SFTP_DELETE_TIMEOUT: Duration = Duration::from_secs(300);

/// Per-request ceiling the Filer's SFTP session passes to the protocol
/// library at construction (russh-sftp defaults to 10 s). The version
/// exchange runs under it too: a server whose external sftp-server is
/// exec'd through a login shell that starts slowly (NFS home, rc files, a
/// loaded machine) never got its first word in under the default, so every
/// Filer connect failed however generous EdgeTerm's own budgets were —
/// the transfers, which build their raw session with a 600 s ceiling,
/// never had this failure. 25 s sits just under the lazy bring-up's
/// overall budget below, and also covers whole-directory listings on the
/// same slow links inside the browsing deadline.
const SFTP_REQUEST_TIMEOUT_SECS: u64 = 25;

/// How long the whole lazy bring-up may take: the channel open, the
/// subsystem answer, and the version exchange. It has to sit above the
/// layers it wraps — a server without the subsystem is refused within
/// [`SFTP_SUBSYSTEM_TIMEOUT`], and one that accepts but speaks its version
/// slowly is waited out to [`SFTP_REQUEST_TIMEOUT_SECS`] — which the old
/// 10 s cap did not: a server that simply starts its sftp-server slowly
/// had its about-to-arrive version reply cut off, so every Filer request
/// failed as "SFTP initialization timed out". The wait runs off the
/// session's own loop, so a slow start never freezes the terminal.
const SFTP_INIT_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) async fn browse_sftp(
    transport: Arc<SharedTransport>,
    slot: Arc<tokio::sync::Mutex<Option<Arc<BrowseSftp>>>>,
    request: SftpRequest,
) -> Result<SftpResponse> {
    let is_preview = matches!(&request, SftpRequest::ReadPreview { .. });
    let session = {
        let mut cached = slot.lock().await;
        tokio::time::timeout(
            SFTP_INIT_TIMEOUT,
            ensure_sftp(&transport.handle, &mut cached),
        )
        .await
        .map_err(|_| AppError::new("SFTP initialization timed out"))??
    };
    let deadline = match &request {
        SftpRequest::Remove {
            is_dir: true,
            recursive: true,
            ..
        } => SFTP_DELETE_TIMEOUT,
        SftpRequest::ReadPreview { .. } => SFTP_PREVIEW_TIMEOUT,
        _ => SFTP_OPERATION_TIMEOUT,
    };
    let result = tokio::time::timeout(deadline, run_sftp(session.clone(), request))
        .await
        .unwrap_or_else(|_| Err(AppError::timeout("SFTP operation timed out")));
    // A bounded image rejection is not a broken SFTP connection. Keep the
    // warmed subsystem after an oversized/missing/changed image so the next
    // preview does not negotiate a new channel. Transport errors and all
    // existing Filer operations retain their previous reconnect policy.
    let refresh = match &result {
        Ok(_) => false,
        Err(error)
            if is_preview
                && matches!(
                    error.code,
                    ErrorCode::InvalidInput | ErrorCode::PermissionDenied | ErrorCode::Conflict
                ) =>
        {
            false
        }
        Err(_) => true,
    };
    if refresh {
        let mut cached = slot.lock().await;
        if cached
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, &session))
        {
            // Next browse operation opens a fresh subsystem. Other requests
            // holding this session can still finish; never replay mutations.
            *cached = None;
        }
    }
    result
}

pub(super) async fn ensure_sftp(
    handle: &Handle<Client>,
    slot: &mut Option<Arc<BrowseSftp>>,
) -> Result<Arc<BrowseSftp>> {
    if let Some(existing) = slot {
        return Ok(existing.clone());
    }
    let mut channel = handle.channel_open_session().await?;
    channel.request_subsystem(true, "sftp").await?;
    // `request_subsystem` only sends the request. Wait for the server's
    // answer before speaking SFTP: a server without the subsystem refuses at
    // once, while the SFTP handshake would wait out russh-sftp's request
    // timeout for a version that never comes — and this runs inside a shell
    // session's loop, so its terminal froze for that long on every Filer
    // request (found with several tabs on one connection, issue #73).
    let answer = tokio::time::timeout(SFTP_SUBSYSTEM_TIMEOUT, async {
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Success) => return true,
                Some(ChannelMsg::Failure)
                | Some(ChannelMsg::Close)
                | Some(ChannelMsg::Eof)
                | None => return false,
                Some(_) => {}
            }
        }
    })
    .await;
    if answer != Ok(true) {
        // A plain `Channel` is not closed on drop; left open, every retry
        // would leave another session channel on the server.
        let _ = channel.close().await;
        return Err(match answer {
            Err(_) => AppError::timeout(format!(
                "the server did not answer the sftp subsystem request within {} s",
                SFTP_SUBSYSTEM_TIMEOUT.as_secs()
            )),
            _ => AppError::connection_failed("the server does not offer the sftp subsystem"),
        });
    }
    let config = russh_sftp::client::Config {
        request_timeout_secs: SFTP_REQUEST_TIMEOUT_SECS,
        ..Default::default()
    };
    // An SSH_FXP_DATA response has nine bytes of header before its payload.
    let mut max_read = u64::from(config.max_packet_len.saturating_sub(9));
    let mut raw = RawSftpSession::new_with_config(channel.into_stream(), config);
    let version = raw.init().await.map_err(|e| {
        AppError::connection_failed(format!("the server refused the sftp subsystem: {e}"))
    })?;
    if version
        .extensions
        .get(russh_sftp::extensions::LIMITS)
        .is_some_and(|value| value == "1")
    {
        let limits = Limits::from(raw.limits().await?);
        if let Some(len) = limits.packet_len {
            max_read = max_read.min(len.saturating_sub(9));
        }
        if let Some(len) = limits.read_len {
            max_read = max_read.min(len);
        }
        raw.set_limits(limits);
    }
    let session = Arc::new(BrowseSftp {
        raw,
        max_read: max_read as u32,
    });
    *slot = Some(session.clone());
    Ok(session)
}

impl BrowseSftp {
    async fn canonicalize(&self, path: &str) -> Result<String> {
        self.raw
            .realpath(path)
            .await?
            .files
            .into_iter()
            .next()
            .map(|file| file.filename)
            .ok_or_else(|| AppError::new("the SFTP server returned no canonical path"))
    }

    async fn listing(&self, path: String, limit: Option<usize>) -> Result<DirListing> {
        let base = self.canonicalize(&path).await.unwrap_or(path);
        let mut listing = self.read_directory(base, limit).await?;
        sort_entries(&mut listing.entries);
        Ok(listing)
    }

    async fn read_directory(&self, path: String, limit: Option<usize>) -> Result<DirListing> {
        let handle = self.raw.opendir(&path).await?.handle;
        let mut entries = Vec::new();
        let result: Result<bool> = async {
            loop {
                let page = match self.raw.readdir(&handle).await {
                    Ok(page) => page,
                    Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                        return Ok(false)
                    }
                    Err(error) => return Err(error.into()),
                };
                if page.files.is_empty() {
                    return Err(AppError::new(
                        "the SFTP server returned an empty directory page without EOF",
                    ));
                }
                for file in page.files {
                    let name = file.filename;
                    if matches!(name.as_str(), "." | "..") {
                        continue;
                    }
                    if Some(entries.len()) == limit {
                        return Ok(true);
                    }
                    let meta = file.attrs;
                    entries.push(FileEntry {
                        path: join_remote(&path, &name),
                        name,
                        is_dir: meta.is_dir(),
                        is_symlink: meta.is_symlink(),
                        size: meta.size.unwrap_or(0),
                        modified: meta.mtime.map(i64::from),
                        permissions: meta.permissions,
                        owner: meta.user,
                        group: meta.group,
                    });
                }
            }
        }
        .await;
        let close = self.raw.close(handle).await;
        let truncated = result?;
        close?;
        Ok(DirListing {
            path,
            entries,
            truncated,
        })
    }
}

pub(super) async fn run_sftp(sftp: Arc<BrowseSftp>, request: SftpRequest) -> Result<SftpResponse> {
    match request {
        SftpRequest::Home => Ok(SftpResponse::Path(sftp.canonicalize(".").await?)),
        SftpRequest::ReadPreview { path, limit } => read_cached_preview(&sftp, &path, limit)
            .await
            .map(SftpResponse::Bytes),
        SftpRequest::List { path } => sftp.listing(path, None).await.map(SftpResponse::Listing),
        SftpRequest::ListLimited { path, limit } => sftp
            .listing(path, Some(limit))
            .await
            .map(SftpResponse::Listing),
        SftpRequest::Mkdir { path } => {
            sftp.raw.mkdir(path, FileAttributes::empty()).await?;
            Ok(SftpResponse::Done)
        }
        SftpRequest::CreateFile { path } => {
            // EXCLUDE makes the server reject the open when the path exists,
            // so a typo in the name can never truncate a real file.
            let file = sftp
                .raw
                .open(
                    path,
                    OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE,
                    FileAttributes::empty(),
                )
                .await?;
            sftp.raw.close(file.handle).await?;
            Ok(SftpResponse::Done)
        }
        SftpRequest::Remove {
            path,
            is_dir,
            recursive,
        } => {
            if !is_dir {
                sftp.raw.remove(path).await?;
            } else if recursive {
                remove_tree(&sftp, &path).await?;
            } else {
                sftp.raw.rmdir(path).await?;
            }
            Ok(SftpResponse::Done)
        }
        SftpRequest::Chmod { path, mode } => {
            if mode > 0o7777 || path.is_empty() {
                return Err(AppError::invalid_input("invalid file mode or path"));
            }
            let attrs = sftp.raw.lstat(&path).await?.attrs;
            // File type bits overlap. Match the full mask to exclude links and devices.
            if !matches!(
                attrs.permissions.map(|mode| mode & 0o170000),
                Some(0o100000 | 0o040000)
            ) {
                return Err(AppError::invalid_input(
                    "permissions require a regular file or directory",
                ));
            }
            let mut change = FileAttributes::empty();
            change.permissions = Some(mode);
            sftp.raw.setstat(path, change).await?;
            Ok(SftpResponse::Done)
        }
        SftpRequest::Rename { from, to } => {
            sftp.raw.rename(from, to).await?;
            Ok(SftpResponse::Done)
        }
    }
}

/// The Filer already has an authenticated, cached SFTP subsystem from its
/// directory listing. Share that subsystem for image reads rather than
/// opening a new channel and repeating its version exchange per click.
///
/// Reads use READ only, are capped before and during I/O, and reject a file
/// that changes size or modification time while being read. This function is
/// intentionally separate from the transfer engine's pipelined write paths.
async fn read_cached_preview(sftp: &BrowseSftp, path: &str, limit: usize) -> Result<Vec<u8>> {
    let before = sftp
        .raw
        .stat(path)
        .await
        .map_err(|error| preview_sftp_path_error(path, &error))?
        .attrs;
    if before.is_dir() {
        return Err(AppError::invalid_input("select a file, not a directory"));
    }
    let size = before.size.unwrap_or(0);
    if size > limit as u64 {
        return Err(AppError::invalid_input(format!(
            "the image exceeds the {limit}-byte preview limit; open it externally"
        )));
    }

    let handle = sftp
        .raw
        .open(path, OpenFlags::READ, FileAttributes::empty())
        .await
        .map_err(|error| preview_sftp_path_error(path, &error))?
        .handle;
    let mut bytes = Vec::with_capacity(size as usize);
    // The stat could be stale: even an unexpectedly growing file cannot
    // allocate beyond the preview's byte budget.
    let read_result: Result<()> = async {
        while bytes.len() <= limit {
            let length = (limit - bytes.len())
                .saturating_add(1)
                .min(sftp.max_read as usize);
            if length == 0 {
                return Err(AppError::new(
                    "the SFTP packet limit is too small to read files",
                ));
            }
            match sftp
                .raw
                .read(&handle, bytes.len() as u64, length as u32)
                .await
            {
                Ok(data) if data.data.is_empty() => break,
                Ok(data) if data.data.len() <= length => bytes.extend_from_slice(&data.data),
                Ok(_) => {
                    return Err(AppError::invalid_input(
                        "SFTP returned more image data than requested",
                    ))
                }
                Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => break,
                Err(error) => return Err(preview_sftp_path_error(path, &error)),
            }
        }
        Ok(())
    }
    .await;
    let after = sftp
        .raw
        .fstat(&handle)
        .await
        .ok()
        .map(|result| result.attrs);
    sftp.raw.close(handle).await?;
    read_result?;

    if bytes.len() > limit {
        return Err(AppError::invalid_input(
            "the image exceeds the preview size limit",
        ));
    }
    if bytes.len() as u64 != size {
        return Err(AppError::coded(
            ErrorCode::Conflict,
            "the image was truncated or grew while it was being read; retry preview",
        ));
    }
    if let Some(after) = after {
        let size_changed = after.size != before.size;
        let mtime_changed =
            after.mtime.is_some() && before.mtime.is_some() && after.mtime != before.mtime;
        if size_changed || mtime_changed {
            return Err(AppError::coded(
                ErrorCode::Conflict,
                "the file changed while it was being read; reopen it",
            ));
        }
    }
    Ok(bytes)
}

fn preview_sftp_path_error(path: &str, error: &russh_sftp::client::error::Error) -> AppError {
    let message = format!("{path}: {error}");
    match error {
        russh_sftp::client::error::Error::Status(status) => match status.status_code {
            StatusCode::NoSuchFile => AppError::invalid_input(message),
            StatusCode::PermissionDenied => AppError::coded(ErrorCode::PermissionDenied, message),
            _ => AppError::connection_failed(message),
        },
        _ => AppError::connection_failed(message),
    }
}

/// Removes `root` and everything below it, children first.
///
/// SFTP has no recursive delete, so the walk does it: every folder is listed,
/// files and links are removed with SSH_FXP_REMOVE, and each folder is removed
/// after its children, deepest first. Every folder is LSTAT-ed before it is
/// listed through, and everything the server reports as a link — or as
/// anything but a folder — is removed itself, so a link is never followed into
/// what it points at. LSTAT also covers a server whose READDIR names carry no
/// file type.
///
/// The entry and depth bounds (`MAX_RECURSIVE_DELETE_*`) turn a server whose
/// listing repeats a folder into a clear error instead of a walk that never
/// ends. The first failure aborts and names the entry it happened on: a
/// half-deleted tree is reported as a failure, never as a finished delete.
async fn remove_tree(sftp: &BrowseSftp, root: &str) -> Result<()> {
    if is_remote_root(root) {
        return Err(AppError::new(format!(
            "refusing to delete {root}: it is the server root"
        )));
    }
    let mut folders: Vec<(String, usize)> = vec![(root.to_string(), 0)];
    let mut files: Vec<String> = Vec::new();
    // Folders that turned out to be links when inspected: they are unlinked
    // with the files and skipped by the folder pass below.
    let mut links: HashSet<String> = HashSet::new();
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
        if depth > crate::session::MAX_RECURSIVE_DELETE_DEPTH {
            return Err(AppError::new(format!(
                "cannot delete {root}: it is nested more than {} folders deep",
                crate::session::MAX_RECURSIVE_DELETE_DEPTH
            )));
        }
        // The entry's own attributes are checked before anything below it is
        // read: `is_dir` came from a listing that may be stale or that carried
        // no type at all, and a link must never be walked through.
        let metadata = sftp
            .raw
            .lstat(&folder)
            .await
            .map_err(|error| AppError::new(format!("cannot read {folder}: {error}")))?
            .attrs;
        if !metadata.is_dir() || metadata.is_symlink() {
            files.push(folder.clone());
            links.insert(folder);
            continue;
        }
        let budget = crate::session::MAX_RECURSIVE_DELETE_ENTRIES
            .saturating_sub(files.len() + folders.len());
        let listing = sftp
            .read_directory(folder.clone(), Some(budget))
            .await
            .map_err(|error| AppError::new(format!("cannot list {folder}: {error}")))?;
        if listing.truncated {
            return Err(AppError::new(format!(
                "cannot delete {root}: it holds more than {} entries",
                crate::session::MAX_RECURSIVE_DELETE_ENTRIES
            )));
        }
        for entry in listing.entries {
            // A name is what the path below is built from, so one that could
            // step out of the tree (`..`, `a/b`) is refused: the delete only
            // ever covers what the user selected.
            let name = entry.name;
            if !crate::session::is_plain_name(&name) {
                return Err(AppError::new(format!(
                    "cannot delete {root}: the server listed an unusable name ({name})"
                )));
            }
            let path = entry.path;
            if entry.is_dir && !entry.is_symlink {
                folders.push((path, depth + 1));
            } else {
                files.push(path);
            }
        }
    }

    for file in files {
        sftp.raw
            .remove(file.clone())
            .await
            .map_err(|error| crate::session::delete_failed(error.into(), &file))?;
    }
    for (folder, _) in folders.iter().rev() {
        if links.contains(folder) {
            continue;
        }
        sftp.raw
            .rmdir(folder.clone())
            .await
            .map_err(|error| crate::session::delete_failed(error.into(), folder))?;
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
