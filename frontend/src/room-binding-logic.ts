/**
 * What "Bind a room" suggests, and what it would change.
 *
 * The user picks a switch. The lights in its room are suggested, and the switch
 * is to control the chosen ones through one group. These pure helpers find the
 * switches and lights, pick the group and list the bindings that would go, so
 * that the dialog can show all of it before anything happens.
 */

import {
  CLUSTER_COLOR_CONTROL,
  CLUSTER_LEVEL_CONTROL,
  CLUSTER_ON_OFF,
  getClusterName,
} from "./types";
import type {
  Binding,
  EndpointRef,
  MatterEndpoint,
  MatterGroup,
  MatterNode,
} from "./types";
import { getNodeDisplayName } from "./node-name-logic";

/** On/Off, Dimmable, Color Temperature and Extended Color Light. */
const LIGHT_DEVICE_TYPES = [256, 257, 268, 269];
/** Aggregator and Bridged Node: devices behind one that may be in any room. */
const BRIDGE_DEVICE_TYPES = [14, 19];

/** A switch endpoint that can be bound to lights. */
export interface SwitchOption extends EndpointRef {
  node: MatterNode;
  name: string;
  /** Null if its device has no area in Home Assistant. */
  area: string | null;
}

export interface NamedEndpoint extends EndpointRef {
  name: string;
}

export interface RoomLight extends NamedEndpoint {
  available: boolean;
  /** Whether it starts out checked. */
  suggested: boolean;
  /** Something to know before choosing it. */
  hint: string | null;
}

export interface RoomBindingPlan {
  /** The group to use, or null to create one. */
  group: MatterGroup | null;
  /** Whether the switch already controls everything in that group. */
  isBound: boolean;
  lights: RoomLight[];
  /** The lights to bind, including those that are in the group already. */
  checked: RoomLight[];
  /** The checked lights that aren't in the group yet. */
  joining: RoomLight[];
  /** Keys of lights the switch controls through the group: can't be unchecked. */
  locked: ReadonlySet<string>;
  /** The switch's bindings that the group makes redundant. */
  replace: Binding[];
  /** Its other bindings, except the one to the group. */
  keep: Binding[];
  /** Group members that aren't among the lights shown. */
  alsoControls: NamedEndpoint[];
  /** Lights that another group reaches as well, whose binding has to stay. */
  shared: { group: string; lights: string[] }[];
}

export function endpointKey(ref: EndpointRef): string {
  return `${ref.node_id}/${ref.endpoint_id}`;
}

