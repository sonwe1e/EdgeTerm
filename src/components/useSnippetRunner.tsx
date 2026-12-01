import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import {
  registerSnippetOpener,
  registerSnippetRunner,
  registerSnippetSaver,
  sendSnippet,
} from "../snippetActions";
import { MAX_SNIPPETS, expandTemplate, templateNames, type Snippet } from "../snippets";
import { snippetAddProblem } from "../storeSnippetActions";
import { useStore } from "../store";
import { getController } from "../terminalRegistry";
import { isFileSession } from "../types";
import { useT } from "../useT";
import { GroupNameDialog } from "./GroupNameDialog";
import { SnippetArgsDialog } from "./SnippetArgsDialog";
import { SnippetsDialog } from "./SnippetsDialog";

/**
 * Whether the active tab is a shell a command can be written to. Kept beside
 * the run path because the same rule decides both: a file browser has no
 * command line, and a disconnected session has nothing listening.
 */
function activeShell(): boolean {
  const state = useStore.getState();
  if (!state.activeId) return false;
  const tab = state.tabs.find((item) => item.info.id === state.activeId);
  return Boolean(tab && tab.state === "connected" && !isFileSession(tab.info.kind));
}

/**
 * Everything the saved-command surfaces need: one way to run a snippet from any
 * entry point, the "save the last command" prompt, and the dialogs themselves.
 * App holds none of this: the feature is self-contained and can be moved or
 * tested without touching the window shell.
 */
interface SnippetRunner {
  openSnippets: () => void;
  /** Runs a snippet; false means there was nowhere to send it. */
  runSnippet: (snippet: Snippet) => boolean;
  saveLastCommandAsSnippet: () => void;
  /** Render once: every dialog this feature owns. */
  surfaces: ReactNode;
}

export function useSnippetRunner(): SnippetRunner {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [nameFor, setNameFor] = useState<string | null>(null);
  const [argsFor, setArgsFor] = useState<{ snippet: Snippet; names: string[] } | null>(null);
  // Per command, the values it was last run with. In memory only: an answer
  // belongs to this sitting, not to the saved command.
  const lastValues = useRef(new Map<string, Record<string, string>>());

  // Straight to the shell for a plain line; through the prompt for a template.
  // Returns whether the command went anywhere, so the dialog that offered it
  // can say so where the reader is looking instead of behind its own backdrop.
  const runSnippet = useCallback(
    (snippet: Snippet): boolean => {
      const names = templateNames(snippet.command);
      if (names.length === 0) {
        return sendSnippet(snippet);
      }
      // Ask for the parameters only when the answer has somewhere to go: the
      // prompt used to open on a file tab or a dead session, take every value,
      // and only then say the command could not be sent.
      if (!activeShell()) {
        useStore.getState().setStatus(t("snippets.needsShell"));
        return false;
      }
      setArgsFor({ snippet, names });
      return true;
    },
    [t],
  );

  const saveLastCommandAsSnippet = useCallback(() => {
    const state = useStore.getState();
    const controller = state.activeId ? getController(state.activeId) : null;
    const command = controller?.lastCommandText() ?? "";
    if (!command.trim()) {
      state.setStatus(t("snippets.noCommandToSave"));
      return;
    }
    // The prompt would accept a name and then drop the command on the floor at
    // the cap; say so before asking for one.
    if (state.snippets.length >= MAX_SNIPPETS) {
      state.setStatus(t("snippets.limitReached", { max: String(MAX_SNIPPETS) }));
      return;
    }
    setNameFor(command);
  }, [t]);

  // Other surfaces run snippets through this one, so their text still lands on
  // the same send path (and asks for parameters the same way).
  useEffect(() => {
    registerSnippetRunner(runSnippet);
    registerSnippetSaver(saveLastCommandAsSnippet);
    registerSnippetOpener(() => setOpen(true));
    return () => {
      registerSnippetRunner(null);
      registerSnippetSaver(null);
      registerSnippetOpener(null);
    };
  }, [runSnippet, saveLastCommandAsSnippet]);

  const surfaces = (
    <>
      {open && <SnippetsDialog onClose={() => setOpen(false)} onRun={runSnippet} />}

      {argsFor && (
        <SnippetArgsDialog
          snippet={argsFor.snippet}
          names={argsFor.names}
          initial={lastValues.current.get(argsFor.snippet.id)}
          onSubmit={(values) => {
            lastValues.current.set(argsFor.snippet.id, values);
            // The prompt already showed the command; this is the same line with
            // the placeholders filled in.
            sendSnippet({
              ...argsFor.snippet,
              command: expandTemplate(argsFor.snippet.command, values),
            });
            setArgsFor(null);
          }}
          onCancel={() => setArgsFor(null)}
        />
      )}

      {nameFor !== null && (
        <GroupNameDialog
          title={t("snippets.saveTitle")}
          location=""
          label={t("snippets.nameLabel")}
          placeholder={t("snippets.namePlaceholder")}
          hint={t("snippets.saveHint", { command: nameFor })}
          submitLabel={t("snippets.saveButton")}
          onSubmit={async (name) => {
            const state = useStore.getState();
            // The name prompt is where a clash has to be reported, not the
            // status bar behind it: saving under an existing name replaces that
            // command, and at the cap nothing lands at all.
            const problem = snippetAddProblem(state.snippets, name, nameFor);
            if (problem === "nameTaken") throw new Error(t("snippets.nameTaken"));
            if (problem === "limit") {
              throw new Error(t("snippets.limitReached", { max: String(MAX_SNIPPETS) }));
            }
            state.saveSnippet(name, nameFor);
            setNameFor(null);
            state.setStatus(t("snippets.saved", { name }));
          }}
          onCancel={() => setNameFor(null)}
        />
      )}
    </>
  );

  return { openSnippets: () => setOpen(true), runSnippet, saveLastCommandAsSnippet, surfaces };
}
