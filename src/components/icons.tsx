// The chrome's icons are Codicons, VS Code's own set (Microsoft, CC BY 4.0;
// https://github.com/microsoft/vscode-codicons), inlined from the package's
// SVG sources: a 16px pixel grid with 1px strokes, so they stay crisp at the
// size they were drawn for and take `currentColor`. Render them at 16px —
// scaling loses the pixel alignment that makes them read so cleanly. The
// Filer's file-type icons are a separate set (`FileIcon`).
import add from "@vscode/codicons/src/icons/add.svg?raw";
import arrowDown from "@vscode/codicons/src/icons/arrow-down.svg?raw";
import arrowLeft from "@vscode/codicons/src/icons/arrow-left.svg?raw";
import arrowRight from "@vscode/codicons/src/icons/arrow-right.svg?raw";
import arrowSwap from "@vscode/codicons/src/icons/arrow-swap.svg?raw";
import arrowUp from "@vscode/codicons/src/icons/arrow-up.svg?raw";
import bell from "@vscode/codicons/src/icons/bell.svg?raw";
import book from "@vscode/codicons/src/icons/book.svg?raw";
import broadcast from "@vscode/codicons/src/icons/broadcast.svg?raw";
import caseSensitive from "@vscode/codicons/src/icons/case-sensitive.svg?raw";
import check from "@vscode/codicons/src/icons/check.svg?raw";
import chevronDown from "@vscode/codicons/src/icons/chevron-down.svg?raw";
import chevronLeft from "@vscode/codicons/src/icons/chevron-left.svg?raw";
import chevronRight from "@vscode/codicons/src/icons/chevron-right.svg?raw";
import circuitBoard from "@vscode/codicons/src/icons/circuit-board.svg?raw";
import clockface from "@vscode/codicons/src/icons/clockface.svg?raw";
import closeAll from "@vscode/codicons/src/icons/close-all.svg?raw";
import clearAll from "@vscode/codicons/src/icons/clear-all.svg?raw";
import clippy from "@vscode/codicons/src/icons/clippy.svg?raw";
import close from "@vscode/codicons/src/icons/close.svg?raw";
import cloudDownload from "@vscode/codicons/src/icons/cloud-download.svg?raw";
import cloudUpload from "@vscode/codicons/src/icons/cloud-upload.svg?raw";
import copy from "@vscode/codicons/src/icons/copy.svg?raw";
import cursor from "@vscode/codicons/src/icons/cursor.svg?raw";
import multipleWindows from "@vscode/codicons/src/icons/multiple-windows.svg?raw";
import debugDisconnect from "@vscode/codicons/src/icons/debug-disconnect.svg?raw";
import debugStop from "@vscode/codicons/src/icons/debug-stop.svg?raw";
import diff from "@vscode/codicons/src/icons/diff.svg?raw";
import discard from "@vscode/codicons/src/icons/discard.svg?raw";
import findInFiles from "@vscode/codicons/src/icons/search-fuzzy.svg?raw";
import debugPause from "@vscode/codicons/src/icons/debug-pause.svg?raw";
import debugRestart from "@vscode/codicons/src/icons/debug-restart.svg?raw";
import play from "@vscode/codicons/src/icons/play.svg?raw";
import edit from "@vscode/codicons/src/icons/edit.svg?raw";
import ellipsis from "@vscode/codicons/src/icons/ellipsis.svg?raw";
import error from "@vscode/codicons/src/icons/error.svg?raw";
// `export` is a reserved word, so the binding carries the suffix.
import exportIcon from "@vscode/codicons/src/icons/export.svg?raw";
import eyeClosed from "@vscode/codicons/src/icons/eye-closed.svg?raw";
import file from "@vscode/codicons/src/icons/file.svg?raw";
import fileMedia from "@vscode/codicons/src/icons/file-media.svg?raw";
import folder from "@vscode/codicons/src/icons/folder.svg?raw";
import folderOpened from "@vscode/codicons/src/icons/folder-opened.svg?raw";
import gitBranch from "@vscode/codicons/src/icons/git-branch.svg?raw";
import gitCommit from "@vscode/codicons/src/icons/git-commit.svg?raw";
import globe from "@vscode/codicons/src/icons/globe.svg?raw";
import goToFile from "@vscode/codicons/src/icons/go-to-file.svg?raw";
import history from "@vscode/codicons/src/icons/history.svg?raw";
import home from "@vscode/codicons/src/icons/home.svg?raw";
import info from "@vscode/codicons/src/icons/info.svg?raw";
import key from "@vscode/codicons/src/icons/key.svg?raw";
import keyboardTab from "@vscode/codicons/src/icons/keyboard-tab.svg?raw";
import linkExternal from "@vscode/codicons/src/icons/link-external.svg?raw";
import listSelection from "@vscode/codicons/src/icons/list-selection.svg?raw";
import move from "@vscode/codicons/src/icons/move.svg?raw";
import newFile from "@vscode/codicons/src/icons/new-file.svg?raw";
import newFolder from "@vscode/codicons/src/icons/new-folder.svg?raw";
import newSession from "@vscode/codicons/src/icons/new-session.svg?raw";
import newline from "@vscode/codicons/src/icons/newline.svg?raw";
import pin from "@vscode/codicons/src/icons/pin.svg?raw";
import plug from "@vscode/codicons/src/icons/plug.svg?raw";
import record from "@vscode/codicons/src/icons/record.svg?raw";
import refresh from "@vscode/codicons/src/icons/refresh.svg?raw";
import remove from "@vscode/codicons/src/icons/remove.svg?raw";
import regex from "@vscode/codicons/src/icons/regex.svg?raw";
import rename from "@vscode/codicons/src/icons/rename.svg?raw";
import runCompact from "@vscode/codicons/src/icons/run-compact.svg?raw";
import save from "@vscode/codicons/src/icons/save.svg?raw";
import search from "@vscode/codicons/src/icons/search.svg?raw";
import send from "@vscode/codicons/src/icons/send.svg?raw";
import server from "@vscode/codicons/src/icons/server.svg?raw";
import serverEnvironment from "@vscode/codicons/src/icons/server-environment.svg?raw";
import settingsGear from "@vscode/codicons/src/icons/settings-gear.svg?raw";
import shield from "@vscode/codicons/src/icons/shield.svg?raw";
import sourceControl from "@vscode/codicons/src/icons/source-control.svg?raw";
import screenNormal from "@vscode/codicons/src/icons/screen-normal.svg?raw";
import layout from "@vscode/codicons/src/icons/layout.svg?raw";
import screenFull from "@vscode/codicons/src/icons/screen-full.svg?raw";
import splitHorizontal from "@vscode/codicons/src/icons/split-horizontal.svg?raw";
import splitVertical from "@vscode/codicons/src/icons/split-vertical.svg?raw";
import starEmpty from "@vscode/codicons/src/icons/star-empty.svg?raw";
import starFull from "@vscode/codicons/src/icons/star-full.svg?raw";
import symbolColor from "@vscode/codicons/src/icons/symbol-color.svg?raw";
import tag from "@vscode/codicons/src/icons/tag.svg?raw";
import target from "@vscode/codicons/src/icons/target.svg?raw";
import terminal from "@vscode/codicons/src/icons/terminal.svg?raw";
import textSize from "@vscode/codicons/src/icons/text-size.svg?raw";
import trash from "@vscode/codicons/src/icons/trash.svg?raw";
import warning from "@vscode/codicons/src/icons/warning.svg?raw";
import watch from "@vscode/codicons/src/icons/watch.svg?raw";
import wholeWord from "@vscode/codicons/src/icons/whole-word.svg?raw";

