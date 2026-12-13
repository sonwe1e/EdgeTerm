use super::*;

#[tokio::test(flavor = "current_thread")]
async fn transfer_connection_failures_and_cancellation_have_end_events() {
    for tar_mode in [false, true] {
        for cancel in [false, true] {
            let root =
                std::env::temp_dir().join(format!("edgeterm-dial-log-{}", uuid::Uuid::new_v4()));
            let mut job = test_job(root.clone());
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let profile = &mut Arc::get_mut(&mut job).unwrap().profile;
            profile.host = Some("127.0.0.1".into());
            profile.port = Some(listener.local_addr().unwrap().port());
            // The peer either closes at once (a deterministic dial failure) or
            // stays open until the cancel lands; neither depends on which
            // input the profile is missing.
            profile.username = Some("fixture".into());
            let logs = root.join("logs");
            let (subscriber, guard) = crate::diagnostics::build(&logs).unwrap();
            {
                let _default = tracing::subscriber::set_default(subscriber);
                let dial = async {
                    if tar_mode {
                        tar::connect(&job).await.map(|_| ())
                    } else {
                        sftp::Remote::connect(&job).await.map(|_| ())
                    }
                };
                let result = if cancel {
                    let cancel_after_accept = async {
                        let (_stream, _) = listener.accept().await.unwrap();
                        job.control.set(2);
                    };
                    tokio::time::timeout(Duration::from_secs(3), async {
                        tokio::join!(dial, cancel_after_accept).0
                    })
                    .await
                    .unwrap()
                } else {
                    // A peer that accepts and then closes: the dial fails
                    // without waiting for a timeout or for a missing input.
                    let closes_at_once = async {
                        let _ = listener.accept().await;
                    };
                    tokio::time::timeout(Duration::from_secs(5), async {
                        tokio::join!(dial, closes_at_once).0
                    })
                    .await
                    .expect("a peer that closes at once must fail the dial")
                };
                assert!(result.is_err());
            }
            drop(guard);
            let content: String = std::fs::read_dir(&logs)
                .unwrap()
                .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap())
                .collect();
            let end = content
                .lines()
                .find(|line| line.contains("phase=\"end\""))
                .expect("transfer connection must end even on failure or cancellation");
            assert!(end.contains(&job.id));
            // A cancel is the user stopping, not a fault: it logs its own
            // outcome, and only a real failure reads as an error.
            let outcome = if cancel {
                "outcome=\"cancelled\""
            } else {
                "outcome=\"error\""
            };
            assert!(end.contains(outcome), "unexpected end event: {end}");
            assert!(end.contains("duration_ms="));
            if cancel {
                assert!(end.contains("transfer cancelled"));
            } else {
                // The reason is the peer's, not the profile's: what this covers
                // is that a failed dial still ends the transfer with an error.
                assert!(!end.contains("transfer cancelled"));
            }
            drop(job);
            std::fs::remove_dir_all(root).unwrap();
        }
    }
}

