/**
 * Follows one "Bind a room" run: what is happening, how it ended and what can be
 * tried again. Pure helpers, so that the dialog only has to render a run.
 */

import type {
  BindLightsRequest,
  BindLightsResult,
  Binding,
  BindingTarget,
  EndpointRef,
  GroupProgressEvent,
} from "./types";
import {
  endpointKey,
  lightsToBind,
  type NamedEndpoint,
  type RoomBindingPlan,
  type SwitchOption,
} from "./room-binding-logic";

export type RowStatus = "waiting" | "working" | "done" | "failed";

export interface RunRow {
  status: RowStatus;
  note: string;
}

export interface LightRow extends RunRow, NamedEndpoint {
  /** It was in the group before the run. */
  wasMember: boolean;
}

export interface RoomBindingRun {
  title: string;
  busy: boolean;
  /** What the user confirmed. Every retry is a part of it. */
  request: BindLightsRequest;
  /** Null until a new group exists, and again if it was dropped. */
  groupId: number | null;
  groupName: string;
  /** The switch controlled the whole group before the run. */
  wasBound: boolean;
  lights: LightRow[];
  /** Keys of the lights in the current request. */
  pending: ReadonlySet<string>;
  switch: RunRow;
  /** Old bindings that are gone, over all tries. */
  removed: Binding[];
  /** Old bindings that are still there, except the one to the group. */
  kept: Binding[];
  /** The result never arrived. */
  isLost: boolean;
}

/** What to try again: one light, the switch alone or the whole request. */
export type RetryTarget = EndpointRef | "switch" | "all";

const WAITING: RunRow = { status: "waiting", note: "" };
const SWITCH_WAITING: RunRow = {
  status: "waiting",
  note: "Last, once the lights are ready",
};
const SWITCH_WORKING: RunRow = { status: "working", note: "Updating" };

const plural = (count: number) => `${count} light${count === 1 ? "" : "s"}`;
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const toRef = ({ node_id, endpoint_id }: EndpointRef): EndpointRef => ({
  node_id,
  endpoint_id,
});

/** Start a run of what the user confirmed. */
export function startRun(
  source: SwitchOption,
  plan: RoomBindingPlan,
  newGroupName: string
): RoomBindingRun {
  const lights = lightsToBind(plan, source);
  const joining = new Set(plan.joining.map(endpointKey));
  const groupName = plan.group?.name ?? newGroupName.trim();
  return {
    title: plan.isBound
      ? "Updating the group"
      : `Binding ${plural(lights.length)}`,
    busy: true,
    request: {
      source_node_id: source.node_id,
      source_endpoint_id: source.endpoint_id,
      ...(plan.group
        ? { group_id: plan.group.group_id }
        : { group_name: groupName }),
      lights: lights.map(toRef),
      replace: plan.replace.map((b) => ({
        target_node_id: b.target_node_id,
        target_endpoint_id: b.target_endpoint_id,
        target_group_id: b.target_group_id,
        cluster_id: b.cluster_id,
      })),
    },
    groupId: plan.group?.group_id ?? null,
    groupName,
    wasBound: plan.isBound,
    lights: lights.map((light) => ({
      ...toRef(light),
      ...WAITING,
      name: light.name,
      wasMember: !joining.has(endpointKey(light)),
    })),
    pending: new Set(lights.map(endpointKey)),
    switch: SWITCH_WAITING,
    removed: [],
    kept: [],
    isLost: false,
  };
}

/** Apply a progress event. Returns the same run if it's about something else. */
export function applyProgress(
  run: RoomBindingRun,
  event: GroupProgressEvent
): RoomBindingRun {
  const { node_id, endpoint_id } = event;
  if (
    !run.busy ||
    event.source_node_id !== run.request.source_node_id ||
    event.source_endpoint_id !== run.request.source_endpoint_id ||
    node_id === undefined ||
    endpoint_id === undefined
  ) {
    return run;
  }
  const key = endpointKey({ node_id, endpoint_id });
  if (!run.pending.has(key)) return run;

  const lights = run.lights.map((row) =>
    endpointKey(row) === key ? { ...row, ...progressOf(row, event) } : row
  );
  const isReady = lights.every(
    (row) =>
      !run.pending.has(endpointKey(row)) ||
      row.status === "done" ||
      row.status === "failed"
  );
  return { ...run, lights, switch: isReady ? SWITCH_WORKING : run.switch };
}

function progressOf(row: LightRow, event: GroupProgressEvent): RunRow {
  switch (event.status) {
    case "success":
      return { status: "done", note: doneNote(row) };
    case "failed":
      return { status: "failed", note: event.message };
    default:
      return { status: "working", note: row.wasMember ? "Checking" : "Joining" };
  }
}

function doneNote(row: LightRow): string {
  return row.wasMember ? "Already in the group, checked again" : "Joined";
}

const isTo = (light: EndpointRef) => (b: BindingTarget) =>
  b.target_node_id === light.node_id && b.target_endpoint_id === light.endpoint_id;

