import type { PhysicalPosition } from "@tauri-apps/api/dpi";
import { memo, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { t as translateMsg, type Translate } from "../../i18n";
import { FILER_OPEN_WITH_KEY } from "../../persistKeys";
import { IS_WINDOWS } from "../../platform";
import type { FileEntry, ThemeMode } from "../../types";
import { FileIcon } from "../FileIcon";
import { FilerEntryKind, TransferState } from "./filerTypes";

export const filerOptionId = (path: string) => `filer-option-${encodeURIComponent(path)}`;

/** Pointer travel before a press on an entry turns into a drag out. */
export const DRAG_OUT_THRESHOLD = 5;

/**
 * Where a drag currently is, in CSS pixels, so it can be compared with the
 * panel's own `getBoundingClientRect()`.
 *
 * Tauri types the position as physical, but only Windows measures it that
 * way: wry reads the client point from `ScreenToClient`. macOS passes
 * AppKit's `draggingLocation` and Linux the widget coordinates of GTK's
 * `drag-motion` straight through, and both of those are already logical
 * points. Dividing them by the device pixel ratio put every drop at half its
 * real position, which on a Retina display is far to the left of the Filer —
 * the panel never saw a drop and nothing was ever uploaded.
 */
export const dropPoint = (position: PhysicalPosition): { x: number; y: number } =>
  IS_WINDOWS ? position.toLogical(window.devicePixelRatio) : position;

/** Footer wording per transfer kind and state; see `TransferState`. */
export const transferLabels = (
  t: Translate,
): Record<TransferState["kind"], Record<TransferState["status"], string>> => ({
  upload: {
    running: t("filer.tr.upload.running"),
    complete: t("filer.tr.upload.complete"),
    error: t("filer.tr.upload.error"),
    cancelled: t("filer.tr.upload.cancelled"),
  },
  download: {
    running: t("filer.tr.download.running"),
    complete: t("filer.tr.download.complete"),
    error: t("filer.tr.download.error"),
    cancelled: t("filer.tr.download.cancelled"),
  },
  sync: {
    running: t("filer.tr.sync.running"),
    complete: t("filer.tr.sync.complete"),
    error: t("filer.tr.sync.error"),
    cancelled: t("filer.tr.sync.cancelled"),
  },
  copy: {
    running: t("filer.tr.copy.running"),
    complete: t("filer.tr.copy.complete"),
    error: t("filer.tr.copy.error"),
    cancelled: t("filer.tr.copy.cancelled"),
  },
  stage: {
    running: t("filer.tr.stage.running"),
    complete: t("filer.tr.stage.complete"),
    error: t("filer.tr.stage.error"),
    cancelled: t("filer.tr.stage.cancelled"),
  },
});

/**
 * The dash left for a size that cannot exist. Nothing else uses it: a folder's
 * size is not unknown, it is a category that has none and gets an empty cell,
 * and a time the listing withheld says "unknown" in words.
 */
const NO_VALUE = "—";

/**
 * The language a row's dates are written in: the interface language, which
 * setCurrentLanguage publishes on <html> for screen readers and the stylesheet
 * (see :lang(zh)), or nothing — Intl then uses the machine's own.
 */
export function rowLocale(): string | undefined {
  return document.documentElement.lang || undefined;
}

/** Size and capacity units above the byte, one power of 1024 apart. */
const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

/** Below a kilobyte a size is whole bytes; above it, one unit at a time. */
const BYTE_BASE = 1024;

/**
 * One file row, memoised so a panel re-render that nothing on the row
 * depends on — a transfer footer tick, a drag-over verdict, another row
 * being selected — skips every row instead of rebuilding their JSX, titles
 * and dates. Only primitive/stable props cross this boundary; the callbacks
 * come from useStableCallback in the panel.
 */
export const FilerRow = memo(function FilerRow({
  entry,
  selected,
  cursor,
  draggingOut,
  dropTarget,
  theme,
  t,
  setSize,
  posInSet,
  onSelect,
  onActivate,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onContextMenu,
}: {
  entry: FileEntry;
  selected: boolean;
  /**
   * The row the keyboard acts on without changing the selection (Ctrl+Arrow).
   * It has to be drawn: aria-activedescendant names it for a screen reader,
   * but a reader using the keyboard and a monitor saw nothing move.
   */
  cursor: boolean;
  draggingOut: boolean;
  /** A row drag is hovering this folder: dropping here moves into it. */
  dropTarget: boolean;
  theme: ThemeMode;
  /** Bound to the language, so a switch re-renders every row's labels. */
  t: Translate;
  /** The whole listing and this row's place in it: only a window is mounted,
      so the row has to say how long the list is, not how much of it is here. */
  setSize: number;
  posInSet: number;
  onSelect: (path: string, event: MouseEvent) => void;
  onActivate: (entry: FileEntry) => void;
  onPointerDown: (entry: FileEntry, event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onContextMenu: (event: MouseEvent, entry: FileEntry) => void;
}) {
  const kind = entryKind(entry);
  return (
    <div
      // `is-cursor` is the keyboard cursor; it draws its own accent ring, so
      // it must not borrow `is-drop-target` (that state keeps its tint).
      className={`row filer-entry is-${kind}${selected ? " is-active" : ""}${
        cursor ? " is-cursor" : ""
      }${draggingOut ? " is-dragging-out" : ""}${dropTarget ? " is-drop-target" : ""}`}
      role="option"
      id={filerOptionId(entry.path)}
      // Where a drag of other rows may land. Only a folder can take one; the
      // drag hook reads this attribute from the element under the pointer.
      {...(entry.isDir ? { "data-drop-folder": entry.path } : {})}
      aria-selected={selected}
      // Only a window of the list is mounted, so each row has to say how long
      // the whole list is: without these a 5000-file folder is announced as
      // "1 of 15", because 15 is all the DOM ever holds.
      aria-setsize={setSize}
      aria-posinset={posInSet}
      onMouseDown={(event) => onSelect(entry.path, event)}
      onPointerDown={(event) => onPointerDown(entry, event)}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={() => onActivate(entry)}
      onContextMenu={(event) => onContextMenu(event, entry)}
      title={entryTitle(entry, t)}
    >
      <FilerEntryIcon name={entry.name} isDir={entry.isDir} theme={theme} />
      {/* The icon is the only thing that tells a folder from a file, and it is
          an image with an empty alt: without this the row is read out as
          `nginx · · 10-20 14:32`, and the blank says nothing at all. It sits
          outside the label so it cannot change what the label reads as, and
          it is absolute so the grid gives it no track of its own. */}
      <span className="sr-only">{entryKindLabel(kind, t)}</span>
      <span className="row-label">{entry.name}</span>
      {/* The metadata is one trailing cluster, not three columns: the name is
          the row, and the size and the moment sit beside it in one quiet ink.
          A folder has no size of its own, the way the dual-pane rows show it.
          The cluster is hidden as a whole when the view menu turns the size
          off — the date keeps the row's right edge. */}
      <span className="filer-row-meta row-meta">
        {!entry.isDir && (
          <span className="filer-meta-size">
            <FilerSize bytes={entry.size} />
          </span>
        )}
        <span className="filer-meta-date">
          <FilerDate modified={entry.modified} />
        </span>
      </span>
    </div>
  );
});

/**
 * The number and its unit apart, so a row can give the unit a slot of its own.
 * Right-aligned on its own, `512 B` and `1.2 KB` end one character apart,
 * because the unit is what is flush right and the number is not.
 */
function formatBytesParts(bytes: number): { value: string; unit: string } {
  const text = formatBytes(bytes);
  if (text === NO_VALUE) return { value: text, unit: "" };
  const cut = text.lastIndexOf(" ");
  return cut < 0
    ? { value: text, unit: "" }
    : { value: text.slice(0, cut), unit: text.slice(cut + 1) };
}

/** One size, with its unit in a slot every other size's unit also fits. */
const FilerSize = memo(function FilerSize({ bytes }: { bytes: number }) {
  const { value, unit } = formatBytesParts(bytes);
  return (
    <>
      {value}
      {/* The space is real text and it sits *outside* the unit's slot: inside
          it, the slot measured ` KB` at 3ch and ` B` at 2.2ch, so the numbers
          it exists to line up drifted apart by exactly the difference. It is
          real text at all because the row is read aloud and copied as one
          string, and `1023.9KB` is not how a size is said. */}
      {unit ? (
        <>
          {" "}
          <span className="filer-size-unit">{unit}</span>
        </>
      ) : null}
    </>
  );
});

export const FilerEntryIcon = memo(function FilerEntryIcon({
  name,
  isDir,
  theme,
}: {
  name: string;
  isDir: boolean;
  theme: ThemeMode;
}) {
  return (
    <span className="filer-icon">
      <FileIcon name={name} isDir={isDir} theme={theme} />
    </span>
  );
});

/** Applications the user has opened files with, most recent first. */
const OPEN_WITH_KEY = FILER_OPEN_WITH_KEY;

const OPEN_WITH_LIMIT = 6;

export function loadOpenWithApps(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(OPEN_WITH_KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((app): app is string => typeof app === "string")
      : [];
  } catch {
    return [];
  }
}

export function rememberOpenWithApp(app: string): string[] {
  const apps = [app, ...loadOpenWithApps().filter((known) => known !== app)];
  const kept = apps.slice(0, OPEN_WITH_LIMIT);
  try {
    localStorage.setItem(OPEN_WITH_KEY, JSON.stringify(kept));
  } catch {
    // Storage full or unavailable: the menu still works for this session.
  }
  return kept;
}

/** `/Applications/Visual Studio Code.app` → `Visual Studio Code`. */
export function appDisplayName(app: string): string {
  const base = localFileName(app);
  return base.replace(/\.(app|exe)$/i, "");
}

export function remoteParent(path: string): string {
  if (path === "/" || !path.includes("/")) return "/";
  const trimmed = path.replace(/\/+$/, "");
  const cut = trimmed.lastIndexOf("/");
  return cut <= 0 ? "/" : trimmed.slice(0, cut);
}

export function joinRemote(base: string, name: string): string {
  // Collapse every trailing separator, not just one: a path that arrives as
  // "/srv//" would otherwise build "/srv//name", and the FTP panel's copy of
  // this helper already collapsed them, so the two lists navigated differently.
  return base === "/" ? `/${name}` : `${base.replace(/\/+$/, "")}/${name}`;
}

export function localFileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? "upload.bin";
}

export function joinLocal(base: string, name: string): string {
  const separator = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base.replace(/[\\/]+$/, "")}${separator}${name}`;
}

/** One stop of a breadcrumb trail: what it shows and where it leads. */
interface PathSegment {
  label: string;
  target: string;
}

/**
 * The ancestors of `path`, outermost first, the way a file manager's address
 * bar shows them: `/var/log/nginx` becomes `/`, `var`, `log`, `nginx`, and
 * `C:\Users\me` becomes `C:`, `Users`, `me`, and a drive root `C:\` is one stop
 * leading back to itself.
 */
export function pathSegments(path: string): PathSegment[] {
  if (!path || path === "This PC") return [];
  const windows = path.includes("\\");
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const segments: PathSegment[] = [];
  // A POSIX root is a segment of its own, the way every breadcrumb bar draws
  // it; a Windows drive already carries its own root inside the first part.
  if (!windows && path.startsWith("/")) segments.push({ label: "/", target: "/" });
  // A UNC path's own root is the share, not the server on its own: `server`
  // is not a path anything can list, so the first stop has to be the share
  // itself and the trail continues underneath it.
  const unc = windows && path.startsWith("\\\\") && parts.length >= 2;
  const share = unc ? `\\\\${parts[0]}\\${parts[1]}` : "";
  if (unc) segments.push({ label: share, target: share });
  // The join continues from the share, so the stops below it hang underneath
  // it rather than off a POSIX-shaped root.
  let target = unc ? share : windows ? "" : "/";
  for (const part of unc ? parts.slice(2) : parts) {
    target = windows
      ? target === ""
        ? // `C:\\` and not `C:`: Windows reads a drive letter with no root as
          // "the current directory on that drive", so the trail would lead
          // somewhere else than the drive it names.
          `${part}\\`
        : `${target.replace(/\\$/, "")}\\${part}`
      : `${target === "/" ? "" : target}/${part}`;
    segments.push({ label: part, target });
  }
  return segments;
}

export function pickedPaths(picked: string | string[] | null): string[] {
  if (Array.isArray(picked)) return picked;
  return typeof picked === "string" ? [picked] : [];
}

function entryKind(entry: FileEntry): FilerEntryKind {
  if (entry.isSymlink) return "symlink";
  return entry.isDir ? "directory" : "file";
}

function entryKindLabel(kind: FilerEntryKind, t: Translate = translateMsg): string {
  if (kind === "directory") return t("filer.kindFolder");
  if (kind === "symlink") return t("filer.kindLink");
  return t("filer.kindFile");
}

/**
 * A row's tooltip: the full path, its attributes, and — when the listing
 * carries one — the complete timestamp with seconds and the zone it was read
 * in. SFTP reports a UTC second count from a machine whose clock need not be
 * ours, and the row itself shows only `14:32` today, so this is where the
 * unambiguous moment lives.
 */
export function entryTitle(entry: FileEntry, t: Translate = translateMsg): string {
  const kind = entryKind(entry);
  // Labelled, not just separated by a middot: `文件 · 12.4 KB · 0644 ·
  // root:root` is only readable because you happen to know the order, so
  // every value carries its own label below.
  const attributes = [t("filer.tipType", { kind: entryKindLabel(kind, t) })];
  if (!entry.isDir) {
    // The exact count beside the rounded one: the column shows `1.2 KB`, and
    // the number of bytes is what comparing two files actually needs. A size
    // the listing could not report stays a dash in both places rather than
    // printing `NaN 字节`.
    const size = formatBytes(entry.size);
    const exact = Number.isFinite(entry.size) && entry.size >= 0;
    attributes.push(
      // A one-byte file printed "(1 bytes)".
      entry.size === 1
        ? t("filer.tipSizeOne", { size })
        : t("filer.tipSize", { size, bytes: exact ? entry.size.toLocaleString() : size }),
    );
  }
  if (entry.permissions !== null) {
    attributes.push(
      t("filer.mode", {
        mode: (entry.permissions & 0o7777).toString(8).padStart(4, "0"),
      }),
    );
  }
  if (entry.owner) {
    // `root:root` alone reads as one more path fragment; the label names it.
    attributes.push(
      t("filer.tipOwner", {
        owner: entry.group ? `${entry.owner}:${entry.group}` : entry.owner,
      }),
    );
  }
  const stamp = entryDateStamp(entry.modified);
  if (!stamp) {
    // The cell prints nothing for a listing that gave no moment; the tooltip
    // is where that absence is spoken, so it does not read as a broken row.
    attributes.push(t("filer.tipModified", { value: t("filer.dateUnknown") }));
  }
  return stamp
    ? `${entry.path}\n${attributes.join(" · ")}\n${stamp}`
    : `${entry.path}\n${attributes.join(" · ")}`;
}

