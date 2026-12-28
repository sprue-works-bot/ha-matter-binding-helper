/**
 * Tests for what "Bind a room" suggests and which bindings it would change.
 */

import { describe, it, expect } from "vitest";
import {
  describeTargets,
  findRoomLights,
  findSwitches,
  joinNames,
  planRoomBinding,
  type SwitchOption,
} from "./room-binding-logic";
import { createEndpoint, createNode, TEST_CLUSTERS } from "./test-utils";
import type { Binding, MatterGroup, MatterNode } from "./types";

const { ON_OFF, LEVEL_CONTROL, COLOR_CONTROL } = TEST_CLUSTERS;
const LIGHT_CLUSTERS = [ON_OFF, LEVEL_CONTROL, COLOR_CONTROL];

const lightEndpoint = (id = 1, type = 257) =>
  createEndpoint({ id, deviceTypes: [{ id: type, revision: 1 }] });
const switchEndpoint = (id = 1) =>
  createEndpoint({
    id,
    deviceTypes: [{ id: 260, revision: 1 }],
    hasBindingCluster: true,
    serverClusters: [],
    clientClusters: [ON_OFF, LEVEL_CONTROL],
  });
const root = (...types: number[]) =>
  createEndpoint({
    id: 0,
    deviceTypes: [22, ...types].map((id) => ({ id, revision: 1 })),
    serverClusters: [],
  });

function light(nodeId: number, name: string, areaName: string | null = "Studio") {
  return createNode({
    nodeId,
    name,
    areaName,
    endpoints: [root(), lightEndpoint()],
  });
}

// A wall switch with its own load, a button to bind, and an LED bar.
const studioSwitch = createNode({
  nodeId: 10,
  name: "Studio Switch",
  areaName: "Studio",
  endpoints: [root(), lightEndpoint(1), switchEndpoint(2), lightEndpoint(6, 269)],
});
const desk = light(1, "Desk Lamp");
const floor = light(2, "Floor Lamp");
const closet = light(3, "Closet Light", "Closet");

const unicast = (
  targetNodeId: number,
  clusterId: number | null = ON_OFF,
  targetEndpointId = 1
): Binding => ({
  node_id: 10,
  endpoint_id: 2,
  cluster_id: clusterId,
  target_node_id: targetNodeId,
  target_endpoint_id: targetEndpointId,
  target_group_id: null,
});
const toGroup = (groupId: number, clusterId: number | null = null): Binding => ({
  node_id: 10,
  endpoint_id: 2,
  cluster_id: clusterId,
  target_node_id: null,
  target_endpoint_id: null,
  target_group_id: groupId,
});
const group = (
  id: number,
  name: string,
  memberNodes: number[],
  clusters: number[] | undefined = LIGHT_CLUSTERS
): MatterGroup => ({
  group_id: id,
  name,
  members: memberNodes.map((node_id) => ({ node_id, endpoint_id: 1 })),
  clusters,
});

const pick = (nodes: MatterNode[], name = "Studio Switch"): SwitchOption =>
  findSwitches(nodes).find((s) => s.name === name)!;

function plan(options: {
  nodes?: MatterNode[];
  groups?: MatterGroup[];
  bindings?: Binding[];
  choices?: Record<string, boolean>;
}) {
  const nodes = options.nodes ?? [studioSwitch, desk, floor, closet];
  return planRoomBinding({
    nodes,
    groups: options.groups ?? [],
    bindings: options.bindings ?? [],
    source: pick(nodes),
    choices: new Map(Object.entries(options.choices ?? {})),
  });
}

describe("findSwitches", () => {
  it("offers an endpoint that sends On/Off and can hold bindings", () => {
    expect(findSwitches([desk, studioSwitch])).toEqual([
      expect.objectContaining({
        node_id: 10,
        endpoint_id: 2,
        name: "Studio Switch",
        area: "Studio",
      }),
    ]);
  });

  it("leaves out lights, sensors and switches that can't be bound", () => {
    const boundLight = createNode({
      nodeId: 4,
      endpoints: [
        createEndpoint({ hasBindingCluster: true, clientClusters: [ON_OFF] }),
      ],
    });
    const noBinding = createNode({
      nodeId: 5,
      endpoints: [{ ...switchEndpoint(), has_binding_cluster: false }],
    });
    const noOnOff = createNode({
      nodeId: 6,
      endpoints: [{ ...switchEndpoint(), client_clusters: [0x0402] }],
    });

    expect(findSwitches([boundLight, noBinding, noOnOff])).toEqual([]);
  });

  it("tells the buttons of one device apart and sorts by name", () => {
    const remote = createNode({
      nodeId: 7,
      name: "Remote",
      areaName: " ",
      endpoints: [switchEndpoint(1), switchEndpoint(2)],
    });

    expect(
      findSwitches([studioSwitch, remote]).map((s) => [s.name, s.area])
    ).toEqual([
      ["Remote (endpoint 1)", null],
      ["Remote (endpoint 2)", null],
      ["Studio Switch", "Studio"],
    ]);
  });
});

