"""Binding a switch to a room's lights in one step, against the fake client.

The rule behind most of these: a light keeps its old binding until it obeys the
group, and the result never claims more than what the devices showed.
"""

import asyncio
from unittest.mock import MagicMock

import pytest

from custom_components.matter_binding_helper.api import ws_bind_lights
from custom_components.matter_binding_helper.matter.acl import (
    _parse_acl_entry,
    acl_entry_exists,
    build_acl_entry_for_binding,
    group_acl_entry_exists,
)
from custom_components.matter_binding_helper.matter.groups import (
    add_to_group,
    create_group,
    get_groups,
)
from custom_components.matter_binding_helper.matter.room_binding import (
    RoomBindingError,
    bind_lights,
)

from .fake_matter import (
    GROUP_KEY_MAP_PATH,
    RESOURCE_EXHAUSTED,
    AddGroup,
    FakeMatterClient,
    live_hass,
    patch_group_commands,
)

SWITCH, OTHER_SWITCH, LAMP, CEILING, TWIN = 4, 5, 2, 3, 6
GROUP = 1  # the first group's id
KEY_SET = 0x100
ON_OFF, LEVEL, COLOR = 6, 8, 768
BINDINGS = (SWITCH, "2/30/0")
ADMIN_ENTRY = {
    "privilege": 5,
    "authMode": 2,
    "auth_mode": 2,
    "subjects": [112233],
    "targets": None,
    "fabricIndex": 1,
}


def _to(node_id, cluster=ON_OFF, endpoint_id=1):
    return {"node": node_id, "endpoint": endpoint_id, "cluster": cluster}


def _seen(node_id=None, cluster=ON_OFF, endpoint_id=1, group_id=None):
    """A binding as the user saw it under "Removes"."""
    return {
        "target_node_id": node_id,
        "target_endpoint_id": endpoint_id if node_id else None,
        "target_group_id": group_id,
        "cluster_id": cluster,
    }


REPLACE = [_seen(LAMP), _seen(CEILING)]


@pytest.fixture(autouse=True)
def _fast_sleeps(monkeypatch):
    real_sleep = asyncio.sleep
    monkeypatch.setattr(asyncio, "sleep", lambda _delay: real_sleep(0))


@pytest.fixture
def fake(monkeypatch):
    """A switch with one-to-one bindings to two lights, and a third, twin light."""
    patch_group_commands(monkeypatch)
    fake = FakeMatterClient(node_ids=(SWITCH, OTHER_SWITCH, LAMP, CEILING, TWIN))
    for node_id in (SWITCH, OTHER_SWITCH, TWIN):
        fake.acl[node_id] = [ADMIN_ENTRY]
    for node_id in (LAMP, CEILING):
        fake.acl[node_id] = [
            ADMIN_ENTRY,
            build_acl_entry_for_binding(SWITCH, 1, ON_OFF),
        ]
    fake.set_bindings(SWITCH, 2, [_to(LAMP), _to(CEILING)])
    return fake


@pytest.fixture
def hass(fake):
    return live_hass(fake)


async def _bind(hass, lights=(LAMP, CEILING), replace=REPLACE, **group):
    result = await bind_lights(
        hass,
        SWITCH,
        2,
        [
            {"node_id": light, "endpoint_id": 1}
            if isinstance(light, int)
            else {"node_id": light[0], "endpoint_id": light[1]}
            for light in lights
        ],
        replace=replace,
        **(group or {"group_name": "Den"}),
    )
    return result.to_dict()


def _joined(result):
    """Which lights joined, by node id."""
    return {r["node_id"]: r["success"] for r in result["lights"]}


def _controls(fake):
    """What the switch controls: node ids and "group"."""
    return [
        "group" if e.get("group", e.get("2")) else e.get("node", e.get("1"))
        for e in fake.attrs[BINDINGS]
    ]


def _obeys_group(fake, node_id, endpoint_id=1, group_id=GROUP):
    acl = [_parse_acl_entry(e) for e in fake.acl[node_id]]
    return (
        group_acl_entry_exists(acl, group_id, None, endpoint_id)
        and endpoint_id in fake.group_table[node_id].get(group_id, set())
        and group_id in dict(fake.group_key_map(node_id))
    )


