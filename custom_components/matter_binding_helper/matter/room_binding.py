"""Bind a switch to a room's lights in one step.

Puts the lights in a group, binds the switch to it, and removes the bindings that
this replaces. The order matters: a light joins only once the group has access to
it, and the switch gives up a binding to a light only once that light obeys the
group. The result names every light and what the switch controls now, so that
whatever failed can be retried on its own.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Iterable
from typing import Any

from homeassistant.core import HomeAssistant

from ..const import (
    CLUSTER_BINDING,
    CLUSTER_COLOR_CONTROL,
    CLUSTER_LEVEL_CONTROL,
    CLUSTER_ON_OFF,
    EVENT_GROUP_PROGRESS,
)
from .acl import (
    group_acl_entry_exists,
    provision_group_acl,
    read_acl_from_device,
    remove_group_acl,
)
from .bindings import (
    read_bindings_from_device,
    replace_bindings,
    revoke_unicast_access,
    wait_for_node_cache,
)
from .client import get_client
from .demo import (
    add_demo_group_member,
    create_demo_group,
    delete_demo_group,
    get_demo_bindings,
    get_demo_groups,
    get_demo_nodes,
    is_demo_mode,
    set_demo_bindings,
    wake_demo_node,
)
from .group_keys import (
    provision_group_key,
    read_group_key_map,
    read_group_table,
    remove_group_key,
)
from .group_store import GroupRecord, GroupStore, get_group_store
from .groups import add_member, teardown_group_for_binding
from .locks import attribute_lock
from .models import (
    BindingEntry,
    BindingReplacement,
    GroupEntry,
    LightBindingResult,
    RoomBindingResult,
)
from .utils import check_node_available
from .wire import DeviceReadError

_LOGGER = logging.getLogger(__name__)

# What a new group is meant to control: the panel's "Lights" preset.
LIGHT_CLUSTERS = [CLUSTER_ON_OFF, CLUSTER_LEVEL_CONTROL, CLUSTER_COLOR_CONTROL]
# How long a step takes in demo mode, so that the progress can be seen.
DEMO_STEP_TIME = 0.6  # seconds

NO_LIGHT_JOINED = "No light joined the group, so the switch's bindings weren't changed"

# (node_id, endpoint_id)
Endpoint = tuple[int, int]
# (target_node_id, target_endpoint_id, target_group_id, cluster_id)
BindingKey = tuple[int | None, int | None, int | None, int | None]


class RoomBindingError(Exception):
    """The request can't be carried out; nothing was changed."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


async def bind_lights(
    hass: HomeAssistant,
    source_node_id: int,
    source_endpoint_id: int,
    lights: Iterable[dict[str, int]],
    *,
    group_id: int | None = None,
    group_name: str | None = None,
    replace: Iterable[dict[str, int | None]] = (),
) -> RoomBindingResult:
    """Make a switch endpoint control ``lights`` through one group.

    Give ``group_id`` for an existing group or ``group_name`` for a new one.
    ``replace`` lists the switch's bindings to remove, exactly as the user saw
    them; one that points at a light stays unless that light obeys the group.
    ``lights`` may be empty with ``group_id``, to retry only the switch.

    Raises RoomBindingError if the request can't work. Everything that goes wrong
    later is part of the result.
    """
    name = (group_name or "").strip()
    wanted = list(dict.fromkeys((li["node_id"], li["endpoint_id"]) for li in lights))
    if (group_id is None) == (not name):
        raise RoomBindingError(
            "invalid_request", "Give either a group or a name for a new one"
        )
    if not wanted and group_id is None:
        raise RoomBindingError("invalid_request", "No lights were chosen")
    if any(node_id == source_node_id for node_id, _ in wanted):
        raise RoomBindingError(
            "invalid_request", "A switch can't be bound to its own light this way"
        )

    source = (source_node_id, source_endpoint_id)
    replaced = {
        (
            b["target_node_id"],
            b["target_endpoint_id"],
            b["target_group_id"],
            b["cluster_id"],
        )
        for b in replace
    }
    if is_demo_mode(hass):
        return await _bind_demo_lights(hass, source, wanted, group_id, name, replaced)

    client = get_client(hass)
    if not client:
        raise RoomBindingError("client_unavailable", "Matter client not available")

    # Held until the switch is done, so nothing else here changes its list meanwhile.
    async with attribute_lock(
        source_node_id, f"{source_endpoint_id}/{CLUSTER_BINDING}/0"
    ):
        if not check_node_available(client, source_node_id)[0]:
            raise RoomBindingError("device_unavailable", "The switch is offline")
        try:
            bindings = await read_bindings_from_device(client, *source)
        except DeviceReadError as err:
            raise RoomBindingError(
                "device_error", f"Couldn't read the switch's bindings: {err}"
            ) from err

        store = get_group_store(hass)
        await store.async_load()
        is_new = group_id is None
        if group_id is None:
            group_id = (
                await store.async_create_group(None, name, LIGHT_CLUSTERS)
            ).group_id
        group = store.get_group(group_id)
        if group is None:
            raise RoomBindingError("not_found", f"Group {group_id} not found")
        run = _RoomBinding(hass, client, store, group, source)
        results = [await run.join(light) for light in wanted]
        switch = await run.bind_switch(results, bindings, replaced)
        is_dropped = is_new and not any(r.success for r in results)
        if is_dropped:
            # Without the group, nothing could clean up what the lights got.
            for node_id in {r.node_id for r in results}:
                if check_node_available(client, node_id)[0]:
                    await remove_group_acl(hass, node_id, group_id)
                    await remove_group_key(hass, node_id, group_id, group.key_set_id)
            await store.async_delete_group(group_id)
        if switch.success:
            for left in {b.target_group_id for b in switch.removed} - {None, group_id}:
                await teardown_group_for_binding(hass, left)
        return RoomBindingResult(None if is_dropped else group_id, results, switch)