describe("findRoomLights", () => {
  it("suggests the lights in the switch's room, without its own", () => {
    const nodes = [studioSwitch, floor, closet, desk];

    expect(findRoomLights(nodes, pick(nodes))).toEqual([
      expect.objectContaining({ name: "Desk Lamp", suggested: true, hint: null }),
      expect.objectContaining({ name: "Floor Lamp", suggested: true, hint: null }),
    ]);
  });

  it("knows every kind of light, and nothing else", () => {
    const nodes = [
      studioSwitch,
      ...[256, 257, 268, 269, 266, 267, 770].map((type) =>
        createNode({
          nodeId: type,
          name: `Type ${type}`,
          areaName: "Studio",
          endpoints: [root(), lightEndpoint(1, type)],
        })
      ),
    ];

    expect(findRoomLights(nodes, pick(nodes)).map((l) => l.node_id)).toEqual([
      256, 257, 268, 269,
    ]);
  });

  it("lists another switch's light and bridged lights, but doesn't suggest them", () => {
    const doorSwitch = createNode({
      nodeId: 11,
      name: "Door Switch",
      areaName: "Studio",
      endpoints: [root(), lightEndpoint(1), switchEndpoint(2)],
    });
    const bridge = createNode({
      nodeId: 12,
      name: "Bridge",
      areaName: "Studio",
      endpoints: [root(), createEndpoint({ id: 1, deviceTypes: [{ id: 14, revision: 1 }] }), lightEndpoint(2), switchEndpoint(3)],
    });
    const nodes = [studioSwitch, doorSwitch, bridge];

    expect(
      findRoomLights(nodes, pick(nodes)).map((l) => [l.name, l.suggested, l.hint])
    ).toEqual([
      ["Bridge", false, "Behind a bridge, so it may be in another room"],
      ["Door Switch", false, "Part of another switch"],
    ]);
  });

  it("suggests an offline light and says it's offline", () => {
    const nodes = [studioSwitch, { ...desk, available: false }];

    expect(findRoomLights(nodes, pick(nodes))[0]).toMatchObject({
      suggested: true,
      available: false,
      hint: "Offline right now. You can retry it later.",
    });
  });

  it("tells the lights of one device apart", () => {
    const twin = createNode({
      nodeId: 8,
      name: "Twin Lamp",
      areaName: "Studio",
      endpoints: [root(), lightEndpoint(1), lightEndpoint(2)],
    });
    const nodes = [studioSwitch, twin];

    expect(findRoomLights(nodes, pick(nodes)).map((l) => l.name)).toEqual([
      "Twin Lamp (endpoint 1)",
      "Twin Lamp (endpoint 2)",
    ]);
  });

  it("suggests nothing for a switch without a room", () => {
    const homeless = { ...studioSwitch, area_name: null };
    const nodes = [homeless, light(1, "Lamp", null)];

    expect(findRoomLights(nodes, pick(nodes))).toEqual([]);
  });
});