/// A job's terminal state only reached the UI. A user reporting "the transfer
/// failed" had no line in the diagnostics log about that transfer at all.
#[test]
fn a_finished_transfer_reaches_the_log() {
    let root = std::env::temp_dir().join(format!("edgeterm-job-log-{}", uuid::Uuid::new_v4()));
    let job = test_job(root.clone());
    let logs = root.join("logs");
    let (subscriber, guard) = crate::diagnostics::build(&logs).unwrap();
    {
        let _default = tracing::subscriber::set_default(subscriber);
        job.status("error", Some(Failure::network("connection reset by peer")));
        job.status("complete", None);
    }
    drop(guard);
    let content: String = std::fs::read_dir(&logs)
        .unwrap()
        .map(|entry| std::fs::read_to_string(entry.unwrap().path()).unwrap())
        .collect();
    assert!(
        content.contains(&job.id),
        "the job id must identify the lines: {content}"
    );
    assert!(content.contains("connection reset by peer"), "{content}");
    assert!(
        content.contains("ERROR"),
        "a failed job logs at error level: {content}"
    );
    assert!(content.contains("transfer complete"), "{content}");
    drop(job);
    std::fs::remove_dir_all(root).ok();
}
#[test]
fn shell_and_file_sessions_share_limits_and_target_locks() {
    let mut profile: SessionProfile = serde_json::from_value(
        serde_json::json!({"name":"test", "kind":"ssh", "host":"Example.COM", "username":"user"}),
    )
    .unwrap();
    let key = endpoint_key(&profile);
    profile.kind = SessionKind::Sftp;
    profile.host = Some("example.com".into());
    profile.port = Some(22);
    assert_eq!(key, endpoint_key(&profile));
    profile.kind = SessionKind::Ftp;
    assert_ne!(key, endpoint_key(&profile));
}
#[tokio::test]
async fn pause_interrupts_a_pending_operation_and_can_resume() {
    let control = Arc::new(Control::default());
    let running = control.clone();
    let task = tokio::spawn(async move {
        running
            .run(std::future::pending::<TransferResult<()>>())
            .await
    });
    tokio::task::yield_now().await;
    control.set(1);
    let result = tokio::time::timeout(Duration::from_millis(100), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(result.code, "paused");
    control.set(0);
    assert_eq!(control.run(async { Ok(7) }).await.unwrap(), 7);
}
#[test]
fn legacy_transfer_options_and_channel_limits() {
    let mut options: Options =
        serde_json::from_str(r#"{"files":8,"requests":32,"chunkKib":128}"#).unwrap();
    assert_eq!(options.sftp_channels, 1);
    for channels in 0..=5 {
        options.sftp_channels = channels;
        assert_eq!(options.validate().is_ok(), (1..=4).contains(&channels));
    }
}

#[test]
fn concurrency_has_a_fixed_upper_bound() {
    assert!(Options::default().validate().is_ok());
    assert!(Options {
        requests: 1000,
        ..Options::default()
    }
    .validate()
    .is_err());
    assert!(Options {
        files: 0,
        ..Options::default()
    }
    .validate()
    .is_err());
    assert!(Options {
        files: 33,
        ..Options::default()
    }
    .validate()
    .is_err());
    assert!(Options {
        files: 32,
        ..Options::default()
    }
    .validate()
    .is_ok());
}
#[test]
fn rate_limit_options_reject_out_of_range_and_default_to_unlimited() {
    assert!(Options::default().validate().is_ok());
    assert_eq!(Options::default().rate_limit_bps, 0);
    assert!(Options {
        rate_limit_bps: 1024,
        ..Options::default()
    }
    .validate()
    .is_ok());
    assert!(Options {
        rate_limit_bps: 1 << 30,
        ..Options::default()
    }
    .validate()
    .is_ok());
    for bad in [1u64, 1023, (1 << 30) + 1, u64::MAX] {
        assert!(Options {
            rate_limit_bps: bad,
            ..Options::default()
        }
        .validate()
        .is_err());
    }
    // A saved preference without the field keeps its concurrency and
    // picks up unlimited, rather than being rejected whole.
    let parsed: Options = serde_json::from_str(
        r#"{"requests":8,"chunkKib":64,"files":4,"durable":false,"tar":false}"#,
    )
    .unwrap();
    assert_eq!(parsed.rate_limit_bps, 0);
    assert!(parsed.validate().is_ok());
}

#[test]
fn pacer_bucket_charges_refunds_and_bounds_slices() {
    let pacer = Pacer::new(8192);
    // The bucket starts full: the whole burst (one second of budget)
    // is available, and taking from it is immediate.
    assert!(pacer.try_take(8192));
    // The next 8 KiB need a full second of refill.
    assert!(pacer.deficit(8192) >= Duration::from_millis(990));
    // A refund gives unused tokens back, capped at the burst size.
    pacer.refund(4096);
    assert!(pacer.try_take(4096));
    assert!(pacer.deficit(8192) >= Duration::from_millis(490));
    // Slices shrink to ~100 ms of budget under the caller's ceiling.
    assert_eq!(pacer.slice(128 * 1024), 819);
    assert_eq!(pacer.slice(500), 500);
    let fast = Pacer::new(64 * 1024 * 1024);
    assert_eq!(fast.slice(128 * 1024), 128 * 1024);
    // Zero rate never happens (construction clamps), but zero bytes
    // are free.
    assert!(pacer.try_take(0));
    // The burst allowance is capped at 1 MiB even for fast rates.
    assert_eq!(fast.burst(), 1024 * 1024);
    assert_eq!(pacer.burst(), 8192);
}

#[tokio::test]
async fn pace_wait_is_interrupted_by_pause_and_cancel() {
    // 2 KiB at 1 KiB/s with a 1 KiB burst: the first kilobyte runs at
    // once, the second has to wait a full second — a real wait the stop
    // signal must interrupt. The future is spawned and given time to
    // enter that wait first; a future that was never polled would prove
    // nothing, and an early return would fail the unwrap_err below.
    async fn interrupted(stop: u8, code: &str) {
        let pacer = Arc::new(Pacer::new(1024));
        let control = Arc::new(Control::default());
        let waiting = {
            let pacer = pacer.clone();
            let control = control.clone();
            tokio::spawn(async move { paced(&pacer, &control, 2048).await })
        };
        tokio::time::sleep(Duration::from_millis(100)).await;
        control.set(stop);
        let error = tokio::time::timeout(Duration::from_millis(250), waiting)
            .await
            .expect("the stop signal interrupts an ongoing pace wait")
            .unwrap()
            .unwrap_err();
        assert_eq!(error.code, code);
    }
    interrupted(1, "paused").await;
    interrupted(2, "cancelled").await;
    // No pacer configured: the unlimited path returns immediately.
    let unlimited = test_job_items(scratch(), Vec::new());
    tokio::time::timeout(Duration::from_millis(50), unlimited.pace(1024 * 1024))
        .await
        .expect("unlimited jobs never wait")
        .unwrap();
}

#[test]
fn paced_blocking_is_interrupted_by_cancel() {
    let pacer = Arc::new(Pacer::new(1024));
    let control = Arc::new(Control::default());
    // 2 KiB against a 1 KiB burst: the thread takes its burst at once
    // and then genuinely waits for the second.
    let waiter = {
        let pacer = pacer.clone();
        let control = control.clone();
        std::thread::spawn(move || paced_blocking(&pacer, &control, 2048))
    };
    std::thread::sleep(Duration::from_millis(100));
    control.set(2);
    let error = waiter.join().unwrap().unwrap_err();
    assert_eq!(error.code, "cancelled");
}

#[test]
fn journal_ids_reject_every_path_shape() {
    assert!(valid_journal_id("a"));
    assert!(valid_journal_id("0123456789abcdef0123456789abcdef"));
    assert!(valid_journal_id(&"x".repeat(100)));
    for bad in [
        "",
        ".",
        "..",
        "../x",
        "a/b",
        "a\\b",
        "/abs",
        "C:\\x",
        "a b",
        "a:b",
        &"x".repeat(101),
    ] {
        assert!(!valid_journal_id(bad), "{bad:?} must not be a journal id");
    }
}

#[test]
fn checkpoint_attribution_covers_planned_children_not_foreign_paths() {
    let folder = Item {
        local: "/src/dir".into(),
        remote: "/dst/dir".into(),
        upload: true,
        directory: true,
    };
    let file = Item {
        local: "/src/dir/a".into(),
        remote: "/dst/dir/a".into(),
        upload: true,
        directory: false,
    };
    // A planned child of the folder row, with the same relative path on
    // both sides. Local separators follow the host platform.
    assert!(checkpoint_belongs(&file, &[folder.clone()]));
    let windows = Item {
        local: "G:\\src\\dir\\a".into(),
        remote: "/dst/dir/a".into(),
        upload: true,
        directory: false,
    };
    let windows_folder = Item {
        local: "G:\\src\\dir".into(),
        remote: "/dst/dir".into(),
        upload: true,
        directory: true,
    };
    assert_eq!(
        checkpoint_belongs(&windows, &[windows_folder.clone()]),
        cfg!(windows),
        "backslashes separate local components only on Windows"
    );
    #[cfg(windows)]
    assert!(!checkpoint_belongs(
        &Item {
            local: "H:\\src\\dir\\a".into(),
            ..windows.clone()
        },
        &[windows_folder.clone()]
    ));
    let slash_file = Item {
        remote: "//dst//dir/a".into(),
        ..file.clone()
    };
    assert!(checkpoint_belongs(&file, &[slash_file]));
    assert!(!checkpoint_belongs(
        &Item {
            remote: "dst/dir/a".into(),
            ..file.clone()
        },
        &[file.clone()]
    ));
    // The folder row itself carries no checkpoint.
    let as_file = Item {
        local: "/src/dir".into(),
        remote: "/dst/dir".into(),
        upload: true,
        directory: false,
    };
    assert!(!checkpoint_belongs(&as_file, &[folder.clone()]));
    // A same-prefix sibling directory is not the folder.
    let sibling = Item {
        local: "/src/dir/other/x".into(),
        remote: "/dst/directory/x".into(),
        upload: true,
        directory: false,
    };
    let prefix_folder = Item {
        local: "/src/dir".into(),
        remote: "/dst/dir".into(),
        upload: true,
        directory: true,
    };
    assert!(!checkpoint_belongs(&sibling, &[prefix_folder]));
    // `..` never escapes the folder on either side.
    let escape_remote = Item {
        local: "/src/dir/a".into(),
        remote: "/dst/dir/../outside".into(),
        upload: true,
        directory: false,
    };
    assert!(!checkpoint_belongs(&escape_remote, &[folder.clone()]));
    let escape_local = Item {
        local: "/src/dir/../outside".into(),
        remote: "/dst/dir/a".into(),
        upload: true,
        directory: false,
    };
    assert!(!checkpoint_belongs(&escape_local, &[folder.clone()]));
    // A child whose relative paths differ between the sides is not a
    // planned child.
    let mismatched = Item {
        local: "/src/dir/x".into(),
        remote: "/dst/dir/y".into(),
        upload: true,
        directory: false,
    };
    assert!(!checkpoint_belongs(&mismatched, &[folder.clone()]));
    // Outside the folder, or the other direction: no.
    let outside = Item {
        local: "/etc/passwd".into(),
        remote: "/dst/dir/evil".into(),
        upload: true,
        directory: false,
    };
    assert!(!checkpoint_belongs(&outside, &[folder.clone()]));
    let download = Item {
        local: "/src/dir/a".into(),
        remote: "/dst/dir/a".into(),
        upload: false,
        directory: false,
    };
    assert!(!checkpoint_belongs(&download, &[folder]));
    // A file row matches only the exact remote — never a "child" of it.
    assert!(checkpoint_belongs(&file, &[file.clone()]));
    // The derived upload partial/backup paths — and nothing else.
    let key = "0123456789abcdef01234567";
    let cp = |temporary: String, backup: String| Checkpoint {
        key: key.into(),
        item: file.clone(),
        source: Signature {
            size: 0,
            modified: None,
            sample: local::digest(&[]),
        },
        original: None,
        temporary,
        backup,
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    assert!(checkpoint_paths_are_derived(&cp(
        "/dst/dir/.edgeterm-0123456789abcdef01234567.part".into(),
        "/dst/dir/.edgeterm-0123456789abcdef01234567.backup".into(),
    )));
    assert!(!checkpoint_paths_are_derived(&cp(
        "/etc/passwd".into(),
        "/dst/dir/.edgeterm-0123456789abcdef01234567.backup".into(),
    )));
    assert!(!checkpoint_paths_are_derived(&cp(
        "/dst/.edgeterm-0123456789abcdef01234567.part".into(),
        "/dst/.other.backup".into(),
    )));
}

/// A v2 journal on disk, the shape `start` writes, for recovery tests.
fn write_journal(root: &Path, id: &str, items: &[Item], rate_limit_bps: u64) {
    let directory = root.join(id);
    std::fs::create_dir_all(&directory).unwrap();
    local::save_json(
        &directory.join("job.json"),
        &serde_json::json!({
            "version": JOURNAL_VERSION,
            "id": id,
            "kind": "sftp",
            "endpoint": endpoint_key(&sftp_profile()),
            "host": "example.com",
            "port": 22,
            "username": "user",
            "jumpProfileId": null,
            "items": items,
            "options": {
                "requests": 8, "chunkKib": 64, "files": 4,
                "durable": false, "tar": false, "rateLimitBps": rate_limit_bps
            }
        }),
    )
    .unwrap();
}

fn sftp_profile() -> SessionProfile {
    serde_json::from_value(
        serde_json::json!({"name":"t", "kind":"sftp", "host":"example.com", "username":"user"}),
    )
    .unwrap()
}

fn sink() -> Channel<TransferProgress> {
    Channel::new(|_| Ok(()))
}

fn scratch() -> PathBuf {
    std::env::temp_dir().join(format!("edgeterm-journal-{}", uuid::Uuid::new_v4()))
}

#[test]
fn recovery_lists_reads_and_rebuilds_a_journal() {
    let root = scratch();
    let items = vec![Item {
        local: "/src/a".into(),
        remote: "/dst/a".into(),
        upload: true,
        directory: false,
    }];
    write_journal(&root, "recover-me-1", &items, 4096);
    // A real checkpoint for that item, saved through the production
    // serializer with the paths the engine derives.
    let key = checkpoint_key("recover-me-1", &items[0]);
    let cp = Checkpoint {
        key: key.clone(),
        item: items[0].clone(),
        source: Signature {
            size: 3,
            modified: None,
            sample: local::digest(b"abc"),
        },
        original: None,
        temporary: format!("/dst/.edgeterm-{key}.part"),
        backup: format!("/dst/.edgeterm-{key}.backup"),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    local::save_json(&root.join("recover-me-1").join(format!("{key}.json")), &cp).unwrap();
    // The engine freezes the expanded plan beside the journal before
    // the first byte moves; a claimable journal carries it.
    local::save_json(
        &root.join("recover-me-1").join("plan.json"),
        &serde_json::json!({ "items": items }),
    )
    .unwrap();

    let manager = Transfers::with_root(root.clone());
    let found = manager.discover();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].id, "recover-me-1");
    assert_eq!(found[0].kind.as_deref(), Some("sftp"));
    assert_eq!(found[0].items, 1);
    assert_eq!(found[0].checkpoints, 1);
    assert!(!found[0].unrecognized);

    let journal = manager.read_persisted("recover-me-1").unwrap();
    assert_eq!(journal.checkpoints.len(), 1);
    assert!(
        journal.plan.is_some(),
        "a journal with a saved plan carries it frozen"
    );
    // The pure rebuild — no launch, no dial: the adopt-to-completion
    // proof runs against a live local fixture in the FTP tests, and
    // against the dedicated OpenSSH fixture in the ignored set.
    let adopted = manager
        .rebuild(
            journal.id.clone(),
            "session-1".into(),
            journal.items,
            None,
            journal.options,
            sftp_profile(),
            Vec::new(),
            None,
            root.join("recover-me-1"),
            "a".into(),
            journal.checkpoints,
            sink(),
            None,
        )
        .unwrap();
    // The rebuilt job carries the saved checkpoint and its own pacer.
    assert!(adopted.checkpoint(&key).is_some());
    let pacer = adopted.pacer.as_ref().expect("rate limit builds a pacer");
    let rebuilt = manager
        .rebuild(
            "recover-me-2".into(),
            "session-2".into(),
            vec![items_default()],
            None,
            Options {
                rate_limit_bps: 4096,
                ..Options::default()
            },
            sftp_profile(),
            Vec::new(),
            None,
            root.join("recover-me-2"),
            "a".into(),
            HashMap::new(),
            sink(),
            None,
        )
        .unwrap();
    // Two jobs never share a budget: each rebuild builds its own pacer,
    // and an unlimited job builds none at all.
    assert!(!Arc::ptr_eq(pacer, rebuilt.pacer.as_ref().unwrap()));
    assert!(
        manager
            .rebuild(
                "recover-me-3".into(),
                "session-3".into(),
                vec![items_default()],
                None,
                Options::default(),
                sftp_profile(),
                Vec::new(),
                None,
                root.join("recover-me-3"),
                "a".into(),
                HashMap::new(),
                sink(),
                None,
            )
            .unwrap()
            .pacer
            .is_none(),
        "no limit, no pacer"
    );
    drop(adopted);
    drop(rebuilt);
    let _ = std::fs::remove_dir_all(&root);
}

fn items_default() -> Item {
    Item {
        local: "/s".into(),
        remote: "/d".into(),
        upload: true,
        directory: false,
    }
}

#[test]
fn recovery_refuses_foreign_checkpoints_and_keeps_files() {
    for case in ["foreign-item", "redirected-temporary"] {
        let root = scratch();
        let items = vec![Item {
            local: "/src/a".into(),
            remote: "/dst/a".into(),
            upload: true,
            directory: false,
        }];
        write_journal(&root, "recover-refuse", &items, 0);
        // Exercise the actual membership and path checks, not the earlier
        // refusal of a checkpoint whose plan is missing.
        local::save_json(
            &root.join("recover-refuse/plan.json"),
            &FrozenPlan { items: &items },
        )
        .unwrap();
        let key = checkpoint_key("recover-refuse", &items[0]);
        let foreign_item = Item {
            local: "/elsewhere".into(),
            remote: "/dst/a".into(),
            upload: true,
            directory: false,
        };
        let item = if case == "foreign-item" {
            foreign_item.clone()
        } else {
            items[0].clone()
        };
        let temporary = if case == "redirected-temporary" {
            "/etc/passwd".to_string()
        } else {
            format!("/dst/.edgeterm-{key}.part")
        };
        // The key still matches its own (possibly foreign) item, so the
        // refusal has to come from attribution, not the name check.
        let cp = Checkpoint {
            key: checkpoint_key("recover-refuse", &item),
            item,
            source: Signature {
                size: 0,
                modified: None,
                sample: local::digest(&[]),
            },
            original: None,
            temporary,
            backup: format!("/dst/.edgeterm-{key}.backup"),
            offset: 0,
            prefix_hash: local::digest(&[]),
            complete: false,
            committing: false,
            owns_temporary: true,
            owns_backup: false,
        };
        let path = root.join("recover-refuse").join(format!("{}.json", cp.key));
        local::save_json(&path, &cp).unwrap();
        let manager = Transfers::with_root(root.clone());
        let error = manager
            .read_persisted("recover-refuse")
            .err()
            .unwrap()
            .to_string();
        let reason = if case == "foreign-item" {
            "not a row"
        } else {
            "partial paths"
        };
        assert!(error.contains(reason), "{case}: {error}");
        // Refusal claims nothing: journal and checkpoint are still there.
        assert!(root.join("recover-refuse/job.json").exists());
        assert!(path.exists());
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[test]
fn recovery_round_trips_the_v2_plan_in_order_with_duplicates() {
    let root = scratch();
    let folder = Item {
        local: "/src".into(),
        remote: "/dst".into(),
        upload: true,
        directory: true,
    };
    let rows: Vec<_> = ["z", "子目录/b", "a", "z"]
        .into_iter()
        .map(|name| Item {
            local: format!("/src/{name}"),
            remote: format!("/dst/{name}"),
            upload: true,
            directory: false,
        })
        .collect();
    let job = test_job(root.clone());
    write_journal(&root, "journal", &[folder], 0);
    job.save_plan(&rows).unwrap();
    let encoded = std::fs::read(job.directory.join("plan.json")).unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&encoded).unwrap(),
        serde_json::json!({"items":rows})
    );
    let manager = Transfers::with_root(root.clone());
    assert_eq!(manager.read_persisted("journal").unwrap().plan, Some(rows));
    for invalid in ["{}", r#"{"items":null}"#, r#"{"items":[{}]}"#] {
        std::fs::write(job.directory.join("plan.json"), invalid).unwrap();
        assert!(manager.read_persisted("journal").is_err());
    }
    let _ = std::fs::remove_dir_all(root);
}

#[test]
#[ignore = "in-memory comparison of recovery lookups; run with --release --ignored --nocapture"]
fn benchmark_frozen_plan_membership() {
    let plan: Vec<_> = (0..10_000)
        .map(|n| Item {
            local: format!("project/src/file-{n:05}"),
            remote: format!("/dst/src/file-{n:05}"),
            upload: true,
            directory: false,
        })
        .collect();
    let checkpoints = plan.clone();
    for _ in 0..3 {
        let start = Instant::now();
        let scanned = checkpoints.iter().filter(|cp| plan.contains(cp)).count();
        let scan = start.elapsed();
        let start = Instant::now();
        let rows = plan.iter().collect::<std::collections::HashSet<_>>();
        let indexed = checkpoints.iter().filter(|cp| rows.contains(*cp)).count();
        let lookup = start.elapsed();
        assert_eq!(scanned, checkpoints.len());
        assert_eq!(indexed, scanned);
        eprintln!("10000 rows, membership only: scan={scan:?}, build and lookup={lookup:?}");
    }
}

#[test]
fn recovery_refuses_checkpoints_without_a_saved_plan() {
    let root = scratch();
    let items = vec![Item {
        local: "/src/a".into(),
        remote: "/dst/a".into(),
        upload: true,
        directory: false,
    }];
    write_journal(&root, "no-plan", &items, 0);
    let key = checkpoint_key("no-plan", &items[0]);
    let cp = Checkpoint {
        key: key.clone(),
        item: items[0].clone(),
        source: Signature {
            size: 3,
            modified: None,
            sample: local::digest(b"abc"),
        },
        original: None,
        temporary: format!("/dst/.edgeterm-{key}.part"),
        backup: format!("/dst/.edgeterm-{key}.backup"),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    let path = root.join("no-plan").join(format!("{key}.json"));
    local::save_json(&path, &cp).unwrap();
    let manager = Transfers::with_root(root.clone());
    // A checkpoint with no frozen plan cannot show what the
    // interrupted run actually transferred: refuse, claim nothing.
    assert!(manager.read_persisted("no-plan").is_err());
    assert!(root.join("no-plan/job.json").exists());
    assert!(path.exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn adopt_without_a_saved_plan_replans_instead_of_running_top_level_rows() {
    let root = scratch();
    let items = vec![Item {
        local: "/src".into(),
        remote: "/dst".into(),
        upload: true,
        directory: true,
    }];
    // Interrupted before planning: a journal with no plan.json and no
    // checkpoints. Its top-level folder row must never run as though
    // it were a plan of files — recovery re-plans from the items.
    write_journal(&root, "no-plan-replan", &items, 0);
    let manager = Transfers::with_root(root.clone());
    let journal = manager.read_persisted("no-plan-replan").unwrap();
    assert!(journal.plan.is_none(), "no plan.json means no frozen plan");
    // Exercise adopt's constructor without dialing a public host.
    manager.cancel("no-plan-replan");
    let job = manager
        .adopt(
            None,
            journal,
            "s".into(),
            sftp_profile(),
            Vec::new(),
            None,
            sink(),
        )
        .unwrap();
    assert!(
        job.plan.lock().is_none(),
        "the rebuilt job must re-plan, not run folder rows as a plan"
    );
    manager.stop_test_workers().await;
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn recovery_accepts_empty_frozen_plans_and_refuses_plan_io_errors() {
    let root = scratch();
    let items = vec![Item {
        local: "/empty".into(),
        remote: "/empty".into(),
        upload: true,
        directory: true,
    }];
    write_journal(&root, "empty-plan", &items, 0);
    let plan = root.join("empty-plan/plan.json");
    local::save_json(&plan, &serde_json::json!({"items":[]})).unwrap();
    let manager = Transfers::with_root(root.clone());
    assert_eq!(
        manager.read_persisted("empty-plan").unwrap().plan,
        Some(vec![])
    );
    std::fs::remove_file(&plan).unwrap();
    std::fs::create_dir(&plan).unwrap();
    assert!(manager
        .read_persisted("empty-plan")
        .err()
        .unwrap()
        .to_string()
        .contains("cannot read the transfer plan"));
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn recovery_refuses_a_journal_copied_under_another_id() {
    let root = scratch();
    write_journal(&root, "original", &[items_default()], 0);
    std::fs::rename(root.join("original"), root.join("copied")).unwrap();
    let manager = Transfers::with_root(root.clone());
    assert!(manager.read_persisted("copied").is_err());
    assert!(root.join("copied/job.json").exists());
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn recovery_refuses_unrecognized_journals_and_corrupt_files() {
    let root = scratch();
    // No version marker: listed as unrecognized, never adopted.
    let legacy = root.join("legacy-dir");
    std::fs::create_dir_all(&legacy).unwrap();
    std::fs::write(legacy.join("job.json"), r#"{"id":"legacy-dir","items":[]}"#).unwrap();
    let manager = Transfers::with_root(root.clone());
    let found = manager.discover();
    assert_eq!(found.len(), 1);
    assert!(found[0].unrecognized);
    assert_eq!(found[0].name, "Unrecognized journal");
    assert!(manager.read_persisted("legacy-dir").is_err());
    // A v2 journal whose checkpoint is corrupt JSON.
    let items = vec![Item {
        local: "/s".into(),
        remote: "/d".into(),
        upload: true,
        directory: false,
    }];
    write_journal(&root, "corrupt-cp", &items, 0);
    let key = checkpoint_key("corrupt-cp", &items[0]);
    std::fs::write(
        root.join("corrupt-cp").join(format!("{key}.json")),
        "{not json",
    )
    .unwrap();
    assert!(manager.read_persisted("corrupt-cp").is_err());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn discard_only_removes_valid_journal_directories() {
    let root = scratch();
    std::fs::create_dir_all(root.join("keep-me")).unwrap();
    std::fs::write(root.join("sentinel"), b"do not delete").unwrap();
    let manager = Transfers::with_root(root.clone());
    for bad in ["", ".", "..", "../keep-me", "/etc", "sub/dir", "a\\b"] {
        assert!(manager.discard_persisted(bad).is_err(), "{bad:?}");
    }
    // Nothing outside a valid id was touched.
    assert!(root.join("sentinel").exists());
    assert!(root.join("keep-me").exists());
    assert!(manager.discard_persisted("missing").is_err());
    manager.discard_persisted("keep-me").unwrap();
    assert!(!root.join("keep-me").exists());
    assert!(root.join("sentinel").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn discard_refuses_a_symlinked_journal_directory() {
    let root = scratch();
    let real = std::env::temp_dir().join(format!("real-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&real).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    std::os::unix::fs::symlink(&real, root.join("linked")).unwrap();
    let manager = Transfers::with_root(root.clone());
    assert!(manager.discard_persisted("linked").is_err());
    assert!(manager.read_persisted("linked").is_err());
    assert!(manager.discover().is_empty());
    assert!(real.exists(), "the link target must survive");
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&real);
}

#[cfg(windows)]
#[test]
fn discard_refuses_a_junction_journal_directory() {
    let root = scratch();
    let real = std::env::temp_dir().join(format!("real-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&real).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    let status = std::process::Command::new("cmd")
        .args(["/c", "mklink", "/J"])
        .arg(root.join("linked"))
        .arg(&real)
        .output()
        .expect("mklink /J needs no privilege");
    assert!(status.status.success(), "junction creation failed");
    let manager = Transfers::with_root(root.clone());
    assert!(manager.discard_persisted("linked").is_err());
    assert!(manager.read_persisted("linked").is_err());
    assert!(manager.discover().is_empty());
    assert!(real.exists(), "the junction target must survive");
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&real);
}

#[test]
fn adopt_rejects_endpoint_and_kind_mismatches() {
    let root = scratch();
    let items = vec![Item {
        local: "/s".into(),
        remote: "/d".into(),
        upload: true,
        directory: false,
    }];
    write_journal(&root, "mismatch", &items, 0);
    let manager = Transfers::with_root(root.clone());
    let journal = manager.read_persisted("mismatch").unwrap();
    let mut other_host = sftp_profile();
    other_host.host = Some("elsewhere.example".into());
    assert!(manager
        .adopt(
            None,
            journal.clone(),
            "s".into(),
            other_host,
            Vec::new(),
            None,
            sink()
        )
        .is_err());
    let mut ftp = sftp_profile();
    ftp.kind = SessionKind::Ftp;
    assert!(manager
        .adopt(None, journal, "s".into(), ftp, Vec::new(), None, sink())
        .is_err());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn discover_skips_jobs_live_in_this_run() {
    let root = scratch();
    let items = vec![Item {
        local: "/s".into(),
        remote: "/d".into(),
        upload: true,
        directory: false,
    }];
    write_journal(&root, "live-job", &items, 0);
    let manager = Transfers::with_root(root.clone());
    assert!(manager
        .discover()
        .iter()
        .any(|found| found.id == "live-job"));
    // A job under that id in memory hides it from the list — built via
    // `rebuild` so no second journal directory appears beside it.
    let job = manager
        .rebuild(
            "live-job".into(),
            "s".into(),
            items,
            None,
            Options::default(),
            sftp_profile(),
            Vec::new(),
            None,
            root.join("live-job"),
            "d".into(),
            HashMap::new(),
            sink(),
            None,
        )
        .unwrap();
    manager.jobs.lock().insert("live-job".into(), job);
    assert!(manager
        .discover()
        .iter()
        .all(|found| found.id != "live-job"));
    assert!(manager.read_persisted("live-job").is_err());
    assert!(manager.discard_persisted("live-job").is_err());
    let _ = std::fs::remove_dir_all(&root);
}

/// A job inserted straight into the manager (no worker launched), beside the
/// journal a real run would leave: identity, frozen plan and one checkpoint
/// file. `rebuild` is the production constructor, so the job owns exactly
/// the directory `dismiss` is expected to remove.
fn stopped_job(manager: &Transfers, root: &Path, id: &str) -> Arc<Job> {
    let items = vec![Item {
        local: "/src/a".into(),
        remote: "/dst/a".into(),
        upload: true,
        directory: false,
    }];
    write_journal(root, id, &items, 0);
    let key = checkpoint_key(id, &items[0]);
    std::fs::write(root.join(id).join(format!("{key}.json")), b"{}").unwrap();
    local::save_json(
        &root.join(id).join("plan.json"),
        &serde_json::json!({ "items": items }),
    )
    .unwrap();
    let job = manager
        .rebuild(
            id.into(),
            "s".into(),
            items,
            None,
            Options::default(),
            sftp_profile(),
            Vec::new(),
            None,
            root.join(id),
            "a".into(),
            HashMap::new(),
            sink(),
            None,
        )
        .unwrap();
    manager.jobs.lock().insert(id.into(), job.clone());
    job
}

#[test]
fn dismiss_clears_a_failed_job_and_its_local_journal() {
    let root = scratch();
    let manager = Transfers::with_root(root.clone());
    let job = stopped_job(&manager, &root, "failed-job");
    job.status("error", Some(Failure::network("connection reset")));
    assert!(root.join("failed-job").join("job.json").exists());
    assert!(root.join("failed-job").join("plan.json").exists());

    manager.control("failed-job", "dismiss").unwrap();
    assert!(!manager.jobs.lock().contains_key("failed-job"));
    // The whole journal goes: identity, plan and checkpoints. A leftover
    // directory would surface later as an unrecognized recovery entry.
    assert!(
        !root.join("failed-job").exists(),
        "the journal directory is removed whole"
    );
    assert!(
        manager.discover().is_empty(),
        "no ghost recovery entry survives"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn dismiss_refuses_a_job_that_is_still_running() {
    let root = scratch();
    let manager = Transfers::with_root(root.clone());
    let job = stopped_job(&manager, &root, "running-job");
    // A running job that reports a failure keeps its worker; clearing it must
    // not race that worker or orphan partial files it may still be writing.
    job.status("error", Some(Failure::network("connection reset")));
    job.active.store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(manager.control("running-job", "dismiss").is_err());
    assert!(manager.jobs.lock().contains_key("running-job"));
    assert!(root.join("running-job").exists());

    // Once the job has stopped, the same record clears.
    job.active.store(false, std::sync::atomic::Ordering::SeqCst);
    manager.control("running-job", "dismiss").unwrap();
    assert!(!manager.jobs.lock().contains_key("running-job"));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn dismiss_keeps_a_cancelled_cleanup_retry_and_still_clears_finished_jobs() {
    let root = scratch();
    let manager = Transfers::with_root(root.clone());

    // Cancelling cleans remote partials; when that cleanup itself failed the
    // job still owns them, so its record stays until cleanup is retried.
    let cleanup_failed = stopped_job(&manager, &root, "cleanup-failed");
    cleanup_failed.status(
        "cancelled",
        Some(Failure::network("cannot remove the partial")),
    );
    assert!(manager.control("cleanup-failed", "dismiss").is_err());
    assert!(manager.jobs.lock().contains_key("cleanup-failed"));

    // A completed job and a cancelled job whose cleanup succeeded clear
    // exactly as before.
    let done = stopped_job(&manager, &root, "done-job");
    done.status("complete", None);
    manager.control("done-job", "dismiss").unwrap();
    assert!(!manager.jobs.lock().contains_key("done-job"));

    let cancelled = stopped_job(&manager, &root, "cancelled-job");
    cancelled.status("cancelled", None);
    manager.control("cancelled-job", "dismiss").unwrap();
    assert!(!manager.jobs.lock().contains_key("cancelled-job"));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn one_partial_the_os_will_not_release_does_not_strand_the_rest() {
    let item = Item {
        local: "/tmp/a.part".into(),
        remote: "/dst/a".into(),
        upload: false,
        directory: false,
    };
    let checkpoint = |temporary: &str| Checkpoint {
        key: "0123456789abcdef01234567".into(),
        item: item.clone(),
        source: Signature {
            size: 0,
            modified: None,
            sample: local::digest(&[]),
        },
        original: None,
        temporary: temporary.into(),
        backup: String::new(),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    let (cleaned, failed) = crate::file_transfer::sftp::remove_local_partials(
        vec![checkpoint("/tmp/stuck.part"), checkpoint("/tmp/gone.part")],
        |path| {
            if path.to_string_lossy().contains("stuck") {
                // Held open by another process, or not ours to delete.
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "held open",
                ))
            } else {
                Err(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "already gone",
                ))
            }
        },
    );
    // One failure is reported, but it does not stop the batch: the second
    // checkpoint is cleaned, and only the first still claims its partial.
    assert_eq!(failed, 1);
    assert_eq!(cleaned.len(), 1);
    assert_eq!(cleaned[0].temporary, "/tmp/gone.part");
    assert!(!cleaned[0].owns_temporary);
}

#[test]
fn a_batch_stuck_locally_and_failing_remotely_reports_both() {
    use crate::file_transfer::sftp::combine_cleanup;
    use crate::file_transfer::types::Failure;

    assert!(combine_cleanup(0, Ok(())).is_ok());

    // Local leftovers alone.
    let local_only = combine_cleanup(2, Ok(())).unwrap_err().to_string();
    assert!(local_only.contains("2 local partial"), "{local_only}");

    // A remote failure alone keeps its own message untouched.
    let remote_only = combine_cleanup(0, Err(Failure::local("remote gone")))
        .unwrap_err()
        .to_string();
    assert!(remote_only.contains("remote gone"), "{remote_only}");
    assert!(!remote_only.contains("local partial"), "{remote_only}");

    // Both: the remote reason survives and the local count is still named.
    let both = combine_cleanup(1, Err(Failure::local("remote gone")))
        .unwrap_err()
        .to_string();
    assert!(both.contains("remote gone"), "{both}");
    assert!(both.contains("1 local partial"), "{both}");
}

#[tokio::test]
async fn cleanup_removes_a_downloads_local_partial() {
    let root = scratch();
    let manager = Transfers::with_root(root.clone());
    let job = stopped_job(&manager, &root, "cleanup-local");
    let partial = root.join("partial.part");
    std::fs::write(&partial, b"half a file").unwrap();
    let item = Item {
        local: "/local/report.txt".into(),
        remote: "/remote/report.txt".into(),
        upload: false,
        directory: false,
    };
    let cp = Checkpoint {
        key: "k1".into(),
        item,
        source: Signature {
            size: 0,
            modified: None,
            sample: local::digest(&[]),
        },
        original: None,
        temporary: partial.to_string_lossy().into(),
        backup: String::new(),
        offset: 0,
        prefix_hash: local::digest(&[]),
        complete: false,
        committing: false,
        owns_temporary: true,
        owns_backup: false,
    };
    job.checkpoints.lock().insert("k1".into(), cp);

    // The wiring, not just the helper: a cancelled download's partial is removed
    // and the journal stops claiming it.
    sftp::cleanup(&job).await.unwrap();

    assert!(!partial.exists(), "the local partial is gone");
    assert!(!job.checkpoints.lock()["k1"].owns_temporary);
    let _ = std::fs::remove_dir_all(&root);
}

/// A journal row keeps the path the user typed while every planned path has
/// been through the engine's parent canonicalization. Comparing the raw
/// components refused the whole journal when the two spellings differed, so an
/// interrupted folder transfer could not be claimed at all.
#[test]
fn a_planned_child_belongs_to_a_root_written_otherwise() {
    // Windows only: the fixture relies on a path keeping its meaning in another
    // case, which is exactly the difference the engine's canonicalization
    // removes and a raw component comparison does not.
    #[cfg(not(windows))]
    return;
    #[cfg(windows)]
    {
        let root = std::env::temp_dir().join(format!(
            "EDGETERM-JOURNAL-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let folder = root.join("dir");
        std::fs::create_dir_all(&folder).unwrap();

        // What the user typed keeps the case they typed; every planned path has
        // been through the engine's canonicalization, which comes back in the
        // disk's own case.
        let typed = folder.to_string_lossy().to_lowercase();
        let child = local::normalize(&folder.join("child.txt").to_string_lossy()).unwrap();
        assert_ne!(
            typed, child,
            "the fixture needs two spellings of the same folder"
        );

        let row = Item {
            local: typed.clone(),
            remote: "/site".into(),
            upload: true,
            directory: true,
        };
        let planned = Item {
            local: child,
            remote: "/site/child.txt".into(),
            upload: true,
            directory: false,
        };
        assert!(super::checkpoint_belongs(&planned, &[row.clone()]));

        // A sibling folder is still not covered.
        let elsewhere = Item {
            local: format!("{typed}-other"),
            remote: "/site".into(),
            upload: true,
            directory: true,
        };
        assert!(!super::checkpoint_belongs(&planned, &[elsewhere]));

        std::fs::remove_dir_all(&root).unwrap();
    }
}

/// Two sessions to the same server write the same file, whether they went
/// direct or through a jump host and whoever they signed in as: one lock has to
/// cover both, or two jobs commit over each other.
#[test]
fn the_target_lock_ignores_the_route_to_the_server() {
    let item = Item {
        local: "C:/tmp/a.txt".into(),
        remote: "/srv/a.txt".into(),
        upload: true,
        directory: false,
    };
    let mut direct = sftp_profile();
    // Spelling of the host must not split the lock either.
    direct.host = Some("Example.COM ".into());
    direct.port = Some(22);
    let mut routed = direct.clone();
    routed.jump_profile_id = Some("jump-1".into());
    routed.username = Some("other-user".into());

    assert_eq!(
        super::target_key(&direct, &item),
        super::target_key(&routed, &item)
    );

    // A different server, port or path is a different file.
    let mut elsewhere = direct.clone();
    elsewhere.host = Some("other.example.com".into());
    assert_ne!(
        super::target_key(&direct, &item),
        super::target_key(&elsewhere, &item)
    );
    let mut other_port = direct.clone();
    other_port.port = Some(2222);
    assert_ne!(
        super::target_key(&direct, &item),
        super::target_key(&other_port, &item)
    );
    let other_path = Item {
        remote: "/srv/b.txt".into(),
        ..item.clone()
    };
    assert_ne!(
        super::target_key(&direct, &item),
        super::target_key(&direct, &other_path)
    );
}

/// The folder's own name is the one component \`normalize\` leaves alone: it
/// canonicalizes the parent only. A journal row that spells the folder itself
/// in another case (or through a junction or short name) still names the same
/// folder, so the planned child belongs to it.
#[test]
fn a_planned_child_belongs_to_a_root_whose_own_name_is_written_otherwise() {
    #[cfg(not(windows))]
    return;
    #[cfg(windows)]
    {
        let root = std::env::temp_dir().join(format!(
            "EDGETERM-JOURNAL-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let folder = root.join("MixedCase");
        std::fs::create_dir_all(&folder).unwrap();

        // The row keeps the folder in another case; the planned path has been
        // through the engine and carries the real one.
        let typed = folder.to_string_lossy().to_lowercase();
        let child = local::normalize(&folder.join("child.txt").to_string_lossy()).unwrap();
        assert!(typed.ends_with("mixedcase"), "the final component differs");

        let row = Item {
            local: typed.clone(),
            remote: "/site".into(),
            upload: true,
            directory: true,
        };
        let planned = Item {
            local: child,
            remote: "/site/child.txt".into(),
            upload: true,
            directory: false,
        };
        assert!(super::checkpoint_belongs(&planned, &[row.clone()]));

        let elsewhere = Item {
            local: format!("{typed}-other"),
            remote: "/site".into(),
            upload: true,
            directory: true,
        };
        assert!(!super::checkpoint_belongs(&planned, &[elsewhere]));

        std::fs::remove_dir_all(&root).unwrap();
    }
}
