import { create } from "zustand";
export type AgentTool = "pi" | "opencode";
export type AgentView = "compose" | "diagnostics";
interface AgentState {
  open: boolean;
  recognized: Record<string, string | null>;
  drafts: Record<string, string>;
  /**
   * The project directory the reader typed for a session, when they overrode
   * the one its shell reported. Shared so the Agent dialog and the inline
   * composer attach files to the same project instead of each keeping a private
   * copy in component state.
   */
  directories: Record<string, string>;
  initialView: AgentView;
  senderAgentMode: boolean;
  composeRequest: number;
}
export const useAgents = create<AgentState>(() => ({
  open: false,
  recognized: {},
  drafts: {},
  directories: {},
  initialView: "compose",
  senderAgentMode: false,
  composeRequest: 0,
}));
export function openAgentView(view: AgentView) {
  useAgents.setState({ open: true, initialView: view });
}
/** Remembers the project directory chosen for one session. */
export function setAgentDirectory(sessionId: string, directory: string) {
  useAgents.setState((state) => ({
    directories: { ...state.directories, [sessionId]: directory },
  }));
}
export function showAgentComposer() {
  useAgents.setState((state) => ({
    senderAgentMode: true,
    composeRequest: state.composeRequest + 1,
  }));
}