describe("planRoomBinding", () => {
  it("makes a new group and replaces the bindings to its lights", () => {
    const bindings = [unicast(1), unicast(1, LEVEL_CONTROL), unicast(3)];
    const result = plan({ bindings });

    expect(result.group).toBeNull();
    expect(result.checked.map((l) => l.name)).toEqual(["Desk Lamp", "Floor Lamp"]);
    expect(result.joining).toEqual(result.checked);
    expect(result.replace).toEqual([bindings[0], bindings[1]]);
    expect(result.keep).toEqual([bindings[2]]);
  });

  it("keeps the binding to a light that the user unchecked", () => {
    const bindings = [unicast(1), unicast(2)];
    const result = plan({ bindings, choices: { "2/1": false } });

    expect(result.checked.map((l) => l.name)).toEqual(["Desk Lamp"]);
    expect(result.replace).toEqual([bindings[0]]);
    expect(result.keep).toEqual([bindings[1]]);
  });

  it("doesn't take a binding to another endpoint of a light for one to the light", () => {
    const binding = unicast(1, ON_OFF, 5);

    expect(plan({ bindings: [binding] }).keep).toEqual([binding]);
  });

  it("uses a group that already has exactly the chosen lights", () => {
    const groups = [
      group(1, "Only desk", [1]),
      group(2, "Everything", [1, 2, 3]),
      group(3, "Studio", [2, 1]),
    ];

    const both = plan({ groups });
    expect(both.group?.name).toBe("Studio");
    expect(both.isBound).toBe(false);
    expect(both.joining).toEqual([]);
    expect(both.locked.size).toBe(0);

    expect(plan({ groups, choices: { "2/1": false } }).group?.name).toBe("Only desk");
    expect(plan({ groups, choices: { "1/1": false } }).group).toBeNull();
  });

  it("doesn't use a group that isn't for lights", () => {
    const plugs = group(1, "Plugs", [1, 2], [ON_OFF]);

    expect(plan({ groups: [plugs] }).group).toBeNull();
    expect(plan({ groups: [plugs], bindings: [toGroup(1)] }).group).toBeNull();
    // Nothing recorded: made before groups had a type.
    expect(plan({ groups: [{ ...plugs, clusters: undefined }] }).group).not.toBeNull();
  });

  it("adds a light to the group the switch is bound to, and locks its members", () => {
    const bindings = [toGroup(1)];
    const result = plan({
      groups: [group(1, "Studio", [1])],
      bindings,
      choices: { "1/1": false },
    });

    expect(result.group?.name).toBe("Studio");
    expect(result.isBound).toBe(true);
    expect([...result.locked]).toEqual(["1/1"]);
    expect(result.checked.map((l) => l.name)).toEqual(["Desk Lamp", "Floor Lamp"]);
    expect(result.joining.map((l) => l.name)).toEqual(["Floor Lamp"]);
    expect(result.replace).toEqual([]);
    expect(result.keep).toEqual([]);
  });

  it("checks a member even if it wouldn't be suggested", () => {
    const doorSwitch = createNode({
      nodeId: 11,
      name: "Door Switch",
      areaName: "Studio",
      endpoints: [lightEndpoint(1), switchEndpoint(2)],
    });
    const result = plan({
      nodes: [studioSwitch, desk, doorSwitch],
      groups: [group(1, "Studio", [11])],
      bindings: [toGroup(1)],
    });

    expect(result.checked.map((l) => l.name)).toEqual(["Desk Lamp", "Door Switch"]);
  });

  it("replaces narrower bindings to the same group, which would double commands", () => {
    const bindings = [toGroup(1, ON_OFF), toGroup(1, LEVEL_CONTROL), toGroup(9)];
    const result = plan({ groups: [group(1, "Studio", [1, 2])], bindings });

    expect(result.group?.name).toBe("Studio");
    expect(result.isBound).toBe(false);
    expect(result.locked.size).toBe(2);
    expect(result.replace).toEqual([bindings[0], bindings[1]]);
    expect(result.keep).toEqual([bindings[2]]);
  });

  it("names members outside the room, and replaces their own bindings too", () => {
    const bindings = [toGroup(1), unicast(3)];
    const result = plan({ groups: [group(1, "Studio", [1, 3, 99])], bindings });

    expect(result.alsoControls).toEqual([
      { node_id: 3, endpoint_id: 1, name: "Closet Light" },
      { node_id: 99, endpoint_id: 1, name: "Node 99" },
    ]);
    expect(result.replace).toEqual([bindings[1]]);
  });

  it("prefers the bound group with the most lights in the room", () => {
    const groups = [group(1, "Mixed", [1, 3]), group(2, "Studio", [1, 2])];

    expect(
      plan({ groups, bindings: [toGroup(1), toGroup(2)] }).group?.name
    ).toBe("Studio");
  });

  it("replaces the binding to another group if all its lights are in this one", () => {
    const bindings = [toGroup(1), toGroup(2), toGroup(3, ON_OFF)];
    const groups = [
      group(1, "Studio", [1, 2]),
      group(2, "Corner", [2]),
      group(3, "Plugs", [1], [ON_OFF]),
    ];
    const result = plan({ groups, bindings });

    expect(result.group?.name).toBe("Studio");
    expect(result.replace).toEqual([bindings[1], bindings[2]]);
    expect(result.keep).toEqual([]);
    expect(result.shared).toEqual([]);
  });

  it("keeps the binding to a group with other lights, and names the shared ones", () => {
    const bindings = [toGroup(1), toGroup(2)];
    const groups = [group(1, "Studio", [1, 2]), group(2, "Mixed", [1, 3])];
    const result = plan({ groups, bindings });

    expect(result.replace).toEqual([]);
    expect(result.keep).toEqual([bindings[1]]);
    expect(result.shared).toEqual([{ group: "Mixed", lights: ["Desk Lamp"] }]);
  });

  it("shares nothing with an empty, unknown or unrelated group", () => {
    const bindings = [toGroup(1), toGroup(2), toGroup(3), toGroup(9)];
    const groups = [
      group(1, "Studio", [1, 2]),
      group(2, "Closet", [3]),
      group(3, "Empty", []),
    ];
    const result = plan({ groups, bindings });

    expect(result.keep).toEqual(bindings.slice(1));
    expect(result.shared).toEqual([]);
  });

  it("leaves a group for another room alone", () => {
    const bindings = [toGroup(1)];
    const result = plan({ groups: [group(1, "Closet", [3])], bindings });

    expect(result.group).toBeNull();
    expect(result.keep).toEqual(bindings);
  });

  it("fills an empty group that the switch is bound to", () => {
    const result = plan({ groups: [group(1, "Studio", [])], bindings: [toGroup(1)] });

    expect(result.group?.name).toBe("Studio");
  });
});

