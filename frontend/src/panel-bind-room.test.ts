/**
 * The Groups tab opens the "Bind a room" dialog, and the panel shows what it
 * changed once it closes.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import "./matter-binding-panel";
import type { BindRoomDialog } from "./components/dialogs/bind-room-dialog";
import { createEndpoint, createMockHass, createNode } from "./test-utils";
import type { HomeAssistant, MatterGroup, MatterNode } from "./types";

type Panel = HTMLElement & {
  hass: HomeAssistant;
  updateComplete: Promise<boolean>;
  _nodes: MatterNode[];
  _groups: MatterGroup[];
  _activeTab: string;
};

describe("Bind a room", () => {
  let panel: Panel;

  afterEach(() => panel.remove());

  async function setUp() {
    const nodes = [
      createNode({
        nodeId: 1,
        name: "Studio Switch",
        endpoints: [createEndpoint({ hasBindingCluster: true })],
      }),
    ];
    const groups = [{ group_id: 1, name: "Studio", members: [] }];
    panel = document.createElement(
      "matter-binding-helper-panel"
    ) as unknown as Panel;
    panel.hass = createMockHass({ callWSResponse: { nodes, groups, bindings: [] } });
    document.body.append(panel);
    await settle();
    panel._activeTab = "groups";
    await panel.updateComplete;
    panel.shadowRoot!
      .querySelector("matter-groups-tab")!
      .dispatchEvent(new CustomEvent("bind-room-click"));
    await panel.updateComplete;
    vi.mocked(panel.hass.callWS).mockClear();
    return panel.shadowRoot!.querySelector<BindRoomDialog>(
      "matter-bind-room-dialog"
    )!;
  }
  async function settle() {
    await new Promise((resolve) => setTimeout(resolve));
    await panel.updateComplete;
  }
  const close = async (dialog: BindRoomDialog, changed: boolean) => {
    dialog.dispatchEvent(new CustomEvent("close", { detail: { changed } }));
    await settle();
  };
  const calls = () =>
    vi.mocked(panel.hass.callWS).mock.calls.map(([msg]) => msg.type.split("/")[1]);

  it("opens the dialog with the panel's devices", async () => {
    const dialog = await setUp();

    expect(dialog.open).toBe(true);
    expect(dialog.hass).toBe(panel.hass);
    expect(dialog.nodes).toEqual(panel._nodes);
    expect(dialog.nodes).toHaveLength(1);
  });

  it("reloads groups and bindings after a change", async () => {
    await close(await setUp(), true);

    expect(calls()).toContain("list_groups");
    expect(calls()).toContain("list_bindings");
  });

  it("reloads nothing when nothing was changed", async () => {
    const dialog = await setUp();
    await close(dialog, false);

    expect(dialog.open).toBe(false);
    expect(calls()).toEqual([]);
  });

  it("opens the page of a device without a room", async () => {
    const dialog = await setUp();
    dialog.dispatchEvent(
      new CustomEvent("open-device", { detail: { deviceId: "device_9" } })
    );

    expect(location.pathname).toBe("/config/devices/device/device_9");
  });
});
