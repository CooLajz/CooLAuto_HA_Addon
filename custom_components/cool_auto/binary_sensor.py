"""Dvoustavové senzory vozidla."""

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
)
from homeassistant.const import Platform

from .coordinator import AutoEntity, setup_platform

PARALLEL_UPDATES = 0


async def async_setup_entry(hass, entry, async_add_entities):
    setup_platform(entry, async_add_entities, Platform.BINARY_SENSOR, AutoBinarySensor)


class AutoBinarySensor(AutoEntity, BinarySensorEntity):
    def __init__(self, coordinator, key):
        super().__init__(coordinator, key)
        if coordinator.data[1][key]["code"] == "movement":
            self._attr_device_class = BinarySensorDeviceClass.MOVING

    @property
    def is_on(self):
        return self.reading
