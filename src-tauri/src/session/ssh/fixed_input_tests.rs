//! Exercise the Windows SSH session owner against isolated loopback OpenSSH.
use super::{connect_on, profile_for, KnownHosts};
use crate::model::{SessionInfo, SessionKind, SessionProfile};
use crate::session::ssh::{spawn, test_transport, SharedTransport};
use crate::session::{output::OutputStreams, SessionCommand, SessionHandle, SessionManager};
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::sync::mpsc;

struct Shell {
    id: &'static str,
    generation: String,
    output: mpsc::UnboundedReceiver<Vec<u8>>,
}

impl Shell {
    async fn open(
        app: &tauri::AppHandle,
        manager: &SessionManager,
        transport: Arc<SharedTransport>,
        profile: &SessionProfile,
        id: &'static str,
        initial: &str,
    ) -> Self {
        let conn = connect_on(transport, profile, None).await.unwrap();
        let generation = uuid::Uuid::new_v4().to_string();
        let (sent, output) = mpsc::unbounded_channel();
        let stream = OutputStreams::default()
            .open(
                id,
                generation.clone(),
                Channel::new(move |body| {
                    if let InvokeResponseBody::Raw(bytes) = body {
                        let _ = sent.send(bytes);
                    }
                    Ok(())
                }),
            )
            .unwrap();
        let (tx, rx) = mpsc::unbounded_channel();
        spawn(app.clone(), id.into(), conn, rx, None, stream);
        manager.insert(SessionHandle {
            generation: generation.clone(),
            info: SessionInfo {
                id: id.into(),
                profile_id: None,
                name: id.into(),
                kind: SessionKind::Ssh,
                protocol: "ssh".into(),
                address: profile.address(),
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
        manager
            .write_text(id, &format!("unset HISTFILE; ET_RECEIPT={initial}\r"))
            .unwrap();
        Self {
            id,
            generation,
            output,
        }
    }

    fn recipient(&self) -> (String, String) {
        (self.id.into(), self.generation.clone())
    }

    async fn check(&mut self, manager: &SessionManager, expected: &str) {
        // Only the remote shell can expand the variable. A unique prefix
        // prevents a previous read or an echoed command from passing.
        let tag = &uuid::Uuid::new_v4().simple().to_string()[..8];
        manager
            .write_text(self.id, &format!("echo {tag}-$ET_RECEIPT-END\r"))
            .unwrap();
        let marker = format!("{tag}-{expected}-END");
        let mut bytes = Vec::new();
        loop {
            bytes.extend(self.output.recv().await.expect("SSH output closed"));
            if bytes.windows(marker.len()).any(|w| w == marker.as_bytes()) {
                eprintln!("{} SSH receipt: {marker}", self.id);
                break;
            }
        }
    }

    async fn close(mut self, manager: &SessionManager) {
        let handle = manager.close(self.id).unwrap();
        handle.tx.send(SessionCommand::Close).unwrap();
        // Do not reuse the ID until the old owner has retired its channel.
        while self.output.recv().await.is_some() {}
    }
}

#[test]
#[ignore = "dedicated loopback OpenSSH fixture with interactive POSIX shells"]
fn real_fixed_input_same_id_reconnect() {
    use tauri::test::{mock_context, noop_assets};
    let app = tauri::Builder::default()
        .any_thread()
        .build(mock_context(noop_assets()))
        .unwrap();
    tauri::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(45), exercise(app.handle()))
            .await
            .expect("SSH owner, reconnect or shell receipt timed out");
    });
}

async fn exercise(app: &tauri::AppHandle) {
    let var = |name: &str| std::env::var(name).expect("dedicated SSH fixture environment");
    let address: SocketAddr = var("EDGETERM_REAL_SSH_ADDR").parse().unwrap();
    assert!(address.ip().is_loopback());
    let host = address.ip().to_string();
    let user = var("EDGETERM_REAL_SSH_USER");
    let key = var("EDGETERM_REAL_SSH_KEY");
    let known_hosts = KnownHosts::new();
    let connect = || test_transport(&host, address.port(), &user, &key, known_hosts.path());
    let mut profile = profile_for(address);
    profile.username = Some(user.clone());
    let manager = SessionManager::default();
    let shared = connect().await;
    let mut a = Shell::open(app, &manager, shared.clone(), &profile, "a", "alpha").await;
    let mut b = Shell::open(app, &manager, shared, &profile, "b", "beta").await;
    let reviewed = [a.recipient(), b.recipient()];
    manager
        .write_fixed(&reviewed, "ET_RECEIPT=$ET_RECEIPT-first\r")
        .unwrap();
    a.check(&manager, "alpha-first").await;
    b.check(&manager, "beta-first").await;
    b.close(&manager).await;

    let mut next = Shell::open(app, &manager, connect().await, &profile, "b", "replacement").await;
    assert_ne!(reviewed[1].1, next.generation);
    assert!(manager
        .write_fixed(&reviewed, "ET_RECEIPT=$ET_RECEIPT-stale\r")
        .is_err());
    a.check(&manager, "alpha-first").await;
    next.check(&manager, "replacement").await;

    manager
        .write_fixed(
            &[a.recipient(), next.recipient()],
            "ET_RECEIPT=$ET_RECEIPT-new\r",
        )
        .unwrap();
    a.check(&manager, "alpha-first-new").await;
    next.check(&manager, "replacement-new").await;
    next.close(&manager).await;
    a.close(&manager).await;
}
