import {
  Fragment,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import type { FilerBookmark } from "../../filerBookmarks";
import { useStore } from "../../store";
import { useT } from "../../useT";
import { Icon } from "../icons";
import { focusPopoverTrigger, usePopoverDismiss } from "../usePopoverDismiss";

interface Props {
  connection: string;
  currentPath: string | null;
  onOpen: (path: string) => void;
}

function choices(popup: HTMLElement): HTMLButtonElement[] {
  return [...popup.querySelectorAll<HTMLButtonElement>("[data-bookmark-choice]:not(:disabled)")];
}

function BookmarkPath({ path }: { path: string }) {
  return (
    <span className="filer-bookmark-path">
      {path
        .split("/")
        .slice(1)
        .map((segment, index) => (
          <Fragment key={index}>
            /
            <wbr />
            {segment}
          </Fragment>
        ))}
    </span>
  );
}

export function FilerBookmarks({ connection, currentPath, onOpen }: Props) {
  const t = useT();
  const title = t("filer.bookmarks");
  const allBookmarks = useStore((state) => state.filerBookmarks);
  const bookmarks = useMemo(
    () => allBookmarks.filter((bookmark) => bookmark.connection === connection),
    [allBookmarks, connection],
  );
  const currentSaved = bookmarks.some((bookmark) => bookmark.path === currentPath);
  const [open, setOpen] = useState(false);
  const [rename, setRename] = useState<{ bookmark: FilerBookmark; name: string } | null>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const popup = useRef<HTMLElement>(null);
  const focusPath = useRef<string | null>(null);
  const popupId = useId();

  const close = () => {
    setOpen(false);
    setRename(null);
    focusPath.current = null;
  };
  usePopoverDismiss(open, close, anchor, popup);

  // The dock clips its own contents. Position the portaled list next to the
  // star, including above it when the Filer is docked at the bottom.
  useLayoutEffect(() => {
    const trigger = anchor.current;
    const list = popup.current;
    if (!open || !trigger || !list) return;
    const dock = trigger.closest(".filer-panel");
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      const margin = 8;
      const gap = 4;
      const width = Math.min(
        340,
        Math.max(224, (dock?.clientWidth ?? 340) - 24),
        innerWidth - 2 * margin,
      );
      const left = Math.max(margin, Math.min(rect.right - width, innerWidth - width - margin));
      const below = innerHeight - rect.bottom - gap - margin;
      const above = rect.top - gap - margin;
      const maxHeight = 360;
      const down = below >= maxHeight || below >= above;
      list.style.left = `${left}px`;
      list.style.width = `${width}px`;
      list.style.top = down ? `${rect.bottom + gap}px` : "auto";
      list.style.bottom = down ? "auto" : `${innerHeight - rect.top + gap}px`;
      list.style.maxHeight = `${Math.min(maxHeight, down ? below : above)}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    if (dock) observer.observe(dock);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
    };
  }, [open]);

  useLayoutEffect(() => {
    const list = popup.current;
    if (!open || !list) return;
    const path = focusPath.current;
    focusPath.current = null;
    const active = document.activeElement;
    if (path === null && list.contains(active) && !active?.matches(":disabled")) return;
    const buttons = choices(list);
    const target = buttons.find((button) => button.dataset.bookmarkPath === path);
    (target ?? buttons[0] ?? list).focus();
  }, [open, currentPath, currentSaved, bookmarks, rename]);

  const choose = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.target instanceof HTMLInputElement) return;
    const buttons = choices(event.currentTarget);
    if (buttons.length === 0) return;
    const index = buttons.findIndex((button) => button === document.activeElement);
    let next: number;
    switch (event.key) {
      case "ArrowDown":
        next = (index + 1) % buttons.length;
        break;
      case "ArrowUp":
        next = index < 0 ? buttons.length - 1 : (index + buttons.length - 1) % buttons.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = buttons.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    buttons[next].focus();
  };

  return (
    <div ref={anchor}>
      <button
        type="button"
        className={`panel-action filer-action${open ? " is-open" : ""}`}
        title={title}
        aria-label={title}
        aria-expanded={open}
        aria-controls={open ? popupId : undefined}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <Icon name={currentSaved ? "star-full" : "star-empty"} />
      </button>
      {open &&
        createPortal(
          <section
            id={popupId}
            ref={popup}
            className="menu-dropdown filer-bookmarks"
            aria-label={title}
            tabIndex={-1}
            onKeyDown={choose}
          >
            <button
              type="button"
              className="menu-entry"
              data-bookmark-choice
              disabled={currentPath === null || currentSaved}
              title={currentSaved ? t("filer.bookmarkAlreadySaved") : undefined}
              onClick={() => {
                if (currentPath === null) return;
                focusPath.current = currentPath;
                useStore.getState().addFilerBookmark(connection, currentPath);
              }}
            >
              <Icon name={currentSaved ? "star-full" : "add"} />
              {t("filer.bookmarkCurrent")}
            </button>
            {bookmarks.length === 0 ? (
              <div className="filer-bookmarks-empty">{t("filer.bookmarksEmpty")}</div>
            ) : (
              <ul className="filer-bookmark-items">
                {bookmarks.map((bookmark, index) => (
                  <li className="filer-bookmark-row" key={bookmark.path}>
                    {rename?.bookmark === bookmark ? (
                      <form
                        className="filer-bookmark-rename"
                        onSubmit={(event) => {
                          event.preventDefault();
                          if (!rename.name.trim()) return;
                          focusPath.current = bookmark.path;
                          useStore
                            .getState()
                            .renameFilerBookmark(connection, bookmark.path, rename.name);
                          setRename(null);
                        }}
                      >
                        <div className="filer-bookmark-text">
                          <input
                            className="filer-path-edit"
                            aria-label={t("filer.bookmarkRename")}
                            value={rename.name}
                            onChange={(event) => setRename({ bookmark, name: event.target.value })}
                            onFocus={(event) => event.currentTarget.select()}
                            autoFocus
                          />
                          <BookmarkPath path={bookmark.path} />
                        </div>
                        <button
                          type="submit"
                          className="panel-action filer-action"
                          disabled={!rename.name.trim()}
                          title={t("common.save")}
                          aria-label={t("common.save")}
                        >
                          <Icon name="check" />
                        </button>
                        <button
                          type="button"
                          className="panel-action filer-action"
                          title={t("common.cancel")}
                          aria-label={t("common.cancel")}
                          onClick={() => {
                            focusPath.current = bookmark.path;
                            setRename(null);
                          }}
                        >
                          <Icon name="close" />
                        </button>
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="filer-bookmark-open filer-bookmark-text"
                          data-bookmark-choice
                          data-bookmark-path={bookmark.path}
                          onClick={() => {
                            close();
                            focusPopoverTrigger(anchor);
                            onOpen(bookmark.path);
                          }}
                        >
                          <span>{bookmark.name}</span>
                          <BookmarkPath path={bookmark.path} />
                        </button>
                        <button
                          type="button"
                          className="panel-action filer-action"
                          title={t("filer.bookmarkRename")}
                          aria-label={`${t("filer.bookmarkRename")} ${bookmark.path}`}
                          onClick={() => setRename({ bookmark, name: bookmark.name })}
                        >
                          <Icon name="edit" />
                        </button>
                        <button
                          type="button"
                          className="panel-action filer-action"
                          title={t("filer.bookmarkRemove")}
                          aria-label={`${t("filer.bookmarkRemove")} ${bookmark.path}`}
                          onClick={() => {
                            focusPath.current =
                              (bookmarks[index + 1] ?? bookmarks[index - 1])?.path ?? null;
                            useStore.getState().removeFilerBookmark(connection, bookmark.path);
                          }}
                        >
                          <Icon name="close" />
                        </button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>,
          document.body,
        )}
    </div>
  );
}