def _obeys_switch(fake, node_id):
    acl = [_parse_acl_entry(e) for e in fake.acl[node_id]]
    return acl_entry_exists(acl, SWITCH, 1, ON_OFF)


def _refuse(_add):
    return {"status": RESOURCE_EXHAUSTED}


@pytest.fixture
def stuck(fake):
    """The switch refuses every change until this is called."""
    old = fake.attrs[BINDINGS]
    fake.on_write[BINDINGS] = lambda _value: old
    return fake.on_write.clear


# --- the whole job -----------------------------------------------------------


@pytest.mark.asyncio
async def test_binds_every_light_and_replaces_the_old_bindings(hass, fake):
    result = await _bind(hass)

    assert result["success"]
    assert result["group_id"] == GROUP
    assert _joined(result) == {LAMP: True, CEILING: True}
    assert result["switch"]["success"]
    assert [b["target_node_id"] for b in result["removed"]] == [LAMP, CEILING]
    assert result["kept"] == []
    assert result["bindings_left"] == 1

    assert _controls(fake) == ["group"]
    for light in (LAMP, CEILING):
        assert _obeys_group(fake, light)
        assert not _obeys_switch(fake, light)
    assert fake.group_key_map(SWITCH) == [(GROUP, KEY_SET)]
    (group,) = await get_groups(hass)
    assert (group.name, group.clusters) == ("Den", [6, 8, 768])
    assert group.members == [
        {"node_id": LAMP, "endpoint_id": 1},
        {"node_id": CEILING, "endpoint_id": 1},
    ]


@pytest.mark.asyncio
async def test_reports_progress_for_every_light(hass, fake):
    fake.on_add_group[(CEILING, 1)] = _refuse

    await _bind(hass)

    events = [call.args[1] for call in hass.bus.async_fire.call_args_list]
    assert {(e["source_node_id"], e["source_endpoint_id"]) for e in events} == {
        (SWITCH, 2)
    }
    assert [(e["node_id"], e["endpoint_id"], e["status"]) for e in events] == [
        (LAMP, 1, "provisioning"),
        (LAMP, 1, "success"),
        (CEILING, 1, "provisioning"),
        (CEILING, 1, "failed"),
    ]


@pytest.mark.asyncio
async def test_other_bindings_of_the_switch_stay(hass, fake):
    fake.set_bindings(SWITCH, 2, [_to(LAMP), _to(CEILING), _to(TWIN), _to(LAMP, LEVEL)])

    result = await _bind(hass, lights=(LAMP,), replace=[_seen(LAMP)])

    kept = [(b["target_node_id"], b["cluster_id"]) for b in result["kept"]]
    assert kept == [(CEILING, ON_OFF), (TWIN, ON_OFF), (LAMP, LEVEL)]
    assert _controls(fake) == [CEILING, TWIN, LAMP, "group"]


@pytest.mark.asyncio
async def test_a_binding_the_user_was_not_shown_stays(hass, fake):
    await create_group(hass, GROUP, "Den")
    fake.set_bindings(SWITCH, 2, [{"group": GROUP, "cluster": ON_OFF}, _to(LAMP)])

    result = await _bind(hass, replace=[], group_id=GROUP)

    assert result["removed"] == []
    assert _controls(fake) == ["group", LAMP, "group"]


@pytest.mark.asyncio
async def test_a_binding_to_a_light_that_was_not_chosen_stays(hass, fake):
    result = await _bind(hass, lights=(LAMP,), replace=REPLACE)

    assert result["success"]
    assert _controls(fake) == [CEILING, "group"]


@pytest.mark.asyncio
async def test_uses_an_existing_group(hass, fake):
    await create_group(hass, 9, "Den lights")

    result = await _bind(hass, group_id=9)

    assert result["success"] and result["group_id"] == 9
    assert [g.group_id for g in await get_groups(hass)] == [9]


@pytest.mark.asyncio
async def test_blank_entries_on_the_switch_do_not_matter(hass, fake):
    """An earlier write that failed can leave them; they control nothing."""
    fake.attrs[BINDINGS] = [{"254": 1}, {"fabricIndex": 1, "node": None}]

    assert (await _bind(hass))["success"]

    assert _controls(fake) == ["group"]


# --- a light that fails ------------------------------------------------------


