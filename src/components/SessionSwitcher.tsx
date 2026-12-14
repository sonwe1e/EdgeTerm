import { useEffect, useMemo, useRef, useState } from "react";
import { useAgents } from "../agents/model";
import { activityLabel, needsReview, sessionPath, toolName } from "../sessionPresentation";
import { tabTitle, useStore } from "../store";
import { getController } from "../terminalRegistry";
import { useT } from "../useT";
import { Icon } from "./icons";
import { ModalDialog } from "./ModalDialog";

/** This search only navigates existing tabs. Host-like queries never start a connection. */
export function SessionSwitcher({ order, onClose }: { order: string[]; onClose: () => void }) {
  const t = useT();
  const tabs = useStore((s) => s.tabs);
  const active = useStore((s) => s.activeId);
  const panes = useStore((s) => s.panes);
  const tools = useAgents((s) => s.recognized);
  const [query, setQuery] = useState("");
  const [attention, setAttention] = useState(false);
  const [selected, setSelected] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => {
    const rank = new Map(order.map((id, i) => [id, i]));
    return tabs
      .map((tab) => {
        const id = tab.info.id;
        const title = tabTitle(tab);
        const tool = tab.state === "connected" ? toolName(tools[id]) : "";
        const pane =
          panes.length > 1
            ? t("switch.pane", { number: panes.findIndex((p) => p.id === tab.paneId) + 1 })
            : "";
        const state = t(`tab.state.${tab.state}`);
        const activity = activityLabel(tab, t);
        const status =
          tab.state !== "connected"
            ? state
            : (activity ?? (tab.attention ? t("switch.bell") : state));
        const path = sessionPath(tab);
        const address = tab.info.address || tab.profile.host;
        const user = tab.profile.username;
        const host = address && user && !address.includes("@") ? user + "@" + address : address;
        const detail =
          [...new Set([host, path, tab.remoteTitle].filter(Boolean))].join("  ·  ") ||
          tab.info.protocol;
        const searchable = [
          tab.number,
          title,
          tool,
          pane,
          tab.info.name,
          tab.info.protocol,
          host,
          tab.profile.host,
          user,
          path,
          tab.remoteTitle,
          status,
          tab.attention ? t("switch.bell") : "",
        ]
          .join(" ")
          .toLowerCase();
        return {
          id,
          title,
          tool,
          pane,
          detail,
          status,
          searchable,
          tab,
          review: id !== active && needsReview(tab),
          rank: id === active ? Infinity : (rank.get(id) ?? order.length),
        };
      })
      .sort((a, b) => a.rank - b.rank || a.tab.number - b.tab.number);
  }, [tabs, active, panes, tools, order, t]);

  const matches = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/);
    return rows.filter(
      (row) => (!attention || row.review) && words.every((word) => row.searchable.includes(word)),
    );
  }, [rows, query, attention]);
  const reviewCount = useMemo(() => rows.filter((row) => row.review).length, [rows]);
  const resetFilters = () => {
    setQuery("");
    setAttention(false);
    setSelected(undefined);
    input.current?.focus();
  };
  const index = Math.max(
    0,
    matches.findIndex((row) => row.id === selected),
  );
  const current = matches[index]?.id;
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [index, current, query, attention]);

  const activate = (id: string) => {
    const state = useStore.getState();
    if (!state.tabs.some((tab) => tab.info.id === id)) return;
    onClose();
    state.setActive(id);
    requestAnimationFrame(() => {
      if (useStore.getState().activeId === id && !document.querySelector("dialog[open]"))
        getController(id)?.focus();
    });
  };
  return (
    <ModalDialog
      open
      onClose={onClose}
      ariaLabel={t("sc.switchSession.label")}
      contentClassName="session-switcher"
      initialFocus="input"
    >
      <div className="switch-search">
        <Icon name="search" />
        <input
          ref={input}
          role="combobox"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-label={t("switch.search")}
          aria-controls="switch-list"
          aria-activedescendant={current ? "session-option-" + index : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={t("switch.search")}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelected(undefined);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && current) {
              event.preventDefault();
              activate(current);
            }
            if (matches.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              setSelected(matches[(index + step + matches.length) % matches.length].id);
            }
          }}
        />
        <button
          type="button"
          className="panel-action"
          aria-label={t("common.close")}
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="switch-tools">
        <span role="status">{t("switch.results", { count: matches.length })}</span>
        <button
          type="button"
          aria-pressed={attention}
          onClick={() => {
            setAttention(!attention);
            setSelected(undefined);
            input.current?.focus();
          }}
        >
          <Icon name="bell" />
          {t("switch.attention", { count: reviewCount })}
        </button>
      </div>
      <div id="switch-list" role="listbox" aria-label={t("sc.switchSession.label")} ref={list}>
        {matches.map(({ id, tab, title, tool, pane, detail, status, review }, i) => (
          <div
            className="session-option"
            id={"session-option-" + i}
            key={id}
            role="option"
            aria-selected={i === index}
            title={detail}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => activate(id)}
          >
            <span className="switch-number">{tab.number}</span>
            <span className="switch-body">
              <span className="switch-title">
                <strong>{title}</strong>
                {tool && <span>{tool}</span>}
                {pane && <small>{pane}</small>}
                {id === active && <small>{t("switch.current")}</small>}
              </span>
              <span className="switch-detail" dir="auto">
                {detail}
              </span>
            </span>
            <span
              className="switch-state"
              data-state={
                tab.failedExit !== undefined || tab.state === "error"
                  ? "error"
                  : review
                    ? "review"
                    : tab.commandActivity
              }
            >
              {tab.attention && <Icon name="bell" />}
              {status}
            </span>
          </div>
        ))}
      </div>
      {!matches.length && (
        <div className="switch-empty">
          <span role="status">{t("switch.empty")}</span>
          {(query || attention) && (
            <button type="button" className="panel-empty-action" onClick={resetFilters}>
              {t("panel.clearFilter")}
            </button>
          )}
        </div>
      )}
      <div className="switch-footer">
        <kbd>↑ ↓</kbd>
        {t("switch.select")}
        <kbd>Enter</kbd>
        {t("switch.go")}
        <kbd>Esc</kbd>
        {t("common.close")}
      </div>
    </ModalDialog>
  );
}
