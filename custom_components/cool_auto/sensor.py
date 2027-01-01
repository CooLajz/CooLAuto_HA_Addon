"""Číselné a textové hodnoty vybrané v katalogu."""

from homeassistant.components.sensor import SensorDeviceClass, SensorEntity
from homeassistant.const import Platform

from .coordinator import AutoEntity, setup_platform

PARALLEL_UPDATES = 0

_VEHICLE_STATES = {"stopped", "parked", "driving", "moving", "idling", "offline"}

_CLASSES = {
    "V": SensorDeviceClass.VOLTAGE,
    "A": SensorDeviceClass.CURRENT,
    "°C": SensorDeviceClass.TEMPERATURE,
    "km/h": SensorDeviceClass.SPEED,
    "km": SensorDeviceClass.DISTANCE,
    "s": SensorDeviceClass.DURATION,
    "kPa": SensorDeviceClass.PRESSURE,
    "bar": SensorDeviceClass.PRESSURE,
}


async def async_setup_entry(hass, entry, async_add_entities):
    setup_platform(entry, async_add_entities, Platform.SENSOR, AutoSensor)


class AutoSensor(AutoEntity, SensorEntity):
    def __init__(self, coordinator, key):
        super().__init__(coordinator, key)
        item = coordinator.data[1][key]
        unit = item["unit"]
        self._attr_native_unit_of_measurement = unit
        self._attr_device_class = _CLASSES.get(unit)
        if item["code"] in ("sleep_mode", "vehicle_status"):
            self._attr_translation_key = item["code"]

    @property
    def native_value(self):
        value = self.reading
        if self.translation_key == "vehicle_status" and isinstance(value, str):
            # Klíče překladů HA používají malá písmena. Cizí hodnoty ponecháme.
            status = value.strip().lower()
            if status in _VEHICLE_STATES:
                return status
        return value

    @property
    def extra_state_attributes(self):
        if self.translation_key == "vehicle_status" and self.reading is not None:
            return {"raw_value": self.reading}
        return None
