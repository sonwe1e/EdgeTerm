use std::future::Future;

use super::*;
use crate::diagnostics::Request;

#[tauri::command]
#[cfg_attr(feature = "bindings", specta::specta)]
pub async fn list_tmux_sessions(
    state: State<'_, AppState>,
    id: String,
) -> Result<Option<Vec<session::ssh::TmuxSession>>> {
    let transport = state
        .ssh_transports
        .get(&id)
        .ok_or_else(|| AppError::new("SSH connection is unavailable"))?;
    session::ssh::persistent_sessions(transport).await
}

/// The SSH connection a new session asked to share, when the session named
/// still has one and it is still up. `None` means the session opens its own:
/// a connection that went down in the meantime has nothing left to share.
pub(super) fn reuse(
    state: &AppState,
    session_id: &Option<String>,
) -> Option<Arc<session::ssh::SharedTransport>> {
    state.ssh_transports.get(session_id.as_deref()?)
}

#[tauri::command]
pub async fn open_session(
    app: AppHandle,
    state: State<'_, AppState>,
    profile: SessionProfile,
    // The frontend mints the id so it can have a terminal listening before the
    // first byte of output arrives.
    session_id: String,
    // The session whose SSH connection this one should run on instead of
    // dialling and authenticating its own — what Duplicate SSH Channel asks
    // for, so a server behind MFA is answered once per connection rather than
    // once per tab. A connection that has gone down in
    // the meantime is simply dialled again.
    reuse_session_id: Option<String>,
    auto_reuse: Option<bool>,
    default_shell: Option<String>,
    tmux: Option<session::ssh::TmuxTarget>,
    // The raw channel this session's terminal bytes stream out on, opened by
    // the same invoke that opens the session; see OutputPump. File sessions
    // (FTP, SFTP) never write to it.
    on_output: Channel<InvokeResponseBody>,
    output_token: String,
) -> Result<OpenSessionOutcome> {
    let id = if session_id.is_empty() {
        uuid::Uuid::new_v4().to_string()
    } else {
        session_id
    };
    // One request per open: its id ties the dial, authentication and channel
    // stages together in the diagnostics log, and ends in the outcome.
    let request = Request::begin("open_session").with_session(&id);
    let result = cancellable_open(
        &state.sessions,
        &id,
        open_session_inner(
            app,
            &state,
            profile,
            id.clone(),
            reuse_session_id,
            auto_reuse,
            default_shell,
            tmux,
            on_output,
            output_token,
            &request,
        ),
    )
    .await;
    request.finish(result)
}

/// Runs one open attempt until it finishes, or until `close_session` cancels
/// the id. The attempt is registered before it starts dialling, so a close that
/// arrives while the handshake is in flight is answered at once instead of
/// waiting out the network deadline (30 s per SSH hop) — with a reconnect queued
/// behind it.
async fn cancellable_open(
    sessions: &session::SessionManager,
    id: &str,
    attempt: impl Future<Output = Result<OpenSessionOutcome>>,
) -> Result<OpenSessionOutcome> {
    let mut opening = sessions.begin_open(id);
    tokio::select! {
        // The cancel is polled first: a close that lands while this poll is
        // running must not lose to the attempt completing in the same poll.
        biased;
        _ = opening.cancelled() => Err(AppError::cancelled(format!(
            "the connection attempt for session {id} was cancelled"
        ))),
        result = attempt => result,
    }
}

/// The saved command always wins. The device preference only affects this opening.
fn apply_default_shell(profile: &mut SessionProfile, default_shell: Option<String>) {
    if profile.kind == SessionKind::Local
        && profile.shell.as_deref().unwrap_or("").trim().is_empty()
    {
        profile.shell = default_shell.filter(|value| !value.trim().is_empty());
    }
}

