import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import {
  canDuplicateSshChannel,
  duplicateSession,
  duplicateSshChannel,
  splitSession,
} from "../actions";
import { useAgents } from "../agents/model";
import { activityLabel, needsReview, sessionPath, toolName } from "../sessionPresentation";
import { closeOthersTargets, tabTitle, useStore, type DropTarget, type Tab } from "../store";
import { clampStripIndex, sessionKey } from "../storeLayout";
import { getController } from "../terminalRegistry";
import { colorForSession } from "../types";
import { useT } from "../useT";
import { reopenClosedTab } from "../actions";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { Icon } from "./icons";
import { AgentTabActions } from "./AgentTabActions";
import { PersistentTerminalDialog } from "./PersistentTerminalDialog";
import { useAccelerator } from "./TerminalPane";

/** Pointer travel before a press on a tab turns into a drag. */
const DRAG_THRESHOLD = 4;
/** Distance from either strip edge inside which a drag scrolls the strip. */
const EDGE_SCROLL_ZONE = 32;
const EDGE_SCROLL_STEP = 6;
/**
 * How far in from a pane's edge, as a share of its size, a dropped tab
 * splits the pane on that side rather than joining it.
 */
const SPLIT_ZONE = 0.25;

interface Props {
  paneId: string;
  /** Opens the dialog that saves this tab's connection settings. */
  onSaveSession: (id: string) => void;
}

interface TabDrag {
  id: string;
  pointerId: number;
  strip: HTMLDivElement;
  originalIndex: number;
  removeListeners: () => void;
  /** Pointer x at pointerdown, to tell a click from a drag. */
  startX: number;
  /** Where inside the tab it was grabbed, so it stays under the pointer. */
  grabX: number;
  /** Last known pointer x, for edge scrolling between pointer events. */
  x: number;
  startY: number;
  y: number;
  /** Set once the pointer has travelled past the threshold. */
  active: boolean;
  scrollFrame: number;
  /**
   * Stands in for the tab once the pointer has left the strip, where the
   * tab itself cannot follow; null while the drag is along its own strip.
   */
  ghost: HTMLElement | null;
}

const showGhost = (state: TabDrag, label: string) => {
  if (!state.ghost) {
    const ghost = document.createElement("div");
    ghost.className = "tab-drag-ghost";
    ghost.textContent = label;
    document.body.appendChild(ghost);
    state.ghost = ghost;
  }
  state.ghost.style.transform = `translate(${state.x + 14}px, ${state.y + 14}px)`;
};

const hideGhost = (state: TabDrag) => {
  state.ghost?.remove();
  state.ghost = null;
};

/** The slot in `strip` a tab dropped at `x` would take: after every tab whose middle it has passed. */
const slotIndex = (strip: HTMLElement, x: number): number => {
  let index = 0;
  for (const tab of strip.querySelectorAll<HTMLElement>(".tab")) {
    const rect = tab.getBoundingClientRect();
    if (x > rect.left + rect.width / 2) index += 1;
  }
  return index;
};

/**
 * What a tab dragged from `ownPaneId` would do if released at (x, y):
 * take a slot in another pane's strip, join another pane, or split the pane
 * under the pointer on the side nearest the pointer. Null along the tab's
 * own strip, where the drag reorders live, and anywhere that takes no tab.
 * `elementsFromPoint` looks through the session covering a pane, since the
 * session is placed over the pane rather than inside it (see Workspace).
 */
const dropTargetAt = (
  x: number,
  y: number,
  ownPaneId: string,
  ownTabCount: number,
): DropTarget | null => {
  for (const element of document.elementsFromPoint(x, y)) {
    const strip = element.closest<HTMLElement>(".tabstrip");
    if (strip) {
      const paneId = strip.dataset.paneId;
      if (!paneId || paneId === ownPaneId) return null;
      return { paneId, zone: "strip", index: slotIndex(strip, x) };
    }
    const stack = element.closest<HTMLElement>(".pane-stack");
    if (stack) {
      const paneId = stack.dataset.paneId;
      if (!paneId) return null;
      const rect = stack.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const px = (x - rect.left) / rect.width;
      const py = (y - rect.top) / rect.height;
      const nearest = Math.min(px, 1 - px, py, 1 - py);
      if (nearest > SPLIT_ZONE) {
        return paneId === ownPaneId ? null : { paneId, zone: "center" };
      }
      // The store refuses to leave a pane empty, so a strip's only tab cannot be
      // split out of it: drawing the half-pane preview for that drop promises a
      // split releasing would not make.
      if (paneId === ownPaneId && ownTabCount <= 1) return null;
      const zone =
        nearest === px ? "left" : nearest === 1 - px ? "right" : nearest === py ? "up" : "down";
      return { paneId, zone };
    }
  }
  return null;
};