export function formatEntrySummary(entries: FileEntry[], t: Translate = translateMsg): string {
  let folders = 0;
  let files = 0;
  let links = 0;
  for (const entry of entries) {
    const kind = entryKind(entry);
    if (kind === "directory") folders += 1;
    else if (kind === "symlink") links += 1;
    else files += 1;
  }

  const parts = [
    folders > 0
      ? t(folders === 1 ? "filer.oneFolder" : "filer.manyFolders", { count: folders })
      : "",
    files > 0
      ? t(files === 1 ? "filer.oneFile" : "filer.manyFiles", {
          count: files,
        })
      : "",
    links > 0
      ? t(links === 1 ? "filer.oneLink" : "filer.manyLinks", {
          count: links,
        })
      : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : t("filer.zeroItems");
}

/**
 * One formatter per locale. Building an `Intl.DateTimeFormat` is the expensive
 * part and a directory holds thousands of rows that all want the same shape;
 * `toLocaleDateString` with options rebuilds it per call, which is exactly
 * what this avoids.
 */
interface RowDateFormats {
  /** `14:32`, on a 23-hour cycle so every row's clock time is one width. */
  time: Intl.DateTimeFormat;
}
// The day and the year below are hand-built rather than formatted: the column
// is a fixed number of characters wide, and Intl would not only order
// `10/20/2025` differently in another locale, it would change that width
// with it. Only the clock time and the tooltip still need a locale.

const rowDateFormatsByLocale = new Map<string, RowDateFormats>();

function rowDateFormats(locale: string | undefined): RowDateFormats {
  const key = locale ?? "";
  const cached = rowDateFormatsByLocale.get(key);
  if (cached) return cached;
  const tags = locale ? [locale] : [];
  const built: RowDateFormats = {
    // A 23-hour cycle rather than the locale's own: `上午02:32` and `2:32 AM`
    // would make each row a different width, and the column has to be one.
    time: new Intl.DateTimeFormat(tags, {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }),
  };
  rowDateFormatsByLocale.set(key, built);
  return built;
}

const pad2 = (value: number): string => String(value).padStart(2, "0");

/** `10-20`: the day on its own, which is all a date needs inside its year. */
const isoDay = (date: Date): string => `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

/** `2025-10-20`: once the year is not the one on screen, it has to be named. */
const isoDate = (date: Date): string => `${date.getFullYear()}-${isoDay(date)}`;

/** `+08:00` or `-05:00`: the zone this machine has read the moment into. */
function localOffset(date: Date): string {
  const minutes = -date.getTimezoneOffset();
  const body = Math.abs(minutes);
  return `${minutes < 0 ? "-" : "+"}${pad2(Math.floor(body / 60))}:${pad2(body % 60)}`;
}

/**
 * The two halves a date cell is built from: its day and its clock time. The
 * halves survive because `formatDate` joins them; nothing colours them apart
 * any more — a list row is read as one string, and two inks in a 10px cell
 * read as two different values.
 */
interface RowDateParts {
  value: string;
  time: string;
}

/**
 * The date a row shows, in one shape per case: `10-20 14:32` inside the
 * current year, `2025-10-20` beyond it. The day and the year are hand-built,
 * not formatted, so every locale prints the same number of characters and the
 * metadata cluster keeps one width from row to row.
 *
 * A missing moment (`null`) prints nothing: the row's tooltip and accessible
 * name say "unknown" out loud, where a dash would read like a folder's absent
 * size. Epoch 0 is a real moment, 1970, and is shown as one.
 */
export function formatDateParts(
  seconds: number | null,
  locale?: string,
  now: Date = new Date(),
): RowDateParts {
  if (seconds === null || !Number.isFinite(seconds)) return { value: "", time: "" };
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return { value: "", time: "" };
  if (date.getFullYear() !== now.getFullYear()) return { value: isoDate(date), time: "" };
  return { value: isoDay(date), time: rowDateFormats(locale).time.format(date) };
}

export function formatDate(
  seconds: number | null,
  locale?: string,
  now: Date = new Date(),
): string {
  const parts = formatDateParts(seconds, locale, now);
  return parts.time ? `${parts.value} ${parts.time}` : parts.value;
}

/**
 * A whole moment for the tooltip: `修改时间：2025-10-20 14:32:08 UTC+08:00`.
 * SFTP hands over a bare count of seconds since the epoch with no zone at
 * all, and the server's clock is not necessarily this machine's, so the number
 * on its own could lie by hours: this names the zone that read it.
 */
export function entryDateStamp(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "";
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "";
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  // "This device" is the part that has to be said, not just the zone: a remote
  // listing's mtime carries no zone of its own, so naming +08:00 alone leaves
  // it looking like the server's time. It is this machine's reading of it.
  return translateMsg("filer.dateStamp", {
    moment: `${isoDate(date)} ${clock}`,
    zone: `UTC${localOffset(date)}`,
  });
}

/** One row's moment, as one quiet string with nothing to decode. */
const FilerDate = memo(function FilerDate({ modified }: { modified: number | null }) {
  return <>{formatDate(modified, rowLocale())}</>;
});

/**
 * One decimal in every unit above the byte, so `9.8 KB` and `1023.9 KB` are
 * the widest a size can be and no row prints fewer characters than another:
 * the column is a fixed number of characters wide and reads as a column.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return NO_VALUE;
  if (bytes < BYTE_BASE) return `${Math.round(bytes)} B`;
  let unit = 1;
  let value = bytes / BYTE_BASE;
  while (unit < BYTE_UNITS.length - 1 && value >= BYTE_BASE) {
    value /= BYTE_BASE;
    unit += 1;
  }
  // Rounding to one decimal can carry a value into the next unit: 1023.96 KB
  // is 1.0 MB, and printing it as 1024.0 KB both overstates the size and
  // breaks the width the column counts on.
  if (unit < BYTE_UNITS.length - 1 && Math.round(value * 10) / 10 >= BYTE_BASE) {
    value /= BYTE_BASE;
    unit += 1;
  }
  return `${value.toFixed(1)} ${BYTE_UNITS[unit]}`;
}
