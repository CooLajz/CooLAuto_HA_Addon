"""Číselné a textové hodnoty vybrané v katalogu."""

from homeassistant.components.sensor import SensorDeviceClass, SensorEntity
from homeassistant.const import Platform

from .coordinator import AutoEntity, setup_platform

PARALLEL_UPDATES = 0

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
        unit = coordinator.data[1][key]["unit"]
        self._attr_native_unit_of_measurement = unit
        self._attr_device_class = _CLASSES.get(unit)

    @property
    def native_value(self):
        return self.reading