@pytest.mark.asyncio
async def test_a_light_that_fails_keeps_its_old_binding_and_can_be_retried(hass, fake):
    fake.on_add_group[(CEILING, 1)] = _refuse

    first = await _bind(hass)

    assert not first["success"]
    assert _joined(first) == {LAMP: True, CEILING: False}
    assert first["switch"]["success"]
    assert [b["target_node_id"] for b in first["kept"]] == [CEILING]
    assert _controls(fake) == [CEILING, "group"]
    assert _obeys_switch(fake, CEILING)

    del fake.on_add_group[(CEILING, 1)]
    retry = await _bind(hass, lights=(CEILING,), group_id=first["group_id"])

    assert retry["success"]
    assert _controls(fake) == ["group"]
    assert _obeys_group(fake, LAMP) and _obeys_group(fake, CEILING)


@pytest.mark.asyncio
async def test_an_offline_light_is_skipped(hass, fake):
    fake.node(CEILING).available = False

    result = await _bind(hass)

    assert _joined(result) == {LAMP: True, CEILING: False}
    assert "Offline" in result["lights"][1]["message"]
    assert not any(node_id == CEILING for node_id, _, _ in fake.commands)
    assert _controls(fake) == [CEILING, "group"]


@pytest.mark.asyncio
async def test_a_light_without_access_never_joins(hass, fake):
    fake.acl[CEILING] = []  # no admin entry: writing the access list is refused

    result = await _bind(hass)

    assert _joined(result) == {LAMP: True, CEILING: False}
    assert not any(
        node_id == CEILING and isinstance(command, AddGroup)
        for node_id, _, command in fake.commands
    )
    assert _controls(fake) == [CEILING, "group"]


@pytest.mark.asyncio
async def test_a_light_that_does_not_say_whether_it_joined_keeps_its_binding(
    hass, fake
):
    fake.on_add_group[(CEILING, 1)] = lambda _add: None

    result = await _bind(hass)

    assert _joined(result) == {LAMP: True, CEILING: False}
    assert _controls(fake) == [CEILING, "group"]


@pytest.mark.asyncio
async def test_a_light_that_refuses_the_key_never_joins(hass, fake):
    """With an old key for the same group number, it could join all the same."""
    fake.set_group_key_map(CEILING, [(GROUP, 0x2000)])
    old = fake.attrs[(CEILING, GROUP_KEY_MAP_PATH)]
    fake.on_write[(CEILING, GROUP_KEY_MAP_PATH)] = lambda _value: old

    result = await _bind(hass)

    assert _joined(result) == {LAMP: True, CEILING: False}
    assert _controls(fake) == [CEILING, "group"]
    assert not any(
        node_id == CEILING and isinstance(command, AddGroup)
        for node_id, _, command in fake.commands
    )
    assert [m["node_id"] for m in (await get_groups(hass))[0].members] == [LAMP]


@pytest.mark.asyncio
async def test_a_switch_that_is_bound_stays_so_when_no_light_answers(hass, fake):
    """A retry for one light, while the one that joined before is offline too."""
    assert (await _bind(hass, [LAMP]))["success"]
    fake.node(LAMP).available = False
    fake.node(CEILING).available = False

    retry = await _bind(hass, [CEILING], group_id=GROUP)

    assert _joined(retry) == {CEILING: False}
    assert retry["switch"]["success"], retry
    assert _controls(fake) == [CEILING, "group"]


def _fill_access_list(fake, light, sources):
    """One entry per old binding, up to what the device has room for."""
    fake.acl[light] = [
        ADMIN_ENTRY,
        *(build_acl_entry_for_binding(node, 1, cluster) for node, cluster in sources),
    ]
    fake.max_acl_entries = len(fake.acl[light])


@pytest.mark.asyncio
async def test_a_light_with_a_full_access_list_makes_room(hass, fake):
    """Three old bindings and Home Assistant itself fill the usual four entries."""
    clusters = (ON_OFF, LEVEL, COLOR)
    fake.set_bindings(SWITCH, 2, [_to(LAMP, cluster) for cluster in clusters])
    _fill_access_list(fake, LAMP, [(SWITCH, cluster) for cluster in clusters])

    result = await _bind(
        hass, [LAMP], replace=[_seen(LAMP, cluster) for cluster in clusters]
    )

    assert result["success"], result
    assert _controls(fake) == ["group"]
    assert _obeys_group(fake, LAMP)
    assert not _obeys_switch(fake, LAMP)


