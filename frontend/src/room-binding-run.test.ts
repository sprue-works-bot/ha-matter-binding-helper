/**
 * Tests for following a "Bind a room" run: progress, results and retries.
 */

import { describe, it, expect } from "vitest";
import {
  applyProgress,
  applyResult,
  lightNote,
  loseRun,
  retryOptions,
  retryRequest,
  startRetry,
  startRun,
  type RoomBindingRun,
} from "./room-binding-run";
import type { RoomBindingPlan, RoomLight, SwitchOption } from "./room-binding-logic";
import type {
  BindLightsLightResult,
  BindLightsResult,
  Binding,
  GroupProgressEvent,
  MatterGroup,
} from "./types";
import { createNode } from "./test-utils";

const source: SwitchOption = {
  node: createNode({ nodeId: 10, name: "Studio Switch" }),
  node_id: 10,
  endpoint_id: 2,
  name: "Studio Switch",
  area: "Studio",
};
const light = (node_id: number, name: string): RoomLight => ({
  node_id,
  endpoint_id: 1,
  name,
  available: true,
  suggested: true,
  hint: null,
});
const desk = light(1, "Desk Lamp");
const floor = light(2, "Floor Lamp");
const shelf = light(3, "Shelf Light");
const binding = (targetNodeId: number): Binding => ({
  node_id: 10,
  endpoint_id: 2,
  cluster_id: 6,
  target_node_id: targetNodeId,
  target_endpoint_id: 1,
  target_group_id: null,
});
const toGroup: Binding = {
  ...binding(0),
  cluster_id: null,
  target_node_id: null,
  target_endpoint_id: null,
  target_group_id: 5,
};
const studio: MatterGroup = {
  group_id: 5,
  name: "Studio",
  members: [{ node_id: 1, endpoint_id: 1 }],
};

const plan = (options: Partial<RoomBindingPlan> = {}): RoomBindingPlan => ({
  group: null,
  isBound: false,
  lights: [desk, floor, shelf],
  checked: [desk, floor, shelf],
  joining: [desk, floor, shelf],
  locked: new Set(),
  replace: [binding(1), binding(3)],
  keep: [],
  alsoControls: [],
  shared: [],
  ...options,
});
const boundPlan = () =>
  plan({ group: studio, isBound: true, joining: [floor, shelf], replace: [] });

const joined = (l: RoomLight): BindLightsLightResult => ({
  node_id: l.node_id,
  endpoint_id: 1,
  success: true,
  message: "The light joined the group",
});
const failed = (
  l: RoomLight,
  message = "Offline right now"
): BindLightsLightResult => ({ ...joined(l), success: false, message });

const result = (options: Partial<BindLightsResult> = {}): BindLightsResult => ({
  success: true,
  group_id: 5,
  lights: [joined(desk), joined(floor), joined(shelf)],
  switch: { success: true, message: "The switch now controls the group" },
  removed: [binding(1), binding(3)],
  kept: [],
  bindings_left: 1,
  ...options,
});
const shelfOffline = () =>
  result({
    success: false,
    lights: [joined(desk), joined(floor), failed(shelf)],
    removed: [binding(1)],
    kept: [binding(3)],
    bindings_left: 2,
  });

const event = (
  l: RoomLight,
  status: GroupProgressEvent["status"],
  options: Partial<GroupProgressEvent> = {}
): GroupProgressEvent => ({
  group_id: 5,
  source_node_id: 10,
  source_endpoint_id: 2,
  cluster_id: null,
  node_id: l.node_id,
  endpoint_id: 1,
  status,
  message: "",
  ...options,
});

const rows = (run: RoomBindingRun) => run.lights.map((l) => [l.name, l.status]);
const names = (bindings: Binding[]) =>
  bindings.map((b) => [desk, floor, shelf].find((l) => l.node_id === b.target_node_id)?.name ?? "?");