/// The body of `open_session`, under the diagnostics request bracketing it.
#[allow(clippy::too_many_arguments)]
async fn open_session_inner(
    app: AppHandle,
    state: &AppState,
    profile: SessionProfile,
    id: String,
    reuse_session_id: Option<String>,
    auto_reuse: Option<bool>,
    default_shell: Option<String>,
    tmux: Option<session::ssh::TmuxTarget>,
    on_output: Channel<InvokeResponseBody>,
    output_token: String,
    request: &Request,
) -> Result<OpenSessionOutcome> {
    // A profile may arrive by id (from the tree) or inline (quick connect).
    let mut profile = if !profile.id.is_empty() {
        match state.store.get(&profile.id)? {
            // Reopening an old tab must not attach its named shell to
            // another account after an edit or profile import.
            Some(saved)
                if tmux.is_some() && !session::ssh::same_ssh_destination(&saved, &profile) =>
            {
                return Err(err("SSH destination changed since the terminal was opened"));
            }
            // Prefer a secret supplied by the dialog over the saved credential.
            Some(saved) => merge_secrets(saved, profile),
            None => profile,
        }
    } else {
        profile
    };

    if let Some(target) = &tmux {
        if profile.kind != SessionKind::Ssh {
            return Err(err("persistent terminals require SSH"));
        }
        target.validate()?;
    }
    session::proxy::validate(&profile)?;
    apply_default_shell(&mut profile, default_shell);
    let prompter = AuthPrompter::ui(&app, &state.auth_prompts, &id);
    let shared_transport = reuse(state, &reuse_session_id);
    let mut jumps = Vec::new();
    if profile.is_ssh_transport() {
        if shared_transport.is_some() {
            // Duplicate channel retains the authenticated account, even for
            // profiles that normally ask on every new login.
            if profile.ask_username {
                let source = reuse_session_id
                    .as_deref()
                    .and_then(|source| state.file_transfers.profile_of(source))
                    .ok_or_else(|| AppError::new("the shared session has closed"))?;
                profile.username = source.username;
                profile.ask_username = false;
                profile.password = None;
            }
        } else {
            prompter.resolve_username(&mut profile).await?;
            jumps = state.store.jump_chain(&profile)?;
            for hop in &mut jumps {
                prompter.resolve_username(hop).await?;
            }
        }
    }

    let (tx, rx) = mpsc::unbounded_channel();
    // Reconnects reuse the tab id, but must retire the old generation even
    // when it ended naturally with some final ACKs still in flight.
    state.outputs.close_session(&id);
    let on_output = state
        .outputs
        .open(&id, output_token.clone(), move |bytes| {
            on_output.send(InvokeResponseBody::Raw(bytes)).is_ok()
        })?;
    let mut info = session::make_info(&id, &profile);
    // The recording a terminal profile asked for. Opened right before the
    // session starts producing output — after an SSH handshake, so a
    // refused key or a wrong password leaves no empty file behind.
    let start_recording = |info: &mut SessionInfo| -> Result<Option<Recorder>> {
        if !profile.record {
            return Ok(None);
        }
        let recorder = Recorder::start(
            &id,
            &profile,
            recording::report_to_ui(app.clone(), id.clone()),
        )?;
        info.recording = Some(recorder.path().display().to_string());
        Ok(Some(recorder))
    };

    let owner_thread = match profile.kind {
        SessionKind::Ftp => {
            let connect_profile = profile.clone();
            let conn = tokio::task::spawn_blocking(move || session::ftp::connect(&connect_profile))
                .await
                .map_err(|e| AppError::new(format!("ftp connection task failed: {e}")))??;
            session::ftp::spawn(app.clone(), id.clone(), conn, rx)?;
            None
        }
        SessionKind::Local => {
            let recorder = start_recording(&mut info)?;
            session::local::spawn(app.clone(), id.clone(), &profile, rx, recorder, on_output)?;
            None
        }
        SessionKind::Serial => {
            let recorder = start_recording(&mut info)?;
            Some(session::serial::spawn(
                app.clone(),
                id.clone(),
                &profile,
                rx,
                recorder,
                on_output,
            )?)
        }
        SessionKind::Telnet => {
            let stream = session::telnet::connect(&profile).await?;
            let recorder = start_recording(&mut info)?;
            session::telnet::spawn(
                app.clone(),
                id.clone(),
                stream,
                profile.port.unwrap_or(session::telnet::DEFAULT_PORT),
                rx,
                recorder,
                session::telnet::AutoLogin::new(&profile, std::time::Instant::now()),
                on_output,
            );
            None
        }
        SessionKind::Ssh => {
            // A connection to share, when one was asked for and is still up.
            // A live one that will not take another channel is an error, not
            // a cue to log in again: the user asked for no second login, and
            // behind MFA a surprise login costs another code.
            let shared = match shared_transport {
                Some(transport) => {
                    request.info(
                        "reuse",
                        "opening another shell channel on the shared connection",
                    );
                    Some(
                        session::ssh::connect_on(transport, &profile, tmux.as_ref())
                            .await
                            .map_err(|e| {
                                AppError::connection_failed(format!(
                                    "the server refused another channel on this connection \
                                     (sshd limits them with MaxSessions, 10 by default): {e}"
                                ))
                            })?,
                    )
                }
                None => None,
            };
            info.shared_connection = shared.is_some();
            let conn = match shared {
                Some(conn) => conn,
                None => {
                    if auto_reuse.unwrap_or(true) {
                        match state
                            .ssh_transports
                            .automatic
                            .connect(&profile, &jumps, &prompter, request)
                            .await?
                        {
                            session::reuse::TransportOutcome::Ready(transport, reused) => {
                                info.shared_connection = reused;
                                session::ssh::connect_on(transport, &profile, tmux.as_ref()).await?
                            }
                            session::reuse::TransportOutcome::HostKeyChanged(change) => {
                                return Ok(OpenSessionOutcome::HostKeyChanged { change })
                            }
                        }
                    } else {
                        match session::ssh::connect(
                            &profile,
                            &jumps,
                            &prompter,
                            request,
                            tmux.as_ref(),
                        )
                        .await?
                        {
                            ConnectOutcome::Ready(conn) => conn,
                            // Nothing was opened; the user decides whether to trust
                            // the new key and the frontend retries with the same
                            // session id.
                            ConnectOutcome::HostKeyChanged(change) => {
                                return Ok(OpenSessionOutcome::HostKeyChanged { change });
                            }
                        }
                    }
                }
            };
            info.legacy_algorithms = conn.legacy_algorithms().to_vec();
            state.ssh_transports.register(&id, &conn.transport());
            let recorder = start_recording(&mut info)?;
            session::ssh::spawn(app.clone(), id.clone(), conn, rx, recorder, on_output);
            None
        }
        SessionKind::Sftp => {
            let shared = match shared_transport {
                Some(transport) => {
                    request.info(
                        "reuse",
                        "opening another sftp session on the shared connection",
                    );
                    Some(session::ssh::connect_sftp_on(transport, &profile)?)
                }
                None => None,
            };
            info.shared_connection = shared.is_some();
            let conn = match shared {
                Some(conn) => conn,
                None => {
                    if auto_reuse.unwrap_or(true) {
                        match state
                            .ssh_transports
                            .automatic
                            .connect(&profile, &jumps, &prompter, request)
                            .await?
                        {
                            session::reuse::TransportOutcome::Ready(transport, reused) => {
                                info.shared_connection = reused;
                                session::ssh::connect_sftp_on(transport, &profile)?
                            }
                            session::reuse::TransportOutcome::HostKeyChanged(change) => {
                                return Ok(OpenSessionOutcome::HostKeyChanged { change })
                            }
                        }
                    } else {
                        match session::ssh::connect_sftp(&profile, &jumps, &prompter, request)
                            .await?
                        {
                            SftpConnectOutcome::Ready(conn) => conn,
                            // Same host-key decision as a shell session on the
                            // same transport.
                            SftpConnectOutcome::HostKeyChanged(change) => {
                                return Ok(OpenSessionOutcome::HostKeyChanged { change });
                            }
                        }
                    }
                }
            };
            info.legacy_algorithms = conn.legacy_algorithms().to_vec();
            state.ssh_transports.register(&id, &conn.transport());
            session::ssh::spawn_sftp(app.clone(), id.clone(), conn, rx);
            None
        }
    };

    state.file_transfers.remember(&id, &profile);
    // Forwards the profile carries — imported from an OpenSSH config's
    // LocalForward/RemoteForward/DynamicForward lines — are established
    // now, the way `ssh host` establishes them: one that cannot start is
    // reported and skipped, never fails the session.
    if profile.is_ssh_transport() && !profile.forwards.is_empty() {
        if let Some(transport) = state.ssh_transports.get(&id) {
            for spec in &profile.forwards {
                if let Err(error) = state.port_forwards.start(
                    &id,
                    profile.address(),
                    transport.clone(),
                    spec.clone(),
                ) {
                    request.warn(
                        "forward",
                        format!(
                            "{}:{} could not start: {error}",
                            spec.listen_host, spec.listen_port
                        ),
                    );
                }
            }
        }
    }
    state.sessions.insert(SessionHandle {
        generation: output_token,
        info: info.clone(),
        tx,
        encoding: session::encoding::terminal_encoding(&profile),
        owner_thread,
    });
    Ok(OpenSessionOutcome::Connected { info })
}

