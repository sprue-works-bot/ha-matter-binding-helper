"""WebSocket command schemas must reject out-of-range Matter identifiers.

Bare ``vol.Coerce(int)`` let negative / oversized ids through to attribute
paths such as ``"-1/30/0"``. Every id-like field of every registered command
is checked here, so a new command cannot regress.
"""

import asyncio
from unittest.mock import MagicMock, patch

import pytest
import voluptuous as vol
from homeassistant.components import websocket_api

from custom_components.matter_binding_helper import api

UINT64_MAX = 0xFFFF_FFFF_FFFF_FFFF
UINT32_MAX = 0xFFFF_FFFF

# kind -> (valid values, invalid values)
CASES = {
    "node": ([1, "42", UINT64_MAX], [0, -1, UINT64_MAX + 1]),
    "endpoint": ([0, 1, 0xFFFE], [-1, 0xFFFF]),
    "cluster": ([0, 6, 0xFC00, UINT32_MAX], [-1, UINT32_MAX + 1]),
    "group": ([1, 0xFEFF], [0, -1, 0xFF00, 0xFFFF]),
}


def _kind(field: str) -> str | None:
    if field.endswith("node_id"):
        return "node"
    if field.endswith("endpoint_id"):
        return "endpoint"
    if field.endswith("cluster_id") or field == "clusters":
        return "cluster"
    if field.endswith("group_id"):
        return "group"
    return None


def _flatten(schema, prefix=""):
    """A schema's fields, including those of the objects in its lists."""
    for marker, validator in schema.items():
        name = f"{prefix}{marker}"
        if isinstance(validator, list) and isinstance(validator[0], dict):
            yield from _flatten(validator[0], f"{name}.")
        else:
            yield name, validator


def _id_fields():
    with patch.object(websocket_api, "async_register_command") as register:
        asyncio.run(api.async_setup(MagicMock()))
    fields = []
    for call in register.call_args_list:
        handler = call.args[1]
        for name, validator in _flatten(handler._ws_schema):
            kind = _kind(name)
            if kind:
                fields.append(
                    pytest.param(name, kind, validator, id=f"{handler.__name__}.{name}")
                )
    return fields


ID_FIELDS = _id_fields()


def _check(name, validator, value):
    wrapped = [value] if name == "clusters" else value
    return vol.Schema(validator)(wrapped)


def test_id_fields_found():
    """Guard against the field classification silently matching nothing."""
    assert len(ID_FIELDS) >= 60


@pytest.mark.parametrize(("name", "kind", "validator"), ID_FIELDS)
def test_id_field_rejects_out_of_range(name, kind, validator):
    for value in CASES[kind][1]:
        with pytest.raises(vol.Invalid):
            _check(name, validator, value)


@pytest.mark.parametrize(("name", "kind", "validator"), ID_FIELDS)
def test_id_field_accepts_valid(name, kind, validator):
    for value in CASES[kind][0]:
        result = _check(name, validator, value)
        expected = int(value)
        assert result == ([expected] if name == "clusters" else expected)


def test_bind_lights_takes_the_bindings_as_the_panel_sees_them():
    """A binding has a light or a group as its target; the other fields are null."""
    schema = vol.Schema(api.ws_bind_lights._ws_schema, extra=vol.ALLOW_EXTRA)
    light = {"node_id": 2, "endpoint_id": 1}
    to_light = {
        "target_node_id": 2,
        "target_endpoint_id": 1,
        "target_group_id": None,
        "cluster_id": 6,
    }
    to_group = {
        "target_node_id": None,
        "target_endpoint_id": None,
        "target_group_id": 1,
        "cluster_id": None,
    }
    message = {
        "type": "matter_binding_helper/bind_lights",
        "source_node_id": 4,
        "source_endpoint_id": 2,
        "lights": [light],
        "group_name": "Den",
    }

    assert schema(message)["replace"] == []
    assert schema({**message, "replace": [to_light, to_group]})
    with pytest.raises(vol.Invalid):
        schema({**message, "group_id": 1})  # a group or a name, not both
    with pytest.raises(vol.Invalid):
        schema({**message, "replace": [{"target_node_id": 2}]})