/** What to say about a light, with the binding of its own that the switch kept. */
export function lightNote(run: RoomBindingRun, row: LightRow): string {
  return row.status === "failed" && run.kept.some(isTo(row))
    ? `${row.note} Its old binding is still in place.`
    : row.note;
}

/** Apply the result of the first try or of a retry. */
export function applyResult(
  run: RoomBindingRun,
  result: BindLightsResult
): RoomBindingRun {
  const results = new Map(result.lights.map((l) => [endpointKey(l), l]));
  // The switch only keeps these if the light wasn't in the group when it was bound.
  const notReplaced = result.switch.success
    ? result.kept.filter((b) => has(run.request.replace, b))
    : [];
  const lights = run.lights.map((row): LightRow => {
    const light = results.get(endpointKey(row));
    if (!light) {
      return row.status === "done" && notReplaced.some(isTo(row))
        ? {
            ...row,
            status: "failed",
            note: "It didn't confirm that it's in the group.",
          }
        : row;
    }
    return light.success
      ? { ...row, status: "done", note: doneNote(row) }
      : { ...row, status: "failed", note: sentence(light.message) };
  });

  return {
    ...run,
    title: titleOf(lights, result),
    busy: false,
    groupId: result.group_id,
    lights,
    switch: result.switch.success
      ? {
          status: "done",
          note: `${run.wasBound ? "Already bound" : "Bound"} to the group ${run.groupName}`,
        }
      : { status: "failed", note: sentence(result.switch.message) },
    removed: [
      ...run.removed.filter((b) => !has(result.removed, b)),
      ...result.removed,
    ].filter((b) => !has(result.kept, b)),
    kept: result.kept.filter(
      (b) =>
        b.target_group_id === null ||
        b.target_group_id !== result.group_id ||
        b.cluster_id !== null
    ),
  };
}

function has(list: BindingTarget[], binding: BindingTarget): boolean {
  return list.some(
    (b) =>
      b.target_node_id === binding.target_node_id &&
      b.target_endpoint_id === binding.target_endpoint_id &&
      b.target_group_id === binding.target_group_id &&
      b.cluster_id === binding.cluster_id
  );
}

function titleOf(lights: LightRow[], result: BindLightsResult): string {
  const joined = lights.filter((l) => l.status === "done").length;
  if (!result.switch.success) {
    if (result.bindings_left === null) return "The switch stopped answering";
    if (joined === 0 && result.removed.length === 0) {
      return "No light could be bound";
    }
    if (result.bindings_left === 0) {
      return "The switch controls nothing right now";
    }
    return "The switch wasn't updated";
  }
  if (joined < lights.length) return `${joined} of ${plural(lights.length)} bound`;
  return joined === 1 ? "1 light bound" : `All ${plural(joined)} bound`;
}

/** End a run whose result never arrived. Only reported progress is certain. */
export function loseRun(run: RoomBindingRun): RoomBindingRun {
  return {
    ...run,
    title: "The result isn't known",
    busy: false,
    isLost: true,
    lights: run.lights.map((row) =>
      row.status === "waiting" || row.status === "working"
        ? { ...row, status: "failed", note: "Not known" }
        : row
    ),
    switch: {
      status: "failed",
      note:
        "Home Assistant didn't report back, so it isn't known what the switch " +
        "controls now. Close this and check its bindings and the group.",
    },
    // A binding that was there before this try may be gone now.
    kept: [],
  };
}

/**
 * Which retries make sense.
 *
 * The switch can only be bound to a group with a light in it. As long as none has
 * joined, the one thing to retry is the whole request.
 */
export function retryOptions(run: RoomBindingRun): {
  lights: boolean;
  switch: boolean;
  all: boolean;
} {
  const none = { lights: false, switch: false, all: false };
  if (run.busy || run.isLost) return none;
  const switchFailed = run.switch.status === "failed";
  const hasJoined = run.lights.some((l) => l.status === "done");
  if (run.groupId === null || (switchFailed && !hasJoined)) {
    return { ...none, all: true };
  }
  return {
    lights: run.lights.some((l) => l.status === "failed"),
    switch: switchFailed,
    all: false,
  };
}

/** The request for a retry. It always carries the bindings that were confirmed. */
export function retryRequest(
  run: RoomBindingRun,
  target: RetryTarget
): BindLightsRequest {
  const { source_node_id, source_endpoint_id, group_name, lights, replace } =
    run.request;
  return {
    source_node_id,
    source_endpoint_id,
    ...(run.groupId !== null ? { group_id: run.groupId } : { group_name }),
    lights:
      target === "all" ? lights : target === "switch" ? [] : [toRef(target)],
    replace,
  };
}

/** Show a retry as busy. What isn't part of it stays as it was. */
export function startRetry(
  run: RoomBindingRun,
  target: RetryTarget
): RoomBindingRun {
  const pending = new Set(retryRequest(run, target).lights.map(endpointKey));
  return {
    ...run,
    title: "Trying again",
    busy: true,
    pending,
    lights: run.lights.map((row) =>
      pending.has(endpointKey(row)) ? { ...row, ...WAITING } : row
    ),
    switch: pending.size > 0 ? SWITCH_WAITING : SWITCH_WORKING,
  };
}
