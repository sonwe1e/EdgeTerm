//! Publication experiments against the SFTP wire fixture and real local disk.
use super::*;
use crate::file_transfer::{journal_json, test_job_items, Transfers};

tokio::task_local! { static STOP: String; }

pub(crate) fn interrupt_at(point: &str) {
    if STOP
        .try_with(|requested| requested == point)
        .unwrap_or(false)
    {
        // No unwinding or cleanup of the transfer. Only the isolated child opts in.
        std::process::exit(75);
    }
}

async fn upload_fixture(server: Server) -> Fixture {
    let mut f = Fixture::new(server).await;
    Arc::get_mut(&mut f.remote)
        .unwrap()
        .extensions
        .insert("posix-rename@openssh.com".into(), "1".into());
    f
}

/// Characterize the old behavior separately. A future conflict is acceptable
/// only if the concurrent writer's bytes actually survive.
#[tokio::test]
async fn existing_target_races() {
    for late in [false, true] {
        let original = payload(1024 * 1024);
        let mut edited = original.clone();
        edited[512 * 1024] ^= 1;
        let edit = ("/target".to_string(), edited.clone());
        let f = upload_fixture(Server {
            files: HashMap::from([("/target".into(), original)]),
            // mtime is fixed in the fixture. The middle byte falls outside
            // both samples, regardless of which read the server sees first.
            replace_after_read: (!late).then_some(edit.clone()),
            appear_before_rename: late.then_some(edit),
            ..Default::default()
        })
        .await;
        let result = copy(
            &f.job(),
            &f.remote,
            f.upload(b"mine"),
            4,
            &Semaphore::new(2),
        )
        .await;
        let server = f.state.lock();
        assert!(server.replace_after_read.is_none() && server.appear_before_rename.is_none());
        let preserved = match result {
            Ok(()) => {
                assert_eq!(server.files["/target"], b"mine");
                false
            }
            Err(error) => {
                assert_eq!(error.code, "conflict");
                assert!(server.files["/target"] == edited);
                true
            }
        };
        eprintln!("existing target: late={late}, concurrent edit preserved={preserved}");
    }
}

/// Prototype restricted to a fresh single-file job with a private subsystem.
/// Freeze a sibling path in the regular plan. Refuse to copy without proof
/// that planning saw it absent, so an existing sibling can never become an
/// overwrite. A late collision still has to pass plain SFTP rename.
async fn keep_both(f: &Fixture) -> TransferResult<()> {
    let mut item = f.upload(b"mine");
    item.remote.push_str(".incoming");
    let job = test_job_items(f.root.clone(), vec![item]);
    let files = plan(&job, &f.remote).await?;
    if !f.remote.listing_shows_absent(&files[0].remote) {
        return Err(Failure::conflict("cannot reserve sibling"));
    }
    copy_files(&job, &f.remote, files).await
}

#[tokio::test]
async fn keep_both_preserves_concurrent_edits_and_rejects_collisions() {
    for collision in ["none", "before-plan", "at-rename"] {
        let sibling = "/target.incoming";
        let mut server = Server {
            files: HashMap::from([("/target".into(), b"original".to_vec())]),
            ..Default::default()
        };
        if collision == "before-plan" {
            server.files.insert(sibling.into(), b"other".to_vec());
        } else {
            server.appear_before_rename = Some(if collision == "at-rename" {
                (sibling.into(), b"other".to_vec())
            } else {
                ("/target".into(), b"edited".to_vec())
            });
        }
        let f = upload_fixture(server).await;
        let result = keep_both(&f).await;
        assert_eq!(f.count("posix-rename@openssh.com"), 0);
        let server = f.state.lock();
        assert!(server.appear_before_rename.is_none());
        if collision == "none" {
            result.unwrap();
            assert_eq!(server.files["/target"], b"edited");
            assert_eq!(server.files[sibling], b"mine");
        } else {
            assert_eq!(result.unwrap_err().code, "conflict");
            assert_eq!(server.files["/target"], b"original");
            assert_eq!(server.files[sibling], b"other");
        }
    }
}