/// Record the key a host now presents, replacing every `known_hosts` entry
/// the file held for it, after the user accepted a reported `HostKeyChange`.
#[tauri::command]
#[cfg_attr(feature = "bindings", specta::specta)]
pub fn accept_host_key(host: String, port: u16, public_key: String) -> Result<()> {
    session::ssh::accept_host_key(&host, port, &public_key)
}

/// Answers one round of an SSH server's keyboard-interactive challenge (an
/// MFA code, a push confirmation, a menu choice) for the connection waiting
/// on `id`. `responses` is `None` when the user cancelled. The answers are
/// used once and never stored.
#[tauri::command]
#[cfg_attr(feature = "bindings", specta::specta)]
pub fn answer_auth_prompt(
    state: State<'_, AppState>,
    id: String,
    responses: Option<Vec<String>>,
) -> Result<()> {
    state.auth_prompts.answer(&id, responses)
}

#[tauri::command]
#[cfg_attr(feature = "bindings", specta::specta)]
pub fn close_session(
    state: State<'_, AppState>,
    previews: State<'_, crate::preview::Previews>,
    id: String,
) -> Result<()> {
    // Cancelling and taking the handle happen together: the tab may still be
    // connecting, so there is no `SessionHandle` yet, and a handshake waiting
    // out its own deadline would otherwise keep the close — and the reconnect
    // queued behind it — waiting too.
    let handle = state.sessions.close(&id);
    state.file_transfers.forget(&id);
    // The terminal's cold history belongs to this session's lifetime (D14);
    // the frontend's dispose path clears it too, but a session closed from
    // anywhere else must not leave its compressed blocks behind.
    state.history.clear(&id);
    // The report previews read this session's connection, so their loopback
    // listeners go with it rather than outliving the login.
    previews.close_session(&id);
    state.file_diffs.close_session(&id);
    state.resource_monitor.close_session(&id);
    state.key_checks.close_session(&id);
    state.port_forwards.close_session(&id);
    state.outputs.close_session(&id);
    // Nothing new may be opened on this session's connection once it is
    // closing; whether the connection itself goes down depends on the other
    // sessions sharing it (see `session::ssh::SharedTransport`).
    state.ssh_transports.forget(&id);
    if let Some(handle) = handle {
        let _ = handle.tx.send(SessionCommand::Close);
        if let Some(owner_thread) = handle.owner_thread {
            owner_thread.join().map_err(|_| {
                AppError::new(format!("serial session {id} panicked while closing"))
            })?;
        }
    }
    Ok(())
}

