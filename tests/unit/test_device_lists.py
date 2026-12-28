"""Changes to a list on a device start from the device's own list.

Access lists, key mappings and bindings are written whole, and the node cache can
lag behind a write. A change that starts from the cache would delete what the
cache lacks, or find a change confirmed that the device refused.
"""

import asyncio
import copy

import pytest

from custom_components.matter_binding_helper.matter.acl import (
    _parse_acl_entry,
    acl_entry_exists,
    add_acl_entry,
    build_acl_entry_for_binding,
    build_group_acl_entry,
    provision_group_acl,
    remove_acl_entry,
    remove_group_acl,
)
from custom_components.matter_binding_helper.matter.bindings import (
    NODE_CACHE_INTERVAL,
    create_binding,
    delete_binding,
)
from custom_components.matter_binding_helper.matter.group_keys import (
    provision_group_key,
    remove_group_key,
)

from .fake_matter import (
    ACL_PATH,
    GROUP_KEY_MAP_PATH,
    FakeMatterClient,
    live_hass,
    patch_group_commands,
)

SWITCH, LAMP, CEILING, TWIN = 4, 2, 3, 6
GROUP, KEY_SET = 1, 0x100
ON_OFF = 6
BINDINGS = (SWITCH, "2/30/0")
ADMIN_ENTRY = {
    "privilege": 5,
    "authMode": 2,
    "auth_mode": 2,
    "subjects": [112233],
    "targets": None,
    "fabricIndex": 1,
}
SWITCH_ENTRY = build_acl_entry_for_binding(SWITCH, 1, ON_OFF)
GROUP_ENTRY = build_group_acl_entry(GROUP, None, 1)


@pytest.fixture(autouse=True)
def _fast_sleeps(monkeypatch):
    real_sleep = asyncio.sleep
    monkeypatch.setattr(asyncio, "sleep", lambda _delay: real_sleep(0))


@pytest.fixture
def fake(monkeypatch):
    """A switch with bindings to two of three lights."""
    patch_group_commands(monkeypatch)
    fake = FakeMatterClient(node_ids=(SWITCH, LAMP, CEILING, TWIN))
    fake.acl[LAMP] = [ADMIN_ENTRY]
    fake.acl[TWIN] = [ADMIN_ENTRY]
    fake.acl[CEILING] = [ADMIN_ENTRY, SWITCH_ENTRY]
    fake.set_bindings(SWITCH, 2, [_to(LAMP), _to(CEILING)])
    return fake


@pytest.fixture
def hass(fake):
    return live_hass(fake)


def _to(node_id, cluster=ON_OFF):
    return {"node": node_id, "endpoint": 1, "cluster": cluster}


# --- access lists ------------------------------------------------------------


def _subjects(fake):
    """The subjects of the lamp's access entries, without the admin's."""
    return [e["subjects"] for e in fake.acl[LAMP] if e["privilege"] != 5]


def _grant_group(hass):
    return provision_group_acl(hass, LAMP, GROUP, None, 1)


def _grant_switch(hass):
    return add_acl_entry(hass, LAMP, SWITCH, 1, ON_OFF)


def _revoke_group(hass):
    return remove_group_acl(hass, LAMP, GROUP, 1)