def _is_replaced(
    binding: BindingEntry,
    replaced: set[BindingKey],
    group_id: int,
    working: set[Endpoint],
    groups: Iterable[GroupRecord | GroupEntry],
) -> bool:
    """Whether a binding goes: the user agreed, and the group does its job now."""
    key = (
        binding.target_node_id,
        binding.target_endpoint_id,
        binding.target_group_id,
        binding.cluster_id,
    )
    if key not in replaced:
        return False
    # A narrower binding to the same group would send commands twice.
    if binding.target_group_id == group_id:
        return binding.cluster_id is not None
    if binding.target_group_id is None:
        return key[:2] in working
    lights = {
        (m["node_id"], m["endpoint_id"])
        for g in groups
        if g.group_id == binding.target_group_id
        for m in g.members
    }
    return bool(lights) and lights <= working


def _wanted_bindings(
    source: Endpoint,
    bindings: list[BindingEntry],
    replaced: set[BindingKey],
    group_id: int,
    working: set[Endpoint],
    groups: Iterable[GroupRecord | GroupEntry],
) -> list[BindingEntry]:
    """What the switch should have: one binding to the group, and the rest it had."""
    groups = list(groups)
    to_group = BindingEntry(*source, target_group_id=group_id)
    kept = [
        b
        for b in bindings
        if not _is_replaced(b, replaced, group_id, working, groups) and b != to_group
    ]
    return [*kept, to_group]


def _fire_progress(
    hass: HomeAssistant,
    group_id: int,
    source: Endpoint,
    light: Endpoint,
    status: str,
    message: str,
) -> None:
    hass.bus.async_fire(
        EVENT_GROUP_PROGRESS,
        {
            "group_id": group_id,
            "source_node_id": source[0],
            "source_endpoint_id": source[1],
            "cluster_id": None,
            "node_id": light[0],
            "endpoint_id": light[1],
            "status": status,
            "message": message,
        },
    )


async def _bind_demo_lights(
    hass: HomeAssistant,
    source: Endpoint,
    lights: list[Endpoint],
    group_id: int | None,
    name: str,
    replaced: set[BindingKey],
) -> RoomBindingResult:
    """The same for demo mode, where only an offline light can fail."""
    online = {n["node_id"] for n in get_demo_nodes() if n["available"]}
    if source[0] not in online:
        raise RoomBindingError("device_unavailable", "The switch is offline")
    is_new = group_id is None
    if group_id is None:
        group_id = create_demo_group(None, name, LIGHT_CLUSTERS)
    group = next((g for g in get_demo_groups() if g.group_id == group_id), None)
    if group is None or group_id is None:
        raise RoomBindingError("not_found", f"Group {group_id} not found")

    results = []
    for light in lights:
        _fire_progress(hass, group_id, source, light, "provisioning", "Adding...")
        await asyncio.sleep(DEMO_STEP_TIME)
        if light[0] in online:
            add_demo_group_member(group_id, *light)
            result = LightBindingResult(*light, True, "The light joined the group")
        else:
            wake_demo_node(light[0])
            result = LightBindingResult(*light, False, "Offline right now")
        results.append(result)
        status = "success" if result.success else "failed"
        _fire_progress(hass, group_id, source, light, status, result.message)
    await asyncio.sleep(DEMO_STEP_TIME)

    before = list(get_demo_bindings(*source))
    groups = get_demo_groups()
    working = {
        (m["node_id"], m["endpoint_id"])
        for g in groups
        if g.group_id == group_id
        for m in g.members
        if m["node_id"] in online
    }
    if not working:
        if is_new:
            delete_demo_group(group_id)
        return RoomBindingResult(
            None if is_new else group_id,
            results,
            BindingReplacement(False, NO_LIGHT_JOINED, before, before),
        )
    after = _wanted_bindings(source, before, replaced, group_id, working, groups)
    set_demo_bindings(*source, after)
    return RoomBindingResult(
        group_id,
        results,
        BindingReplacement(True, "The switch now controls the group", before, after),
    )


