//! Real headless Windows shells. Each child records dispatches in its own
//! environment so neither input echo nor a queue acknowledgement is evidence.
use super::*;
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};
use tauri::ipc::InvokeResponseBody;

struct Shell<'a> {
    manager: &'a SessionManager,
    id: &'static str,
    token: String,
    received: Receiver<Vec<u8>>,
}

impl Drop for Shell<'_> {
    fn drop(&mut self) {
        if let Some(handle) = self.manager.close(self.id) {
            let _ = handle.tx.send(SessionCommand::Close);
        }
    }
}

impl<'a> Shell<'a> {
    fn open(app: &AppHandle, manager: &'a SessionManager, id: &'static str) -> Self {
        let token = uuid::Uuid::new_v4().to_string();
        let (sent, received) = channel();
        let output = output::OutputStreams::default()
            .open(
                id,
                token.clone(),
                Channel::new(move |body| {
                    if let InvokeResponseBody::Raw(bytes) = body {
                        let _ = sent.send(bytes);
                    }
                    Ok(())
                }),
            )
            .unwrap();
        let mut profile = crate::tests::profile(SessionKind::Local);
        profile.shell = Some("cmd.exe /D /Q".into());
        profile.cwd = Some(std::env::temp_dir().to_string_lossy().into());
        let (tx, rx) = mpsc::unbounded_channel();
        local::spawn(app.clone(), id.into(), &profile, rx, None, output).unwrap();
        manager.insert(SessionHandle {
            generation: token.clone(),
            info: SessionInfo {
                id: id.into(),
                profile_id: None,
                name: id.into(),
                kind: SessionKind::Local,
                protocol: "shell".into(),
                address: profile.address(),
                color: None,
                supports_remote_files: false,
                recording: None,
                legacy_algorithms: Vec::new(),
                shared_connection: false,
            },
            tx,
            encoding: encoding_rs::UTF_8,
            owner_thread: None,
        });
        let shell = Self {
            manager,
            id,
            token,
            received,
        };
        shell.read_through("\x1b]9;9;");
        manager
            .write_text(id, &format!("set ET_RECEIPT={id}\r"))
            .unwrap();
        shell
    }

    fn read_through(&self, marker: &str) -> String {
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut bytes = Vec::new();
        loop {
            let chunk = self
                .received
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|e| panic!("{} waiting for {marker:?}: {e}", self.id));
            bytes.extend(chunk);
            // ConPTY asks the attached terminal for its initial cursor position.
            if bytes.ends_with(b"\x1b[6n") {
                self.manager.write_text(self.id, "\x1b[1;1R").unwrap();
            }
            let text = String::from_utf8_lossy(&bytes);
            if text.contains(marker) {
                return text.into_owned();
            }
        }
    }

    fn recipient(&self) -> (String, String) {
        (self.id.into(), self.token.clone())
    }

    fn check(&self, expected: &str) {
        // This final command follows all prior writes to this shell. The
        // expanded receipt is both a liveness check and an ordering barrier.
        self.manager
            .write_text(self.id, "echo BEGIN-%ET_RECEIPT%-DONE\r")
            .unwrap();
        let text = self.read_through(&format!("BEGIN-{expected}-DONE"));
        assert!(!text.contains(&format!("BEGIN-{}-stale", self.id)));
        eprintln!("{} receipt: BEGIN-{expected}-DONE", self.id);
    }
}

#[test]
#[ignore = "opens three real Windows ConPTY shells"]
fn fixed_input_three_conpty() {
    use tauri::test::{mock_context, noop_assets};
    let app = tauri::Builder::default()
        .any_thread()
        .build(mock_context(noop_assets()))
        .unwrap();
    let manager = SessionManager::default();
    let a = Shell::open(app.handle(), &manager, "alpha");
    let b = Shell::open(app.handle(), &manager, "beta");
    let reviewed = [a.recipient(), b.recipient()];
    let late = Shell::open(app.handle(), &manager, "late");
    manager
        .write_fixed(&reviewed, "set ET_RECEIPT=%ET_RECEIPT%-fixed\r")
        .unwrap();
    let mut stale = reviewed;
    stale[1].1 = uuid::Uuid::new_v4().to_string();
    assert!(manager
        .write_fixed(&stale, "set ET_RECEIPT=%ET_RECEIPT%-stale\r")
        .is_err());
    a.check("alpha-fixed");
    b.check("beta-fixed");
    late.check("late");
}