def _revoke_switch(hass):
    return remove_acl_entry(hass, LAMP, SWITCH, 1, ON_OFF)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change, stored, left",
    [
        (_grant_group, [SWITCH_ENTRY], [[SWITCH], [GROUP]]),
        (_grant_switch, [GROUP_ENTRY], [[GROUP], [SWITCH]]),
        (_revoke_group, [SWITCH_ENTRY, GROUP_ENTRY], [[SWITCH]]),
        (_revoke_switch, [SWITCH_ENTRY, GROUP_ENTRY], [[GROUP]]),
    ],
)
async def test_access_that_the_cache_lacks_is_kept(hass, fake, change, stored, left):
    fake.cache_acl(LAMP, [ADMIN_ENTRY])
    fake.acl[LAMP] = [ADMIN_ENTRY, *stored]

    assert (await change(hass)).success

    assert _subjects(fake) == left


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "grant, entry", [(_grant_group, GROUP_ENTRY), (_grant_switch, SWITCH_ENTRY)]
)
async def test_access_that_only_the_cache_has_is_granted(hass, fake, grant, entry):
    fake.cache_acl(LAMP, [ADMIN_ENTRY, entry])

    assert (await grant(hass)).success

    assert _subjects(fake) == [entry["subjects"]]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change", [_grant_group, _grant_switch, _revoke_group, _revoke_switch]
)
@pytest.mark.parametrize("answer", [None, "nonsense"])
async def test_an_unreadable_access_list_is_not_written(hass, fake, change, answer):
    fake.cache_acl(LAMP, [ADMIN_ENTRY, SWITCH_ENTRY, GROUP_ENTRY])
    stored = fake.acl[LAMP]
    fake.on_read[(LAMP, ACL_PATH)] = lambda _stored: answer

    assert not (await change(hass)).success

    assert fake.acl[LAMP] is stored


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["subjects", "targets", "cluster", "fabricIndex"])
async def test_an_incomplete_access_entry_is_never_written_back(hass, fake, field):
    """Without its subjects, for example, it would admit everyone."""
    stored = fake.acl[LAMP] = [ADMIN_ENTRY, SWITCH_ENTRY]

    def leave_out(entries):
        *others, entry = copy.deepcopy(entries)
        for part in (entry, *entry["targets"]):
            part.pop(field, None)
        return [*others, entry]

    fake.on_read[(LAMP, ACL_PATH)] = leave_out

    assert not (await _grant_group(hass)).success

    assert fake.acl[LAMP] is stored


@pytest.mark.asyncio
async def test_a_grant_joins_the_groups_own_entry_when_the_list_is_full(hass, fake):
    """Two lights of one device: Matter only promises room for four entries."""
    fake.max_acl_entries = 4
    fake.acl[LAMP] = [
        ADMIN_ENTRY,
        SWITCH_ENTRY,
        build_acl_entry_for_binding(SWITCH + 1, 1, ON_OFF),
        build_group_acl_entry(GROUP, None, 2),
    ]

    result = await _grant_group(hass)

    assert result.success, result.message
    assert _subjects(fake) == [[SWITCH], [SWITCH + 1], [GROUP]]
    assert [t["endpoint"] for t in fake.acl[LAMP][-1]["targets"]] == [2, 1]


@pytest.mark.asyncio
async def test_revoking_one_light_keeps_the_rest_of_a_shared_entry(hass, fake):
    entry = build_group_acl_entry(GROUP, None, 1)
    other = build_group_acl_entry(GROUP, None, 2)
    fake.acl[LAMP] = [
        ADMIN_ENTRY,
        {**entry, "targets": [*entry["targets"], *other["targets"]]},
    ]

    assert (await _revoke_group(hass)).success

    assert [t["endpoint"] for t in fake.acl[LAMP][-1]["targets"]] == [2]


# --- group keys --------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("is_added", [True, False])
async def test_unreadable_key_mappings_are_not_written(hass, fake, is_added):
    """Taking them for an empty list would drop every other group's mapping."""
    fake.set_group_key_map(LAMP, [(9, KEY_SET + 8), (GROUP, KEY_SET)])
    fake.key_sets[LAMP] = {0, KEY_SET, KEY_SET + 8}
    fake.on_read[(LAMP, GROUP_KEY_MAP_PATH)] = lambda _stored: None

    if is_added:
        result = await provision_group_key(hass, LAMP, GROUP, KEY_SET, "ab" * 16)
    else:
        result = await remove_group_key(hass, LAMP, GROUP, KEY_SET)

    assert not result.success
    assert fake.group_key_map(LAMP) == [(GROUP, KEY_SET), (9, KEY_SET + 8)]