describe("describeTargets", () => {
  it("names each target once", () => {
    expect(
      describeTargets(
        [unicast(1), unicast(1, LEVEL_CONTROL), toGroup(1), toGroup(1, ON_OFF), toGroup(7), unicast(99)],
        [desk],
        [group(1, "Studio", [])]
      )
    ).toEqual([
      "Desk Lamp",
      "group Studio",
      "group Studio (On/Off only)",
      "group 7",
      "Node 99",
    ]);
  });

  it("tells groups with the same name apart", () => {
    expect(
      describeTargets(
        [toGroup(1), toGroup(2, ON_OFF), toGroup(3)],
        [],
        [group(1, "Studio", []), group(2, "Studio", []), group(3, "Den", [])]
      )
    ).toEqual([
      "group Studio (ID 1)",
      "group Studio (ID 2) (On/Off only)",
      "group Den",
    ]);
  });
});

describe("names", () => {
  const twins = [light(4, "Dimmable Light"), light(5, "Dimmable Light")];

  it("tells devices with the same name apart", () => {
    const nodes = [studioSwitch, desk, ...twins];

    expect(findRoomLights(nodes, pick(nodes)).map((l) => l.name)).toEqual([
      "Desk Lamp",
      "Dimmable Light (node 4)",
      "Dimmable Light (node 5)",
    ]);
    expect(describeTargets([unicast(4), unicast(5)], nodes, [])).toEqual([
      "Dimmable Light (node 4)",
      "Dimmable Light (node 5)",
    ]);
  });

  it("tells the parts of such a device apart too", () => {
    const pair = [4, 5].map((nodeId) =>
      createNode({
        nodeId,
        name: "Twin Dimmer",
        areaName: "Studio",
        endpoints: [root(), switchEndpoint(1), switchEndpoint(2)],
      })
    );

    expect(findSwitches(pair).map((s) => s.name)).toEqual([
      "Twin Dimmer (node 4, endpoint 1)",
      "Twin Dimmer (node 4, endpoint 2)",
      "Twin Dimmer (node 5, endpoint 1)",
      "Twin Dimmer (node 5, endpoint 2)",
    ]);
  });

  it("doesn't take another part of a device for its light", () => {
    expect(
      describeTargets([unicast(1), unicast(1, ON_OFF, 3)], [desk], [])
    ).toEqual(["Desk Lamp", "Desk Lamp (endpoint 3)"]);
  });
});

describe("joinNames", () => {
  it("reads like a sentence", () => {
    expect(joinNames([])).toBe("");
    expect(joinNames(["A"])).toBe("A");
    expect(joinNames(["A", "B"])).toBe("A and B");
    expect(joinNames(["A", "B", "C"])).toBe("A, B and C");
  });
});
