use super::*;

use crate::session::expand_tilde;
use crate::ssh_keys::file_is_encrypted;

/// Most keyboard-interactive rounds one authentication attempt will answer.
/// RFC 4256 puts no limit on them, and a server that keeps asking would
/// otherwise keep the connection — and the user — busy forever.
pub(super) const MAX_AUTH_ROUNDS: usize = 16;

/// How many times the user is asked for a password the profile does not
/// hold, the way OpenSSH's `NumberOfPasswordPrompts` defaults to three.
pub(super) const PASSWORD_ATTEMPTS: usize = 3;

/// Shown above the server's next question when the profile's password was
/// refused, so a password that was rotated elsewhere reads as the cause.
pub(super) const SAVED_PASSWORD_REJECTED: &str = "The saved password was rejected.";

/// How much of an authentication flow runs.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum AuthFlow {
    /// The full flow a session uses: the profile's method, then the
    /// keyboard-interactive rounds that answer a server asking for more —
    /// which put questions to the user.
    Interactive,
    /// The shape a public-key check uses: the key and nothing else. No
    /// password, no agent, no prompt, no fallback; a server that wants
    /// another factor is reported, not asked.
    PublicKeyOnly,
}

/// What one completed authentication proved.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AuthOutcome {
    /// The profile's own method got through, alone or after the factors a
    /// session can answer.
    Authenticated,
    /// The server accepts this user without authentication; nothing the
    /// profile holds was needed — or proved.
    NoneRequired,
}