@pytest.mark.asyncio
async def test_a_light_that_cannot_make_room_keeps_its_access(hass, fake):
    _fill_access_list(fake, LAMP, [(SWITCH, ON_OFF), (OTHER_SWITCH, ON_OFF), (9, 6)])
    before = list(fake.acl[LAMP])

    result = await _bind(hass)

    assert _joined(result) == {LAMP: False, CEILING: True}
    assert fake.acl[LAMP] == before
    assert _controls(fake) == [LAMP, "group"]


@pytest.mark.asyncio
async def test_a_failing_light_leaves_its_twin_on_the_same_device_alone(hass, fake):
    fake.on_add_group[(TWIN, 2)] = _refuse

    result = await _bind(hass, lights=((TWIN, 1), (TWIN, 2)), replace=[])

    assert [li["success"] for li in result["lights"]] == [True, False]
    assert _obeys_group(fake, TWIN, 1)
    assert not _obeys_group(fake, TWIN, 2)


@pytest.mark.asyncio
async def test_no_light_joins_so_the_switch_is_left_alone(hass, fake):
    for light in (LAMP, CEILING):
        fake.on_add_group[(light, 1)] = _refuse

    result = await _bind(hass)

    assert not result["success"] and not result["switch"]["success"]
    assert result["group_id"] is None
    assert [b["target_node_id"] for b in result["kept"]] == [LAMP, CEILING]
    assert result["bindings_left"] == 2
    assert _controls(fake) == [LAMP, CEILING]
    assert await get_groups(hass) == []
    # Nothing could clean this up later, now that the group is gone.
    for node_id in (SWITCH, LAMP, CEILING):
        assert fake.group_key_map(node_id) == []
        assert not any(e["authMode"] == 3 for e in fake.acl[node_id])

    fake.on_add_group.clear()
    assert (await _bind(hass))["success"]


@pytest.mark.asyncio
async def test_an_existing_group_survives_when_no_light_joins(hass, fake):
    await create_group(hass, 9, "Den lights")
    fake.on_add_group[(LAMP, 1)] = _refuse

    result = await _bind(hass, lights=(LAMP,), group_id=9)

    assert result["group_id"] == 9
    assert [g.group_id for g in await get_groups(hass)] == [9]


# --- a switch that doesn't take the change -----------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("trouble", ["unreadable", "dropped"])
async def test_a_switch_without_the_groups_key_keeps_its_bindings(hass, fake, trouble):
    """It couldn't send anything to the group."""
    path = (SWITCH, GROUP_KEY_MAP_PATH)
    if trouble == "unreadable":
        fake.on_read[path] = lambda _stored: None
    else:
        fake.on_write[path] = lambda _value: []

    result = await _bind(hass)

    assert not result["switch"]["success"]
    assert result["bindings_left"] == 2
    assert _controls(fake) == [LAMP, CEILING]
    for light in (LAMP, CEILING):
        assert _obeys_switch(fake, light)


@pytest.mark.asyncio
async def test_a_switch_that_refuses_can_be_retried_alone(hass, fake, stuck):
    first = await _bind(hass)

    assert not first["success"] and not first["switch"]["success"]
    assert _joined(first) == {LAMP: True, CEILING: True}
    assert first["group_id"] == GROUP
    assert first["removed"] == []
    assert first["bindings_left"] == 2
    for light in (LAMP, CEILING):
        assert _obeys_switch(fake, light)

    stuck()
    retry = await _bind(hass, lights=(), group_id=GROUP)

    assert retry["success"]
    assert _controls(fake) == ["group"]


@pytest.mark.asyncio
async def test_retrying_a_light_also_finishes_lights_that_joined_before(
    hass, fake, stuck
):
    fake.on_add_group[(CEILING, 1)] = _refuse
    await _bind(hass)
    stuck()
    fake.on_add_group.clear()

    assert (await _bind(hass, lights=(CEILING,), group_id=GROUP))["success"]

    assert _controls(fake) == ["group"]