describe("startRun", () => {
  it("asks for a new group with the chosen lights", () => {
    const run = startRun(source, plan(), " Studio ");

    expect(run.request).toEqual({
      source_node_id: 10,
      source_endpoint_id: 2,
      group_name: "Studio",
      lights: [1, 2, 3].map((node_id) => ({ node_id, endpoint_id: 1 })),
      replace: [1, 3].map((target_node_id) => ({
        target_node_id,
        target_endpoint_id: 1,
        target_group_id: null,
        cluster_id: 6,
      })),
    });
    expect(run.busy).toBe(true);
    expect(run.title).toBe("Binding 3 lights");
    expect(rows(run)).toEqual([
      ["Desk Lamp", "waiting"],
      ["Floor Lamp", "waiting"],
      ["Shelf Light", "waiting"],
    ]);
    expect(run.switch).toEqual({
      status: "waiting",
      note: "Last, once the lights are ready",
    });
  });

  it("also checks the group's lights in other rooms", () => {
    const attic = { node_id: 8, endpoint_id: 1, name: "Attic Lamp" };
    const ownLoad = { node_id: 10, endpoint_id: 1, name: "Studio Switch" };
    const run = startRun(
      source,
      { ...boundPlan(), isBound: false, alsoControls: [attic, ownLoad] },
      ""
    );

    // The switch's own light can't be bound to it this way.
    expect(run.request.lights.map((l) => l.node_id)).toEqual([1, 2, 3, 8]);
    expect(run.lights[3]).toMatchObject({ name: "Attic Lamp", wasMember: true });
    expect([...run.pending]).toEqual(["1/1", "2/1", "3/1", "8/1"]);
    expect(run.title).toBe("Binding 4 lights");
  });

  it("asks for an existing group by its id", () => {
    const run = startRun(source, boundPlan(), "ignored");

    expect(run.request).toMatchObject({ group_id: 5 });
    expect(run.request).not.toHaveProperty("group_name");
    expect(run.title).toBe("Updating the group");
  });
});

describe("applyProgress", () => {
  it("follows each light, then the switch", () => {
    let run = startRun(source, plan(), "Studio");
    run = applyProgress(run, event(desk, "provisioning"));
    expect(run.lights[0]).toMatchObject({ status: "working", note: "Joining" });

    run = applyProgress(run, event(desk, "success"));
    run = applyProgress(run, event(floor, "failed", { message: "No room for a key" }));
    expect(run.lights[0]).toMatchObject({ status: "done", note: "Joined" });
    expect(run.lights[1]).toMatchObject({ status: "failed", note: "No room for a key" });
    expect(run.switch.status).toBe("waiting");

    run = applyProgress(run, event(shelf, "success"));
    expect(run.switch).toEqual({ status: "working", note: "Updating" });
  });

  it("says that a member is only checked again", () => {
    let run = startRun(source, boundPlan(), "");
    run = applyProgress(run, event(desk, "provisioning"));
    expect(run.lights[0].note).toBe("Checking");
    run = applyProgress(run, event(desk, "success"));
    expect(run.lights[0].note).toBe("Already in the group, checked again");
  });

  it("ignores events about anything else", () => {
    const run = startRun(source, plan(), "Studio");

    for (const other of [
      event(desk, "success", { source_node_id: 11 }),
      event(desk, "success", { source_endpoint_id: 3 }),
      event(light(9, "Elsewhere"), "success"),
      event(desk, "success", { node_id: undefined, endpoint_id: undefined }),
    ]) {
      expect(applyProgress(run, other)).toBe(run);
    }
  });

  it("ignores late events once the result is in", () => {
    const run = applyResult(startRun(source, plan(), "Studio"), shelfOffline());

    expect(applyProgress(run, event(shelf, "provisioning"))).toBe(run);
  });
});

