"""Binding a switch to a room's lights in demo mode.

The panel is tried out there, so the result has the same shape and follows the
same rules as with devices. One demo light is offline at first.
"""

import asyncio
from unittest.mock import MagicMock

import pytest

from custom_components.matter_binding_helper.const import EVENT_GROUP_PROGRESS
from custom_components.matter_binding_helper.matter import demo
from custom_components.matter_binding_helper.matter.bindings import get_bindings
from custom_components.matter_binding_helper.matter.groups import get_groups
from custom_components.matter_binding_helper.matter.nodes import get_nodes
from custom_components.matter_binding_helper.matter.room_binding import (
    RoomBindingError,
    bind_lights,
)

LIGHT, SWITCH, SENSOR, LAMP = 1, 2, 4, 5
LIVING_ROOM_LIGHTS = 1  # the group that demo mode comes with
ON_OFF = 6
TO_LIGHT = {
    "target_node_id": LIGHT,
    "target_endpoint_id": 1,
    "target_group_id": None,
    "cluster_id": ON_OFF,
}


@pytest.fixture(autouse=True)
def _fresh_demo(monkeypatch):
    real_sleep = asyncio.sleep
    monkeypatch.setattr(asyncio, "sleep", lambda _delay: real_sleep(0))
    demo.reset_demo_data()
    yield
    demo.reset_demo_data()


@pytest.fixture
def hass():
    entry = MagicMock(options={"demo_mode": True})
    hass = MagicMock()
    hass.config_entries.async_entries = lambda domain: [entry]
    return hass


async def _bind(hass, lights, replace=(TO_LIGHT,), **group):
    result = await bind_lights(
        hass,
        SWITCH,
        1,
        [{"node_id": n, "endpoint_id": 1} for n in lights],
        replace=replace,
        **(group or {"group_name": "Evening"}),
    )
    return result.to_dict()


async def _targets(hass):
    return [
        (b.target_node_id, b.target_group_id, b.cluster_id)
        for b in await get_bindings(hass, SWITCH, 1)
    ]


async def _members(hass, group_id):
    group = next(g for g in await get_groups(hass) if g.group_id == group_id)
    return [m["node_id"] for m in group.members]


@pytest.mark.asyncio
async def test_the_switch_shares_a_room_with_an_offline_light(hass):
    nodes = {n["node_id"]: n for n in await get_nodes(hass)}

    assert nodes[SWITCH]["area_name"]
    assert {
        n for n in nodes if nodes[n].get("area_name") == nodes[SWITCH]["area_name"]
    } >= {LIGHT, LAMP}
    assert not nodes[LAMP]["available"]
    assert all("area_name" in n for n in nodes.values())


@pytest.mark.asyncio
async def test_binds_what_is_online_and_names_what_is_not(hass):
    result = await _bind(hass, [LIGHT, LAMP])

    group_id = result["group_id"]
    assert not result["success"]
    assert [(li["node_id"], li["success"]) for li in result["lights"]] == [
        (LIGHT, True),
        (LAMP, False),
    ]
    assert result["switch"]["success"]
    assert [b["target_node_id"] for b in result["removed"]] == [LIGHT]
    assert result["bindings_left"] == 1
    assert await _targets(hass) == [(None, group_id, None)]
    assert await _members(hass, group_id) == [LIGHT]
    assert [
        (call.args[0], call.args[1]["node_id"], call.args[1]["status"])
        for call in hass.bus.async_fire.call_args_list
    ] == [
        (EVENT_GROUP_PROGRESS, LIGHT, "provisioning"),
        (EVENT_GROUP_PROGRESS, LIGHT, "success"),
        (EVENT_GROUP_PROGRESS, LAMP, "provisioning"),
        (EVENT_GROUP_PROGRESS, LAMP, "failed"),
    ]


@pytest.mark.asyncio
async def test_the_offline_light_is_back_for_the_retry(hass):
    group_id = (await _bind(hass, [LIGHT, LAMP]))["group_id"]

    result = await _bind(hass, [LAMP], group_id=group_id)

    assert result["success"]
    assert await _members(hass, group_id) == [LIGHT, LAMP]
    assert await _targets(hass) == [(None, group_id, None)]


@pytest.mark.asyncio
async def test_drops_a_new_group_that_no_light_joined(hass):
    before = await _targets(hass)

    result = await _bind(hass, [LAMP])

    assert result["group_id"] is None
    assert not result["switch"]["success"]
    assert result["bindings_left"] == len(result["kept"]) == 1
    assert await _targets(hass) == before
    assert [g.group_id for g in await get_groups(hass)] == [LIVING_ROOM_LIGHTS]


@pytest.mark.asyncio
async def test_refuses_an_unknown_group_and_an_offline_switch(hass):
    with pytest.raises(RoomBindingError) as err:
        await _bind(hass, [LIGHT], group_id=77)
    assert err.value.code == "not_found"

    with pytest.raises(RoomBindingError) as err:
        await bind_lights(
            hass, SENSOR, 1, [{"node_id": LIGHT, "endpoint_id": 1}], group_name="Den"
        )
    assert err.value.code == "device_unavailable"
    assert len(await get_groups(hass)) == 1