@pytest.mark.asyncio
async def test_a_key_that_is_not_confirmed_comes_with_a_warning(hass, fake):
    fake.on_write[(LAMP, GROUP_KEY_MAP_PATH)] = lambda _value: []

    result = await provision_group_key(hass, LAMP, GROUP, KEY_SET, "ab" * 16)

    assert result.success
    assert "didn't confirm" in result.warning


# --- bindings ----------------------------------------------------------------


def _controls(fake):
    return [e.get("node", e.get("1")) for e in fake.attrs[BINDINGS]]


def _has_access(fake, node_id):
    acl = [_parse_acl_entry(e) for e in fake.acl[node_id]]
    return acl_entry_exists(acl, SWITCH, 1, ON_OFF)


def _cache(fake, *nodes):
    """Let the node cache show other bindings than the switch has."""
    endpoint = fake.node(SWITCH).endpoints[2]
    endpoint.cached_bindings = [{**_to(node), "fabricIndex": 1} for node in nodes]
    return endpoint


async def _change(hass, change):
    """Bind the switch to the twin, or unbind it from the ceiling light."""
    if change == "create":
        return await create_binding(hass, SWITCH, 2, ON_OFF, TWIN, 1)
    return await delete_binding(hass, SWITCH, 2, CEILING, 1)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change, cached, left",
    [("create", [], [LAMP, CEILING, TWIN]), ("delete", [CEILING], [LAMP])],
)
async def test_a_binding_that_the_cache_lacks_is_kept(hass, fake, change, cached, left):
    _cache(fake, *cached)

    result = await _change(hass, change)

    assert result.success and result.verified, result.message
    assert _controls(fake) == left


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change, cached", [("create", [LAMP, CEILING, TWIN]), ("delete", [LAMP])]
)
async def test_the_cache_does_not_confirm_a_change_that_was_refused(
    hass, fake, change, cached
):
    """Access would go for a binding that the switch still has."""
    stored = fake.attrs[BINDINGS]
    fake.on_write[BINDINGS] = lambda _entries: stored
    _cache(fake, *cached)

    assert not (await _change(hass, change)).success

    assert _has_access(fake, CEILING)
    assert not _has_access(fake, TWIN)


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["create", "delete"])
@pytest.mark.parametrize("moment", ["before", "after"])
async def test_an_unreadable_switch_fails_a_change(hass, fake, change, moment):
    if moment == "before":
        fake.unreadable.add(BINDINGS)
    else:
        fake.on_write[BINDINGS] = lambda new: fake.unreadable.add(BINDINGS) or new

    assert not (await _change(hass, change)).success

    if moment == "before":
        assert _controls(fake) == [LAMP, CEILING]
    assert _has_access(fake, CEILING)
    assert not _has_access(fake, TWIN)


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["create", "delete"])
async def test_a_write_that_costs_another_binding_is_tried_again(hass, fake, change):
    writes = []

    def write(entries):
        writes.append(entries)
        return (
            entries if len(writes) > 1 else entries[-1:] if change == "create" else []
        )

    fake.on_write[BINDINGS] = write

    assert (await _change(hass, change)).success

    assert _controls(fake) == ([LAMP, CEILING, TWIN] if change == "create" else [LAMP])


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["create", "delete"])
async def test_a_change_waits_for_the_node_cache(hass, fake, monkeypatch, change):
    """The panel shows the cached list after a change."""
    endpoint = _cache(fake, LAMP, CEILING)
    real_sleep = asyncio.sleep
    waited = []

    async def catch_up(delay):
        waited.append(delay)
        if len(waited) == 3:
            endpoint.cached_bindings = endpoint._LIVE
        await real_sleep(0)

    monkeypatch.setattr(asyncio, "sleep", catch_up)

    assert (await _change(hass, change)).success

    assert waited.count(NODE_CACHE_INTERVAL) == 3
