import { type ReactElement, type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { exportAppData, importAppData, importSshConfig } from "../dataTransfer";
import { errorText } from "../errorInfo";
import { useFileTransfers } from "../fileTransfers";
import { commandHistory } from "../history";
import { LANGUAGES, LANGUAGE_LABELS, type Language } from "../i18n";
import { ask } from "../nativeDialog";
import { programClipboardLabels, type ProgramClipboardMode } from "../osc52";
import { HAS_TRAY, IS_MAC, IS_WINDOWS } from "../platform";
import { DOCK_NAMES, dockLabels, dockOf, panelLabels, PANEL_NAMES } from "../panelDock";
import { useStore } from "../store";
import type { GutterMode, RightClickAction } from "../terminal";
import type { CloseAction } from "../storeTypes";
import { THEME_MODES, themeLabels, type ThemeMode } from "../types";
import { useT } from "../useT";
import { Icon, type IconName } from "./icons";
import { ModalDialog } from "./ModalDialog";
import { SshReuseSetting } from "./SshReuseSetting";
import "../styles/settings.styles.css";

interface Props {
  onClose: () => void;
  /** Opens the display settings dialog (the app's own font and cursor sheet). */
  onDisplaySettings: () => void;
}

function SettingsBrowser({
  children,
}: {
  children: ReactElement<{ icon: IconName; title: string }>[];
}) {
  const t = useT();
  const [category, setCategory] = useState(-1);
  const [query, setQuery] = useState("");
  const [count, setCount] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);

  // Search the localized labels, hints and option text as rendered, including
  // shared controls. Keep every row mounted so edits and native focus survive.
  useLayoutEffect(() => {
    const container = body.current;
    if (!container) return;
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let found = 0;
    container.querySelectorAll<HTMLElement>(".settings-group").forEach((group, index) => {
      const heading = group.querySelector(".settings-group-heading")?.textContent ?? "";
      let visible = 0;
      for (const row of group.querySelectorAll<HTMLElement>(
        ":scope > .settings-row, :scope > .ssh-reuse-setting",
      )) {
        const text = words.length ? (heading + " " + row.textContent).toLowerCase() : "";
        row.hidden = !words.every((word) => text.includes(word));
        if (!row.hidden) visible++;
      }
      group.hidden = !visible || (category >= 0 && category !== index);
      if (!group.hidden) found += visible;
    });
    container.scrollTop = 0;
    setCount(found);
  }, [query, category, t]);

  const clear = () => {
    setQuery("");
    input.current?.focus();
  };
  const items = [
    { icon: "list-selection" as const, title: t("settings.all") },
    ...children.map((group) => group.props),
  ];
  return (
    <div className="settings-browser">
      <div className="settings-sidebar">
        <div className="settings-search">
          <Icon name="search" />
          <input
            ref={input}
            type="text"
            role="searchbox"
            aria-label={t("settings.search")}
            placeholder={t("settings.search")}
            value={query}
            spellCheck={false}
            onChange={(event) => {
              setCategory(-1);
              setQuery(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "ArrowDown" || event.key === "Enter") {
                event.preventDefault();
                // Move to the selected radio or first actionable control without
                // changing a preference or invoking an action on the user's behalf.
                body.current
                  ?.querySelector<HTMLElement>(
                    ".settings-group:not([hidden]) > :is(.settings-row, .ssh-reuse-setting):not([hidden]) :is(button, input:not([type=radio]), input:checked, select):enabled",
                  )
                  ?.focus();
              }
              if (event.key === "Escape" && query) {
                event.preventDefault();
                clear();
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="panel-action"
              onClick={clear}
              aria-label={t("settings.clearSearch")}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
        <nav aria-label={t("settings.categories")}>
          {items.map(({ icon, title }, index) => (
            <button
              key={icon}
              type="button"
              aria-pressed={category === index - 1}
              onClick={() => {
                setQuery("");
                setCategory(index - 1);
              }}
            >
              <Icon name={icon} />
              {title}
            </button>
          ))}
        </nav>
      </div>
      <div className="dialog-body settings-body" ref={body}>
        {query.trim() && count > 0 && (
          <div className="settings-results" role="status">
            {t("settings.matches", { count })}
          </div>
        )}
        {children}
        {count === 0 && (
          <div className="settings-empty" role="status">
            {t("settings.noMatches")}
            <button className="panel-empty-action" type="button" onClick={clear}>
              {t("settings.clearSearch")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function TerminalSample({ gutter }: { gutter: GutterMode }) {
  return (
    <div className="settings-terminal-sample" aria-hidden="true">
      {(gutter === "both" || gutter === "time") && <span>12:08:32</span>}
      {(gutter === "both" || gutter === "line") && <span>42</span>}
      <b>~/workspace</b> $ git status
    </div>
  );
}

function SettingsGroup({
  icon,
  title,
  hint,
  children,
}: {
  icon: IconName;
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="settings-group">
      <div className="settings-group-heading">
        <Icon name={icon} />
        <span>{title}</span>
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </section>
  );
}

/** One row: the setting named on the left, its control or action on the right. */
function SettingsRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children?: ReactNode;
}) {
  return (
    <div className="settings-row">
      <span className="settings-row-main">
        <span className="settings-row-label">{label}</span>
        {hint && <span className="settings-row-hint">{hint}</span>}
      </span>
      {children}
    </div>
  );
}

/** A row whose control is a single switch. */
function SettingsCheck({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="settings-row settings-check-row">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="settings-row-main">
        <span className="settings-row-label">{label}</span>
        {hint && <span className="settings-row-hint">{hint}</span>}
      </span>
    </label>
  );
}

/**
 * A radio group drawn as a row of choices. Native radios keep the arrow-key
 * switching and the group name; the label draws the choice, the way the
 * tunnel form's direction segments do (forward.styles.css).
 */
function SettingsChoices<T extends string>({
  name,
  value,
  options,
  onChange,
}: {
  name: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="settings-choices">
      <legend className="sr-only">{name}</legend>
      {options.map((option) => (
        <label key={option.value} className="settings-choice">
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            onChange={() => onChange(option.value)}
          />
          <span>{option.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

/**
 * The settings surface the 1.2.6 review asked for (PD-06): the preferences
 * that used to be scattered over seven places, gathered into groups. Every
 * preference here is store-driven, so a control in this dialog and the menu
 * entry it mirrors read the same state and stay in step; the two surfaces
 * that own richer controls of their own (the display settings dialog and the
 * status bar's transfer popover) are opened rather than copied.
 */
export function SettingsDialog({ onClose, onDisplaySettings }: Props) {
  const t = useT();
  const defaultShell = useStore((s) => s.defaultShell);
  const setDefaultShell = useStore((s) => s.setDefaultShell);
  const copyOnSelect = useStore((s) => s.copyOnSelect);
  const setCopyOnSelect = useStore((s) => s.setCopyOnSelect);
  const pasteWarning = useStore((s) => s.pasteWarning);
  const setPasteWarning = useStore((s) => s.setPasteWarning);
  const programClipboard = useStore((s) => s.programClipboard);
  const setProgramClipboard = useStore((s) => s.setProgramClipboard);
  const rightClickAction = useStore((s) => s.rightClickAction);
  const setRightClickAction = useStore((s) => s.setRightClickAction);
  const closeAction = useStore((s) => s.closeAction);
  const setCloseAction = useStore((s) => s.setCloseAction);
  const suggestionsEnabled = useStore((s) => s.suggestionsEnabled);
  const setSuggestionsEnabled = useStore((s) => s.setSuggestionsEnabled);
  const agentControlsVisible = useStore((s) => s.agentControlsVisible);
  const setAgentControlsVisible = useStore((s) => s.setAgentControlsVisible);
  const gutterMode = useStore((s) => s.gutterMode);
  const setGutterMode = useStore((s) => s.setGutterMode);
  const theme = useStore((s) => s.theme);
  const setTheme = useStore((s) => s.setTheme);
  const language = useStore((s) => s.language);
  const setLanguage = useStore((s) => s.setLanguage);
  const panels = useStore((s) => (s.panelsCollapsed ? null : s.panels));
  const togglePanel = useStore((s) => s.togglePanel);
  const panelDocks = useStore((s) => s.panelDocks);
  const movePanel = useStore((s) => s.movePanel);
  const resetPanelLayout = useStore((s) => s.resetPanelLayout);
  const resetSettings = useStore((s) => s.resetSettings);
  const setStatus = useStore((s) => s.setStatus);

  const themes = themeLabels(t);
  const panelNames = panelLabels(t);
  const docks = dockLabels(t);
  const clipboards = programClipboardLabels(t);
  const gutterOptions: { value: GutterMode; label: string }[] = [
    { value: "both", label: t("menu.gutterBoth") },
    { value: "line", label: t("menu.gutterLine") },
    { value: "time", label: t("menu.gutterTime") },
    { value: "off", label: t("menu.gutterOff") },
  ];
  const clipboardOptions: { value: ProgramClipboardMode; label: string }[] = [
    { value: "ask", label: clipboards.ask },
    { value: "allow", label: clipboards.allow },
    { value: "deny", label: clipboards.deny },
  ];
  const closeOptions: { value: CloseAction; label: string }[] = [
    { value: "ask", label: t("menu.closeAsk") },
    { value: "tray", label: t("menu.closeTray") },
    { value: "exit", label: t("menu.closeExit") },
  ];
  const themeOptions: { value: ThemeMode; label: string }[] = THEME_MODES.map((mode) => ({
    value: mode,
    label: themes[mode],
  }));
  const languageOptions: { value: Language; label: string }[] = LANGUAGES.map((lang) => ({
    value: lang,
    label: LANGUAGE_LABELS[lang],
  }));
  // With Copy on Select the selection is copied already, so this mode only
  // pastes — the same label the Edit menu shows.
  const rightClickOptions: { value: RightClickAction; label: string }[] = [
    { value: "menu", label: t("menu.rightClickShowMenu") },
    {
      value: "copyPaste",
      label: copyOnSelect ? t("menu.rightClickPaste") : t("menu.rightClickCopyOrPaste"),
    },
  ];

  // The two surfaces that own richer controls are opened, not copied: this
  // dialog closes first so the one it hands over is not stacked under it.
  const openDisplaySettings = () => {
    onClose();
    onDisplaySettings();
  };
  const openTransferCenter = () => {
    onClose();
    useFileTransfers.getState().openSettings();
  };
  // A data flow takes over with a native picker (and, for an SSH config
  // import, its own chooser dialog), so it starts from a closed settings
  // dialog and reports through the status bar.
  const runDataAction = (action: () => void) => {
    onClose();
    action();
  };

  const restoreDefaults = () => {
    void (async () => {
      const confirmed = await ask(t("confirm.restoreDefaults"), {
        title: t("confirm.restoreDefaultsTitle"),
        kind: "warning",
        okLabel: t("confirm.restore"),
        cancelLabel: t("common.cancel"),
      });
      if (!confirmed) return;
      resetSettings();
      setStatus(t("status.defaultSettingsRestored"));
    })();
  };

  const clearCommandHistory = () => {
    void (async () => {
      const confirmed = await ask(t("confirm.clearCommandHistory"), {
        title: t("confirm.clearCommandHistoryTitle"),
        kind: "warning",
        okLabel: t("confirm.clear"),
        cancelLabel: t("common.cancel"),
      });
      if (!confirmed) return;
      try {
        await commandHistory.clear();
        setStatus(t("status.commandHistoryCleared"));
      } catch (error) {
        setStatus(t("status.commandHistoryClearFailed", { error: errorText(error) }));
      }
    })();
  };

  return (
    <ModalDialog
      open
      labelledBy="settings-title"
      contentClassName="settings-dialog"
      initialFocus=".settings-search input"
      onClose={onClose}
      dismissable={false}
    >
      <div className="dialog-header">
        <span id="settings-title">{t("settings.title")}</span>
        <button
          className="panel-action"
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
        >
          <Icon name="close" />
        </button>
      </div>
      <SettingsBrowser>
        <SettingsGroup icon="symbol-color" title={t("settings.groupAppearance")}>
          <TerminalSample gutter={gutterMode} />
          <SettingsRow label={t("menu.theme")}>
            <SettingsChoices
              name={t("menu.theme")}
              value={theme}
              options={themeOptions}
              onChange={setTheme}
            />
          </SettingsRow>
          <SettingsRow label={t("menu.displaySettings")} hint={t("settings.displaySettingsHint")}>
            <button type="button" className="btn settings-go" onClick={openDisplaySettings}>
              {t("settings.open")}
            </button>
          </SettingsRow>
          <SettingsRow label={t("menu.timestampLine")}>
            <SettingsChoices
              name={t("menu.timestampLine")}
              value={gutterMode}
              options={gutterOptions}
              onChange={setGutterMode}
            />
          </SettingsRow>
          <SettingsCheck
            label={t("settings.showAgentControls")}
            checked={agentControlsVisible}
            onChange={setAgentControlsVisible}
          />
        </SettingsGroup>

        <SettingsGroup icon="terminal" title={t("settings.groupTerminal")}>
          <SettingsRow label={t("settings.defaultShell")} hint={t("settings.defaultShellHint")}>
            <input
              aria-label={t("settings.defaultShell")}
              className="settings-shell"
              spellCheck={false}
              placeholder={IS_WINDOWS ? "%COMSPEC%" : "$SHELL"}
              list="default-shell-options"
              value={defaultShell}
              onChange={(e) => setDefaultShell(e.target.value)}
            />
            <datalist id="default-shell-options">
              {(IS_WINDOWS
                ? ["pwsh.exe", "powershell.exe", "cmd.exe", "wsl.exe"]
                : ["/bin/bash", "/bin/zsh", "fish"]
              ).map((shell) => (
                <option key={shell} value={shell} />
              ))}
            </datalist>
          </SettingsRow>
          <SettingsCheck
            label={t("menu.copyOnSelect")}
            checked={copyOnSelect}
            onChange={setCopyOnSelect}
          />
          <SettingsCheck
            label={t("menu.warnMultiLinePaste")}
            checked={pasteWarning}
            onChange={setPasteWarning}
          />
          <SettingsRow label={t("menu.programsCanSetClipboard")}>
            <SettingsChoices
              name={t("menu.programsCanSetClipboard")}
              value={programClipboard}
              options={clipboardOptions}
              onChange={setProgramClipboard}
            />
          </SettingsRow>
          {/* Mouse copy / paste is a Windows / Linux choice; macOS terminals
              always open the menu, so the row is left out there, as the Edit
              menu leaves its submenu out. */}
          {!IS_MAC && (
            <SettingsRow label={t("menu.rightClick")}>
              <SettingsChoices
                name={t("menu.rightClick")}
                value={rightClickAction}
                options={rightClickOptions}
                onChange={setRightClickAction}
              />
            </SettingsRow>
          )}
          {HAS_TRAY && (
            <SettingsRow label={t("menu.closeWindow")}>
              <SettingsChoices
                name={t("menu.closeWindow")}
                value={closeAction}
                options={closeOptions}
                onChange={setCloseAction}
              />
            </SettingsRow>
          )}
          <SettingsCheck
            label={t("menu.commandSuggestions")}
            checked={suggestionsEnabled}
            onChange={setSuggestionsEnabled}
          />
        </SettingsGroup>

        <SettingsGroup icon="plug" title={t("settings.groupConnection")}>
          {/* The session panel's own control, inlined: it is store-driven, so
              the two surfaces share one state. */}
          <SshReuseSetting />
        </SettingsGroup>

        <SettingsGroup
          icon="arrow-swap"
          title={t("settings.groupTransfer")}
          hint={t("settings.transferHint")}
        >
          <SettingsRow label={t("settings.transferSettings")} hint={t("settings.transferLocation")}>
            <button type="button" className="btn settings-go" onClick={openTransferCenter}>
              {t("settings.open")}
            </button>
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup icon="multiple-windows" title={t("settings.groupPanels")}>
          <SettingsRow label={t("settings.panelsVisible")}>
            <span className="settings-checks">
              {PANEL_NAMES.map((panel) => (
                <label key={panel} className="settings-choice">
                  <input
                    type="checkbox"
                    checked={panels?.[panel] ?? false}
                    onChange={() => togglePanel(panel)}
                  />
                  <span>{panelNames[panel]}</span>
                </label>
              ))}
            </span>
          </SettingsRow>
          {PANEL_NAMES.map((panel) => (
            <SettingsRow key={panel} label={t("settings.panelDock", { panel: panelNames[panel] })}>
              <SettingsChoices
                name={panelNames[panel]}
                value={dockOf(panelDocks, panel)}
                options={DOCK_NAMES.map((dock) => ({
                  value: dock,
                  label: docks[dock],
                }))}
                onChange={(dock) => movePanel(panel, dock)}
              />
            </SettingsRow>
          ))}
          <SettingsRow label={t("menu.resetPanelLayout")}>
            <button type="button" className="btn settings-go" onClick={() => resetPanelLayout()}>
              {t("settings.reset")}
            </button>
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup icon="export" title={t("settings.groupData")}>
          <SettingsRow label={t("menu.exportData")}>
            <button
              type="button"
              className="btn settings-go"
              onClick={() => runDataAction(() => void exportAppData())}
            >
              {t("settings.open")}
            </button>
          </SettingsRow>
          <SettingsRow label={t("menu.importData")}>
            <button
              type="button"
              className="btn settings-go"
              onClick={() => runDataAction(() => void importAppData())}
            >
              {t("settings.open")}
            </button>
          </SettingsRow>
          <SettingsRow label={t("menu.importOpenSshConfig")}>
            <button
              type="button"
              className="btn settings-go"
              onClick={() => runDataAction(() => void importSshConfig())}
            >
              {t("settings.open")}
            </button>
          </SettingsRow>
          <SettingsRow label={t("menu.language")}>
            <SettingsChoices
              name={t("menu.language")}
              value={language}
              options={languageOptions}
              onChange={setLanguage}
            />
          </SettingsRow>
          <SettingsRow label={t("menu.clearCommandHistory")}>
            <button type="button" className="btn settings-go" onClick={clearCommandHistory}>
              {t("confirm.clear")}
            </button>
          </SettingsRow>
          <SettingsRow label={t("menu.restoreDefaultSettings")} hint={t("settings.restoreNote")}>
            <button type="button" className="btn is-danger settings-go" onClick={restoreDefaults}>
              {t("confirm.restore")}
            </button>
          </SettingsRow>
        </SettingsGroup>
      </SettingsBrowser>
      <div className="dialog-footer">
        <span className="settings-note" title={t("settings.intro")}>
          {t("settings.live")}
        </span>
        <button type="button" className="btn" onClick={onClose}>
          {t("common.close")}
        </button>
      </div>
    </ModalDialog>
  );
}
