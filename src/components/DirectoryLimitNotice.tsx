import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { DIRECTORY_PREVIEW_LIMIT } from "../directoryListing";
import type { DirListing } from "../types";
import { useT } from "../useT";

interface DirectoryChoice {
  path: string;
  incomplete?: boolean;
  open: (() => void) | null;
  cancel: () => void;
}

/** Only complete listings may reach selection, overwrite checks or the cache. */
export function useDirectoryLimit() {
  const [choice, setChoice] = useState<DirectoryChoice | null>(null);
  const pending = useRef<(() => void) | null>(null);
  const cancel = useCallback(() => pending.current?.(), []);
  useEffect(() => cancel, [cancel]);

  const complete = useCallback(
    async (
      preview: DirListing,
      listAll: (path: string) => Promise<DirListing>,
      current: () => boolean,
      onTruncated: (canonicalPath: string) => void,
    ): Promise<DirListing | null> => {
      if (!preview.truncated) return preview;
      if (!current()) return null;
      onTruncated(preview.path);
      cancel();
      return new Promise((resolve, reject) => {
        let started = false;
        const finish = () => {
          pending.current = null;
          setChoice(null);
        };
        const stop = () => {
          if (pending.current !== stop) return;
          finish();
          resolve(null);
        };
        const open = async () => {
          if (started || pending.current !== stop || !current()) return;
          started = true;
          setChoice({ path: preview.path, open: null, cancel: stop });
          try {
            const listing = await listAll(preview.path);
            if (pending.current !== stop) return;
            if (!current()) return stop();
            if (listing.truncated) {
              started = false;
              setChoice({ path: preview.path, open, cancel: stop, incomplete: true });
              return;
            }
            finish();
            resolve(listing);
          } catch (error) {
            if (pending.current !== stop) return;
            finish();
            reject(error);
          }
        };
        pending.current = stop;
        setChoice({ path: preview.path, open, cancel: stop });
      });
    },
    [cancel],
  );
  return { choice, complete, cancel };
}

export function DirectoryLimitNotice({
  choice,
  openParent,
}: {
  choice: DirectoryChoice | null;
  openParent?: (path: string) => void;
}) {
  const t = useT();
  const description = useId();
  const leaveButton = useRef<HTMLButtonElement>(null);
  const path = choice?.path;
  useLayoutEffect(() => {
    const button = leaveButton.current;
    const pane = button?.closest(".ftp-file-browser, .filer-panel");
    const previous = document.activeElement;
    if (!path || !button || !(previous instanceof HTMLElement) || !pane?.contains(previous)) return;
    button.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (active !== document.body && !button.parentElement?.contains(active)) return;
      if (previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [path]);
  if (!choice) return null;
  const leaveForParent = openParent && choice.path !== "/" ? openParent : undefined;
  const leave = () => {
    choice.cancel();
    leaveForParent?.(choice.path);
  };
  return (
    <div
      className="directory-limit-notice"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        event.preventDefault();
        leave();
      }}
    >
      <span id={description} role="status">
        {t(
          choice.incomplete
            ? "filer.incompleteDirectory"
            : choice.open
              ? "filer.largeDirectory"
              : "filer.loadingDirectory",
          {
            path: choice.path,
            limit: DIRECTORY_PREVIEW_LIMIT.toLocaleString(),
          },
        )}
      </span>
      <div>
        <button
          type="button"
          className="btn"
          ref={leaveButton}
          aria-describedby={description}
          onClick={leave}
        >
          {t(leaveForParent ? "filer.parentFolder" : "common.cancel")}
        </button>
        {choice.open && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              leaveButton.current?.focus();
              choice.open?.();
            }}
          >
            {t("filer.loadDirectory")}
          </button>
        )}
      </div>
    </div>
  );
}