/**
 * Where a strip should draw the insertion marker for a tab dropped into it.
 * Uses the same clamp `moveTabToPane` applies on release, so the marker cannot
 * promise a slot the drop refuses. `dragged` must be looked up across every
 * tab, not only this strip's: a pinned tab arriving from another pane is not
 * in the destination strip's list, and reading it as unpinned drew its marker
 * after the pinned region instead of inside it.
 */
export function dropMarkerIndex(
  strip: readonly Tab[],
  dragged: Tab | undefined,
  targetPaneId: string,
  index: number,
): number {
  const arriving = dragged === undefined || dragged.paneId !== targetPaneId;
  return clampStripIndex(strip, dragged?.pinned === true, index, arriving);
}

/**
 * The sessions a strip's list should draw attention to: everything that has
 * finished a command or errored, except the one already on screen.
 *
 * `listed` is the scope the strip covers - its own pane's tabs, or every tab
 * while that pane is zoomed and the other strips are unmounted.
 */
export function attentionSessions<
  T extends Pick<Tab, "commandActivity" | "state" | "attention"> & { info: { id: string } },
>(listed: readonly T[], shownId: string | null): readonly T[] {
  return listed.filter((tab) => tab.info.id !== shownId && needsReview(tab));
}
export function TabStrip({ paneId, onSaveSession }: Props) {
  const t = useT();
  const allTabs = useStore((s) => s.tabs);
  const tools = useAgents((s) => s.recognized);
  const repeated = useMemo(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const tab of allTabs) {
      const key = sessionKey(tab.info);
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
    }
    return duplicates;
  }, [allTabs]);
  // The strip is the pane's tabs in list order; see `placeTab` in the store.
  const tabs = useMemo(() => allTabs.filter((tab) => tab.paneId === paneId), [allTabs, paneId]);
  const panes = useStore((s) => s.panes);
  const pane = panes.find((item) => item.id === paneId);
  const shownId = pane?.activeTabId ?? null;
  const agentControlsVisible = useStore((s) => s.agentControlsVisible);
  const agentTab =
    agentControlsVisible &&
    tabs.find(
      (tab) => tab.info.id === shownId && (tab.info.kind === "local" || tab.info.kind === "ssh"),
    );
  const draggingTabId = useStore((s) => s.draggingTabId);
  const dropTarget = useStore((s) => s.dropTarget);
  const setActive = useStore((s) => s.setActive);
  const setActivePane = useStore((s) => s.setActivePane);
  const requestCloseTabs = useStore((s) => s.requestCloseTabs);
  const toggleTabPinned = useStore((s) => s.toggleTabPinned);
  const renameTab = useStore((s) => s.renameTab);
  // Which tab's name is being edited, and whether the escape key asked for
  // the old one back (blur commits, so cancel has to be remembered).
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [persistentId, setPersistentId] = useState<string | null>(null);
  const closePersistent = useCallback(() => setPersistentId(null), []);
  const renameCancel = useRef(false);
  // The strip captures the pointer for its drag, so the browser's own
  // dblclick is not reliable here: the second press within this window is
  // what starts a rename.
  const lastPress = useRef<{ id: string; at: number } | null>(null);
  const moveTab = useStore((s) => s.moveTab);
  const moveTabToPane = useStore((s) => s.moveTabToPane);
  const splitPane = useStore((s) => s.splitPane);
  const setTabDrag = useStore((s) => s.setTabDrag);
  const closeKey = useAccelerator("closeSession");
  const reopenKey = useAccelerator("reopenTab");
  const splitRightKey = useAccelerator("splitRight");
  const splitDownKey = useAccelerator("splitDown");
  const stripRef = useRef<HTMLDivElement>(null);

  // Roving tabindex: the strip is one Tab stop, and the arrows move both the
  // shown tab and the focus along it, wrapping at either end the way the
  // shortcut that steps tabs does.
  const focusTab = useCallback(
    (index: number) => {
      const count = tabs.length;
      if (count === 0) return;
      const next = (index + count) % count;
      const label = stripRef.current?.querySelectorAll<HTMLElement>(".tab")[next];
      setActive(tabs[next].info.id, label ? "strip" : "terminal");
      label?.focus();
    },
    [setActive, tabs],
  );

  // Keys are consumed here so they cannot also drive the browser (Backspace
  // navigating back) or the window's shortcut handler. A drag only starts
  // from a pointer press, so none of these can begin one.
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, index: number, id: string) => {
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        focusTab(index - 1);
        return;
      case "ArrowRight":
        event.preventDefault();
        focusTab(index + 1);
        return;
      case "Home":
        event.preventDefault();
        focusTab(0);
        return;
      case "End":
        event.preventDefault();
        focusTab(tabs.length - 1);
        return;
      case "Delete":
      case "Backspace":
        event.preventDefault();
        requestCloseTabs([id]);
        return;
      case "Enter":
      case " ":
        event.preventDefault();
        setActive(id);
        return;
      case "F2":
        event.preventDefault();
        setRenamingId(id);
        return;
    }
  };

  // Which edges hide further tabs; drives the fade hints since the native
  // scrollbar is hidden and a mouse user otherwise has no cue that the strip
  // scrolls at all.
  const [overflow, setOverflow] = useState({ left: false, right: false });
  // The actions block exists for three reasons at once; it only unmounts when
  // none of them holds.
  const showActions = overflow.left || overflow.right || Boolean(agentTab);
  /**
   * True while a keyboard user stands on a control of the actions block. When
   * the whole block goes away (the strip fits again, or the tab loses its
   * agent actions) the strip takes the keyboard back rather than letting focus
   * fall to the document. It must not happen on every overflow change: the
   * scroll buttons change the very flags that used to trigger it, so pressing
   * one moved focus off it after the first press. `agentTab` is also a new
   * object on every tab update, which stole focus from the agent buttons.
   */
  const scrollFocused = useRef(false);
  useEffect(() => {
    if (!scrollFocused.current || showActions) return;
    scrollFocused.current = false;
    stripRef.current?.focus({ preventScroll: true });
  }, [showActions]);
  const updateOverflow = useCallback(() => {
    const strip = stripRef.current;
    if (!strip) return;
    // The actions block only shows while the tabs overflow and widens the
    // content when it does; measured with it, tabs that fit again after a
    // close would keep the strip scrolling by the block's width.
    const actions = strip.querySelector<HTMLElement>(".tabstrip-actions");
    const fits = strip.scrollWidth - (actions?.offsetWidth ?? 0) <= strip.clientWidth;
    const left = !fits && strip.scrollLeft > 0;
    const right = !fits && strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
    setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useLayoutEffect(updateOverflow, [tabs, agentControlsVisible, updateOverflow]);

  // The scroll buttons step one tab at a time, Xshell-style: the first tab
  // cut off at that edge (by the strip, or by the actions block on the
  // right) comes into view, its far side lined up with the scroll padding so
  // it also clears the fade. A tab merely under the fade does not count, or
  // the first press would only nudge the strip by a few pixels. Lined up by
  // hand rather than with scrollIntoView: in a narrow pane a tab can be
  // wider than the padded region, and "nearest" leaves a tab that already
  // spans it where it is, so the button would stop working.
  const scrollByTab = (direction: "left" | "right") => {
    const strip = stripRef.current;
    if (!strip) return;
    const rect = strip.getBoundingClientRect();
    const style = getComputedStyle(strip);
    const edges = [...strip.querySelectorAll<HTMLElement>(".tab")].map((tab) =>
      tab.getBoundingClientRect(),
    );
    if (direction === "left") {
      const hidden = edges.reverse().find((tab) => tab.left < rect.left - 1);
      if (hidden) {
        strip.scrollLeft += hidden.left - (rect.left + parseFloat(style.scrollPaddingLeft));
      }
    } else {
      const edge =
        strip.querySelector<HTMLElement>(".tabstrip-actions")?.getBoundingClientRect().left ??
        rect.right;
      const hidden = edges.find((tab) => tab.right > edge + 1);
      if (hidden) {
        strip.scrollLeft += hidden.right - (rect.right - parseFloat(style.scrollPaddingRight));
      }
    }
  };

  // "All sessions" list, the fallback that works with any input device once
  // the strip holds more tabs than fit — scrolling through 20+ tabs is slower
  // than picking from a list.
  const [listMenu, setListMenu] = useState<{ x: number; y: number } | null>(null);
  const closeListMenu = useCallback(() => setListMenu(null), []);
  // ContextMenu closes itself on any outside mousedown, so by the time the
  // button's click fires the menu is already gone; remember whether it was
  // open so the button toggles instead of reopening.
  const listWasOpen = useRef(false);
  const zoomedPaneId = useStore((s) => s.zoomedPaneId);
  // While one pane is zoomed the other strips are unmounted, so their bells and
  // finished commands would be invisible. The zoomed strip's own session list
  // is labelled "All sessions" and is the one place left to say so, so while a
  // pane is zoomed it lists every tab; selecting one moves the zoom with it.
  const listed = useMemo(
    () => (zoomedPaneId === paneId ? allTabs : tabs),
    [allTabs, tabs, paneId, zoomedPaneId],
  );
  const attentionCount = useMemo(
    () => attentionSessions(listed, shownId).length,
    [listed, shownId],
  );
  const listButtonLabel = attentionCount
    ? `${t("tab.allSessions")} · ${t(attentionCount === 1 ? "tab.attentionOne" : "tab.attentionMany", { count: attentionCount })}`
    : t("tab.allSessions");
  const listItems: MenuItem[] = listed.map((tab) => {
    const details = [
      tab.state === "connected" ? null : t(`tab.state.${tab.state}`),
      tab.state === "connected" ? toolName(tools[tab.info.id]) : "",
      sessionPath(tab),
      activityLabel(tab, t),
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      label: `${tab.number}. ${tabTitle(tab)}${details ? ` · ${details}` : ""}`,
      checked: tab.info.id === shownId,
      mark: "radio" as const,
      swatch:
        tab.info.color === ""
          ? "var(--accent)"
          : (tab.info.color ?? colorForSession(tab.info.profileId ?? tab.info.name)),
      action: () => setActive(tab.info.id),
    };
  });

  // A tab's own menu: the close commands work along this strip, the way
  // VS Code's "Close to the Right" stays inside its editor group.
  const [tabMenu, setTabMenu] = useState<{
    x: number;
    y: number;
    id: string;
  } | null>(null);
  // Right-clicking the strip itself (not a tab) offers the one command that
  // has no tab to hang from: bringing back the last closed session.
  const [stripMenu, setStripMenu] = useState<{ x: number; y: number } | null>(null);
  const closeTabMenu = useCallback(() => setTabMenu(null), []);
  const closeStripMenu = useCallback(() => setStripMenu(null), []);
  const closedTabs = useStore((s) => s.closedTabs);
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const id = (event.target as Element).closest<HTMLElement>(".tab")?.dataset.tabId;
    if (!id) {
      event.preventDefault();
      setStripMenu({ x: event.clientX, y: event.clientY });
      return;
    }
    event.preventDefault();
    setTabMenu({ x: event.clientX, y: event.clientY, id });
  };
  const tabMenuItems = (id: string): MenuItem[] => {
    const ids = tabs.map((tab) => tab.info.id);
    const index = ids.indexOf(id);
    const tab = tabs.find((item) => item.info.id === id);
    return [
      {
        label: t("common.close"),
        icon: "close",
        shortcut: closeKey,
        action: () => requestCloseTabs([id]),
      },
      {
        // A pinned tab is the one thing "Close Others" leaves alone; closing
        // it itself is still the explicit Close above. The entry is disabled
        // by what the action would actually close, not by "there are other
        // tabs": with every other tab pinned the command was clickable and
        // did nothing.
        label: t("tab.closeOthers"),
        icon: "close-all",
        disabled: closeOthersTargets(tabs, id).length === 0,
        action: () => requestCloseTabs(closeOthersTargets(tabs, id)),
      },
      {
        label: t("tab.closeLeft"),
        icon: "arrow-left",
        disabled: index <= 0,
        action: () => requestCloseTabs(ids.slice(0, index)),
      },
      {
        label: t("tab.closeRight"),
        icon: "arrow-right",
        disabled: index >= ids.length - 1,
        action: () => requestCloseTabs(ids.slice(index + 1)),
      },
      {
        label: t("tab.closeAll"),
        icon: "clear-all",
        action: () => requestCloseTabs(ids),
      },
      "separator",
      {
        label: tab?.pinned ? t("tab.unpin") : t("tab.pin"),
        icon: "pin",
        action: () => toggleTabPinned(id),
      },
      {
        label: t("tab.rename"),
        icon: "edit",
        shortcut: "F2",
        action: () => setRenamingId(id),
      },
      {
        label: t("tab.renameReset"),
        icon: "refresh",
        disabled: !tab?.title,
        action: () => renameTab(id, ""),
      },
      {
        label: t("tab.saveSession"),
        icon: "save",
        // A connecting tab has no settled profile to save yet.
        disabled: !tab || tab.state === "connecting",
        action: () => onSaveSession(id),
      },
      // One duplicate entry. A live SSH tab shares the connection it already
      // has, so an MFA code is spent once; anything else is dialled again from
      // the profile the tab carries, which is what a tab menu elsewhere offers.
      ...(tab
        ? [
            {
              label: canDuplicateSshChannel(tab) ? t("tab.duplicateSsh") : t("tab.duplicate"),
              icon: "copy",
              action: () =>
                void (canDuplicateSshChannel(tab) ? duplicateSshChannel(id) : duplicateSession(id)),
            } satisfies MenuItem,
          ]
        : []),
      ...(tab && canDuplicateSshChannel(tab)
        ? [
            {
              label: t("tmux.menu"),
              icon: "history",
              action: () => setPersistentId(id),
            } satisfies MenuItem,
          ]
        : []),
      {
        label: t("menu.splitRight"),
        icon: "split-horizontal",
        shortcut: splitRightKey,
        action: () => void splitSession(id, "right"),
      },
      {
        label: t("menu.splitDown"),
        icon: "split-vertical",
        shortcut: splitDownKey,
        action: () => void splitSession(id, "down"),
      },
      ...(panes.length > 1
        ? [
            {
              label: t("tab.moveToPane"),
              icon: "multiple-windows",
              children: panes.flatMap((target, index) => {
                if (target.id === paneId) return [];
                const shown = allTabs.find((item) => item.info.id === target.activeTabId);
                const label = t("switch.pane", { number: index + 1 });
                return [
                  {
                    label: shown ? label + " · " + tabTitle(shown) : label,
                    action: () => moveTabToPane(id, target.id, Number.MAX_SAFE_INTEGER),
                  },
                ];
              }),
            } satisfies MenuItem,
          ]
        : []),
    ];
  };

  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const observer = new ResizeObserver(updateOverflow);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [updateOverflow]);

  // The strip only scrolls horizontally. Trackpads already emit horizontal
  // deltas, but a mouse wheel (Windows in particular) only produces vertical
  // ones, which a horizontal scroller ignores. Translate those so the wheel
  // pans the tabs; leave native horizontal gestures (and shift+wheel, which the
  // browser already maps to deltaX) untouched. Registered natively because
  // React's onWheel is passive and cannot preventDefault.
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaX !== 0 || event.deltaY === 0) return;
      if (strip.scrollWidth <= strip.clientWidth) return;
      let delta = event.deltaY;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= 16;
      else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= strip.clientWidth;
      const before = strip.scrollLeft;
      strip.scrollLeft += delta;
      if (strip.scrollLeft !== before) event.preventDefault();
    };
    strip.addEventListener("wheel", onWheel, { passive: false });
    return () => strip.removeEventListener("wheel", onWheel);
  }, []);

  // Keep the shown tab visible when it changes via click, shortcut or a new
  // session being opened past the right edge. Again once the strip starts
  // overflowing: the tab that tipped it over was scrolled to the end before
  // the actions block existed, which then appeared on top of it.
  const overflowing = overflow.left || overflow.right;
  useEffect(() => {
    stripRef.current
      ?.querySelector<HTMLElement>(".tab.is-active")
      ?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [shownId, overflowing]);

  // Drag to reorder, or to another pane. Pointer events rather than HTML5
  // drag and drop: Tauri's drag-drop handler (which the Filer needs for files
  // dropped from outside) swallows HTML5 drags on Windows, and pointer capture
  // gives the dragged tab a plain follow-the-pointer feel with no ghost image
  // anyway. Along its own strip the store is reordered live as the tab's
  // visual centre crosses a neighbour's midpoint; the dragged tab itself is
  // offset with a transform so it never leaves the pointer while React
  // reflows the others under it. The pointer is captured by the strip, not
  // the tab: reordering keyed children moves nodes in the DOM, and engines
  // implicitly release capture from a removed element.
  //
  // Elsewhere — another pane's strip, or a pane's session area — the tab
  // stays in its slot, a small ghost follows the pointer, the target draws
  // where the tab would land (an insertion mark in the strip, a highlighted
  // half or whole of the pane) and the move happens on release: moving live
  // would fold an emptied pane away under the pointer mid-drag.
  const drag = useRef<TabDrag | null>(null);
  const dragging = draggingTabId !== null && drag.current?.active === true;

  // Retire the drag before releasing capture: lostpointercapture, the window
  // fallback and the React handler may all observe the same release.
  const finishDrag = useCallback(
    (commit: boolean, target: DropTarget | null = null) => {
      const state = drag.current;
      if (!state) return;
      drag.current = null;
      state.removeListeners();
      cancelAnimationFrame(state.scrollFrame);
      hideGhost(state);
      const element = state.strip.querySelector<HTMLElement>(".tab.is-dragging");
      if (element) element.style.transform = "";
      if (state.strip.hasPointerCapture(state.pointerId)) {
        state.strip.releasePointerCapture(state.pointerId);
      }
      if (!state.active) {
        // A click on the already selected tab has no activation change to trigger autofocus.
        const focused = document.activeElement;
        if (
          commit &&
          useStore.getState().activeId === state.id &&
          focused instanceof HTMLElement &&
          focused.dataset.tabId === state.id
        ) {
          getController(state.id)?.focus();
        }
        return;
      }
      setTabDrag(null);
      if (!commit) {
        // Reordering previews live; abandoning the gesture restores its slot.
        const tab = useStore.getState().tabs.find((item) => item.info.id === state.id);
        if (tab?.paneId === paneId) moveTab(state.id, state.originalIndex);
        return;
      }
      if (!target) return;
      if (target.zone === "strip") moveTabToPane(state.id, target.paneId, target.index);
      else if (target.zone === "center")
        moveTabToPane(state.id, target.paneId, Number.MAX_SAFE_INTEGER);
      else splitPane(target.paneId, target.zone, state.id);
    },
    [paneId, moveTab, moveTabToPane, splitPane, setTabDrag],
  );

  useEffect(() => () => finishDrag(false), [finishDrag]);

  // Places the dragged tab under the pointer relative to wherever layout put
  // it, and moves it in the store once it has crossed into another slot.
  const updateDrag = useCallback(() => {
    const state = drag.current;
    const strip = stripRef.current;
    if (!state?.active || !strip) return;
    const element = strip.querySelector<HTMLElement>(".tab.is-dragging");
    if (!element) return;

    // Measure without the offset: a transformed element reports its visual
    // rect, and the offset must be relative to the layout position.
    element.style.transform = "";
    // Over another target the tab waits in its slot; see above.
    if (state.ghost) return;
    const stripRect = strip.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    const left = state.x - state.grabX;
    const shown = Math.min(
      Math.max(left, stripRect.left),
      Math.max(stripRect.right - rect.width, stripRect.left),
    );
    element.style.transform = `translateX(${shown - rect.left}px)`;

    // Slot from the unclamped position: pinned at an edge, a wide tab's
    // visible centre could otherwise never pass the end tab's midpoint.
    const centre = left + rect.width / 2;
    let index = 0;
    for (const other of strip.querySelectorAll<HTMLElement>(".tab")) {
      if (other === element) continue;
      const otherRect = other.getBoundingClientRect();
      if (centre > otherRect.left + otherRect.width / 2) index += 1;
    }
    moveTab(state.id, index);
  }, [moveTab]);

  // Re-anchor the offset after every reorder commits: the element's layout
  // position changed while the pointer did not.
  useLayoutEffect(() => {
    if (dragging) updateDrag();
  }, [tabs, dragging, updateDrag]);

  // Holding a tab near either edge pans the strip so tabs hidden past it can
  // still be reached; runs on frames because the pointer may sit still.
  const edgeScroll = useCallback(() => {
    const state = drag.current;
    const strip = stripRef.current;
    if (!state?.active || !strip) return;
    if (!state.ghost) {
      const rect = strip.getBoundingClientRect();
      let delta = 0;
      if (state.x < rect.left + EDGE_SCROLL_ZONE) delta = -EDGE_SCROLL_STEP;
      else if (state.x > rect.right - EDGE_SCROLL_ZONE) delta = EDGE_SCROLL_STEP;
      if (delta !== 0) {
        const before = strip.scrollLeft;
        strip.scrollLeft += delta;
        if (strip.scrollLeft !== before) updateDrag();
      }
    }
    state.scrollFrame = requestAnimationFrame(edgeScroll);
  }, [updateDrag]);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || drag.current) return;
    const target = event.target as Element;
    if (target.closest(".tab-close")) return;
    const tab = target.closest<HTMLElement>(".tab");
    const id = tab?.dataset.tabId;
    if (!tab || !id) {
      // A press on the strip's blank part still focuses its pane.
      if (!target.closest("button")) setActivePane(paneId);
      return;
    }
    // Renaming is about the name: only a press on the label arms the pair.
    const onLabel = Boolean(target.closest(".tab-label"));
    const press = lastPress.current;
    const now = performance.now();
    if (onLabel && press && press.id === id && now - press.at < 400) {
      lastPress.current = null;
      // Cancel the compatibility mousedown: its default action would focus
      // the tab and blur the field the same press just opened.
      event.preventDefault();
      setRenamingId(id);
      return;
    }
    lastPress.current = onLabel ? { id, at: now } : null;
    const strip = event.currentTarget;
    try {
      strip.setPointerCapture(event.pointerId);
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotFoundError") return;
      throw error;
    }
    const cancel = () => finishDrag(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    const visibility = () => {
      if (document.hidden) cancel();
    };
    const end = (e: PointerEvent) => {
      if (e.pointerId !== drag.current?.pointerId) return;
      finishDrag(e.type === "pointerup", dropTargetAt(e.clientX, e.clientY, paneId, tabs.length));
    };
    drag.current = {
      id,
      pointerId: event.pointerId,
      strip,
      originalIndex: tabs.findIndex((item) => item.info.id === id),
      removeListeners: () => {
        window.removeEventListener("pointerup", end, true);
        window.removeEventListener("pointercancel", end, true);
        window.removeEventListener("keydown", key, true);
        window.removeEventListener("blur", cancel);
        document.removeEventListener("visibilitychange", visibility);
      },
      startX: event.clientX,
      startY: event.clientY,
      grabX: event.clientX - tab.getBoundingClientRect().left,
      x: event.clientX,
      y: event.clientY,
      active: false,
      scrollFrame: 0,
      ghost: null,
    };
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", end, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", visibility);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || state.pointerId !== event.pointerId) return;
    if (event.pointerType === "mouse" && (event.buttons & 1) === 0) {
      finishDrag(false);
      return;
    }
    state.x = event.clientX;
    state.y = event.clientY;
    if (!state.active) {
      const travelled = Math.hypot(event.clientX - state.startX, event.clientY - state.startY);
      if (travelled < DRAG_THRESHOLD) return;
      state.active = true;
      setTabDrag(state.id);
      state.scrollFrame = requestAnimationFrame(edgeScroll);
    }
    const target = dropTargetAt(event.clientX, event.clientY, paneId, tabs.length);
    if (target) {
      const tab = tabs.find((item) => item.info.id === state.id);
      showGhost(state, tab ? tabTitle(tab) : "");
    } else {
      hideGhost(state);
    }
    setTabDrag(state.id, target);
    updateDrag();
  };

  // Where a tab dragged from another strip would be inserted here. Clamped
  // like the drop itself, so the marker never promises a spot inside the
  // pinned region that the drop would refuse. The dragged tab is looked up in
  // every tab, because a tab coming from another pane is not in `tabs`.
  const draggedTab = allTabs.find((tab) => tab.info.id === draggingTabId);
  const marker =
    dropTarget?.paneId === paneId && dropTarget.zone === "strip"
      ? dropMarkerIndex(tabs, draggedTab, paneId, dropTarget.index)
      : null;

  return (
    <div
      className={[
        "tabstrip",
        overflow.left ? "can-scroll-left" : "",
        overflow.right ? "can-scroll-right" : "",
        draggingTabId ? "is-reordering" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      ref={stripRef}
      role="tablist"
      aria-label={t("tab.strip")}
      data-focus-region="tabs"
      tabIndex={-1}
      data-pane-id={paneId}
      onScroll={updateOverflow}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onLostPointerCapture={(event) => {
        if (event.pointerId === drag.current?.pointerId) finishDrag(false);
      }}
      onContextMenu={onContextMenu}
      onKeyDown={(event) => {
        // F6 puts focus on the strip itself, not on a tab: F2 has to work
        // there too, for the tab the strip is showing.
        if (event.key !== "F2" || event.defaultPrevented) return;
        const id = shownId ?? tabs[0]?.info.id;
        if (!id) return;
        event.preventDefault();
        setRenamingId(id);
      }}
    >
      <div className="tabstrip-fade-left" aria-hidden="true" />
      {tabs.flatMap((tab, index) => {
        const active = tab.info.id === shownId;
        const sessionColor = tab.info.color ?? colorForSession(tab.info.profileId ?? tab.info.name);
        const activity = activityLabel(tab, t);
        const state = t(`tab.state.${tab.state}`);
        const path = sessionPath(tab);
        const tool = tab.state === "connected" ? toolName(tools[tab.info.id]) : "";
        const directory = path.split(/[\\/]/).filter(Boolean).pop();
        const context =
          ((!agentTab || !active) && tool) ||
          (repeated.has(sessionKey(tab.info)) && !tab.title && directory);
        const details = [state, tab.message, activity, tool, path, tab.remoteTitle]
          .filter(Boolean)
          .join(" · ");
        const tooltip = [
          tab.info.protocol,
          tab.info.address,
          details,
          tab.attention ? t("tab.awaitingInput") : "",
        ]
          .filter(Boolean)
          .join(" · ");
        const element = (
          <div
            key={tab.info.id}
            className={[
              "tab",
              active ? "is-active" : "",
              tab.pinned ? "is-pinned" : "",
              tab.failedExit !== undefined ? "is-command-failed" : "",
              `is-${tab.state}`,
              `is-command-${tab.commandActivity}`,
              tab.info.id === draggingTabId ? "is-dragging" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            style={{ "--session-color": sessionColor } as CSSProperties}
            id={`tab-${tab.info.id}`}
            role="tab"
            aria-selected={active}
            aria-label={`${tab.number}. ${tabTitle(tab)} · ${details}`}
            tabIndex={active ? 0 : -1}
            data-tab-id={tab.info.id}
            onMouseDown={() => setActive(tab.info.id)}
            onAuxClick={(event) => {
              // Middle-click closes, the way every tab strip behaves. A pinned
              // tab is exempt: that gesture is easy to make by accident, and
              // pinning is a promise to keep it. Its own Close still works.
              if (event.button !== 1) return;
              event.preventDefault();
              if (tab.pinned) return;
              requestCloseTabs([tab.info.id]);
            }}
            onKeyDown={(event) => onTabKeyDown(event, index, tab.info.id)}
            title={`${tooltip}${tab.commandActivity === "complete" && tab.activityKind !== "ai" ? t("tab.selectToView") : ""}`}
          >
            {tab.pinned && (
              <span className="tab-pin" aria-hidden="true">
                <Icon name="pin" />
              </span>
            )}
            <span className="tab-index">{tab.number}.</span>
            <span className="tab-dot" aria-hidden="true" />
            {tab.attention && tab.state !== "closed" && (
              <span className="tab-bell" aria-hidden="true" title={t("tab.awaitingInput")}>
                <Icon name="bell" />
              </span>
            )}
            {renamingId === tab.info.id ? (
              <input
                className="tab-rename"
                // Nothing selects or drags the tab while its name is being
                // typed: the pointer belongs to the field.
                autoFocus
                defaultValue={tabTitle(tab)}
                aria-label={t("tab.renameField")}
                // The whole name is selected, so the first keystroke replaces
                // it instead of appending to it.
                onFocus={(event) => event.currentTarget.select()}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                onBlur={(event) => {
                  if (!renameCancel.current) renameTab(tab.info.id, event.currentTarget.value);
                  renameCancel.current = false;
                  setRenamingId(null);
                }}
                onKeyDown={(event) => {
                  // An IME's Enter picks a candidate; it is not a commit.
                  if (event.nativeEvent.isComposing) {
                    event.stopPropagation();
                    return;
                  }
                  const field = event.currentTarget;
                  // Focus never falls to <body>. A committed name hands the
                  // keys to the shell of that tab (the same place clicking the
                  // tab leads); a cancelled one stays on the tab.
                  const tabElement = field.closest<HTMLElement>(".tab");
                  if (event.key === "Enter") {
                    event.preventDefault();
                    field.blur();
                    const controller = getController(tab.info.id);
                    if (active && controller) controller.focus();
                    else tabElement?.focus();
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    renameCancel.current = true;
                    field.blur();
                    tabElement?.focus();
                  }
                  event.stopPropagation();
                }}
              />
            ) : (
              <span
                className="tab-label"
                // The fastest way to name a tab: double-click the name itself.
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  setRenamingId(tab.info.id);
                }}
              >
                {tabTitle(tab)}
              </span>
            )}
            {tab.failedExit !== undefined && (
              <span className="tab-failure" aria-hidden="true">
                <Icon name="warning" />
                {tab.failedExit}
              </span>
            )}
            {renamingId !== tab.info.id && context && context !== tabTitle(tab) && (
              <span className="tab-context" aria-hidden="true">
                {context}
              </span>
            )}
            <button
              className="tab-close"
              // Kept out of the tab order: the strip is one Tab stop, and the
              // tab's own Delete/Backspace close it.
              tabIndex={-1}
              // Guards the tab's own mousedown: closing must not select it.
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                requestCloseTabs([tab.info.id]);
              }}
              title={t("tab.closeSession")}
              aria-label={t("tab.closeSession")}
            >
              <Icon name="close" />
            </button>
          </div>
        );
        return marker === index
          ? [<div className="tab-drop-marker" key="drop" aria-hidden="true" />, element]
          : [element];
      })}
      {marker !== null && marker >= tabs.length && (
        <div className="tab-drop-marker" aria-hidden="true" />
      )}

      {showActions && (
        <div
          className="tabstrip-actions"
          // Every control in this block can vanish when the strip fits again,
          // so the block as a whole records that the keyboard is in it.
          onFocus={() => {
            scrollFocused.current = true;
          }}
          onBlur={() => {
            scrollFocused.current = false;
          }}
        >
          {agentTab && <AgentTabActions id={agentTab.info.id} />}
          {(overflow.left || overflow.right) && (
            <>
              {/* Scrolling the strip is no reason to take the keyboard from the
              session, which a pressed button does on WebView2. */}
              <button
                className="panel-action"
                disabled={!overflow.left}
                onFocus={() => {
                  scrollFocused.current = true;
                }}
                onBlur={() => {
                  scrollFocused.current = false;
                }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => scrollByTab("left")}
                title={t("tab.scrollLeft")}
                aria-label={t("tab.scrollLeft")}
              >
                <Icon name="chevron-left" />
              </button>
              <button
                className="panel-action"
                disabled={!overflow.right}
                onFocus={() => {
                  scrollFocused.current = true;
                }}
                onBlur={() => {
                  scrollFocused.current = false;
                }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => scrollByTab("right")}
                title={t("tab.scrollRight")}
                aria-label={t("tab.scrollRight")}
              >
                <Icon name="chevron-right" />
              </button>
              <button
                className={`panel-action tab-list-button${listMenu ? " is-open" : ""}`}
                onMouseDown={() => {
                  listWasOpen.current = listMenu !== null;
                }}
                onClick={(event) => {
                  if (listWasOpen.current) return;
                  const rect = event.currentTarget.getBoundingClientRect();
                  setListMenu({ x: rect.right, y: rect.bottom + 2 });
                }}
                onFocus={() => {
                  scrollFocused.current = true;
                }}
                onBlur={() => {
                  scrollFocused.current = false;
                }}
                title={listButtonLabel}
                aria-label={listButtonLabel}
                aria-haspopup="menu"
                aria-expanded={listMenu !== null}
              >
                <Icon name="chevron-down" />
                {attentionCount > 0 && <span className="tab-list-attention" aria-hidden="true" />}
              </button>
            </>
          )}
        </div>
      )}

      {listMenu && (
        <ContextMenu
          x={listMenu.x}
          y={listMenu.y}
          align="right"
          className="tab-list-menu"
          items={listItems}
          onClose={closeListMenu}
        />
      )}

      {stripMenu && (
        <ContextMenu
          x={stripMenu.x}
          y={stripMenu.y}
          items={[
            {
              label: t("tab.reopen"),
              icon: "history",
              shortcut: reopenKey,
              disabled: closedTabs.length === 0,
              action: () => void reopenClosedTab(paneId),
            },
          ]}
          onClose={closeStripMenu}
        />
      )}

      {persistentId && <PersistentTerminalDialog id={persistentId} onClose={closePersistent} />}
      {tabMenu && (
        <ContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          items={tabMenuItems(tabMenu.id)}
          onClose={closeTabMenu}
        />
      )}
    </div>
  );
}