@pytest.mark.asyncio
@pytest.mark.parametrize("lacks", ["answer", "key", "membership", "access"])
async def test_a_member_that_does_not_obey_the_group_keeps_its_binding(
    hass, fake, stuck, lacks
):
    await _bind(hass)
    stuck()
    if lacks == "answer":
        fake.node(CEILING).available = False
    elif lacks == "key":
        fake.set_group_key_map(CEILING, [])
    elif lacks == "membership":
        fake.group_table[CEILING] = {}
    else:
        fake.acl[CEILING] = [ADMIN_ENTRY]

    result = await _bind(hass, lights=(), group_id=GROUP)

    assert [b["target_node_id"] for b in result["kept"]] == [CEILING]
    assert _controls(fake) == [CEILING, "group"]


@pytest.mark.asyncio
async def test_an_emptied_switch_is_never_a_success(hass, fake):
    fake.on_write[BINDINGS] = lambda _value: []

    result = await _bind(hass)

    assert not result["success"] and not result["switch"]["success"]
    assert result["bindings_left"] == 0
    assert _obeys_switch(fake, LAMP)  # in case its old binding is made again


@pytest.mark.asyncio
async def test_a_switch_that_stops_answering_has_an_unknown_state(hass, fake):
    old = fake.attrs[BINDINGS]
    fake.on_read[BINDINGS] = lambda stored: stored if stored is old else None

    result = await _bind(hass)

    assert not result["switch"]["success"]
    assert result["bindings_left"] is None
    for light in (LAMP, CEILING):
        assert _obeys_switch(fake, light)


# --- other groups ------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_narrower_binding_to_the_group_is_replaced(hass, fake):
    """Next to one for all clusters, it would send every command twice."""
    await create_group(hass, GROUP, "Den")
    fake.set_bindings(SWITCH, 2, [{"group": GROUP, "cluster": ON_OFF}])

    result = await _bind(hass, replace=[_seen(group_id=GROUP)], group_id=GROUP)

    assert result["success"]
    assert result["bindings_left"] == 1


@pytest.mark.asyncio
async def test_the_switchs_own_light_can_be_in_the_group(hass, fake):
    await create_group(hass, GROUP, "Den")
    assert (await add_to_group(hass, GROUP, SWITCH, 1)).success

    result = await _bind(hass, group_id=GROUP)

    assert result["success"], result
    assert _joined(result) == {LAMP: True, CEILING: True}


async def _bind_to_old_group(hass, fake, *members):
    """Another group with these lights, which the switch controls already."""
    await create_group(hass, GROUP, "Old")
    fake.set_bindings(SWITCH, 2, [{"group": GROUP}])
    for node_id in members:
        assert (await add_to_group(hass, GROUP, node_id, 1)).success


TO_OLD_GROUP = _seen(group_id=GROUP, cluster=None)


@pytest.mark.asyncio
async def test_another_group_of_the_same_lights_is_replaced(hass, fake):
    await _bind_to_old_group(hass, fake, LAMP, CEILING)

    result = await _bind(
        hass, lights=(LAMP, CEILING, TWIN), replace=[TO_OLD_GROUP], group_name="Den"
    )

    assert result["success"]
    assert [b["target_group_id"] for b in result["removed"]] == [GROUP]
    assert result["bindings_left"] == 1
    for light in (LAMP, CEILING, TWIN):
        assert _obeys_group(fake, light, group_id=result["group_id"])
    # Nothing is bound to the old group anymore, so nothing may control it.
    for light in (LAMP, CEILING):
        assert not _obeys_group(fake, light)


@pytest.mark.asyncio
async def test_another_group_with_more_lights_is_kept(hass, fake):
    await _bind_to_old_group(hass, fake, LAMP, TWIN)

    result = await _bind(hass, lights=(LAMP,), replace=[TO_OLD_GROUP])

    assert result["removed"] == []
    for light in (LAMP, TWIN):
        assert _obeys_group(fake, light)


@pytest.mark.asyncio
async def test_another_group_stays_until_all_its_lights_joined(hass, fake):
    await _bind_to_old_group(hass, fake, LAMP, CEILING)
    fake.on_add_group[(CEILING, 1)] = _refuse

    first = await _bind(hass, replace=[TO_OLD_GROUP])

    assert first["removed"] == []
    assert _obeys_group(fake, CEILING)

    fake.on_add_group.clear()
    retry = await _bind(
        hass, lights=(CEILING,), replace=[TO_OLD_GROUP], group_id=first["group_id"]
    )

    assert retry["success"]
    assert retry["bindings_left"] == 1