describe("applyResult", () => {
  it("reports full success", () => {
    const run = applyResult(startRun(source, plan(), "Studio"), result());

    expect(run.busy).toBe(false);
    expect(run.title).toBe("All 3 lights bound");
    expect(run.switch).toEqual({ status: "done", note: "Bound to the group Studio" });
    expect(names(run.removed)).toEqual(["Desk Lamp", "Shelf Light"]);
    expect(run.kept).toEqual([]);
    expect(retryOptions(run)).toEqual({ lights: false, switch: false, all: false });
  });

  it("doesn't say all of one light", () => {
    const one = result({ lights: [joined(desk)] });
    const run = applyResult(startRun(source, plan({ checked: [desk] }), "Den"), one);

    expect(run.title).toBe("1 light bound");
  });

  it("names a light that is offline and says its old binding still works", () => {
    const run = applyResult(startRun(source, plan(), "Studio"), shelfOffline());

    expect(run.title).toBe("2 of 3 lights bound");
    expect(run.lights[2]).toMatchObject({ name: "Shelf Light", status: "failed" });
    expect(lightNote(run, run.lights[2])).toBe(
      "Offline right now. Its old binding is still in place."
    );
    expect(retryOptions(run)).toEqual({ lights: true, switch: false, all: false });
  });

  it("only mentions the old binding of a light that failed", () => {
    const kept = [binding(1), { ...binding(3), target_endpoint_id: 2 }];
    const lights = [joined(desk), failed(floor), failed(shelf)];
    const run = applyResult(startRun(source, plan(), "Studio"), result({ lights, kept }));

    for (const row of run.lights) expect(lightNote(run, row)).toBe(row.note);
  });

  it("only says that an old binding is in place as long as that is known", () => {
    const first = applyResult(startRun(source, plan(), "Studio"), shelfOffline());
    const retry = startRetry(first, "switch");
    const lost = { success: false, lights: [], kept: [], bindings_left: 0 };

    for (const run of [applyResult(retry, result(lost)), loseRun(retry)]) {
      expect(lightNote(run, run.lights[2])).toBe("Offline right now.");
    }
  });

  it("says when nothing about the switch had to change", () => {
    const run = applyResult(
      startRun(source, boundPlan(), ""),
      result({ removed: [], kept: [toGroup] })
    );

    expect(run.switch.note).toBe("Already bound to the group Studio");
    expect(run.kept).toEqual([]);
  });

  it("says why the switch wasn't updated", () => {
    const run = applyResult(
      startRun(source, plan(), "Studio"),
      result({
        success: false,
        switch: {
          success: false,
          message: "The switch refused the change and kept its old bindings",
        },
        removed: [],
        kept: [binding(1), binding(3)],
        bindings_left: 2,
      })
    );

    expect(run.title).toBe("The switch wasn't updated");
    expect(run.switch).toEqual({
      status: "failed",
      note: "The switch refused the change and kept its old bindings.",
    });
    expect(retryOptions(run)).toEqual({ lights: false, switch: true, all: false });
  });

  it("says so when the switch controls nothing", () => {
    const run = applyResult(
      startRun(source, plan(), "Studio"),
      result({
        success: false,
        switch: { success: false, message: "The switch lost bindings" },
        kept: [],
        bindings_left: 0,
      })
    );

    expect(run.title).toBe("The switch controls nothing right now");
  });

  it("says so when it isn't known what the switch controls", () => {
    const run = applyResult(
      startRun(source, plan(), "Studio"),
      result({
        success: false,
        switch: { success: false, message: "The switch stopped answering" },
        removed: [],
        kept: [],
        bindings_left: null,
      })
    );

    expect(run.title).toBe("The switch stopped answering");
  });

  it("lists every binding as kept when there is no group", () => {
    const anyCluster = { ...binding(1), cluster_id: null };
    const run = applyResult(
      startRun(source, plan(), "Studio"),
      result({
        success: false,
        group_id: null,
        lights: [failed(desk), failed(floor), failed(shelf)],
        switch: { success: false, message: "No light joined the group" },
        removed: [],
        kept: [anyCluster],
        bindings_left: 1,
      })
    );

    expect(run.kept).toEqual([anyCluster]);
  });

  it("offers one retry of everything when no light joined", () => {
    const run = applyResult(
      startRun(source, plan(), "Studio"),
      result({
        success: false,
        group_id: null,
        lights: [failed(desk), failed(floor), failed(shelf)],
        switch: { success: false, message: "No light joined the group" },
        removed: [],
        kept: [binding(1), binding(3)],
        bindings_left: 2,
      })
    );

    expect(run.title).toBe("No light could be bound");
    expect(retryOptions(run)).toEqual({ lights: false, switch: false, all: true });
    expect(retryRequest(run, "all")).toEqual(run.request);
  });
});

describe("loseRun", () => {
  it("claims nothing about what wasn't reported", () => {
    let run = startRun(source, plan(), "Studio");
    run = applyProgress(run, event(desk, "success"));
    run = applyProgress(run, event(floor, "provisioning"));
    run = loseRun(run);

    expect(run.busy).toBe(false);
    expect(run.title).toBe("The result isn't known");
    expect(run.lights.map((l) => [l.status, l.note])).toEqual([
      ["done", "Joined"],
      ["failed", "Not known"],
      ["failed", "Not known"],
    ]);
    expect(run.switch).toEqual({
      status: "failed",
      note:
        "Home Assistant didn't report back, so it isn't known what the switch " +
        "controls now. Close this and check its bindings and the group.",
    });
    expect(retryOptions(run)).toEqual({ lights: false, switch: false, all: false });
  });

  it("no longer says that old bindings were kept, only which ones went", () => {
    let run = applyResult(startRun(source, plan(), "Studio"), shelfOffline());
    expect(run.kept).not.toEqual([]);
    const { removed } = run;
    expect(removed).not.toEqual([]);

    run = loseRun(startRetry(run, run.lights[2]));

    expect(run.kept).toEqual([]);
    expect(run.removed).toEqual(removed);
  });
});

