import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { commands, type GitAction, type GitStatus, type GitTarget } from "../../bindings";
import { errorText } from "../../errorInfo";
import { useT } from "../../useT";
import { Icon } from "../icons";
import { ModalDialog } from "../ModalDialog";

interface Props {
  target: GitTarget;
  status: GitStatus;
  busy: boolean;
  error: string | null;
  onAction: (action: GitAction) => Promise<boolean>;
  onClose: () => void;
}

/** How many matching branches the list draws at once. */
const BRANCH_LIMIT = 100;

export function GitBranchesDialog({ target, status, busy, error, onAction, onClose }: Props) {
  const t = useT();
  const label = useId();
  const field = useRef<HTMLInputElement>(null);
  const [branches, setBranches] = useState<string[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    commands.gitBranches(target).then(
      (value) => {
        if (active) setBranches(value);
      },
      (cause) => {
        if (active) setLoadError(errorText(cause));
      },
    );
    return () => {
      active = false;
    };
  }, [target]);
  const name = query.trim();
  const matches = branches?.filter((branch) => branch.toLowerCase().includes(name.toLowerCase()));
  const switchTo = selected ?? branches?.find((branch) => branch === name);
  const visible = matches?.slice(0, BRANCH_LIMIT) ?? [];
  const canCreate = Boolean(branches && name && !branches.includes(name) && name !== status.branch);
  const canSwitch = Boolean(switchTo && switchTo !== status.branch);
  async function apply(kind: "switch" | "createBranch", branch: string) {
    if (await onAction({ kind, branch, token: status.commitToken })) onClose();
  }
  /** Steps the keyboard through the branch rows, and back up into the field. */
  function walk(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = [
      ...(event.currentTarget
        .closest(".git-branch-list")
        ?.querySelectorAll<HTMLButtonElement>(".git-branch-row:not(:disabled)") ?? []),
    ];
    const next = rows[rows.indexOf(event.currentTarget) + (event.key === "ArrowDown" ? 1 : -1)];
    event.preventDefault();
    if (next) next.focus();
    else if (event.key === "ArrowUp") field.current?.focus();
  }
  return (
    <ModalDialog
      open
      title={t("git.branchPicker")}
      labelledBy={label}
      contentClassName="git-branch-dialog"
      initialFocus=".git-branch-input"
      closeOnEscape={!busy}
      dismissable={false}
      onClose={onClose}
    >
      <div className="git-branch-body">
        <input
          ref={field}
          className="git-branch-input"
          value={query}
          disabled={busy}
          aria-label={t("git.branchFilter")}
          placeholder={t("git.branchFilter")}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected(null);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown") {
              // The list is where the reader is going; Enter takes the action
              // the buttons below offer, so neither needs a mouse.
              event.preventDefault();
              event.currentTarget
                .closest(".git-branch-body")
                ?.querySelector<HTMLButtonElement>(".git-branch-row:not(:disabled)")
                ?.focus();
              return;
            }
            if (event.key !== "Enter" || busy) return;
            event.preventDefault();
            if (canCreate) void apply("createBranch", name);
            else if (canSwitch && switchTo) void apply("switch", switchTo);
          }}
        />
        <div className="git-branch-list">
          {visible.map((branch) => (
            <button
              key={branch}
              type="button"
              className="git-branch-row"
              aria-pressed={branch === switchTo}
              aria-current={branch === status.branch ? "true" : undefined}
              disabled={busy}
              title={branch}
              onClick={() => setSelected(branch)}
              onDoubleClick={() => {
                if (branch !== status.branch) void apply("switch", branch);
              }}
              onKeyDown={walk}
            >
              <Icon name={branch === status.branch ? "check" : "git-branch"} />
              <span>{branch}</span>
            </button>
          ))}
          {!loadError && !visible.length && (
            <p className="git-empty">{t(branches ? "git.noBranches" : "common.loading")}</p>
          )}
          {matches && matches.length > BRANCH_LIMIT && (
            // The list is capped, so say so: a branch that exists but is past
            // the cap used to be silently absent. The finder narrows it, and
            // `matches` is what the cap applies to, so it is the total here.
            <p className="git-empty">
              {t("git.showingOf", { shown: BRANCH_LIMIT, count: matches.length })}
            </p>
          )}
        </div>
        {(loadError || error) && (
          <p className="dialog-error" role="alert">
            {loadError || error}
          </p>
        )}
      </div>
      <div className="dialog-footer">
        <button className="btn" type="button" onClick={onClose} disabled={busy}>
          {t("common.close")}
        </button>
        <button
          className="btn"
          type="button"
          disabled={busy || !canCreate}
          onClick={() => void apply("createBranch", name)}
        >
          {t("git.createBranch")}
        </button>
        <button
          className="btn is-primary"
          type="button"
          disabled={busy || !canSwitch}
          onClick={() => {
            if (switchTo) void apply("switch", switchTo);
          }}
        >
          {t("git.switchBranch")}
        </button>
      </div>
    </ModalDialog>
  );
}
