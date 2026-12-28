"""Members of a bound group need an access entry that lets them obey the group.

Creating a groupcast binding grants it to the members the group has at that
time. These tests cover the lights that need it later, against the fake client.
"""

import asyncio
from unittest.mock import MagicMock

import pytest
import pytest_asyncio

from custom_components.matter_binding_helper.api import ws_add_to_group
from custom_components.matter_binding_helper.matter.acl import (
    _parse_acl_entry,
    group_acl_entry_exists,
    provision_group_acl,
)
from custom_components.matter_binding_helper.matter.bindings import (
    repair_group_bindings,
)
from custom_components.matter_binding_helper.matter.group_store import get_group_store
from custom_components.matter_binding_helper.matter.groups import (
    add_to_group,
    create_group,
    remove_from_group,
)

from .fake_matter import (
    GROUP_KEY_MAP_PATH,
    FakeMatterClient,
    live_hass,
    patch_group_commands,
)

GROUP = 1
SWITCH, OTHER_SWITCH, LIGHT, OTHER_LIGHT = 4, 5, 2, 3
ON_OFF, LEVEL = 6, 8
ADMIN_ENTRY = {
    "privilege": 5,
    "authMode": 2,
    "subjects": [112233],
    "targets": None,
    "fabricIndex": 1,
}


@pytest.fixture
def fake(monkeypatch):
    patch_group_commands(monkeypatch)
    fake = FakeMatterClient(node_ids=(SWITCH, OTHER_SWITCH, LIGHT, OTHER_LIGHT))
    for light in (LIGHT, OTHER_LIGHT):
        fake.acl[light] = [ADMIN_ENTRY]
    return fake


@pytest_asyncio.fixture
async def hass(fake):
    hass = live_hass(fake)
    await create_group(hass, GROUP, "Lights")
    return hass


def _acl(fake, node_id=LIGHT):
    return [_parse_acl_entry(e) for e in fake.acl[node_id]]


def _group_targets(fake, node_id=LIGHT):
    """Clusters the group may use on a node, in the order of its access list."""
    return [
        t.cluster for e in _acl(fake, node_id) if e.auth_mode == 3 for t in e.targets
    ]


def _members(hass):
    return get_group_store(hass).get_group(GROUP).members


# --- adding a light to a group that already has a binding --------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("cluster", [None, ON_OFF])
async def test_light_added_to_bound_group_may_obey_it(hass, fake, cluster):
    fake.set_bindings(SWITCH, 2, [{"group": GROUP, "cluster": cluster}])

    result = await add_to_group(hass, GROUP, LIGHT, 1)

    assert result.success, result.message
    assert result.warning is None
    assert group_acl_entry_exists(_acl(fake), GROUP, cluster, 1)


@pytest.mark.asyncio
async def test_one_entry_when_an_any_cluster_binding_covers_the_others(hass, fake):
    fake.set_bindings(
        SWITCH,
        2,
        [{"group": GROUP, "cluster": ON_OFF}, {"group": GROUP, "cluster": None}],
    )

    assert (await add_to_group(hass, GROUP, LIGHT, 1)).success

    assert _group_targets(fake) == [None]


@pytest.mark.asyncio
async def test_light_added_to_unbound_group_gets_no_entry(hass, fake):
    fake.set_bindings(SWITCH, 2, [{"group": GROUP + 1, "cluster": None}])

    result = await add_to_group(hass, GROUP, LIGHT, 1)

    assert result.success and result.warning is None
    assert _group_targets(fake) == []


