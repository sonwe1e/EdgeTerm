import type { Dispatch, SetStateAction } from "react";
import { errorText } from "../../errorInfo";
import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../../api";
import { t } from "../../i18n";
import { useStore } from "../../store";
import type { DirListing, FileEntry } from "../../types";
import { DIRECTORY_PREVIEW_LIMIT } from "../../directoryListing";
import { useStableCallback } from "../../useStableCallback";
import {
  LOCAL_SOURCE,
  forgetListing,
  lastPaths,
  listingCache,
  listingKey,
  rememberListing,
  rememberPath,
  sameListing,
} from "./filerDirectoryCache";
import { remoteParent } from "./filerPresentation";
import { NewEntryDraft } from "./filerTypes";
import { getLocalFilerPath } from "../../workspaceDirectories";
import { useDirectoryLimit } from "../DirectoryLimitNotice";

/** Why a directory is being listed; only a manual navigation pauses following. */
type LoadReason = "manual" | "follow" | "resume" | "bookmark";

interface Options {
  offline: boolean;
  remoteId: string | null;
  remoteConnection: string | null;
  clearSelection: () => void;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setPath: Dispatch<SetStateAction<string>>;
  setDraft: Dispatch<SetStateAction<string>>;
  setEntries: Dispatch<SetStateAction<FileEntry[]>>;
  setCreating: Dispatch<SetStateAction<NewEntryDraft | null>>;
  path: string;
}