/** Keyed by the codicon's own name. */
const SVGS = {
  add,
  "arrow-down": arrowDown,
  "arrow-left": arrowLeft,
  "arrow-right": arrowRight,
  "arrow-swap": arrowSwap,
  "arrow-up": arrowUp,
  bell,
  book,
  broadcast,
  "case-sensitive": caseSensitive,
  check,
  "chevron-down": chevronDown,
  "chevron-left": chevronLeft,
  "chevron-right": chevronRight,
  "circuit-board": circuitBoard,
  clockface,
  "close-all": closeAll,
  "clear-all": clearAll,
  clippy,
  close,
  "cloud-download": cloudDownload,
  "cloud-upload": cloudUpload,
  copy,
  cursor,
  "debug-disconnect": debugDisconnect,
  "debug-stop": debugStop,
  diff,
  discard,
  "find-in-files": findInFiles,
  "debug-pause": debugPause,
  "debug-restart": debugRestart,
  play,
  edit,
  ellipsis,
  error,
  export: exportIcon,
  "eye-closed": eyeClosed,
  file,
  "file-media": fileMedia,
  folder,
  "folder-opened": folderOpened,
  "git-branch": gitBranch,
  "git-commit": gitCommit,
  globe,
  "go-to-file": goToFile,
  history,
  home,
  info,
  key,
  keyboard: keyboardTab,
  "link-external": linkExternal,
  "list-selection": listSelection,
  move,
  "multiple-windows": multipleWindows,
  "new-file": newFile,
  "new-folder": newFolder,
  "new-session": newSession,
  newline,
  pin,
  plug,
  record,
  refresh,
  remove,
  regex,
  rename,
  "run-compact": runCompact,
  save,
  search,
  send,
  server,
  "server-environment": serverEnvironment,
  "settings-gear": settingsGear,
  shield,
  "source-control": sourceControl,
  "screen-full": screenFull,
  "screen-normal": screenNormal,
  layout,
  "split-horizontal": splitHorizontal,
  "split-vertical": splitVertical,
  "star-empty": starEmpty,
  "star-full": starFull,
  "symbol-color": symbolColor,
  tag,
  target,
  terminal,
  "text-size": textSize,
  trash,
  warning,
  watch,
  "whole-word": wholeWord,
} satisfies Record<string, string>;

export type IconName = keyof typeof SVGS;
export { close as closeIcon };

interface Props {
  name: IconName;
  className?: string;
}

export function Icon({ name, className }: Props) {
  return (
    <span
      className={className ? `icon ${className}` : "icon"}
      aria-hidden="true"
      // Static SVG markup bundled from the package; nothing user-controlled.
      dangerouslySetInnerHTML={{ __html: SVGS[name] }}
    />
  );
}