class _RoomBinding:
    """One run of :func:`bind_lights`; the caller holds the lock."""

    def __init__(
        self,
        hass: HomeAssistant,
        client: Any,
        store: GroupStore,
        group: GroupRecord,
        source: Endpoint,
    ) -> None:
        self._hass = hass
        self._client = client
        self._store = store
        self._group = group
        self._source = source

    async def join(self, light: Endpoint) -> LightBindingResult:
        """Give the group access to a light, then add the light to the group.

        A light that fails keeps what it got so far. It isn't a member, so that
        has no effect, and trying again uses it.
        """
        self._progress(light, "provisioning", "Adding the light to the group...")
        success, message = await self._try_to_join(light)
        self._progress(light, "success" if success else "failed", message)
        return LightBindingResult(*light, success, message)

    async def _try_to_join(self, light: Endpoint) -> tuple[bool, str]:
        node_id, endpoint_id = light
        if not check_node_available(self._client, node_id)[0]:
            return False, "Offline right now"
        access = await provision_group_acl(
            self._hass, node_id, self._group.group_id, None, endpoint_id
        )
        if not access.success:
            return False, access.message
        joined = await add_member(
            self._hass,
            self._client,
            self._store,
            self._group,
            node_id,
            endpoint_id,
            needs_confirmed_key=True,
        )
        return joined.success, joined.message

    async def bind_switch(
        self,
        results: list[LightBindingResult],
        bindings: list[BindingEntry],
        replaced: set[BindingKey],
    ) -> BindingReplacement:
        """Bind the switch to the group. ``bindings`` are the ones it has."""
        group = self._group
        joined = {(r.node_id, r.endpoint_id) for r in results if r.success}
        tried = {(r.node_id, r.endpoint_id) for r in results}
        working = joined | {
            member
            for m in group.members
            if (member := (m["node_id"], m["endpoint_id"])) not in tried
            and await self._obeys_group(member)
        }
        if not working:
            # In a retry, the switch can be bound already.
            to_group = BindingEntry(*self._source, target_group_id=group.group_id)
            return BindingReplacement(
                to_group in bindings, NO_LIGHT_JOINED, bindings, bindings
            )

        key = await provision_group_key(
            self._hass,
            self._source[0],
            group.group_id,
            group.key_set_id,
            group.epoch_key,
        )
        if not key.success or key.warning:
            return BindingReplacement(
                False, key.warning or key.message, bindings, bindings
            )
        wanted = _wanted_bindings(
            self._source,
            bindings,
            replaced,
            group.group_id,
            working,
            self._store.list_groups(),
        )
        switch = await replace_bindings(self._client, *self._source, bindings, wanted)
        if not switch.success:
            return switch
        await wait_for_node_cache(
            self._client, *self._source, lambda cached: cached == switch.after
        )
        for b in switch.removed:
            if b.target_node_id is not None and b.target_endpoint_id is not None:
                await revoke_unicast_access(
                    self._hass,
                    self._client,
                    *self._source,
                    b.target_node_id,
                    b.target_endpoint_id,
                    [b.cluster_id],
                    wanted,
                )
        return switch

    async def _obeys_group(self, member: Endpoint) -> bool:
        """Whether an earlier member has the key, the membership and the access."""
        node_id, endpoint_id = member
        group_id = self._group.group_id
        if not check_node_available(self._client, node_id)[0]:
            return False
        try:
            key_map = await read_group_key_map(self._client, node_id)
            table = await read_group_table(self._client, node_id)
            acl = await read_acl_from_device(self._hass, node_id)
        except DeviceReadError as err:
            _LOGGER.info("Can't check group member node %s: %s", node_id, err)
            return False
        return (
            {"groupId": group_id, "groupKeySetID": self._group.key_set_id} in key_map
            and (group_id, endpoint_id) in table
            and group_acl_entry_exists(acl, group_id, None, endpoint_id)
        )

    def _progress(self, light: Endpoint, status: str, message: str) -> None:
        _fire_progress(
            self._hass, self._group.group_id, self._source, light, status, message
        )