/// Authenticates one hop. The profile's own method goes first; a server that
/// answers it with "not enough, continue with keyboard-interactive" — the
/// shape every SSH MFA deployment takes, whether the second factor is a TOTP
/// code, a push, or a menu — is then followed through `keyboard_interactive`,
/// which asks the user for each round. [`AuthFlow::PublicKeyOnly`] stops at
/// the key instead.
///
/// `address` is the `host:port` being authenticated against, which is a jump
/// host for every hop but the last, so the user can see who is asking.
pub(super) async fn authenticate<H: client::Handler>(
    handle: &mut Handle<H>,
    profile: &SessionProfile,
    username: &str,
    address: &str,
    prompter: &AuthPrompter<'_>,
    flow: AuthFlow,
    request: &Request,
) -> Result<AuthOutcome> {
    // Every SSH client opens with the "none" method: it is how the server is
    // asked which methods it will accept, and a server that requires no
    // authentication at all answers it with success instead of a method list.
    // A router whose root password was never set is exactly that case
    // (issue #37) — dropbear lets "none" through for a blank password but
    // refuses the empty password that would be sent below, so a device every
    // other client walks into was the one EdgeTerm could not log in to.
    let AuthResult::Failure {
        remaining_methods: offered,
        ..
    } = handle.authenticate_none(username).await?
    else {
        request.info("auth", format!("{address} requires no authentication"));
        return Ok(AuthOutcome::NoneRequired);
    };

    let auth = profile.auth.unwrap_or_default();
    if flow == AuthFlow::PublicKeyOnly && auth != AuthKind::PublicKey {
        return Err(AppError::invalid_input(
            "a public-key check only runs the public key method",
        ));
    }
    let password = profile
        .password
        .clone()
        .filter(|password| !password.is_empty());
    // What the keyboard-interactive rounds may answer a password question
    // with, and the line to show above the first question put to the user.
    let mut saved = None;
    let mut note = "";
    let result = match auth {
        AuthKind::Password => {
            request.info("auth", format!("trying the password method for {username}"));
            let outcome = password_method(
                handle,
                username,
                address,
                prompter,
                &offered,
                password.clone(),
                request,
            )
            .await?;
            saved = outcome.saved;
            note = outcome.note;
            outcome.result
        }
        AuthKind::PublicKey => {
            request.info("auth", format!("trying public-key auth for {username}"));
            let path = profile
                .private_key_path
                .clone()
                .filter(|p| !p.is_empty())
                .ok_or_else(|| {
                    AppError::invalid_input("public-key auth needs a private key path")
                })?;
            let path = expand_tilde(&path);
            // The path is diagnosis material; its contents and passphrase are
            // never logged.
            request.info("auth", format!("loading the private key from {path}"));
            let key = load_private_key(
                &path,
                profile.passphrase.clone(),
                username,
                address,
                prompter,
                flow,
                request,
            )
            .await?;
            // Modern servers reject SHA-1 RSA signatures; ask the server which
            // hash it accepts before signing.
            let hash = handle.best_supported_rsa_hash().await?.flatten();
            handle
                .authenticate_publickey(username, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await?
        }
        AuthKind::Agent => {
            request.info("auth", format!("trying the ssh agent for {username}"));
            authenticate_agent(handle, username).await?
        }
    };

    let AuthResult::Failure {
        remaining_methods,
        partial_success,
    } = result
    else {
        return Ok(AuthOutcome::Authenticated);
    };

    if flow == AuthFlow::PublicKeyOnly {
        return key_only_verdict(username, &remaining_methods, partial_success);
    }

    if remaining_methods.contains(&MethodKind::KeyboardInteractive) {
        // Only a password not yet refused answers the server's password
        // question; see `saved_answer`.
        keyboard_interactive(handle, username, address, prompter, saved, note, request).await?;
        return Ok(AuthOutcome::Authenticated);
    }

    // A host imported from `~/.ssh/config` is filed as public-key when this
    // machine has a default identity, while its server may only take a
    // password. Offer the password method there instead of failing outright.
    // Only a person can supply that password, so a key check (already returned
    // above) and a background reconnect (`can_ask` false) never get a prompt.
    if auth == AuthKind::PublicKey
        && flow == AuthFlow::Interactive
        && prompter.can_ask()
        && remaining_methods.contains(&MethodKind::Password)
    {
        request.info(
            "auth",
            format!("{address} offers the password method; trying it for {username}"),
        );
        let outcome = password_method(
            handle,
            username,
            address,
            prompter,
            &remaining_methods,
            password,
            request,
        )
        .await?;
        let PasswordOutcome {
            result,
            saved,
            note,
        } = outcome;
        let AuthResult::Failure {
            remaining_methods,
            partial_success,
        } = result
        else {
            return Ok(AuthOutcome::Authenticated);
        };
        if remaining_methods.contains(&MethodKind::KeyboardInteractive) {
            keyboard_interactive(handle, username, address, prompter, saved, note, request).await?;
            return Ok(AuthOutcome::Authenticated);
        }
        return Err(auth_failure(
            AuthKind::Password,
            username,
            partial_success,
            &remaining_methods,
        ));
    }
    Err(auth_failure(
        auth,
        username,
        partial_success,
        &remaining_methods,
    ))
}

/// How many times the user is asked for a private key's passphrase, the way
/// [`PASSWORD_ATTEMPTS`] bounds the password prompt.
pub(super) const PASSPHRASE_ATTEMPTS: usize = 3;

/// Shown above the passphrase prompt when the passphrase the profile holds did
/// not open the key, so a phrase changed elsewhere reads as the cause.
pub(super) const SAVED_PASSPHRASE_REJECTED: &str = "The saved passphrase was rejected.";

/// Loads the profile's private key, asking the user for its passphrase when
/// the file is encrypted and the profile holds none, or when the one it holds
/// does not open it. A saved passphrase is tried once and never again, the way
/// a refused password is not resent: asking is what a prompt is for.
///
/// Only [`AuthFlow::Interactive`] asks. A public-key check runs in a dialog
/// that cannot put a question to the user, and reports the encrypted key as
/// unusable instead.
pub(super) async fn load_private_key(
    path: &str,
    saved: Option<String>,
    username: &str,
    address: &str,
    prompter: &AuthPrompter<'_>,
    flow: AuthFlow,
    request: &Request,
) -> Result<russh::keys::PrivateKey> {
    let load = |passphrase: Option<&str>| {
        russh::keys::load_secret_key(path, passphrase).map_err(|error| {
            AppError::coded(key_code(&error), format!("cannot load {path}: {error}"))
        })
    };
    let saved = saved.filter(|passphrase| !passphrase.is_empty());
    let mut note = "";
    match load(saved.as_deref()) {
        Ok(key) => return Ok(key),
        Err(error) => {
            // A missing, unreadable or non-key file is its own answer; only an
            // encrypted file has a question to put to the user, and only where
            // a user can answer it.
            if flow != AuthFlow::Interactive || !prompter.can_ask() || !file_is_encrypted(path) {
                return Err(error);
            }
            if saved.is_some() {
                note = SAVED_PASSPHRASE_REJECTED;
            }
        }
    }

    let mut attempt = 0;
    loop {
        attempt += 1;
        let detail = format!("The private key {path} is encrypted; enter its passphrase.");
        let challenge = Challenge {
            address: address.to_string(),
            username: username.to_string(),
            name: "Passphrase Required".to_string(),
            instructions: text_block(&[note, &detail]),
            prompts: vec![AuthPromptField {
                prompt: "Passphrase:".to_string(),
                echo: false,
            }],
        };
        // Only the fact that the prompt was put, never the phrase.
        request.info("auth", format!("asking {username} for a key passphrase"));
        let Some(answers) = prompter.ask(challenge).await? else {
            request.warn(
                "auth",
                format!("the passphrase prompt for {username} was cancelled"),
            );
            return Err(AppError::cancelled(format!(
                "authentication for {username} was cancelled"
            )));
        };
        let passphrase = answers.into_iter().next().unwrap_or_default();
        match load(Some(&passphrase)) {
            Ok(key) => return Ok(key),
            Err(_error) => {
                if attempt >= PASSPHRASE_ATTEMPTS {
                    // The loader's own error is opaque here — a wrong phrase
                    // surfaces as a cipher error that would read as `unknown` —
                    // so the exhausted prompt answers with what the user can
                    // act on instead.
                    request.warn(
                        "auth",
                        format!(
                            "the passphrase for {username}'s private key was refused {} times",
                            PASSPHRASE_ATTEMPTS
                        ),
                    );
                    return Err(AppError::coded(
                        crate::error::ErrorCode::InvalidInput,
                        format!(
                            "the passphrase did not open the private key {path} after {} attempts",
                            PASSPHRASE_ATTEMPTS
                        ),
                    ));
                }
                note = "The passphrase did not open the key. Check it and try again.";
            }
        }
    }
}

/// What a key-only attempt makes of a server's refusal. A key the server
/// accepted as one factor, with another still required, is reported as
/// itself: a session would answer the server's next question through
/// keyboard-interactive, a check has nobody to ask. Anything else is an
/// ordinary refusal of the key.
///
/// `partial_success` is what a real server sends for the MFA shape
/// (`AuthenticationMethods publickey,keyboard-interactive`); russh's own
/// server cannot present it to a fixture — it resets the flag on the
/// publickey path — so this verdict is pinned by a unit test.
pub(super) fn key_only_verdict(
    username: &str,
    remaining_methods: &MethodSet,
    partial_success: bool,
) -> Result<AuthOutcome> {
    if partial_success {
        return Err(AppError::coded(
            crate::error::ErrorCode::AdditionalFactorRequired,
            format!(
                "the public key was accepted for {username}, but the server requires \
                 another authentication factor"
            ),
        ));
    }
    Err(auth_failure(
        AuthKind::PublicKey,
        username,
        false,
        remaining_methods,
    ))
}

/// Where the `password` method left the login.
pub(super) struct PasswordOutcome {
    pub(super) result: AuthResult,
    /// A password the server has not refused, for a keyboard-interactive
    /// round that asks for it again.
    pub(super) saved: Option<String>,
    /// Shown above the next question the user is asked.
    pub(super) note: &'static str,
}

/// Runs the `password` method for a profile that may or may not hold one
/// (issue #88: a password that rotates centrally is better typed than saved
/// in thirty profiles). A saved password is tried once; a refused one is
/// never sent again, since every refusal counts toward the account's lockout.
/// When the profile holds no password, or its password was refused, a server
/// that also runs keyboard-interactive asks for it there itself; one that
/// runs only `password` would otherwise end the login with nothing asked, so
/// the user is asked here.
pub(super) async fn password_method<H: client::Handler>(
    handle: &mut Handle<H>,
    username: &str,
    address: &str,
    prompter: &AuthPrompter<'_>,
    offered: &MethodSet,
    password: Option<String>,
    request: &Request,
) -> Result<PasswordOutcome> {
    let interactive = |methods: &MethodSet| methods.contains(&MethodKind::KeyboardInteractive);
    if !offered.contains(&MethodKind::Password) {
        // The server checks the password in a keyboard-interactive round, if
        // anywhere; the saved one answers it there.
        return Ok(PasswordOutcome {
            result: AuthResult::Failure {
                remaining_methods: offered.clone(),
                partial_success: false,
            },
            saved: password,
            note: "",
        });
    }

    let mut note = "";
    if let Some(password) = password {
        let result = handle
            .authenticate_password(username, password.clone())
            .await?;
        let AuthResult::Failure {
            remaining_methods,
            partial_success: false,
        } = &result
        else {
            return Ok(PasswordOutcome {
                result,
                saved: Some(password),
                note: "",
            });
        };
        note = SAVED_PASSWORD_REJECTED;
        if interactive(remaining_methods) || !remaining_methods.contains(&MethodKind::Password) {
            return Ok(PasswordOutcome {
                result,
                saved: None,
                note,
            });
        }
    } else if interactive(offered) {
        return Ok(PasswordOutcome {
            result: AuthResult::Failure {
                remaining_methods: offered.clone(),
                partial_success: false,
            },
            saved: None,
            note: "",
        });
    }

    let mut attempt = 0;
    loop {
        attempt += 1;
        let challenge = Challenge {
            address: address.to_string(),
            username: username.to_string(),
            name: "Password Required".to_string(),
            instructions: note.to_string(),
            prompts: vec![AuthPromptField {
                prompt: "Password:".to_string(),
                echo: false,
            }],
        };
        let Some(answers) = prompter.ask(challenge).await? else {
            request.warn(
                "auth",
                format!("the password prompt for {username} was cancelled"),
            );
            return Err(AppError::cancelled(format!(
                "authentication for {username} was cancelled"
            )));
        };
        let password = answers.into_iter().next().unwrap_or_default();
        let result = handle
            .authenticate_password(username, password.clone())
            .await?;
        match &result {
            AuthResult::Failure {
                remaining_methods,
                partial_success: false,
            } => {
                if attempt < PASSWORD_ATTEMPTS && remaining_methods.contains(&MethodKind::Password)
                {
                    note = "Permission denied, please try again.";
                    continue;
                }
                return Ok(PasswordOutcome {
                    result,
                    saved: None,
                    note: "",
                });
            }
            _ => {
                return Ok(PasswordOutcome {
                    result,
                    saved: Some(password),
                    note: "",
                });
            }
        }
    }
}

/// Why authentication stopped, when no method is left that EdgeTerm can run.
pub(super) fn auth_failure(
    auth: AuthKind,
    username: &str,
    partial_success: bool,
    remaining_methods: &MethodSet,
) -> AppError {
    let method = match auth {
        AuthKind::Password => "password",
        AuthKind::PublicKey => "public key",
        AuthKind::Agent => "agent",
    };
    if partial_success {
        // The credential was accepted; the account simply needs another
        // factor, and the server offers no way to supply it here.
        let remaining = remaining_methods
            .iter()
            .map(|method| <&str>::from(method))
            .collect::<Vec<_>>()
            .join(", ");
        return AppError::authentication_denied(format!(
            "the {method} was accepted for {username}, but the server requires another \
             authentication factor and offers only: {remaining}"
        ));
    }
    AppError::authentication_denied(match auth {
        AuthKind::Agent => format!("no identity in the ssh agent was accepted for {username}"),
        _ => format!("authentication failed for {username} ({method})"),
    })
}

/// Runs SSH's `keyboard-interactive` method (RFC 4256) to its end: the server
/// asks questions in rounds, each round is answered, and the server finally
/// accepts or refuses. Providers split a password, a one-time code, a push
/// confirmation and a menu choice over separate rounds, so the loop keeps
/// going until the server stops asking.
pub(super) async fn keyboard_interactive<H: client::Handler>(
    handle: &mut Handle<H>,
    username: &str,
    address: &str,
    prompter: &AuthPrompter<'_>,
    mut saved_password: Option<String>,
    note: &str,
    request: &Request,
) -> Result<()> {
    let mut reply = handle
        .authenticate_keyboard_interactive_start(username, None)
        .await?;
    // A round with nothing to answer only carries text ("a push was sent").
    // Keep it for the next round that does ask, so the user still reads it.
    let mut carried = note.to_string();
    for round in 0..MAX_AUTH_ROUNDS {
        let (name, instructions, prompts) = match reply {
            KeyboardInteractiveAuthResponse::Success => return Ok(()),
            KeyboardInteractiveAuthResponse::Failure { .. } => {
                return Err(AppError::authentication_denied(format!(
                    "the server rejected the verification response for {username}"
                )));
            }
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => (name, instructions, prompts),
        };

        let answers = if prompts.is_empty() {
            carried = text_block(&[&carried, &name, &instructions]);
            Vec::new()
        } else if let Some(password) = saved_answer(&prompts, &mut saved_password) {
            vec![password]
        } else {
            let challenge = Challenge {
                address: address.to_string(),
                username: username.to_string(),
                name,
                instructions: text_block(&[&carried, &instructions]),
                prompts: prompts
                    .iter()
                    .map(|prompt| AuthPromptField {
                        prompt: prompt.prompt.clone(),
                        echo: prompt.echo,
                    })
                    .collect(),
            };
            carried.clear();
            // Prompt text is server-supplied and may repeat anything; the log
            // records only how many questions were put to the user.
            request.info(
                "auth",
                format!(
                    "round {}: {address} asked {username} {} question(s)",
                    round + 1,
                    challenge.prompts.len()
                ),
            );
            match prompter.ask(challenge).await? {
                Some(answers) => answers,
                None => {
                    request.warn(
                        "auth",
                        format!(
                            "authentication for {username} was cancelled at round {}",
                            round + 1
                        ),
                    );
                    return Err(AppError::cancelled(format!(
                        "authentication for {username} was cancelled"
                    )));
                }
            }
        };
        reply = handle
            .authenticate_keyboard_interactive_respond(answers)
            .await?;
    }
    Err(AppError::authentication_denied(format!(
        "the server asked {username} for more than {MAX_AUTH_ROUNDS} rounds of verification"
    )))
}

/// The saved password, but only where the server is asking for exactly that:
/// a single hidden answer to a question that names a password. A one-time
/// code, a push confirmation or a menu choice is not in the profile, and the
/// account password must never be sent in answer to one.
pub(super) fn saved_answer(prompts: &[Prompt], saved: &mut Option<String>) -> Option<String> {
    let [only] = prompts else { return None };
    if only.echo || !only.prompt.to_lowercase().contains("password") {
        return None;
    }
    saved.take()
}

/// Joins the parts a server supplies as one block of text, dropping the empty
/// ones — most servers leave both the name and the instructions blank.
pub(super) fn text_block(parts: &[&str]) -> String {
    parts
        .iter()
        .map(|part| part.trim())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Offers the agent's identities in turn. A key the server accepts outright
/// ends the loop, and so does one it accepts pending another factor: that is
/// the identity the session continues with.
pub(super) async fn authenticate_agent<H: client::Handler>(
    handle: &mut Handle<H>,
    username: &str,
) -> Result<AuthResult> {
    let mut agent = connect_agent().await?;
    let identities = agent
        .request_identities()
        .await
        .map_err(|e| AppError::new(format!("the ssh agent has no usable identities: {e}")))?;
    if identities.is_empty() {
        return Err(AppError::new("the ssh agent holds no identities"));
    }

    let hash = handle.best_supported_rsa_hash().await?.flatten();
    let mut last = AuthResult::Failure {
        remaining_methods: MethodSet::empty(),
        partial_success: false,
    };
    for identity in identities {
        let key = match &identity {
            russh::keys::agent::AgentIdentity::PublicKey { key, .. } => key.clone(),
            russh::keys::agent::AgentIdentity::Certificate { certificate, .. } => {
                match PublicKey::try_from(certificate.public_key().clone()) {
                    Ok(k) => k,
                    Err(_) => continue,
                }
            }
        };
        let result = handle
            .authenticate_publickey_with(username, key, hash, &mut agent)
            .await
            .map_err(|e| AppError::new(format!("agent authentication failed: {e}")))?;
        match result {
            AuthResult::Success => return Ok(result),
            AuthResult::Failure {
                partial_success: true,
                ..
            } => return Ok(result),
            AuthResult::Failure { .. } => last = result,
        }
    }
    Ok(last)
}

pub(super) type DynamicAgentClient = AgentClient<Box<dyn AgentStream + Send + Unpin>>;

#[cfg(unix)]
pub(super) async fn connect_agent() -> Result<DynamicAgentClient> {
    AgentClient::connect_env()
        .await
        .map(AgentClient::dynamic)
        .map_err(|e| AppError::new(format!("cannot reach the ssh agent: {e}")))
}

#[cfg(windows)]
pub(super) async fn connect_agent() -> Result<DynamicAgentClient> {
    // Windows OpenSSH exposes its agent through this named pipe. Respect an
    // explicit SSH_AUTH_SOCK first so compatible third-party agents can
    // override it, then fall back to PuTTY's Pageant transport.
    let pipe =
        std::env::var_os("SSH_AUTH_SOCK").unwrap_or_else(|| r"\\.\pipe\openssh-ssh-agent".into());
    let named_pipe_error = match AgentClient::connect_named_pipe(&pipe).await {
        Ok(agent) => return Ok(agent.dynamic()),
        Err(error) => error,
    };

    match AgentClient::connect_pageant().await {
        Ok(agent) => Ok(agent.dynamic()),
        Err(pageant_error) => Err(AppError::new(format!(
            "cannot reach a Windows SSH agent (OpenSSH: {named_pipe_error}; Pageant: {pageant_error})"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnostics::Request;
    use crate::session::auth::{AuthPrompter, CannedAnswers};
    use parking_lot::Mutex;

    /// An encrypted Ed25519 key written by the same code the setup dialog
    /// uses, in a scratch folder the caller removes.
    fn encrypted_key(passphrase: &str) -> (std::path::PathBuf, String) {
        let dir =
            std::env::temp_dir().join(format!("edgeterm-auth-passphrase-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("scratch dir");
        let path = dir.join("id_ed25519");
        let path_text = path.to_string_lossy().into_owned();
        crate::ssh_keys::generate_private_key(&path_text, Some(passphrase))
            .expect("an encrypted fixture key");
        (dir, path_text)
    }

    /// The pre-fix behaviour: an encrypted key with no saved passphrase ended
    /// the login with "cannot load …: The key is encrypted" instead of asking
    /// for the phrase the file needs.
    #[tokio::test]
    async fn an_encrypted_key_without_a_saved_passphrase_asks_for_one() {
        let (dir, path) = encrypted_key("s3cret");
        let expected =
            crate::ssh_keys::inspect_private_key(&path, Some("s3cret")).expect("inspect fixture");
        let answers = Mutex::new(CannedAnswers::new([vec!["s3cret".to_string()]]));
        let request = Request::begin("fixture");
        let key = load_private_key(
            &path,
            None,
            "alice",
            "mfa.example:22",
            &AuthPrompter::canned(&answers),
            AuthFlow::Interactive,
            &request,
        )
        .await
        .expect("the typed passphrase opens the key");
        assert_eq!(
            key.public_key().to_openssh().expect("public key"),
            expected.public_key,
            "the decrypted key has to be the key the file holds"
        );

        let guard = answers.lock();
        let asked = guard.asked();
        assert_eq!(asked.len(), 1, "one round is enough for a correct phrase");
        assert_eq!(asked[0].address, "mfa.example:22");
        assert_eq!(asked[0].username, "alice");
        assert_eq!(asked[0].name, "Passphrase Required");
        assert_eq!(asked[0].prompts.len(), 1);
        assert_eq!(asked[0].prompts[0].prompt, "Passphrase:");
        assert!(
            !asked[0].prompts[0].echo,
            "a passphrase is typed into a hidden field"
        );
        assert!(
            asked[0].instructions.contains("is encrypted"),
            "the prompt has to say what it wants: {}",
            asked[0].instructions
        );

        std::fs::remove_dir_all(dir).ok();
    }

    /// A passphrase saved for the key is tried first; when the file no longer
    /// opens with it the user is asked again instead of the login failing on a
    /// phrase the app was holding.
    #[tokio::test]
    async fn a_refused_saved_passphrase_becomes_a_prompt() {
        let (dir, path) = encrypted_key("s3cret");
        let answers = Mutex::new(CannedAnswers::new([vec!["s3cret".to_string()]]));
        let request = Request::begin("fixture");
        load_private_key(
            &path,
            Some("rotated-elsewhere".to_string()),
            "alice",
            "mfa.example:22",
            &AuthPrompter::canned(&answers),
            AuthFlow::Interactive,
            &request,
        )
        .await
        .expect("the typed passphrase opens the key");

        let guard = answers.lock();
        let asked = guard.asked();
        assert_eq!(asked.len(), 1);
        assert!(
            asked[0]
                .instructions
                .contains("saved passphrase was rejected"),
            "the user has to learn why they are being asked again: {}",
            asked[0].instructions
        );

        std::fs::remove_dir_all(dir).ok();
    }

    /// The prompt keeps asking up to the same bound the password prompt uses,
    /// and a user who cancels ends the attempt instead of leaving it waiting.
    #[tokio::test]
    async fn a_wrong_passphrase_is_asked_again_and_a_cancel_ends_the_login() {
        let (dir, path) = encrypted_key("s3cret");

        let answers = Mutex::new(CannedAnswers::new([
            vec!["wrong".to_string()],
            vec!["s3cret".to_string()],
        ]));
        let request = Request::begin("fixture");
        load_private_key(
            &path,
            None,
            "alice",
            "mfa.example:22",
            &AuthPrompter::canned(&answers),
            AuthFlow::Interactive,
            &request,
        )
        .await
        .expect("the second answer opens the key");
        assert_eq!(
            answers.lock().asked().len(),
            2,
            "a wrong phrase is asked again"
        );

        // No scripted answer is a cancelled prompt, which ends authentication.
        let cancelled = Mutex::new(CannedAnswers::default());
        let request = Request::begin("fixture");
        let error = load_private_key(
            &path,
            None,
            "alice",
            "mfa.example:22",
            &AuthPrompter::canned(&cancelled),
            AuthFlow::Interactive,
            &request,
        )
        .await
        .expect_err("a cancelled prompt must not authenticate");
        assert_eq!(error.code, crate::error::ErrorCode::Cancelled);

        std::fs::remove_dir_all(dir).ok();
    }

    /// The prompt stops at the same three tries the password prompt uses. The
    /// scripted fourth answer must never be asked for, so raising
    /// `PASSPHRASE_ATTEMPTS` — or an off-by-one — turns this red.
    #[tokio::test]
    async fn asking_for_a_passphrase_stops_after_three_tries() {
        let (dir, path) = encrypted_key("s3cret");
        let answers = Mutex::new(CannedAnswers::new([
            vec!["a".to_string()],
            vec!["b".to_string()],
            vec!["c".to_string()],
            vec!["s3cret".to_string()],
        ]));
        let request = Request::begin("fixture");
        let error = load_private_key(
            &path,
            None,
            "alice",
            "mfa.example:22",
            &AuthPrompter::canned(&answers),
            AuthFlow::Interactive,
            &request,
        )
        .await
        .expect_err("three refused passphrases end the attempt");
        assert_eq!(error.code, crate::error::ErrorCode::InvalidInput);
        let message = error.to_string();
        assert!(
            message.contains("passphrase did not open the private key")
                && message.contains(path.as_str()),
            "the failure has to name the key and what was wrong: {message}"
        );
        assert_eq!(
            answers.lock().asked().len(),
            3,
            "the fourth scripted answer must never be asked for"
        );

        std::fs::remove_dir_all(dir).ok();
    }

    /// Only a file an encrypted key could be hiding in earns a prompt: a path
    /// with no file behind it, or a file that is not key material, fails at
    /// once rather than putting a question to the user.
    #[tokio::test]
    async fn a_missing_or_non_key_file_is_reported_without_asking() {
        let dir =
            std::env::temp_dir().join(format!("edgeterm-auth-unreadable-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("scratch dir");
        let missing = dir.join("nope").to_string_lossy().into_owned();
        let junk = dir.join("notes.txt");
        std::fs::write(&junk, "not a private key").expect("stage a non-key file");
        let junk = junk.to_string_lossy().into_owned();

        for path in [missing.as_str(), junk.as_str()] {
            let answers = Mutex::new(CannedAnswers::new([vec!["s3cret".to_string()]]));
            let request = Request::begin("fixture");
            let error = load_private_key(
                path,
                None,
                "alice",
                "mfa.example:22",
                &AuthPrompter::canned(&answers),
                AuthFlow::Interactive,
                &request,
            )
            .await
            .expect_err("neither path holds a key to ask about");
            assert_eq!(error.code, crate::error::ErrorCode::InvalidInput, "{path}");
            assert!(
                answers.lock().asked().is_empty(),
                "no prompt may be put for {path}"
            );
        }

        std::fs::remove_dir_all(dir).ok();
    }

    /// A public-key check runs before anything can put a dialog on screen: it
    /// must report the encrypted key, not wait for an answer nobody can give.
    #[tokio::test]
    async fn a_key_check_reports_an_encrypted_key_without_asking() {
        let (dir, path) = encrypted_key("s3cret");
        let answers = Mutex::new(CannedAnswers::new([vec!["s3cret".to_string()]]));
        let request = Request::begin("fixture");
        let error = load_private_key(
            &path,
            None,
            "alice",
            "mfa.example:22",
            &AuthPrompter::canned(&answers),
            AuthFlow::PublicKeyOnly,
            &request,
        )
        .await
        .expect_err("a check cannot answer a prompt");
        assert_eq!(error.code, crate::error::ErrorCode::InvalidInput);
        assert!(error.to_string().contains("cannot load"), "{error}");
        assert!(
            answers.lock().asked().is_empty(),
            "a check must not put a prompt to the user"
        );

        std::fs::remove_dir_all(dir).ok();
    }

    /// A background reconnect may use saved credentials but cannot put a
    /// question to anyone: it has to report the encrypted key itself, not the
    /// prompt-shaped "additional authentication required" the background sink
    /// answers with.
    #[tokio::test]
    async fn a_background_reconnect_reports_the_encrypted_key_without_asking() {
        let (dir, path) = encrypted_key("s3cret");
        let request = Request::begin("fixture");
        let error = load_private_key(
            &path,
            None,
            "alice",
            "mfa.example:22",
            &AuthPrompter::background(),
            AuthFlow::Interactive,
            &request,
        )
        .await
        .expect_err("nobody can answer a background prompt");
        assert_eq!(error.code, crate::error::ErrorCode::InvalidInput);
        assert!(error.to_string().contains("cannot load"), "{error}");

        std::fs::remove_dir_all(dir).ok();
    }
}
