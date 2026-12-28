/**
 * Tests for BindRoomDialog: choosing, following and retrying.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fixture, html } from "@open-wc/testing";
import {
  captureEvents,
  createEndpoint,
  createMockHass,
  createNode,
  queryShadow,
  queryShadowAll,
  TEST_CLUSTERS,
} from "../../test-utils";
import type {
  BindLightsLightResult,
  BindLightsRequest,
  BindLightsResult,
  Binding,
  HomeAssistant,
  MatterGroup,
  MatterNode,
} from "../../types";

import "./bind-room-dialog";
import type { BindRoomDialog } from "./bind-room-dialog";

const { ON_OFF } = TEST_CLUSTERS;

const lamp = (nodeId: number, name: string, areaName: string | null, available = true) =>
  createNode({
    nodeId,
    name,
    areaName,
    available,
    endpoints: [createEndpoint({ id: 1, deviceTypes: [{ id: 257, revision: 1 }] })],
  });
const wallSwitch = (nodeId: number, name: string, areaName: string | null) =>
  createNode({
    nodeId,
    name,
    areaName,
    haDeviceId: `device_${nodeId}`,
    endpoints: [
      createEndpoint({ id: 1, deviceTypes: [{ id: 257, revision: 1 }] }),
      createEndpoint({
        id: 2,
        deviceTypes: [{ id: 260, revision: 1 }],
        hasBindingCluster: true,
        serverClusters: [],
        clientClusters: [ON_OFF],
      }),
    ],
  });

const NODES = [
  wallSwitch(9, "Attic Switch", null),
  wallSwitch(10, "Studio Switch", "Studio"),
  wallSwitch(11, "Hallway Switch", "Hallway"),
  lamp(1, "Desk Lamp", "Studio"),
  lamp(2, "Floor Lamp", "Studio"),
  lamp(3, "Shelf Light", "Studio", false),
  lamp(4, "Hallway Lamp", "Hallway"),
  lamp(5, "Closet Light", "Closet"),
];

const binding = (targetNodeId: number, source = 10): Binding => ({
  node_id: source,
  endpoint_id: 2,
  cluster_id: ON_OFF,
  target_node_id: targetNodeId,
  target_endpoint_id: 1,
  target_group_id: null,
});
const toGroup = (groupId: number): Binding => ({
  ...binding(0),
  cluster_id: null,
  target_node_id: null,
  target_endpoint_id: null,
  target_group_id: groupId,
});
const studio: MatterGroup = {
  group_id: 5,
  name: "Studio",
  members: [{ node_id: 1, endpoint_id: 1 }],
  clusters: [],
};

const light = (node_id: number, success = true): BindLightsLightResult => ({
  node_id,
  endpoint_id: 1,
  success,
  message: success ? "" : "Offline right now",
});
const result = (options: Partial<BindLightsResult> = {}): BindLightsResult => ({
  success: true,
  group_id: 7,
  lights: [light(1), light(2), light(3)],
  switch: { success: true, message: "" },
  removed: [],
  kept: [],
  bindings_left: 1,
  ...options,
});

/** Answers with what a test sets: bindings per switch, groups and a result. */
class Backend {
  groups: MatterGroup[] = [];
  bindings: Record<number, Binding[] | Promise<Binding[]>> = {};
  requests: BindLightsRequest[] = [];
  answer: (request: BindLightsRequest) => Promise<BindLightsResult> = async () =>
    result();
  unsubscribe = vi.fn();
  private _listener: ((event: unknown) => void) | null = null;

  hass: HomeAssistant = {
    ...createMockHass(),
    callWS: vi.fn(async (msg: { type: string; [key: string]: unknown }) => {
      const { type, ...request } = msg;
      if (type.endsWith("/list_bindings")) {
        return { bindings: (await this.bindings[request.node_id as number]) ?? [] };
      }
      if (type.endsWith("/list_groups")) return { groups: this.groups };
      expect(type).toBe("matter_binding_helper/bind_lights");
      this.requests.push(request as unknown as BindLightsRequest);
      return this.answer(request as unknown as BindLightsRequest);
    }) as HomeAssistant["callWS"],
    connection: {
      subscribeEvents: vi.fn(async (listener: (event: unknown) => void) => {
        this._listener = listener;
        return this.unsubscribe;
      }),
    },
  };

  progress(nodeId: number, status: string, message = "") {
    this._listener!({
      data: {
        group_id: 7,
        source_node_id: 10,
        source_endpoint_id: 2,
        cluster_id: null,
        node_id: nodeId,
        endpoint_id: 1,
        status,
        message,
      },
    });
  }
}

