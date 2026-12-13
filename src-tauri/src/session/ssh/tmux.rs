//! Only named shells on EdgeTerm's own tmux socket. Never type a bootstrap
//! command through a PTY: an agent may already be reading that stream.
use super::{AppError, Arc, Duration, Result, SharedTransport};

#[derive(serde::Deserialize)]
pub struct TmuxTarget {
    pub name: String,
    pub create: bool,
}

fn valid_name(name: &str) -> bool {
    (1..=48).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

impl TmuxTarget {
    pub fn validate(&self) -> Result<()> {
        if !valid_name(&self.name) {
            return Err(AppError::new("invalid persistent terminal name"));
        }
        Ok(())
    }

    pub(super) fn command(&self) -> Result<String> {
        self.validate()?;
        // Exact match only: a vanished "work" must never resolve to "work2".
        // Do not detach clients on other devices or replace a lost session.
        let action = if self.create {
            "new-session -s "
        } else {
            "attach-session -t ="
        };
        // Enable modified keys for Pi on our own server. Older tmux versions
        // silently ignore unknown options with -q. Keep a user's later changes.
        let keys = if self.create {
            " ';' set-option -sq extended-keys on ';' set-option -sq extended-keys-format csi-u"
        } else {
            ""
        };
        Ok(format!(
            "exec tmux -u -L edgeterm -f /dev/null {action}{}{keys}",
            self.name
        ))
    }
}

#[derive(serde::Serialize, Debug)]
#[cfg_attr(feature = "bindings", derive(specta::Type))]
pub struct TmuxSession {
    pub name: String,
    pub attached: bool,
    pub program: String,
}

// A missing socket is normal before the first session or after the last exit.
// Keep permission failures distinct from an empty list.
const LIST: &str = r#"
command -v tmux >/dev/null 2>&1 || { echo ET_NO_TMUX; exit 0; }
out=$(LC_ALL=C tmux -L edgeterm list-sessions -F 'ET #{session_name} #{session_attached} #{pane_current_command}' 2>&1) || {
    case "$out" in
        *"No such file or directory"*|*"no server running"*|*"no sessions"*) echo ET_EMPTY; exit 0 ;;
        *) printf '%s\n' "$out"; exit 1 ;;
    esac
}
printf '%s\n' "$out"
"#;

pub async fn persistent_sessions(
    transport: Arc<SharedTransport>,
) -> Result<Option<Vec<TmuxSession>>> {
    let out = crate::session::exec::run(
        transport,
        LIST,
        &crate::file_transfer::Control::default(),
        32768,
        Duration::from_secs(8),
    )
    .await?;
    parse_list(&out)
}

fn parse_list(out: &str) -> Result<Option<Vec<TmuxSession>>> {
    let mut sessions = Vec::new();
    let mut recognized = false;
    for line in out.lines() {
        if line == "ET_NO_TMUX" {
            return Ok(None);
        }
        if line == "ET_EMPTY" {
            return Ok(Some(Vec::new()));
        }
        let Some(row) = line.strip_prefix("ET ") else {
            continue;
        };
        recognized = true;
        let mut fields = row.split_ascii_whitespace();
        let Some(name) = fields.next().filter(|name| valid_name(name)) else {
            continue;
        };
        let Some(count) = fields.next().and_then(|n| n.parse::<u32>().ok()) else {
            continue;
        };
        let program = fields
            .next()
            .unwrap_or_default()
            .chars()
            .filter(|c| c.is_ascii_graphic())
            .take(64)
            .collect();
        sessions.push(TmuxSession {
            name: name.into(),
            attached: count > 0,
            program,
        });
    }
    if !recognized {
        return Err(AppError::new(
            "unexpected response listing persistent terminals",
        ));
    }
    Ok(Some(sessions))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tmux_commands_only_target_exact_literal_names() {
        for name in [
            "",
            "a;exit",
            "a:b",
            "a b",
            "a\nb",
            "a*",
            "-a",
            "$(id)",
            &"x".repeat(49),
        ] {
            assert!(TmuxTarget {
                name: name.into(),
                create: true
            }
            .command()
            .is_err());
        }
        let mut target = TmuxTarget {
            name: "pi-dev_1".into(),
            create: false,
        };
        assert!(target
            .command()
            .unwrap()
            .ends_with(" attach-session -t =pi-dev_1"));
        target.create = true;
        assert!(target
            .command()
            .unwrap()
            .contains(" new-session -s pi-dev_1 ';' set-option -sq extended-keys on"));
    }

    #[test]
    fn tmux_listing_distinguishes_missing_tool_and_detached_shells() {
        assert!(parse_list("ET_NO_TMUX\n").unwrap().is_none());
        assert!(parse_list("ET_EMPTY\n").unwrap().unwrap().is_empty());
        assert!(parse_list("unexpected banner").is_err());
        let rows = parse_list("banner\nET pi 0 node\nET build 2 opencode\nET a:b 0 sh\n")
            .unwrap()
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert!(!rows[0].attached);
        assert!(rows[1].attached);
        assert_eq!(rows[1].program, "opencode");
    }
}