/// Consumption acknowledgements must bypass a potentially busy transport's
/// command queue. Tokens distinguish reconnects that reuse a tab/session id.
#[tauri::command]
#[cfg_attr(feature = "bindings", specta::specta)]
pub fn acknowledge_session_output(state: State<'_, AppState>, token: String, consumed: u64) {
    state.outputs.acknowledge(&token, consumed);
}

#[tauri::command]
#[cfg_attr(feature = "bindings", specta::specta)]
pub fn list_sessions(state: State<'_, AppState>) -> Vec<SessionInfo> {
    state.sessions.list()
}

/// Where a profile's recordings go when it names no folder of its own; the
/// session dialog shows it as the folder field's placeholder.
#[tauri::command]
#[cfg_attr(feature = "bindings", specta::specta)]
pub fn default_recording_dir() -> String {
    recording::default_dir().display().to_string()
}

/// The font families installed on this machine; see `fonts`. Reading the
/// font directories takes a moment, so it runs off the async runtime.
#[tauri::command]
#[cfg_attr(feature = "bindings", specta::specta)]
pub async fn list_system_fonts() -> Vec<FontFamily> {
    tauri::async_runtime::spawn_blocking(fonts::system_font_families)
        .await
        .unwrap_or_default()
}

/// The family the Linux terminal stack leads with; see
/// `fonts::system_monospace_family`. `fc-match` is a process, so it runs off
/// the async runtime too.
#[tauri::command]
#[cfg_attr(feature = "bindings", specta::specta)]
pub async fn system_monospace_family() -> Option<String> {
    tauri::async_runtime::spawn_blocking(fonts::system_monospace_family)
        .await
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_shell_precedence_is_session_then_device_then_platform() {
        let mut p = crate::tests::profile(SessionKind::Local);
        p.shell = Some("  ".into());
        apply_default_shell(&mut p, None);
        assert_eq!(p.shell_command_line(), crate::model::default_shell());
        apply_default_shell(&mut p, Some("pwsh.exe -NoLogo".into()));
        assert_eq!(p.shell_command_line(), "pwsh.exe -NoLogo");
        apply_default_shell(&mut p, Some("cmd.exe".into()));
        assert_eq!(p.shell_command_line(), "pwsh.exe -NoLogo");
    }

    /// The defect: `open_session` registered nothing before the handshake, so
    /// a `close_session` during a hung dial found no session to close and the
    /// tab stayed connecting until the 30 s handshake deadline — with the
    /// reconnect queued behind it. The attempt must stop as soon as the close
    /// names its id.
    #[tokio::test]
    async fn closing_an_id_stops_its_in_flight_open_at_once() {
        let sessions = std::sync::Arc::new(session::SessionManager::default());
        let closing = sessions.clone();
        let open = cancellable_open(
            &sessions,
            "connecting-tab",
            std::future::pending::<Result<OpenSessionOutcome>>(),
        );
        let close = async move {
            // The attempt registers on its first poll; close comes after it.
            tokio::task::yield_now().await;
            closing.cancel_open("connecting-tab");
        };
        // A bounded wait: an attempt that ignored the cancel would otherwise
        // hang the suite instead of failing it. `join!` is an expression that
        // awaits inside an async context, so it is wrapped in one to be raced
        // against the deadline.
        let both = async move { tokio::join!(open, close) };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), both)
            .await
            .expect("a cancelled attempt must stop, not wait for its handshake");
        let error = result.expect_err("a cancelled open must not wait for its handshake");
        assert_eq!(error.code, crate::error::ErrorCode::Cancelled);
        assert!(
            error.to_string().contains("connecting-tab"),
            "the message has to name the tab: {error}"
        );
    }

    /// An attempt nobody cancels still returns exactly what it produced.
    #[tokio::test]
    async fn an_attempt_that_ends_first_returns_its_own_result() {
        let sessions = session::SessionManager::default();
        let error = cancellable_open(&sessions, "failed-tab", async {
            Result::<OpenSessionOutcome>::Err(AppError::connection_failed("dial failed"))
        })
        .await
        .expect_err("the dial failed");
        assert_eq!(error.code, crate::error::ErrorCode::ConnectionFailed);
        assert!(error.to_string().contains("dial failed"));
    }
}