@pytest.mark.asyncio
async def test_a_group_made_elsewhere_is_kept(hass, fake):
    """Nobody here knows which lights it has."""
    fake.set_bindings(SWITCH, 2, [{"group": 99}])

    result = await _bind(hass, replace=[_seen(group_id=99, cluster=None)])

    assert result["success"]
    assert [b["target_group_id"] for b in result["kept"]] == [99]


# --- access after the change -------------------------------------------------


@pytest.mark.asyncio
async def test_revoking_the_old_access_never_drops_the_groups(hass, fake):
    """The node cache still shows the light's list from before the grant."""
    fake.cache_acl(LAMP, list(fake.acl[LAMP]))

    assert (await _bind(hass))["success"]

    assert _obeys_group(fake, LAMP)
    assert not _obeys_switch(fake, LAMP)


@pytest.mark.asyncio
async def test_access_stays_for_another_button_of_the_switch(hass, fake):
    fake.set_bindings(SWITCH, 3, [_to(LAMP)])

    assert (await _bind(hass))["success"]

    assert _obeys_switch(fake, LAMP)
    assert not _obeys_switch(fake, CEILING)


@pytest.mark.asyncio
async def test_waits_for_the_node_cache_to_show_the_new_list(hass, fake, monkeypatch):
    """Later changes to the group look for its bindings there."""
    endpoint = fake.node(SWITCH).endpoints[2]
    endpoint.cached_bindings = list(fake.attrs[BINDINGS])
    waited = []
    real_sleep = asyncio.sleep

    async def catch_up(delay):
        waited.append(delay)
        if len(waited) == 2:
            endpoint.cached_bindings = endpoint._LIVE
        await real_sleep(0)

    monkeypatch.setattr(asyncio, "sleep", catch_up)

    assert (await _bind(hass))["success"]
    assert len(waited) == 2


# --- requests that can't work ------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("break_it", "kwargs", "code"),
    [
        (lambda f: None, {"lights": ((SWITCH, 1),)}, "invalid_request"),
        (lambda f: None, {"lights": ()}, "invalid_request"),
        (lambda f: None, {"group_name": "  "}, "invalid_request"),
        (lambda f: None, {"group_id": 77}, "not_found"),
        (
            lambda f: setattr(f.node(SWITCH), "available", False),
            {},
            "device_unavailable",
        ),
        (lambda f: f.unreadable.add(BINDINGS), {}, "device_error"),
    ],
    ids=["own light", "no light", "no name", "no group", "offline", "unreadable"],
)
async def test_refuses_without_changing_anything(hass, fake, break_it, kwargs, code):
    break_it(fake)

    with pytest.raises(RoomBindingError) as err:
        await _bind(hass, **kwargs)

    assert err.value.code == code
    assert fake.commands == []
    assert await get_groups(hass) == []


# --- WebSocket ---------------------------------------------------------------


def _connection():
    connection = MagicMock()
    connection.user = MagicMock(is_admin=True)
    return connection


@pytest.mark.asyncio
async def test_websocket_command_returns_the_result(hass, fake):
    connection = _connection()

    await ws_bind_lights(
        hass,
        connection,
        {
            "id": 7,
            "source_node_id": SWITCH,
            "source_endpoint_id": 2,
            "lights": [{"node_id": LAMP, "endpoint_id": 1}],
            "group_name": "Den",
            "replace": [_seen(LAMP)],
        },
    )

    msg_id, payload = connection.send_result.call_args.args
    assert msg_id == 7
    assert payload["success"] and payload["group_id"] == GROUP


@pytest.mark.asyncio
async def test_websocket_command_reports_a_request_that_cannot_work(hass, fake):
    connection = _connection()

    await ws_bind_lights(
        hass,
        connection,
        {
            "id": 7,
            "source_node_id": SWITCH,
            "source_endpoint_id": 2,
            "lights": [{"node_id": LAMP, "endpoint_id": 1}],
            "group_id": 77,
        },
    )

    assert connection.send_error.call_args.args[:2] == (7, "not_found")
