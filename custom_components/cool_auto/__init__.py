"""CooL Auto – online karty a volitelné entity pro čtení."""

from hashlib import sha256
from pathlib import Path

import voluptuous as vol
from aiohttp import DummyCookieJar, web
from homeassistant.components import websocket_api
from homeassistant.components.http import (
    KEY_HASS_USER,
    HomeAssistantView,
    StaticPathConfig,
)
from homeassistant.config_entries import ConfigEntryState
from homeassistant.const import EVENT_HOMEASSISTANT_STOP, Platform
from homeassistant.exceptions import ConfigEntryError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import async_create_clientsession
from homeassistant.loader import async_get_integration
from homeassistant.setup import async_when_setup

from .api import DOMAIN, Client, Denied, LoginError, ServerError
from .coordinator import AutoCoordinator

PLATFORMS = [Platform.SENSOR, Platform.BINARY_SENSOR, Platform.DEVICE_TRACKER]
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)
TRIP = vol.Match(r"^(?:[ab]?[0-9]{1,15}\.[0-9]{1,19}|g[0-9a-f]{32})\Z")
DATE = vol.Match(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z")


def create_client(hass, config):
    # Sdílený fond spojení HA, ale žádné sdílené cookies mezi účty ani integracemi.
    session = async_create_clientsession(
        hass, auto_cleanup=False, cookie_jar=DummyCookieJar()
    )
    return Client(session, config)


def _cards_revision(directory: Path) -> str:
    """Změna kteréhokoli modulu obnoví i relativní importy při stejné verzi."""
    digest = sha256()
    for path in sorted(directory.rglob("*.js")):
        digest.update(path.relative_to(directory).as_posix().encode())
        digest.update(b"\0")
        digest.update(sha256(path.read_bytes()).digest())
    return digest.hexdigest()[:16]


async def register_cards(hass, _component):
    from homeassistant.components.frontend import add_extra_js_url

    version = (await async_get_integration(hass, DOMAIN)).version
    directory = Path(__file__).parent / "cards"
    revision = await hass.async_add_executor_job(_cards_revision, directory)
    url = f"/{DOMAIN}/cards/{version}-{revision}"
    await hass.http.async_register_static_paths(
        [StaticPathConfig(url, str(directory), cache_headers=True)]
    )
    add_extra_js_url(hass, f"{url}/cards.js")


async def async_setup(hass, config):
    async_when_setup(hass, "frontend", register_cards)
    websocket_api.async_register_command(hass, vehicles)
    websocket_api.async_register_command(hass, read)
    hass.http.register_view(Tiles(hass))
    return True


async def async_setup_entry(hass, entry):
    if "account" not in entry.data:
        raise ConfigEntryError(
            "Položka používá zkušební klíč vozidla. Přidejte účet CooL Auto pomocí jména a hesla."
        )
    client = entry.runtime_data = create_client(hass, entry.data)

    async def stop(_event):
        await client.close()

    entry.async_on_unload(hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, stop))
    client.coordinator = AutoCoordinator(hass, entry)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    # Karty zůstávají dostupné i při dočasné nedostupnosti výběru entit.
    await client.coordinator.async_refresh()
    return True


async def async_unload_entry(hass, entry):
    if not await hass.config_entries.async_unload_platforms(entry, PLATFORMS):
        return False
    await entry.runtime_data.close()
    return True


def allowed(entry, user):
    return (
        entry is not None
        and entry.domain == DOMAIN
        and entry.state is ConfigEntryState.LOADED
        and (user.is_admin or user.id in entry.options.get("users", ()))
    )


@websocket_api.websocket_command({vol.Required("type"): "cool_auto/vehicles"})
@websocket_api.async_response
async def vehicles(hass, connection, msg):
    result = []
    failed = False
    for entry in hass.config_entries.async_entries(DOMAIN):
        if not allowed(entry, connection.user):
            continue
        try:
            _, cars = await entry.runtime_data.vehicles()
        except LoginError:
            entry.async_start_reauth(hass)
            failed = True
        except ServerError:
            failed = True
        else:
            for ident, car in cars.items():
                result.append(
                    {
                        **car,
                        "vehicle": f"{entry.entry_id}:{ident}",
                        "account": entry.title,
                    }
                )
    if failed and not result:
        connection.send_error(
            msg["id"], "offline", "Účty CooL Auto se nepodařilo načíst."
        )
        return
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "cool_auto/read",
        vol.Required("vehicle"): vol.Match(r"^[a-zA-Z0-9_-]{1,64}:[1-9][0-9]{0,18}\Z"),
        vol.Required("view"): vol.In(["state", "page", "detail"]),
        vol.Optional("key"): TRIP,
        vol.Optional("roads"): bool,
        vol.Optional("filters"): {
            vol.Optional("date_from"): DATE,
            vol.Optional("date_to"): DATE,
            vol.Optional("include_polyline"): bool,
            vol.Optional("limit"): vol.All(int, vol.Range(min=1, max=64)),
            vol.Optional("tag"): vol.All(str, vol.Length(min=1, max=32)),
            vol.Optional("min_km"): vol.All(
                vol.Any(float, int), vol.Range(min=0, max=10000)
            ),
            vol.Optional("before"): {
                vol.Required("key"): TRIP,
                vol.Required("start"): int,
            },
        },
    }
)
@websocket_api.async_response
async def read(hass, connection, msg):
    entry_id, ident = msg["vehicle"].split(":")
    vehicle = int(ident)
    entry = hass.config_entries.async_get_entry(entry_id)
    try:
        if not allowed(entry, connection.user):
            raise Denied
        client = entry.runtime_data
        if msg["view"] == "state":
            result = await client.state(vehicle)
        elif msg["view"] == "page":
            result = await client.page(vehicle, **msg.get("filters", {}))
        elif "key" in msg:
            result = await client.detail(vehicle, msg["key"], roads=msg.get("roads", False))
        else:
            raise Denied
        if not allowed(entry, connection.user) or entry.runtime_data is not client:
            raise Denied
    except LoginError:
        entry.async_start_reauth(hass)
        connection.send_error(
            msg["id"], "invalid_auth", "Obnovte přihlášení k CooL Auto."
        )
    except Denied:
        connection.send_error(
            msg["id"], "denied", "Vozidlo nebo jízda nejsou přístupné."
        )
    except (ServerError, KeyError, TypeError):
        connection.send_error(msg["id"], "offline", "Data z CooL Auto nejsou dostupná.")
    else:
        connection.send_result(msg["id"], result)


class Tiles(HomeAssistantView):
    """Mapové podklady ze zadaného serveru. Klient nemůže zadat jinou cestu nebo server."""

    url = r"/api/cool_auto/tiles/{entry_id}/{z:\d+}/{x:\d+}/{y:\d+}.png"
    name = "api:cool_auto:tiles"

    def __init__(self, hass):
        self.hass = hass

    async def get(self, request, entry_id, z, x, y):
        entry = self.hass.config_entries.async_get_entry(entry_id)
        if not allowed(entry, request[KEY_HASS_USER]):
            raise web.HTTPForbidden
        if max(map(len, (z, x, y))) > 6:
            raise web.HTTPNotFound
        z, x, y = map(int, (z, x, y))
        if z > 19 or x >= 2**z or y >= 2**z:
            raise web.HTTPNotFound
        try:
            image = await entry.runtime_data.tile(z, x, y)
        except ServerError:
            raise web.HTTPBadGateway from None
        return web.Response(
            body=image, content_type="image/png", headers={"Cache-Control": "no-store"}
        )
