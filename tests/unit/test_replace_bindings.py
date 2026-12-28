"""Swapping a switch's old bindings for one to a group.

The whole list is written at once, so a write that goes wrong can leave a switch
controlling nothing. Whatever the switch does, the result has to say what it
really holds afterwards.
"""

import asyncio

import pytest

from custom_components.matter_binding_helper.matter.bindings import (
    read_bindings_from_device,
    replace_bindings,
)
from custom_components.matter_binding_helper.matter.models import BindingEntry

from .fake_matter import FakeMatterClient

SWITCH, LIGHT, OTHER_LIGHT = 4, 2, 3
GROUP = 1
PATH = (SWITCH, "2/30/0")
TO_LIGHT = {"node": LIGHT, "endpoint": 1, "cluster": 6}
TO_OTHER_LIGHT = {"node": OTHER_LIGHT, "endpoint": 1, "cluster": 6}
TO_GROUP = {"group": GROUP, "cluster": None}


@pytest.fixture(autouse=True)
def _fast_sleeps(monkeypatch):
    real_sleep = asyncio.sleep
    monkeypatch.setattr(asyncio, "sleep", lambda _delay: real_sleep(0))


@pytest.fixture
def fake():
    fake = FakeMatterClient(node_ids=(SWITCH, LIGHT, OTHER_LIGHT))
    fake.set_bindings(SWITCH, 2, [TO_LIGHT, TO_OTHER_LIGHT])
    fake.writes = []
    fake.on_write[PATH] = lambda value: fake.writes.append(value) or value
    return fake


def _device_stores(fake, store):
    """Make the switch store ``store(value)`` instead of the written value."""

    def write(value):
        fake.writes.append(value)
        return store(value)

    fake.on_write[PATH] = write


async def _replace(fake):
    """Replace the binding to LIGHT by one to the group."""
    before = await read_bindings_from_device(fake, SWITCH, 2)
    kept = [b for b in before if b.target_node_id == OTHER_LIGHT]
    to_group = BindingEntry(SWITCH, 2, target_group_id=GROUP)
    return await replace_bindings(fake, SWITCH, 2, before, [*kept, to_group])


def _targets(bindings):
    return [b.target_group_id and "group" or b.target_node_id for b in bindings]


def _stored(fake):
    return [
        ("group" if e.get("group", e.get("2")) else e.get("node", e.get("1")))
        for e in fake.attrs[PATH]
    ]


@pytest.mark.asyncio
async def test_adds_the_group_and_drops_only_the_replaced_binding(fake):
    result = await _replace(fake)

    assert result.success, result.message
    assert _stored(fake) == [OTHER_LIGHT, "group"]
    assert _targets(result.removed) == [LIGHT]
    assert _targets(result.kept) == [OTHER_LIGHT]
    assert _targets(result.after) == [OTHER_LIGHT, "group"]


@pytest.mark.asyncio
async def test_nothing_is_written_when_the_list_is_already_right(fake):
    fake.set_bindings(SWITCH, 2, [TO_OTHER_LIGHT, TO_GROUP])

    result = await _replace(fake)

    assert result.success
    assert fake.writes == []
    assert _targets(result.kept) == [OTHER_LIGHT, "group"]


@pytest.mark.asyncio
async def test_a_switch_that_refuses_keeps_its_old_bindings(fake):
    old = fake.attrs[PATH]
    _device_stores(fake, lambda _value: old)

    result = await _replace(fake)

    assert not result.success
    assert result.removed == []
    assert _targets(result.kept) == [LIGHT, OTHER_LIGHT]


@pytest.mark.asyncio
async def test_a_failing_write_is_reported_like_a_refusal(fake):
    def fail(_value):
        raise RuntimeError("timed out")

    fake.on_write[PATH] = fail

    result = await _replace(fake)

    assert not result.success
    assert _targets(result.kept) == [LIGHT, OTHER_LIGHT]


@pytest.mark.asyncio
async def test_a_switch_that_stops_answering_has_an_unknown_state(fake):
    _device_stores(fake, lambda value: fake.unreadable.add(PATH) or value)

    result = await _replace(fake)

    assert not result.success
    assert result.after is None
    assert result.removed == [] and result.kept == []


@pytest.mark.asyncio
async def test_a_confirmed_write_is_not_read_again(fake):
    """A battery switch can stop answering right after it confirmed the change."""

    def answer_once(stored):
        if fake.writes:
            fake.unreadable.add(PATH)
        return stored

    fake.on_read[PATH] = answer_once

    result = await _replace(fake)

    assert result.success, result.message
    assert _targets(result.after) == [OTHER_LIGHT, "group"]


@pytest.mark.asyncio
async def test_a_write_that_shows_up_late_counts(fake):
    old = fake.attrs[PATH]
    reads = iter([old] * 11)  # the first read, and five after each write format
    fake.on_read[PATH] = lambda stored: next(reads, stored)

    result = await _replace(fake)

    assert result.success, result.message
    assert _targets(result.after) == [OTHER_LIGHT, "group"]


@pytest.mark.asyncio
async def test_an_emptied_list_is_written_back(fake):
    old_targets = _stored(fake)
    # Neither format of the new list sticks, but the old list does.
    _device_stores(
        fake,
        lambda value: [] if any(e.get("group", e.get("2")) for e in value) else value,
    )

    result = await _replace(fake)

    assert not result.success
    assert _stored(fake) == old_targets
    assert result.removed == []
    assert _targets(result.after) == [LIGHT, OTHER_LIGHT]


@pytest.mark.asyncio
async def test_a_list_that_stays_empty_is_reported_as_empty(fake):
    _device_stores(fake, lambda _value: [])

    result = await _replace(fake)

    assert not result.success
    assert result.after == []
    assert _targets(result.removed) == [LIGHT, OTHER_LIGHT]


def _drops_names(value):
    """matter.js leaves out the fields it doesn't know, so only blanks arrive."""
    return [{"fabricIndex": 1} if "fabricIndex" in e else e for e in value]


@pytest.mark.asyncio
async def test_entries_without_a_target_lead_to_the_other_format(fake):
    """A switch that doesn't check what it's given stores the blanks."""
    _device_stores(fake, _drops_names)

    result = await _replace(fake)

    assert result.success, result.message
    assert _stored(fake) == [OTHER_LIGHT, "group"]
    assert _targets(result.after) == [OTHER_LIGHT, "group"]


@pytest.mark.asyncio
async def test_a_list_left_without_targets_is_written_back(fake):
    old_targets = _stored(fake)
    _device_stores(
        fake,
        lambda value: (
            [{"254": 1} for _ in value]
            if any(e.get("2") for e in value)
            else _drops_names(value)
        ),
    )

    result = await _replace(fake)

    assert not result.success
    assert _stored(fake) == old_targets
    assert _targets(result.after) == [LIGHT, OTHER_LIGHT]
