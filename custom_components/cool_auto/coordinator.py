"""Jediný dotaz za účet a synchronizace výběru s registry Home Assistantu."""

import logging
from datetime import timedelta
from math import isfinite

from homeassistant.const import Platform
from homeassistant.core import callback
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.update_coordinator import (
    CoordinatorEntity,
    DataUpdateCoordinator,
    UpdateFailed,
)

from .api import DOMAIN, LoginError, ServerError

_LOGGER = logging.getLogger(__name__)


def _number(value):
    return type(value) in (float, int) and isfinite(value)


def _identifier(value):
    return type(value) is int and value > 0


def _check_position(position):
    if position is None:
        return
    lat, lon, accuracy = position["lat"], position["lon"], position.get("accuracy")
    if not (
        _number(lat)
        and -90 <= lat <= 90
        and _number(lon)
        and -180 <= lon <= 180
        and (accuracy is None or (_number(accuracy) and accuracy >= 0))
    ):
        raise ValueError


def _parse(payload, entry_id):
    """Odebrání je bezpečné pouze po přijetí celého platného výběru."""
    if payload["complete"] is not True or not isinstance(payload["vehicles"], list):
        raise ValueError
    cars = {}
    entities = {}
    for car in payload["vehicles"]:
        if not (
            _identifier(car["id"])
            and isinstance(car["name"], str)
            and car["name"]
            and type(car["tracker"]) is bool
            and isinstance(car["metrics"], list)
        ):
            raise ValueError
        device = f"{entry_id}:{car['id']}"
        if device in cars:
            raise ValueError
        cars[device] = car["name"]
        if car["tracker"]:
            _check_position(car["position"])
            entities[f"{device}:gps"] = {
                "device": device,
                "platform": Platform.DEVICE_TRACKER,
                "value": car["position"],
                "label": None,
            }
        for item in car["metrics"]:
            uid = f"{device}:metric:{item['id']}"
            kind, value = item["kind"], item["value"]
            if not (
                _identifier(item["id"])
                and uid not in entities
                and isinstance(item["label"], str)
                and item["label"]
                and isinstance(item["unit"], str)
                and isinstance(item["code"], str)
                and kind in ("boolean", "state", "number")
                and (
                    value is None
                    or (kind == "boolean" and type(value) is bool)
                    or (kind == "number" and _number(value))
                    or (kind == "state" and isinstance(value, str))
                )
            ):
                raise ValueError
            entities[uid] = {
                "device": device,
                "platform": Platform.BINARY_SENSOR
                if kind == "boolean"
                else Platform.SENSOR,
                "label": item["label"],
                "value": value,
                "code": item["code"],
                "unit": item["unit"] or None,
            }
    return cars, entities


class AutoCoordinator(DataUpdateCoordinator):
    def __init__(self, hass, entry):
        super().__init__(
            hass,
            _LOGGER,
            config_entry=entry,
            name=DOMAIN,
            update_interval=timedelta(seconds=5),
            always_update=False,
        )
        self.entry_id = entry.entry_id
        self.client = entry.runtime_data
        self._selection = None
        entry.async_on_unload(self.async_add_listener(self._sync_registries))

    async def _async_update_data(self):
        try:
            return _parse(await self.client.entities(), self.entry_id)
        except LoginError as err:
            raise ConfigEntryAuthFailed from err
        except (
            ServerError,
            KeyError,
            ValueError,
            TypeError,
            AttributeError,
            OverflowError,
        ) as err:
            raise UpdateFailed(
                "Výběr pro Home Assistant se nepodařilo načíst."
            ) from err

    @callback
    def _sync_registries(self):
        if not self.last_update_success:
            return
        cars, entities = self.data
        selection = cars, {uid: item["platform"] for uid, item in entities.items()}
        if selection == self._selection:
            return
        registry = er.async_get(self.hass)
        for row in er.async_entries_for_config_entry(registry, self.entry_id):
            if (
                row.platform == DOMAIN
                and row.unique_id.startswith(self.entry_id + ":")
                and selection[1].get(row.unique_id) != row.domain
            ):
                registry.async_remove(row.entity_id)
        devices = dr.async_get(self.hass)
        for device in dr.async_entries_for_config_entry(devices, self.entry_id):
            if any(
                domain == DOMAIN
                and key.startswith(self.entry_id + ":")
                and key not in cars
                for domain, key in device.identifiers
            ):
                devices.async_update_device(
                    device.id, remove_config_entry_id=self.entry_id
                )
        for key, name in cars.items():
            devices.async_get_or_create(
                config_entry_id=self.entry_id,
                identifiers={(DOMAIN, key)},
                name=name,
                manufacturer="CooL Auto",
            )
        self._selection = selection


def setup_platform(entry, add_entities, platform, entity_type):
    """Nasloucháme i při prázdném výběru, aby fungovalo první zaškrtnutí."""
    coordinator = entry.runtime_data.coordinator
    known = set()

    @callback
    def discover():
        if coordinator.last_update_success and coordinator.data is not None:
            current = {
                key
                for key, item in coordinator.data[1].items()
                if item["platform"] == platform
            }
            known.intersection_update(current)
            if new := current - known:
                add_entities([entity_type(coordinator, key) for key in sorted(new)])
                known.update(new)

    entry.async_on_unload(coordinator.async_add_listener(discover))
    discover()


class AutoEntity(CoordinatorEntity):
    _attr_has_entity_name = True

    def __init__(self, coordinator, key):
        super().__init__(coordinator)
        self._attr_unique_id = key
        item = coordinator.data[1][key]
        self._attr_name = item["label"]
        self._attr_device_info = dr.DeviceInfo(identifiers={(DOMAIN, item["device"])})

    @property
    def reading(self):
        item = self.coordinator.data[1].get(self.unique_id)
        return item["value"] if item and self.coordinator.last_update_success else None

    @property
    def available(self):
        return self.reading is not None
