"""Poslední známá poloha pro standardní mapu a zóny Home Assistantu."""

from homeassistant.components.device_tracker import SourceType, TrackerEntity
from homeassistant.const import Platform

from .coordinator import AutoEntity, setup_platform

PARALLEL_UPDATES = 0


async def async_setup_entry(hass, entry, async_add_entities):
    setup_platform(entry, async_add_entities, Platform.DEVICE_TRACKER, AutoTracker)


class AutoTracker(AutoEntity, TrackerEntity):
    _attr_icon = "mdi:car"

    @property
    def source_type(self):
        return SourceType.GPS

    @property
    def latitude(self):
        return (self.reading or {}).get("lat")

    @property
    def longitude(self):
        return (self.reading or {}).get("lon")

    @property
    def location_accuracy(self):
        return (self.reading or {}).get("accuracy") or 0
