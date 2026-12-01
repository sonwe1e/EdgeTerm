import { afterEach, expect, it, vi } from "vitest";

vi.mock("./api", () => ({
  listProfiles: vi.fn(),
  listSessionGroups: vi.fn(),
  saveProfile: vi.fn(),
  duplicateProfile: vi.fn(),
  deleteProfile: vi.fn(),
}));

import * as api from "./api";
import { useStore } from "./store";
import type { SessionProfile } from "./types";

const initial = useStore.getState();
afterEach(() => {
  useStore.setState(initial, true);
  localStorage.clear();
  vi.resetAllMocks();
});

it("shows a failed profile load instead of leaving startup ready or replacing rows", async () => {
  const message = "Cannot read sessions.json; restore it and restart EdgeTerm.";
  const profiles = [{ id: "shown", name: "Already shown", kind: "local" as const }];
  useStore.setState({ profiles, error: null, status: "Ready" });
  vi.mocked(api.listProfiles).mockRejectedValue({ code: "invalidInput", message });
  vi.mocked(api.listSessionGroups).mockResolvedValue([]);
  await expect(useStore.getState().loadProfiles()).resolves.toBe(false);
  expect(useStore.getState().profiles).toEqual(profiles);
  expect(useStore.getState().error).toBe(message);
  expect(useStore.getState().status).toBe(message);
});

const savedProfile = (id: string, name: string): SessionProfile => ({
  id,
  name,
  kind: "ssh",
  host: "db.internal",
  username: "ops",
});

it("carries a duplicated session's startup command onto the copy", async () => {
  // Startup commands are stored against the profile id (startupCommands), not
  // inside the profile file, so a copy has to map the old id to the new one -
  // otherwise a duplicated server silently forgets its login script.
  const original = savedProfile("p1", "db");
  useStore.setState({ profiles: [original], startupCommands: { p1: "tmux attach" } });
  vi.mocked(api.duplicateProfile).mockResolvedValue({
    ...original,
    id: "p2",
    name: "db (2)",
  });
  await useStore.getState().duplicateProfile("p1");
  expect(useStore.getState().profiles.map((profile) => profile.id)).toEqual(["p1", "p2"]);
  expect(useStore.getState().startupCommands).toEqual({
    p1: "tmux attach",
    p2: "tmux attach",
  });
});

it("drops a deleted session's startup command instead of orphaning it", async () => {
  useStore.setState({
    profiles: [savedProfile("p1", "db")],
    startupCommands: { p1: "tmux attach", p9: "keep" },
  });
  vi.mocked(api.deleteProfile).mockResolvedValue(undefined);
  await useStore.getState().removeProfile("p1");
  expect(useStore.getState().profiles).toEqual([]);
  expect(useStore.getState().startupCommands).toEqual({ p9: "keep" });
});