@pytest.mark.asyncio
async def test_another_fabrics_access_is_never_taken_over(hass, fake):
    """Rewriting it with ours would hand another ecosystem access through us."""
    fake.set_bindings(SWITCH, 2, [{"group": GROUP, "cluster": None}])
    assert (await add_to_group(hass, GROUP, LIGHT, 1)).success
    fake.acl[LIGHT].append({**ADMIN_ENTRY, "subjects": [99], "fabricIndex": 2})
    stored = list(fake.acl[LIGHT])
    fake.on_read[(LIGHT, "0/62/5")] = lambda _index: None  # CurrentFabricIndex

    assert not (await add_to_group(hass, GROUP, LIGHT, 1)).success
    assert not (await provision_group_acl(hass, LIGHT, GROUP + 1, None, 1)).success
    assert (await remove_from_group(hass, GROUP, LIGHT, 1)).success
    assert fake.acl[LIGHT] == stored


@pytest.mark.asyncio
async def test_another_fabrics_binding_is_not_ours(hass, fake):
    """Group ids are per fabric: another ecosystem's group 1 isn't our group 1."""
    fake.set_bindings(SWITCH, 2, [{"group": GROUP, "cluster": None}])
    for binding in fake.attrs[(SWITCH, "2/30/0")]:
        binding["fabricIndex"] = fake.fabric + 1
    fake.node(SWITCH).attributes = {"0/62/5": fake.fabric}  # CurrentFabricIndex

    result = await add_to_group(hass, GROUP, LIGHT, 1)

    assert result.success and result.warning is None
    assert _group_targets(fake) == []


@pytest.mark.asyncio
async def test_failed_grant_keeps_the_member_and_warns(hass, fake):
    fake.set_bindings(SWITCH, 2, [{"group": GROUP, "cluster": None}])
    fake.acl[LIGHT] = []  # no admin entry: writing the access list is refused

    result = await add_to_group(hass, GROUP, LIGHT, 1)

    assert result.success
    assert "Repair" in result.warning
    assert _members(hass) == [{"node_id": LIGHT, "endpoint_id": 1}]


@pytest.mark.asyncio
async def test_a_light_that_keeps_an_old_key_joins_with_a_warning(
    hass, fake, monkeypatch
):
    real_sleep = asyncio.sleep
    monkeypatch.setattr(asyncio, "sleep", lambda _delay: real_sleep(0))
    fake.set_group_key_map(LIGHT, [(GROUP, 0x2000)])
    old = fake.attrs[(LIGHT, GROUP_KEY_MAP_PATH)]
    fake.on_write[(LIGHT, GROUP_KEY_MAP_PATH)] = lambda _value: old

    result = await add_to_group(hass, GROUP, LIGHT, 1)

    assert result.success, result.message
    assert "didn't confirm" in result.warning
    assert _members(hass) == [{"node_id": LIGHT, "endpoint_id": 1}]


@pytest.mark.asyncio
async def test_a_light_that_does_not_confirm_joining_is_no_member(hass, fake):
    fake.on_add_group[(LIGHT, 1)] = lambda _add: None

    assert not (await add_to_group(hass, GROUP, LIGHT, 1)).success

    assert _members(hass) == []


@pytest.mark.asyncio
async def test_warning_reaches_the_panel(hass, fake):
    fake.set_bindings(SWITCH, 2, [{"group": GROUP, "cluster": None}])
    fake.acl[LIGHT] = []
    connection = MagicMock()
    connection.user = MagicMock(is_admin=True)

    msg = {"id": 7, "group_id": GROUP, "node_id": LIGHT, "endpoint_id": 1}
    await ws_add_to_group(hass, connection, msg)

    msg_id, payload = connection.send_result.call_args.args
    assert msg_id == 7
    assert payload["success"] is True
    assert "Repair" in payload["warning"]


# --- Repair ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_repair_grants_access_for_an_any_cluster_binding(hass, fake):
    assert (await add_to_group(hass, GROUP, LIGHT, 1)).success
    fake.set_bindings(SWITCH, 2, [{"group": GROUP, "cluster": None}])
    assert _group_targets(fake) == []

    results = await repair_group_bindings(hass, SWITCH, 2)

    assert [r["success"] for r in results] == [True]
    assert group_acl_entry_exists(_acl(fake), GROUP, None, 1)
