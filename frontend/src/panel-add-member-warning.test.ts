/**
 * Adding a member can succeed while the grant that lets it obey the group's
 * bindings fails. The backend returns that as a `warning`, which must reach the
 * user instead of looking like full success.
 */

import { describe, it, expect } from "vitest";
import "./matter-binding-panel";
import { createMockHass } from "./test-utils";
import type { MatterGroup } from "./types";

type PanelInternals = {
  hass: unknown;
  _manageGroup: MatterGroup | null;
  _error: string | null;
  _handleAddMember(
    e: CustomEvent<{ nodeId: number; endpointId: number }>
  ): Promise<void>;
};

async function addMember(warning: string | null) {
  const group: MatterGroup = {
    group_id: 1,
    name: "Lights",
    members: [],
    clusters: [],
  };
  const refreshed = { ...group, members: [{ node_id: 2, endpoint_id: 1 }] };
  const panel = document.createElement(
    "matter-binding-helper-panel"
  ) as unknown as PanelInternals;
  panel.hass = createMockHass({
    callWSResponse: { success: true, warning, groups: [refreshed] },
  });
  panel._manageGroup = group;
  await panel._handleAddMember(
    new CustomEvent("add-member", { detail: { nodeId: 2, endpointId: 1 } })
  );
  return panel;
}

describe("_handleAddMember", () => {
  it("shows the warning and keeps the dialog on the refreshed group", async () => {
    const panel = await addMember("Added, but no access yet. Use Repair.");

    expect(panel._error).toBe("Added, but no access yet. Use Repair.");
    expect(panel._manageGroup?.members).toEqual([{ node_id: 2, endpoint_id: 1 }]);
  });

  it("shows nothing when there is no warning", async () => {
    expect((await addMember(null))._error).toBeNull();
  });
});