const JOB: &str = "publication-download";
const CHILD: &str = "EDGETERM_TEST_DOWNLOAD_STOP";
const SIZE: usize = 4 * 1024 * 1024 + 91;

async fn download_fixture() -> Fixture {
    Fixture::new(Server {
        files: HashMap::from([("/source".into(), payload(SIZE))]),
        ..Default::default()
    })
    .await
}

#[tokio::test]
#[ignore = "child of download_process_recovery"]
async fn download_child() {
    let Ok(point) = std::env::var(CHILD) else {
        return;
    };
    let root = std::env::current_dir().unwrap();
    let journals = root.join("journals");
    std::fs::create_dir(&journals).unwrap();
    let item = Item {
        local: root.join("target").to_string_lossy().into(),
        remote: "/source".into(),
        upload: false,
        directory: false,
    };
    let f = download_fixture().await;
    let job = named_job(&journals, JOB, vec![item]);
    std::fs::create_dir(&job.directory).unwrap();
    local::save_json(
        &job.directory.join("job.json"),
        &journal_json(JOB, &job.profile, &job.items, &job.options),
    )
    .unwrap();
    let files = plan(&job, &f.remote).await.unwrap();
    STOP.scope(point, copy_files(&job, &f.remote, files))
        .await
        .unwrap();
    panic!("child missed the requested interruption");
}

#[tokio::test]
async fn download_process_recovery() {
    for point in ["prefix", "before-rename", "after-rename"] {
        let f = download_fixture().await;
        let target = f.root.join("target");
        std::fs::write(&target, b"original").unwrap();
        let module = module_path!().split_once("::").unwrap().1;
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", &format!("{module}::download_child")])
            .current_dir(&f.root)
            // Include the child's own fixture in the parent's scratch cleanup.
            .env("TMPDIR", &f.root)
            .env("TMP", &f.root)
            .env("TEMP", &f.root)
            .env(CHILD, point)
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(75), "{point}: child did not interrupt");

        let root = f.root.join("journals");
        let manager = Transfers::with_root(root.clone());
        assert!(manager
            .discover()
            .iter()
            .any(|j| j.id == JOB && !j.unrecognized));
        let journal = manager.read_persisted(JOB).unwrap();
        assert_eq!(journal.checkpoints.len(), 1);
        let cp = journal.checkpoints.values().next().unwrap();
        assert!(!cp.complete);
        assert_eq!(cp.committing, point != "prefix");
        let expected = payload(SIZE);
        let partial = PathBuf::from(&cp.temporary);
        if point == "after-rename" {
            assert!(!partial.exists());
            assert!(std::fs::read(&target).unwrap() == expected);
        } else {
            assert_eq!(std::fs::read(&target).unwrap(), b"original");
            let offset = cp.offset as usize;
            assert!(offset > 0 && offset <= SIZE);
            assert_eq!(offset < SIZE, point == "prefix");
            assert!(std::fs::read(&partial).unwrap() == expected[..offset]);
        }
        let resumed = manager
            .rebuild(
                journal.id,
                "session".into(),
                journal.items,
                journal.plan,
                journal.options,
                job_profile(),
                Vec::new(),
                None,
                root.join(JOB),
                "target".into(),
                journal.checkpoints,
                tauri::ipc::Channel::new(|_| Ok(())),
                None,
            )
            .unwrap();
        let files = plan(&resumed, &f.remote).await.unwrap();
        copy_files(&resumed, &f.remote, files).await.unwrap();
        assert!(std::fs::read(&target).unwrap() == expected, "{point}");
        assert!(!partial.exists());
        assert!(manager
            .read_persisted(JOB)
            .unwrap()
            .checkpoints
            .values()
            .any(|cp| cp.complete));
        eprintln!("{point}: recovered and checked {SIZE} bytes");
    }
}