/** A promise that the test settles. */
function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("BindRoomDialog", () => {
  let backend: Backend;
  let element: BindRoomDialog;

  beforeEach(() => {
    backend = new Backend();
  });
  afterEach(() => {
    element?.remove();
  });

  async function settle() {
    await new Promise((resolve) => setTimeout(resolve));
    await element.updateComplete;
  }
  async function open(nodes: MatterNode[] = NODES, groups: MatterGroup[] = []) {
    backend.groups = groups;
    element = await fixture<BindRoomDialog>(html`
      <matter-bind-room-dialog
        .hass=${backend.hass}
        .nodes=${nodes}
        .open=${true}
      ></matter-bind-room-dialog>
    `);
    await settle();
  }
  const squash = (el: Element | null | undefined) =>
    (el?.textContent ?? "").replace(/\s+/g, " ").trim();
  const title = () => squash(queryShadow(element, ".dialog-header"));
  const text = () => squash(queryShadow(element, ".dialog"));
  const rows = () => queryShadowAll(element, "li").map(squash);
  const row = (name: string) =>
    queryShadowAll(element, "li").find((li) => squash(li).includes(name))!;
  const changes = () =>
    Object.fromEntries(
      queryShadowAll(element, "dt").map((dt) => [
        squash(dt),
        squash(dt.nextElementSibling),
      ])
    );
  const checkbox = (name: string) => row(name).querySelector("input")!;
  const primary = () => queryShadow<HTMLButtonElement>(element, ".btn-primary")!;
  const button = (label: string, within?: Element) =>
    [...(within ?? element.shadowRoot!).querySelectorAll("button")].find(
      (b) => squash(b) === label
    );

  async function toggle(name: string) {
    checkbox(name).click();
    await settle();
  }
  async function confirm() {
    primary().click();
    await settle();
  }

  describe("choosing", () => {
    it("renders nothing while closed", async () => {
      element = await fixture<BindRoomDialog>(html`
        <matter-bind-room-dialog
          .hass=${backend.hass}
          .nodes=${NODES}
        ></matter-bind-room-dialog>
      `);

      expect(queryShadow(element, ".dialog")).toBeNull();
      expect(backend.hass.callWS).not.toHaveBeenCalled();
    });

    it("starts with a switch that has lights in its room, all of them checked", async () => {
      backend.bindings[11] = [binding(4, 11), binding(5, 11)];
      await open();

      expect(queryShadow<HTMLSelectElement>(element, "select")!.value).toBe("11/2");
      expect(rows()).toEqual(["Hallway Lamp"]);
      expect(checkbox("Hallway Lamp").checked).toBe(true);
      expect(changes()).toEqual({
        Adds: "Hallway Switch → group Hallway",
        Removes:
          "Hallway Switch → Hallway Lamp Each one goes only after its light has joined.",
        Keeps: "Hallway Switch → Closet Light",
      });
      expect(squash(primary())).toBe("Bind 1 light");
      expect(primary().disabled).toBe(false);
    });

    async function openStudio(groups: MatterGroup[] = []) {
      await open(NODES.filter((n) => n.node_id !== 11), groups);
    }

    it("follows what the user unchecks", async () => {
      backend.bindings[10] = [binding(1), binding(2)];
      await openStudio();
      expect(squash(primary())).toBe("Bind 3 lights");
      expect(squash(row("Shelf Light"))).toContain("Offline right now");

      await toggle("Floor Lamp");
      expect(squash(primary())).toBe("Bind 2 lights");
      expect(changes().Removes).toContain("Desk Lamp");
      expect(changes().Removes).not.toContain("Floor Lamp");
      expect(changes().Keeps).toBe("Studio Switch → Floor Lamp");

      await toggle("Desk Lamp");
      await toggle("Shelf Light");
      expect(primary().disabled).toBe(true);
    });

    it("needs a name for a new group", async () => {
      await openStudio();
      const input = queryShadow<HTMLInputElement>(element, "input[type=text]")!;
      expect(input.value).toBe("Studio");

      input.value = "  ";
      input.dispatchEvent(new Event("input"));
      await settle();
      expect(primary().disabled).toBe(true);

      input.value = "Evening";
      input.dispatchEvent(new Event("input"));
      await settle();
      expect(changes().Adds).toBe("Studio Switch → group Evening");
      expect(primary().disabled).toBe(false);
    });

    it("adds a light to the group the switch is bound to", async () => {
      backend.bindings[10] = [toGroup(5)];
      await openStudio([studio]);

      expect(checkbox("Desk Lamp")).toMatchObject({ checked: true, disabled: true });
      expect(squash(row("Desk Lamp"))).toContain("Already in the group");
      expect(changes()).toEqual({
        Group: "Floor Lamp and Shelf Light join Studio",
        Switch: "Already bound to Studio.",
      });
      expect(queryShadow(element, "input[type=text]")).toBeNull();
      expect(squash(primary())).toBe("Add 2 lights");
    });

    it("says which other lights the group has", async () => {
      backend.bindings[10] = [toGroup(5)];
      await openStudio([
        { ...studio, members: [...studio.members, { node_id: 5, endpoint_id: 1 }] },
      ]);

      expect(changes().Note).toBe(
        "Closet Light is in the group too, so the switch controls it as well."
      );
    });

    it("warns about a light that another group of the switch has too", async () => {
      backend.bindings[10] = [toGroup(5), toGroup(6)];
      await openStudio([
        { ...studio, members: [1, 2].map((node_id) => ({ node_id, endpoint_id: 1 })) },
        {
          group_id: 6,
          name: "Mixed",
          members: [1, 5].map((node_id) => ({ node_id, endpoint_id: 1 })),
          clusters: [],
        },
      ]);

      expect(changes().Keeps).toBe("Studio Switch → group Mixed");
      expect(changes().Warning).toBe(
        "Desk Lamp is in group Mixed too, which has to stay for its other lights. " +
          "It would hear the switch twice, so a toggle may cancel itself out. To " +
          "avoid that, take it out of one of the groups first."
      );
    });

    it("speaks of one light if the only group is the one that gets bound", async () => {
      backend.bindings[10] = [binding(1), { ...toGroup(5), cluster_id: ON_OFF }];
      await openStudio([
        { ...studio, members: [1, 2].map((node_id) => ({ node_id, endpoint_id: 1 })) },
      ]);

      expect(changes().Removes).toBe(
        "Studio Switch → Desk Lamp and group Studio (On/Off only) " +
          "Each one goes only after its light has joined."
      );
    });

    it("says when a binding to another group goes", async () => {
      backend.bindings[10] = [toGroup(5), toGroup(6)];
      await openStudio([
        { ...studio, members: [1, 2].map((node_id) => ({ node_id, endpoint_id: 1 })) },
        { ...studio, group_id: 6, name: "Corner" },
      ]);

      expect(changes().Removes).toBe(
        "Studio Switch → group Corner Each one goes only after all its lights have joined."
      );
      expect(changes().Warning).toBeUndefined();
    });

    it("can check a group again when there is nothing to add", async () => {
      backend.bindings[10] = [toGroup(5)];
      await openStudio([
        {
          ...studio,
          members: [1, 2, 3, 5].map((node_id) => ({ node_id, endpoint_id: 1 })),
        },
      ]);

      expect(squash(primary())).toBe("Check 4 lights");
      expect(changes().Group).toBe(
        "No new lights. Keys and permissions are set again."
      );
    });

    it("says that it uses a group with the same lights", async () => {
      await openStudio([
        {
          ...studio,
          name: "Evening",
          members: [1, 2, 3].map((node_id) => ({ node_id, endpoint_id: 1 })),
        },
      ]);

      expect(text()).toContain("These lights are already the group Evening");
      expect(changes().Adds).toBe("Studio Switch → group Evening");
    });

    it("says why it uses an empty group", async () => {
      backend.bindings[10] = [{ ...toGroup(5), cluster_id: ON_OFF }];
      await openStudio([{ ...studio, members: [] }]);

      expect(text()).not.toContain("These lights are already the group");
      expect(text()).toContain(
        "The switch already has a binding to the empty group Studio, so the lights " +
          "will join that."
      );
      expect(changes().Group).toContain("join Studio");
    });

    it("waits for the switch's bindings", async () => {
      const bindings = pending<Binding[]>();
      backend.bindings[10] = bindings.promise;
      await openStudio();
      expect(primary().disabled).toBe(true);
      expect(text()).toContain("Reading the switch's bindings");

      bindings.resolve([]);
      await settle();
      expect(primary().disabled).toBe(false);
    });

    it("can't go on when the bindings can't be read", async () => {
      backend.bindings[10] = Promise.reject({ code: "x", message: "No answer" });
      await openStudio();

      expect(primary().disabled).toBe(true);
      expect(squash(queryShadow(element, ".error"))).toBe(
        "Couldn't read the switch's bindings: No answer"
      );
    });

    it("starts over for another switch, whatever answers last", async () => {
      const slow = pending<Binding[]>();
      backend.bindings[11] = slow.promise;
      backend.bindings[10] = [binding(1)];
      await open();
      await toggle("Hallway Lamp");

      const select = queryShadow<HTMLSelectElement>(element, "select")!;
      select.value = "10/2";
      select.dispatchEvent(new Event("change"));
      await settle();
      slow.resolve([binding(4, 11)]);
      await settle();

      expect(rows()).toHaveLength(3);
      expect(changes().Removes).toContain("Desk Lamp");
      expect(queryShadow<HTMLInputElement>(element, "input[type=text]")!.value).toBe(
        "Studio"
      );

      select.value = "11/2";
      select.dispatchEvent(new Event("change"));
      await settle();
      expect(checkbox("Hallway Lamp").checked).toBe(true);
    });

    it("points to the device page of a switch without a room", async () => {
      await open([NODES[0], NODES[3]]);
      const { events } = captureEvents<{ deviceId: string }>(element, "open-device");

      expect(text()).toContain("Attic Switch has no room in Home Assistant");
      expect(primary().disabled).toBe(true);
      button("Open its device page")!.click();
      expect(events[0].detail).toEqual({ deviceId: "device_9" });
    });

    it("says when the room has no other lights", async () => {
      await open([NODES[1]]);

      expect(text()).toContain("There are no other Matter lights in Studio");
      expect(primary().disabled).toBe(true);
    });

    it("says when there is no switch to bind", async () => {
      await open([NODES[3]]);

      expect(text()).toContain("No switch can be bound");
      expect(primary().disabled).toBe(true);
    });

    it("chooses a switch as soon as the devices have loaded", async () => {
      await open([]);

      element.nodes = NODES;
      await settle();

      expect(queryShadow<HTMLSelectElement>(element, "select")!.value).toBe("11/2");
      expect(rows()).toEqual(["Hallway Lamp"]);
    });

    it("keeps the chosen switch when the devices change", async () => {
      await openStudio();
      await toggle("Floor Lamp");

      element.nodes = [...NODES];
      await settle();

      expect(squash(primary())).toBe("Bind 2 lights");
    });
  });

  describe("binding", () => {
    beforeEach(async () => {
      backend.bindings[10] = [binding(1), binding(3)];
      await open(NODES.filter((n) => n.node_id !== 11));
    });
    const shelfOffline = () =>
      result({
        success: false,
        lights: [light(1), light(2), light(3, false)],
        removed: [binding(1)],
        kept: [binding(3)],
        bindings_left: 2,
      });

    it("sends what was shown and follows each light", async () => {
      const answer = pending<BindLightsResult>();
      backend.answer = () => answer.promise;
      await confirm();

      expect(backend.requests).toEqual([
        {
          source_node_id: 10,
          source_endpoint_id: 2,
          group_name: "Studio",
          lights: [1, 2, 3].map((node_id) => ({ node_id, endpoint_id: 1 })),
          replace: [1, 3].map((target_node_id) => ({
            target_node_id,
            target_endpoint_id: 1,
            target_group_id: null,
            cluster_id: ON_OFF,
          })),
        },
      ]);
      expect(title()).toBe("Binding 3 lights");
      expect(button("Done")!.disabled).toBe(true);

      backend.progress(1, "provisioning");
      await settle();
      expect(squash(row("Desk Lamp"))).toContain("Joining");

      backend.progress(1, "success");
      backend.progress(2, "success");
      backend.progress(3, "failed", "The light is offline");
      await settle();
      expect(squash(row("Studio Switch"))).toContain("Updating");

      answer.resolve(shelfOffline());
      await settle();
      expect(title()).toBe("2 of 3 lights bound");
      expect(changes()).toEqual({ Removed: "Desk Lamp", Kept: "Shelf Light" });
      expect(squash(row("Shelf Light"))).toContain("old binding is still in place");
      expect(backend.unsubscribe).toHaveBeenCalledOnce();
      expect(button("Done")!.disabled).toBe(false);
    });

    it("warns when another group stays, once the switch is bound", async () => {
      const answer = (success: boolean, kept: Binding[]) =>
        result({ success, switch: { success, message: "" }, kept });
      const hint = "hears the switch twice";

      backend.answer = async () => answer(false, [toGroup(5)]);
      await confirm();
      expect(text()).not.toContain(hint);

      backend.answer = async () => answer(true, [toGroup(5), toGroup(7)]);
      button("Retry", row("Studio Switch"))!.click();
      await settle();
      expect(changes().Kept).toContain(hint);
    });

    it("retries one light on its own", async () => {
      backend.answer = async () => shelfOffline();
      await confirm();
      expect(button("Retry", row("Desk Lamp"))).toBeUndefined();
      expect(button("Retry", row("Studio Switch"))).toBeUndefined();

      const answer = pending<BindLightsResult>();
      backend.answer = () => answer.promise;
      button("Retry", row("Shelf Light"))!.click();
      await settle();
      expect(backend.requests[1]).toEqual({
        ...backend.requests[0],
        group_name: undefined,
        group_id: 7,
        lights: [{ node_id: 3, endpoint_id: 1 }],
      });
      expect(button("Retry")).toBeUndefined();
      expect(button("Done")!.disabled).toBe(true);

      answer.resolve(result({ lights: [light(3)], removed: [binding(3)] }));
      await settle();
      expect(title()).toBe("All 3 lights bound");
      expect(changes()).toEqual({ Removed: "Desk Lamp and Shelf Light" });
    });

    it("retries the switch on its own", async () => {
      backend.answer = async () =>
        result({
          success: false,
          switch: { success: false, message: "The switch refused the change" },
          kept: [binding(1), binding(3)],
          bindings_left: 2,
        });
      await confirm();
      expect(changes()).toEqual({ Kept: "Desk Lamp and Shelf Light" });

      button("Retry", row("Studio Switch"))!.click();
      await settle();
      expect(backend.requests[1]).toMatchObject({ group_id: 7, lights: [] });
    });

    it("tries everything again when no light joined", async () => {
      backend.answer = async () =>
        result({
          success: false,
          group_id: null,
          lights: [1, 2, 3].map((id) => light(id, false)),
          switch: { success: false, message: "No light joined" },
          kept: [binding(1), binding(3)],
          bindings_left: 2,
        });
      await confirm();
      expect(button("Retry")).toBeUndefined();

      button("Try again")!.click();
      await settle();
      expect(backend.requests[1]).toEqual(backend.requests[0]);
    });

    it("goes back to choosing when the request was turned down", async () => {
      backend.answer = async () => {
        throw { code: "device_unavailable", message: "The switch is offline" };
      };
      const { events } = captureEvents<{ changed: boolean }>(element, "close");
      await confirm();

      expect(title()).toBe("Bind a switch to a room");
      expect(squash(queryShadow(element, ".error"))).toBe(
        "Nothing was changed: The switch is offline"
      );
      button("Cancel")!.click();
      expect(events[0].detail).toEqual({ changed: false });
    });

    it("keeps the result when a retry was turned down", async () => {
      backend.answer = async () => shelfOffline();
      await confirm();
      backend.answer = async () => {
        throw { code: "device_unavailable", message: "The switch is offline" };
      };
      button("Retry", row("Shelf Light"))!.click();
      await settle();

      expect(title()).toBe("2 of 3 lights bound");
      expect(text()).toContain("Nothing was changed: The switch is offline");
      expect(button("Retry", row("Shelf Light"))).toBeDefined();
    });

    it("doesn't guess when the result never arrives", async () => {
      backend.answer = async () => {
        throw { code: "unknown_error", message: "Unknown error" };
      };
      await confirm();

      expect(title()).toBe("The result isn't known");
      expect(text()).toContain("Unknown error");
      expect(button("Retry")).toBeUndefined();
      expect(button("Done")!.disabled).toBe(false);
    });

    it("still binds when progress can't be followed", async () => {
      backend.hass.connection.subscribeEvents = vi.fn().mockRejectedValue(new Error());
      await confirm();

      expect(title()).toBe("All 3 lights bound");
    });

    it("can't be closed while it works, and reports the change after", async () => {
      const answer = pending<BindLightsResult>();
      backend.answer = () => answer.promise;
      const { events } = captureEvents<{ changed: boolean }>(element, "close");
      await confirm();
      queryShadow<HTMLElement>(element, ".dialog-overlay")!.click();
      expect(events).toHaveLength(0);

      answer.resolve(result());
      await settle();
      button("Done")!.click();
      expect(events.map((e) => e.detail)).toEqual([{ changed: true }]);
    });

    it("starts fresh when it's opened again", async () => {
      await confirm();
      element.open = false;
      await settle();
      backend.bindings[10] = [toGroup(5)];
      backend.groups = [
        { ...studio, members: [...studio.members, { node_id: 5, endpoint_id: 1 }] },
      ];
      element.open = true;
      await settle();

      expect(title()).toBe("Bind a switch to a room");
      expect(checkbox("Desk Lamp").checked).toBe(true);
      // Another user added it since the panel was loaded.
      expect(changes().Note).toContain("Closet Light is in the group too");
    });
  });
});