describe("retries", () => {
  it("sends one light with the new group's id and the confirmed bindings", () => {
    const run = applyResult(startRun(source, plan(), "Studio"), shelfOffline());

    expect(retryRequest(run, run.lights[2])).toEqual({
      source_node_id: 10,
      source_endpoint_id: 2,
      group_id: 5,
      lights: [{ node_id: 3, endpoint_id: 1 }],
      replace: run.request.replace,
    });
  });

  it("sends no lights to retry the switch alone", () => {
    const run = applyResult(startRun(source, plan(), "Studio"), shelfOffline());

    expect(retryRequest(run, "switch")).toMatchObject({ group_id: 5, lights: [] });
  });

  it("shows only what is being retried as busy", () => {
    const run = startRetry(
      applyResult(startRun(source, plan(), "Studio"), shelfOffline()),
      { node_id: 3, endpoint_id: 1 }
    );

    expect(run.busy).toBe(true);
    expect(rows(run)).toEqual([
      ["Desk Lamp", "done"],
      ["Floor Lamp", "done"],
      ["Shelf Light", "waiting"],
    ]);
    expect(run.switch.status).toBe("waiting");
    // Its progress hands over to the switch without waiting for the others.
    expect(applyProgress(run, event(shelf, "success")).switch.status).toBe("working");
  });

  it("goes straight to the switch when only that is retried", () => {
    const run = startRetry(
      applyResult(startRun(source, plan(), "Studio"), shelfOffline()),
      "switch"
    );

    expect(run.switch.status).toBe("working");
  });

  it("adds what a retry finished to the earlier result", () => {
    const first = applyResult(startRun(source, plan(), "Studio"), shelfOffline());
    const run = applyResult(
      startRetry(first, first.lights[2]),
      result({ lights: [joined(shelf)], removed: [binding(3)], kept: [toGroup] })
    );

    expect(run.title).toBe("All 3 lights bound");
    expect(names(run.removed)).toEqual(["Desk Lamp", "Shelf Light"]);
    expect(run.kept).toEqual([]);
    expect(run.switch.note).toBe("Bound to the group Studio");
  });

  describe("when only the switch is retried", () => {
    const refused = () =>
      result({
        success: false,
        switch: { success: false, message: "The switch refused the change" },
        removed: [],
        kept: [binding(1), binding(3)],
        bindings_left: 2,
      });
    const retrySwitch = (second: BindLightsResult, first = refused()) =>
      applyResult(
        startRetry(applyResult(startRun(source, plan(), "Studio"), first), "switch"),
        { ...second, lights: [] }
      );

    it("doesn't count a light that dropped out and kept its binding", () => {
      const run = retrySwitch(result({ kept: [toGroup, binding(3)] }));

      expect(run.title).toBe("2 of 3 lights bound");
      expect(lightNote(run, run.lights[2])).toBe(
        "It didn't confirm that it's in the group. Its old binding is still in place."
      );
      expect(retryOptions(run)).toEqual({ lights: true, switch: false, all: false });
    });

    it("still says why a light failed before", () => {
      const run = retrySwitch(result({ kept: [toGroup, binding(3)] }), {
        ...refused(),
        lights: [joined(desk), joined(floor), failed(shelf)],
      });

      expect(run.lights[2].note).toBe("Offline right now.");
    });

    it("counts a light whose other binding was meant to stay", () => {
      const other = { ...binding(3), cluster_id: 8 };

      expect(retrySwitch(result({ kept: [toGroup, other] })).title).toBe(
        "All 3 lights bound"
      );
    });

    it("blames no light when the switch refuses again", () => {
      expect(rows(retrySwitch(refused())).map(([, status]) => status)).toEqual([
        "done",
        "done",
        "done",
      ]);
    });
  });

  it("doesn't list a binding as removed that came back", () => {
    const first = applyResult(startRun(source, plan(), "Studio"), result());
    const run = applyResult(
      startRetry(first, "switch"),
      result({ lights: [], removed: [], kept: [toGroup, binding(1)] })
    );

    expect(names(run.removed)).toEqual(["Shelf Light"]);
    expect(names(run.kept)).toEqual(["Desk Lamp"]);
  });
});