/** "A, B and C" */
export function joinNames(names: string[]): string {
  return names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function hasDeviceType(endpoint: MatterEndpoint, types: number[]): boolean {
  return endpoint.device_types.some((t) => types.includes(t.id));
}

function isLight(endpoint: MatterEndpoint): boolean {
  return hasDeviceType(endpoint, LIGHT_DEVICE_TYPES);
}

function isSwitch(endpoint: MatterEndpoint): boolean {
  return (
    endpoint.has_binding_cluster &&
    endpoint.client_clusters.includes(CLUSTER_ON_OFF) &&
    !isLight(endpoint)
  );
}

function areaOf(node: MatterNode): string | null {
  return node.area_name?.trim() || null;
}

/** Whether another device has the same name, such as a second lamp of one model. */
function isNameShared(nodes: MatterNode[], node: MatterNode): boolean {
  const nameOf = (n: MatterNode) => getNodeDisplayName(n, n.node_id);
  return nodes.some((n) => n.node_id !== node.node_id && nameOf(n) === nameOf(node));
}

/** The name of an endpoint of some kind, with what tells it apart from others. */
function endpointName(
  nodes: MatterNode[],
  node: MatterNode,
  endpointId: number,
  isKind: (endpoint: MatterEndpoint) => boolean
): string {
  const name = getNodeDisplayName(node, node.node_id);
  const details = isNameShared(nodes, node) ? [`node ${node.node_id}`] : [];
  const alike = node.endpoints.filter(isKind);
  if (alike.length !== 1 || alike[0].endpoint_id !== endpointId) {
    details.push(`endpoint ${endpointId}`);
  }
  return details.length > 0 ? `${name} (${details.join(", ")})` : name;
}

/** The name of a light, for use where only its address is known. */
export function lightName(nodes: MatterNode[], ref: EndpointRef): string {
  const node = nodes.find((n) => n.node_id === ref.node_id);
  return node
    ? endpointName(nodes, node, ref.endpoint_id, isLight)
    : getNodeDisplayName(null, ref.node_id);
}

function groupName(groups: MatterGroup[], groupId: number): string {
  const name = groups.find((g) => g.group_id === groupId)?.name;
  if (name === undefined) return String(groupId);
  const isShared = groups.filter((g) => g.name === name).length > 1;
  return isShared ? `${name} (ID ${groupId})` : name;
}

/** What bindings point at, each target named once. */
export function describeTargets(
  bindings: Binding[],
  nodes: MatterNode[],
  groups: MatterGroup[]
): string[] {
  const names = bindings.map((b) => {
    if (b.target_group_id !== null) {
      const only =
        b.cluster_id === null ? "" : ` (${getClusterName(b.cluster_id)} only)`;
      return `group ${groupName(groups, b.target_group_id)}${only}`;
    }
    return lightName(nodes, {
      node_id: b.target_node_id ?? 0,
      endpoint_id: b.target_endpoint_id ?? 0,
    });
  });
  return [...new Set(names)];
}

/** Every switch endpoint that can be bound to lights, by name. */
export function findSwitches(nodes: MatterNode[]): SwitchOption[] {
  return nodes
    .flatMap((node) =>
      node.endpoints.filter(isSwitch).map((endpoint) => ({
        node,
        node_id: node.node_id,
        endpoint_id: endpoint.endpoint_id,
        name: endpointName(nodes, node, endpoint.endpoint_id, isSwitch),
        area: areaOf(node),
      }))
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The lights in the switch's room, by name.
 *
 * Nothing on the switch's own device is listed: its load and its LED bar are
 * lights there too.
 */
export function findRoomLights(
  nodes: MatterNode[],
  source: SwitchOption
): RoomLight[] {
  if (source.area === null) return [];
  return nodes
    .filter((n) => n.node_id !== source.node_id && areaOf(n) === source.area)
    .flatMap((node) => {
      // A bridge can have switches behind it too.
      const caution = node.endpoints.some((ep) =>
        hasDeviceType(ep, BRIDGE_DEVICE_TYPES)
      )
        ? "Behind a bridge, so it may be in another room"
        : node.endpoints.some(isSwitch)
          ? "Part of another switch"
          : null;
      return node.endpoints.filter(isLight).map((endpoint) => ({
        node_id: node.node_id,
        endpoint_id: endpoint.endpoint_id,
        name: endpointName(nodes, node, endpoint.endpoint_id, isLight),
        available: node.available,
        suggested: caution === null,
        hint:
          caution ??
          (node.available ? null : "Offline right now. You can retry it later."),
      }));
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** As in the integration's group entities: brightness or color, or untyped. */
function isLightGroup(group: MatterGroup): boolean {
  const clusters = group.clusters ?? [];
  return (
    clusters.length === 0 ||
    clusters.includes(CLUSTER_LEVEL_CONTROL) ||
    clusters.includes(CLUSTER_COLOR_CONTROL)
  );
}

/**
 * The light group that the switch is bound to for this room.
 *
 * A group whose members are all elsewhere is for another room. Adding lights to
 * it would hand them to whatever else is bound to it.
 */
function findBoundGroup(
  groups: MatterGroup[],
  bindings: Binding[],
  lights: RoomLight[]
): MatterGroup | null {
  const inRoom = new Set(lights.map(endpointKey));
  const count = (g: MatterGroup) =>
    g.members.filter((m) => inRoom.has(endpointKey(m))).length;
  const candidates = groups.filter(
    (g) =>
      bindings.some((b) => b.target_group_id === g.group_id) &&
      (g.members.length === 0 || count(g) > 0)
  );
  return candidates.sort((a, b) => count(b) - count(a))[0] ?? null;
}

/** Work out what binding the switch to the chosen lights would do. */
export function planRoomBinding(options: {
  nodes: MatterNode[];
  groups: MatterGroup[];
  /** The bindings the switch endpoint has now. */
  bindings: Binding[];
  source: SwitchOption;
  /** What the user checked or unchecked, by endpoint key. */
  choices: ReadonlyMap<string, boolean>;
}): RoomBindingPlan {
  const { nodes, bindings, source, choices } = options;
  const groups = options.groups.filter(isLightGroup);
  const lights = findRoomLights(nodes, source);

  const bound = findBoundGroup(groups, bindings, lights);
  const locked = new Set(bound?.members.map(endpointKey));
  const checked = lights.filter((light) => {
    const key = endpointKey(light);
    return locked.has(key) || (choices.get(key) ?? light.suggested);
  });
  const checkedKeys = new Set(checked.map(endpointKey));

  const group =
    bound ??
    groups.find(
      (g) =>
        g.members.length > 0 &&
        g.members.length === checkedKeys.size &&
        g.members.every((m) => checkedKeys.has(endpointKey(m)))
    ) ??
    null;
  const memberKeys = new Set(group?.members.map(endpointKey));

  // A light that the switch reaches in two ways hears a toggle twice, which
  // cancels it out. So whatever else reaches a light of the group has to go.
  const reached = new Set([...checkedKeys, ...memberKeys]);
  // Another group can only go if this one has all of its lights.
  const isToGroup = (b: Binding) =>
    group !== null && b.target_group_id === group.group_id;
  const membersOf = (b: Binding) =>
    options.groups.find((g) => g.group_id === b.target_group_id)?.members ?? [];
  const isReached = (m: EndpointRef) => reached.has(endpointKey(m));
  const isReplaced = (b: Binding) => {
    if (isToGroup(b)) return b.cluster_id !== null;
    if (b.target_group_id === null) {
      return reached.has(`${b.target_node_id}/${b.target_endpoint_id}`);
    }
    const members = membersOf(b);
    return members.length > 0 && members.every(isReached);
  };
  const keep = bindings.filter((b) => !isReplaced(b) && !isToGroup(b));

  const shown = new Set(lights.map(endpointKey));
  return {
    group,
    isBound: bindings.some((b) => isToGroup(b) && b.cluster_id === null),
    lights,
    checked,
    joining: checked.filter((l) => !memberKeys.has(endpointKey(l))),
    locked,
    replace: bindings.filter(isReplaced),
    keep,
    alsoControls: (group?.members ?? [])
      .filter((m) => !shown.has(endpointKey(m)))
      .map((m) => ({
        node_id: m.node_id,
        endpoint_id: m.endpoint_id,
        name: lightName(nodes, m),
      })),
    shared: options.groups
      .filter((g) => keep.some((b) => b.target_group_id === g.group_id))
      .map((g) => ({
        group: g.name,
        lights: g.members.filter(isReached).map((m) => lightName(nodes, m)),
      }))
      .filter(({ lights }) => lights.length > 0),
  };
}

/**
 * Every light that a run prepares: the group's lights in other rooms as well,
 * since the switch may reach them only through the group from then on.
 *
 * Not the switch's own light, which can't be bound to it this way.
 */
export function lightsToBind(plan: RoomBindingPlan, source: EndpointRef): NamedEndpoint[] {
  return [
    ...plan.checked,
    ...plan.alsoControls.filter((m) => m.node_id !== source.node_id),
  ];
}