export function useFilerDirectory({
  offline,
  remoteId,
  remoteConnection,
  clearSelection,
  setBusy,
  setError,
  setPath,
  setDraft,
  setEntries,
  setCreating,
  path,
}: Options) {
  const { choice, complete, cancel } = useDirectoryLimit();
  const loading = useRef(false);
  const source = useRef({ remoteId, offline, remoteConnection });
  if (
    source.current.remoteId !== remoteId ||
    source.current.offline !== offline ||
    source.current.remoteConnection !== remoteConnection
  ) {
    source.current = { remoteId, offline, remoteConnection };
  }
  const [confirmedListing, setConfirmedListing] = useState<{
    source: typeof source.current;
    path: string;
  } | null>(null);
  const filerTarget = useStore((s) => s.filerTarget);
  const activeId = useStore((s) => s.activeId);
  const collapsed = useStore((s) => s.panelsCollapsed);
  // Local tabs share the same filesystem, but a request to read thousands of
  // entries belongs to the tab that asked for it.
  useEffect(cancel, [activeId, cancel]);
  /** The last `filerTarget.token` this panel navigated to. */
  const consumedTarget = useRef(0);
  const listRequest = useRef(0);
  const navigationRequest = useRef(0);
  const explicitNavigation = useRef(0);
  const refreshRequest = useRef(0);
  const pathRef = useRef(path);
  pathRef.current = path;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** Background completion updates rows without changing navigation, selection or errors. */
  const refresh = useStableCallback(async (sessionId: string, target: string) => {
    if (
      offline ||
      remoteId !== sessionId ||
      pathRef.current !== target ||
      loading.current ||
      choice
    )
      return;
    const origin = source.current;
    const request = listRequest.current;
    const refreshId = ++refreshRequest.current;
    const current = () =>
      alive.current &&
      source.current === origin &&
      pathRef.current === target &&
      refreshId === refreshRequest.current &&
      request === listRequest.current;
    try {
      const listing = await api.sftpList(sessionId, target, DIRECTORY_PREVIEW_LIMIT);
      if (!current()) return;
      if (listing.truncated) {
        await load(target, true, false, "resume", listing);
        return;
      }
      setEntries((previous) =>
        sameListing(previous, listing.entries) ? previous : listing.entries,
      );
      rememberListing(sessionId, target, listing.path, listing.entries);
    } catch {
      // A background refresh must not replace an actionable transfer error.
    }
  });

  /**
   * Lists `target` and shows it. Resolves false if the listing failed; the
   * error is shown unless `quiet`, for a caller that has a fallback.
   */
  const load = useCallback(
    async (
      target: string,
      quiet = false,
      resume = false,
      reason: LoadReason = "manual",
      preview?: DirListing,
    ): Promise<boolean> => {
      const origin = source.current;
      if (offline || origin.remoteId !== remoteId || origin.remoteConnection !== remoteConnection)
        return false;
      // Browsing by hand takes the wheel from the follow: the next `cd` must
      // not yank the panel back. Reloading the directory already shown
      // (refresh, rename, upload) is not navigation, and neither a follow nor
      // a resume load is the user choosing where to go.
      if (target !== pathRef.current || reason === "bookmark") {
        ++navigationRequest.current;
        if (reason === "manual" || reason === "bookmark") {
          ++explicitNavigation.current;
          const sessionId = source.current.remoteId ?? useStore.getState().activeId;
          if (sessionId !== null) useStore.getState().pauseFilerFollow(sessionId);
        }
      }
      const request = ++listRequest.current;
      const requestingTab = useStore.getState().activeId;
      cancel();
      loading.current = true;
      const current = () =>
        alive.current &&
        source.current === origin &&
        request === listRequest.current &&
        (!remoteId || useStore.getState().activeId === remoteId);
      clearSelection();
      setBusy(true);
      if (!preview) setError(null);
      // Only when coming back to a session: a refresh after a rename, delete
      // or upload must not flash the rows as they were before it. `busy`
      // stays set meanwhile, so the cached rows read as loading.
      const cached =
        resume && remoteId ? listingCache.get(listingKey(remoteId, target))?.entries : undefined;
      if (cached) {
        setPath(target);
        setDraft(target);
        setEntries(cached);
      }
      try {
        const list = (path: string, limit?: number) =>
          remoteId ? api.sftpList(remoteId, path, limit) : api.localList(path, limit);
        const listing = await complete(
          preview ?? (await list(target, DIRECTORY_PREVIEW_LIMIT)),
          list,
          () => current() && useStore.getState().activeId === requestingTab,
          (canonicalPath) => {
            if (remoteId) forgetListing(remoteId, target, canonicalPath);
            if (cached || target === pathRef.current || canonicalPath === pathRef.current) {
              pathRef.current = "";
              setPath("");
              setDraft("");
              setEntries([]);
              setConfirmedListing(null);
            }
          },
        );
        // The user switched sessions while this was listing; showing it now
        // would put the previous session's files under the new one.
        if (!current()) return false;
        if (!listing) {
          setDraft(pathRef.current);
          return true;
        }
        setPath(listing.path);
        setDraft(listing.path);
        // Same rows as the cached ones already on screen: keep that array, so
        // nothing re-sorts or re-renders for an unchanged directory.
        setEntries(cached && sameListing(cached, listing.entries) ? cached : listing.entries);
        if (remoteId) {
          setConfirmedListing({ source: origin, path: listing.path });
          rememberListing(remoteId, target, listing.path, listing.entries);
        }
        rememberPath(remoteId ?? LOCAL_SOURCE, listing.path);
        return true;
      } catch (e) {
        if (!quiet && current()) {
          const error = errorText(e);
          setError(
            reason === "bookmark" ? t("filer.bookmarkOpenError", { path: target, error }) : error,
          );
        }
        return false;
      } finally {
        if (current()) {
          loading.current = false;
          setBusy(false);
        }
      }
    },
    [
      complete,
      cancel,
      remoteId,
      remoteConnection,
      offline,
      clearSelection,
      setBusy,
      setError,
      setPath,
      setDraft,
      setEntries,
    ],
  );

  /**
   * A reveal request not yet navigated to, if it is for the session this
   * panel is showing. Claimed on return, so the mount-time load below and
   * the effect watching `filerTarget` never both act on one request.
   */
  const claimTarget = useStableCallback((): string | null => {
    const target = useStore.getState().filerTarget;
    if (!target || target.token === consumedTarget.current) return null;
    consumedTarget.current = target.token;
    const tabId = useStore.getState().activeId;
    if (target.sessionId !== tabId) return null;
    ++explicitNavigation.current;
    return target.path;
  });

  // Focus mode keeps the dock mounted. Skip listings while switching
  // hidden terminals, and retain the rows and selection on a simple toggle.
  const initialized = useRef<typeof source.current | null>(null);
  useEffect(() => {
    if (collapsed || initialized.current === source.current) return;
    cancel();
    loading.current = false;
    setPath("");
    setDraft("");
    setEntries([]);
    if (offline) {
      clearSelection();
      setCreating(null);
      setError(null);
      // A listing that was in flight cannot finish its own cleanup: this branch
      // has just changed the source, so the load's "still on the same source"
      // guard fails and its busy flag would stay up for good.
      setBusy(false);
      return;
    }
    let cancelled = false;
    const origin = source.current;
    const target = claimTarget();
    const token = consumedTarget.current;
    const navigation = explicitNavigation.current;
    // An explicit destination supersedes a pending lookup of the initial directory.
    const current = () =>
      !cancelled && source.current === origin && explicitNavigation.current === navigation;
    (async () => {
      try {
        // Revealing with the panel hidden shows it: start at the requested
        // directory rather than loading home first and racing it. A reveal is
        // not the user browsing, so it does not pause a follow.
        if (target !== null) {
          await load(target, false, false, "follow");
          return;
        }
        // A followed session catches up with the shell's current directory:
        // the reports that arrived while the panel was closed were not acted
        // on. The panel is on screen now, so this is one listing, not a poll.
        const shown = useStore.getState().activeId;
        const followed =
          shown === null ? null : await useStore.getState().resolveFilerFollow(shown);
        if (!current()) return;
        if (followed !== null && (await load(followed, true, true, "follow"))) return;
        if (!current()) return;
        // Coming back to a session resumes where it was browsed; home only
        // the first time, or when that directory no longer lists.
        const last =
          (remoteId
            ? useStore.getState().tabs.find((tab) => tab.info.id === remoteId)?.directories?.filer
            : getLocalFilerPath()) ?? lastPaths.get(remoteId ?? LOCAL_SOURCE);
        if (last !== undefined && (await load(last, true, true, "resume"))) return;
        if (!current()) return;
        const home = remoteId ? await api.sftpHome(remoteId) : await api.localHome();
        if (current()) await load(home, false, false, "resume");
      } catch (e) {
        if (current()) {
          setBusy(false);
          setError(errorText(e));
        }
      } finally {
        if (!cancelled) initialized.current = origin;
      }
    })();
    return () => {
      cancelled = true;
      // A restarted effect on the same source must still honour its initial reveal.
      if (
        target !== null &&
        initialized.current !== origin &&
        source.current === origin &&
        consumedTarget.current === token
      )
        consumedTarget.current = 0;
    };
  }, [
    collapsed,
    cancel,
    remoteId,
    offline,
    remoteConnection,
    load,
    clearSelection,
    setCreating,
    setEntries,
    setPath,
    setDraft,
    setError,
    setBusy,
  ]);

  useEffect(() => {
    const target = claimTarget();
    if (target !== null) void load(target, false, false, "follow");
  }, [filerTarget, load]);

  /**
   * The Filer follows the session it shows, and only that one: reports that
   * arrived while another tab held the screen were deliberately ignored. A
   * followed session catches up here when it is shown again — one listing,
   * no polling. A source change (to an SSH tab, to the local file system) is
   * the effect above's job and is left to it.
   */
  const shownSession = useRef<{ session: string | null; source: typeof source.current } | null>(
    null,
  );
  useEffect(() => {
    const previous = shownSession.current;
    if (collapsed) {
      if (previous) previous.session = null;
      return;
    }
    shownSession.current = { session: activeId, source: source.current };
    if (offline || activeId === null || previous === null) return;
    if (previous.source !== source.current || previous.session === activeId) return;
    // An explicit reveal may have reopened the dock at a different path.
    if (previous.session === null && (initialized.current !== source.current || loading.current))
      return;
    const session: string = activeId;
    let cancelled = false;
    void (async () => {
      const followed = await useStore.getState().resolveFilerFollow(session);
      if (!cancelled && followed !== null && followed !== pathRef.current)
        await load(followed, true, true, "follow");
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, remoteId, offline, load, collapsed]);

  const openParent = async (child: string) => {
    if (!child) return;
    const origin = source.current;
    const request = listRequest.current;
    try {
      // The one navigation whose target the front end cannot compute itself:
      // a Windows drive root's parent is the virtual drive list, and only the
      // backend knows where a mount point's parent is. A rejection used to be
      // dropped by the caller's `void`, so the button did nothing at all.
      const parent = remoteId ? remoteParent(child) : await api.localParent(child);
      if (alive.current && source.current === origin && listRequest.current === request)
        await load(parent);
    } catch (e) {
      if (alive.current && source.current === origin && listRequest.current === request)
        setError(errorText(e));
    }
  };

  /** The session's home directory, the way the dual-pane browsers' Home works. */
  const goHome = async () => {
    try {
      const home = remoteId ? await api.sftpHome(remoteId) : await api.localHome();
      await load(home);
    } catch (e) {
      setError(errorText(e));
    }
  };

  /** A mutation can update its origin only if no navigation has started since it began. */
  const captureNavigationContext = useStableCallback(() => {
    const origin = source.current;
    const target = pathRef.current;
    const request = navigationRequest.current;
    return () =>
      alive.current &&
      !origin.offline &&
      source.current === origin &&
      pathRef.current === target &&
      navigationRequest.current === request;
  });

  const confirmedPath =
    confirmedListing?.source === source.current && confirmedListing.path === path ? path : null;
  return {
    load,
    goUp: () => openParent(path),
    openParent,
    choice,
    goHome,
    refresh,
    captureNavigationContext,
    confirmedPath,
  };
}
