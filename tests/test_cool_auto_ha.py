"""Skutečný HA Core s místním dvojníkem HTTP API. Bez produkčního účtu."""

import asyncio
import secrets
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase, TestCase, skipUnless
from unittest.mock import patch

if find_spec("homeassistant"):
    from aiohttp import web
    from aiohttp.test_utils import TestServer, unused_port
    from homeassistant import bootstrap, loader
    from homeassistant.auth.const import GROUP_ID_ADMIN, GROUP_ID_USER
    from homeassistant.config_entries import ConfigEntryState
    from homeassistant.core import HomeAssistant
    from homeassistant.helpers import device_registry as dr
    from homeassistant.helpers import entity_registry as er
    from homeassistant.helpers.translation import async_get_translations
    from homeassistant.setup import async_setup_component

    import voluptuous as vol  # isort: skip

    from custom_components.cool_auto import DOMAIN, _cards_revision, read, vehicles
    from custom_components.cool_auto.api import Denied, LoginError, canonical


@skipUnless(find_spec("homeassistant"), "Vyžaduje Home Assistant Core.")
class CardAssets(TestCase):
    def test_import_changes_revision(self):
        with TemporaryDirectory() as root:
            cards = Path(root)
            (cards / "cards.js").write_text('import "./map.js";')
            module = cards / "map.js"
            module.write_text("export const smooth = false;")
            before = _cards_revision(cards)
            self.assertEqual(before, _cards_revision(cards))
            module.write_text("export const smooth = true;")
            self.assertNotEqual(before, _cards_revision(cards))


@skipUnless(
    find_spec("homeassistant"), "Vyžaduje samostatné prostředí Home Assistant Core."
)
class OnlineCards(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.calls = []
        self.payload = {"account_id": 9, "complete": True, "vehicles": []}
        self.logins = 0
        self.cookie = None
        self.password = secrets.token_urlsafe(18)
        self.cars = [
            {"id": 1, "name": "Korando", "live": True, "trips": True, "can_ha": True},
            {"id": 2, "name": "Druhé", "live": True, "trips": False, "can_ha": True},
            {"id": 3, "name": "Cizí", "live": True, "trips": True, "can_ha": False},
        ]
        server = web.Application()
        server.router.add_route("*", "/api/{path:.*}", self.respond)
        self.server = TestServer(server)
        await self.server.start_server()
        self.addAsyncCleanup(self.server.close)
        self.config = {
            "url": str(self.server.make_url("/")),
            "username": "test",
            "password": self.password,
        }
        root = self.enterContext(TemporaryDirectory())
        Path(root, "custom_components").symlink_to(
            Path(__file__).resolve().parents[1] / "custom_components"
        )
        hass = self.hass = HomeAssistant(root)
        loader.async_setup(hass)
        hass.config.skip_pip = True
        settings = {
            "country": "CZ",
            "language": "cs",
            "time_zone": "Europe/Prague",
            "unit_system": "metric",
            "latitude": 50,
            "longitude": 14,
            "elevation": 200,
        }
        # Každý test má vlastní smyčku. Zeroconf nesmí sdílet instanci napříč testy.
        self.enterContext(
            patch("homeassistant.components.zeroconf.install_multiple_zeroconf_catcher")
        )
        http = {"server_host": "127.0.0.1", "server_port": unused_port()}
        await bootstrap.async_from_config_dict(
            {"homeassistant": settings, "http": http}, hass
        )
        self.addAsyncCleanup(hass.async_stop, force=True)
        await hass.async_start()
        await hass.async_block_till_done()
        self.before_setup = set(hass.states.async_entity_ids())
        self.assertTrue(await async_setup_component(hass, DOMAIN, {}))
        self.admin = await hass.auth.async_create_user(
            "Správce", group_ids=[GROUP_ID_ADMIN]
        )
        self.user = await hass.auth.async_create_user(
            "Řidič", group_ids=[GROUP_ID_USER]
        )
        self.entry = (await self.flow())["result"]
        await hass.async_block_till_done()
        self.assertIs(self.entry.state, ConfigEntryState.LOADED)
        self.client = self.entry.runtime_data

    async def respond(self, request):
        path = request.match_info["path"]
        self.calls.append((request.method, path))
        if request.method != "GET":
            self.assertEqual(request.headers.get("X-Cool-Auto"), "1")
        if path == "login":
            self.logins += 1
            if (await request.json()).get("password") != self.password:
                raise web.HTTPUnauthorized
            result = web.json_response({"ok": True})
            self.cookie = secrets.token_urlsafe()
            result.set_cookie("ca_session", self.cookie, httponly=True)
            return result
        if not self.cookie or request.cookies.get("ca_session") != self.cookie:
            raise web.HTTPUnauthorized
        if path == "logout":
            self.cookie = None
            return web.json_response(None)
        if path == "ha/entities":
            if self.payload is None:
                raise web.HTTPServiceUnavailable
            return web.json_response(self.payload)
        if path == "me":
            return web.json_response(
                {"id": 9, "username": "test", "role": "admin", "vehicles": self.cars}
            )
        if path.endswith("/state"):
            return web.json_response(
                {
                    "id": int(path.split("/")[1]),
                    "name": "Korando",
                    "sample": None,
                    "position": None,
                }
            )
        if path == "vehicles/1/trips/list":
            return web.json_response(
                {"items": [{"key": "1.2", "active": False, "start": 1, "end": 2}]}
            )
        if path == "vehicles/1/trips/1.2":
            data = {"key": "1.2", "start": 1, "end": 2, "points": []}
            if request.query.get("roads") == "true":
                data["road"] = {"segments": [[[1, 49, 16], [2, 49, 16.001]]]}
            return web.json_response(data)
        if path == "journal/list":
            filters = await request.json()
            self.assertEqual(filters["vehicles"], [1])
            self.assertNotIn("visibility", filters)
            if "before" in filters:
                self.assertEqual(filters["before"]["vehicle"], 1)
            return web.json_response(
                {"items": [], "tags": ["Dovolená"], "before": None}
            )
        if path.startswith("tiles/"):
            self.assertEqual(request.headers["Referer"], self.config["url"])
            return web.Response(body=b"image", content_type="image/png")
        self.fail(f"Nepovolené volání {path}")

    async def flow(self, **update):
        return await self.hass.config_entries.flow.async_init(
            DOMAIN, context={"source": "user"}, data={**self.config, **update}
        )

    async def ws(self, user, view=None, car=1, **fields):
        command = read if view else vehicles
        msg = {"id": 1, "type": command._ws_command}
        if view:
            msg.update(view=view, vehicle=f"{self.entry.entry_id}:{car}", **fields)
        handler, schema = self.hass.data["websocket_api"][msg["type"]]
        result = []
        connection = SimpleNamespace(
            user=user,
            send_result=lambda _, value: result.append(value),
            send_error=lambda _, code, reason: result.append(code),
        )
        await handler.__wrapped__(self.hass, connection, schema(msg) if schema else msg)
        return result[0]

    async def test_server_address(self):
        flow = await self.hass.config_entries.flow.async_init(
            DOMAIN, context={"source": "user"}
        )
        self.assertEqual(flow["type"], "form")
        self.assertEqual(
            next(key.default() for key in flow["data_schema"].schema if key == "url"),
            "",
        )
        self.hass.config_entries.flow.async_abort(flow["flow_id"])
        edit = await self.hass.config_entries.flow.async_init(
            DOMAIN,
            context={"source": "reconfigure", "entry_id": self.entry.entry_id},
        )
        self.assertEqual(
            next(key.default() for key in edit["data_schema"].schema if key == "url"),
            canonical(self.config["url"]),
        )
        self.hass.config_entries.flow.async_abort(edit["flow_id"])

    async def test_account(self):
        self.assertEqual(self.entry.unique_id, canonical(self.config["url"]) + "/9")
        self.assertEqual((await self.flow())["reason"], "already_configured")
        self.assertEqual(
            (await self.flow(password="bad"))["errors"]["base"], "invalid_auth"
        )
        self.assertEqual(
            (await self.flow(url="https://abc@example.org"))["errors"]["base"],
            "invalid_url",
        )
        self.cars = []
        self.assertEqual((await self.flow())["errors"]["base"], "no_vehicles")
        self.assertEqual(
            canonical(" https://CAR.EXAMPLE.ORG:443/ "),
            "https://car.example.org",
        )
        for address in (
            "http://example.org",
            "https://example.org:bad",
            "https://example.org/a",
            "https://example.org/?x=1",
        ):
            with self.assertRaises(ValueError):
                canonical(address)
        self.assertFalse(self.hass.services.async_services().get(DOMAIN))
        # Core vytváří vlastní senzory zálohování již při spuštění.
        self.assertFalse(set(self.hass.states.async_entity_ids()) - self.before_setup)

    async def refresh_entities(self):
        await self.entry.runtime_data.coordinator.async_refresh()
        await self.hass.async_block_till_done()

    def registry(self):
        return {
            entry.unique_id.removeprefix(self.entry.entry_id + ":"): entry.entity_id
            for entry in er.async_entries_for_config_entry(
                er.async_get(self.hass), self.entry.entry_id
            )
        }

    async def test_polling_with_no_cards_or_entities(self):
        self.payload["vehicles"] = [
            {
                "id": 2,
                "name": "Auto",
                "tracker": True,
                "metrics": [],
                "position": {"lat": 50, "lon": 14},
            }
        ]
        start = len(self.calls)
        async with asyncio.timeout(12):
            while "2:gps" not in self.registry():
                await asyncio.sleep(0.1)
        await self.hass.async_block_till_done()
        entity_id = self.registry()["2:gps"]
        self.assertEqual(self.hass.states.get(entity_id).state, "home")
        self.assertEqual(self.calls[start:], [("GET", "ha/entities")])

    async def test_localized_states(self):
        sleep = {
            "id": 21,
            "label": "Režim spánku",
            "code": "sleep_mode",
            "kind": "state",
            "unit": "",
            "value": "3",
        }
        status = {
            "id": 22,
            "label": "Stav vozidla",
            "code": "vehicle_status",
            "kind": "state",
            "unit": "",
            "value": "Stopped",
        }
        self.payload["vehicles"] = [
            {"id": 1, "name": "Auto", "tracker": False, "metrics": [sleep, status]}
        ]
        await self.refresh_entities()
        ids = self.registry()
        registry = er.async_get(self.hass)
        translations = await async_get_translations(self.hass, "cs", "entity", [DOMAIN])

        def display(metric):
            entity_id = ids[f"1:metric:{metric['id']}"]
            state = self.hass.states.get(entity_id)
            entry = registry.async_get(entity_id)
            self.assertEqual(entry.translation_key, metric["code"])
            prefix = f"component.{DOMAIN}.entity.sensor.{entry.translation_key}.state."
            return translations.get(prefix + state.state, state.state)

        self.assertEqual(display(sleep), "Hluboký spánek online")
        self.assertEqual(display(status), "Stojí")
        self.assertEqual(self.hass.states.get(ids["1:metric:21"]).state, "3")
        self.assertEqual(
            self.hass.states.get(ids["1:metric:22"]).attributes["raw_value"], "Stopped"
        )
        sleep["value"] = "0"
        status["value"] = "Driving"
        await self.refresh_entities()
        self.assertEqual(display(sleep), "Aktivní")
        self.assertEqual(display(status), "Jede")
        status["value"] = "NewStatus"
        sleep["value"] = None
        await self.refresh_entities()
        self.assertEqual(display(status), "NewStatus")
        self.assertEqual(display(sleep), "unavailable")

    async def test_selected_entities(self):
        voltage = {
            "id": 11,
            "label": "Napětí",
            "code": "voltage_v",
            "kind": "number",
            "unit": "V",
            "value": 0,
        }
        moving = {
            "id": 12,
            "label": "Pohyb",
            "code": "movement",
            "kind": "boolean",
            "unit": "",
            "value": False,
        }
        status = {
            "id": 13,
            "label": "Stav",
            "code": "vehicle_status",
            "kind": "state",
            "unit": "",
            "value": "OK",
        }
        first = {
            "id": 1,
            "name": "Auto",
            "tracker": False,
            "metrics": [voltage, moving],
        }
        other = {"id": 2, "name": "Druhé", "tracker": False, "metrics": [status]}
        self.payload["vehicles"] = [first, other]
        await self.refresh_entities()
        ids = self.registry()
        self.assertEqual(set(ids), {"1:metric:11", "1:metric:12", "2:metric:13"})
        sensor, binary = ids["1:metric:11"], ids["1:metric:12"]
        get = self.hass.states.get
        self.assertTrue(sensor.startswith("sensor."))
        self.assertTrue(binary.startswith("binary_sensor."))
        self.assertEqual(get(sensor).state, "0")
        self.assertEqual(get(sensor).attributes["unit_of_measurement"], "V")
        self.assertEqual(get(binary).state, "off")
        self.assertEqual(get(ids["2:metric:13"]).state, "OK")
        self.assertEqual(
            len(
                dr.async_entries_for_config_entry(
                    dr.async_get(self.hass), self.entry.entry_id
                )
            ),
            2,
        )
        voltage["value"] = 12.6
        moving["value"] = True
        first.update(tracker=True, position={"lat": 49.1, "lon": 16.5, "accuracy": 8})
        await self.refresh_entities()
        self.assertEqual(get(sensor).state, "12.6")
        self.assertEqual(get(binary).state, "on")
        gps = self.registry()["1:gps"]
        self.assertTrue(gps.startswith("device_tracker."))
        self.assertEqual(get(gps).attributes["source_type"], "gps")
        self.assertEqual(get(gps).attributes["latitude"], 49.1)
        self.assertEqual(get(gps).attributes["longitude"], 16.5)
        self.assertEqual(get(gps).attributes["gps_accuracy"], 8)
        first["position"] = None
        moving["value"] = None
        await self.refresh_entities()
        self.assertEqual(get(gps).state, "unavailable")
        self.assertEqual(get(binary).state, "unavailable")
        self.assertNotIn("latitude", get(gps).attributes)
        first["metrics"] = [moving]
        first["tracker"] = False
        await self.refresh_entities()
        self.assertIsNone(get(sensor))
        self.assertIsNone(get(gps))
        self.assertEqual(set(self.registry()), {"1:metric:12", "2:metric:13"})
        first.update(tracker=True, position={"lat": 49.2, "lon": 16.55})
        await self.refresh_entities()
        self.assertEqual(get(self.registry()["1:gps"]).attributes["latitude"], 49.2)
        self.payload["vehicles"] = [other]
        await self.refresh_entities()
        self.assertEqual(self.registry(), {"2:metric:13": ids["2:metric:13"]})
        self.assertEqual(
            len(
                dr.async_entries_for_config_entry(
                    dr.async_get(self.hass), self.entry.entry_id
                )
            ),
            1,
        )
        self.assertFalse(any(path.startswith("vehicles/") for _, path in self.calls))

    async def test_incomplete_and_offline(self):
        valid = {
            "id": 1,
            "name": "Auto",
            "tracker": True,
            "metrics": [],
            "position": {"lat": 0, "lon": 0},
        }
        self.payload["vehicles"] = [valid]
        good = self.payload
        await self.refresh_entities()
        gps = self.registry()["1:gps"]
        for self.payload in (
            None,
            {},
            dict(good, complete=False, vehicles=[]),
            dict(good, vehicles=[{"id": 2}]),
        ):
            await self.refresh_entities()
            self.assertEqual(self.registry(), {"1:gps": gps})
            self.assertEqual(self.hass.states.get(gps).state, "unavailable")
        self.payload = good
        await self.refresh_entities()
        self.assertEqual(self.hass.states.get(gps).attributes["latitude"], 0)
        await self.hass.config_entries.async_unload(self.entry.entry_id)
        self.payload["vehicles"] = []
        await self.hass.config_entries.async_setup(self.entry.entry_id)
        await self.hass.async_block_till_done()
        self.assertEqual(self.registry(), {})
        self.assertIsNone(self.hass.states.get(gps))

    async def test_session(self):
        await self.client.state(1)
        initial = self.logins
        self.cookie = None
        await asyncio.gather(*(self.client.vehicles() for _ in range(5)))
        self.assertEqual(self.logins, initial + 1)
        self.assertEqual(await self.client.tile(1, 1, 1), b"image")
        self.cookie = None
        self.password = secrets.token_urlsafe()
        with self.assertRaises(LoginError):
            await self.client.state(1)
        self.assertEqual(await self.ws(self.admin, "state"), "invalid_auth")
        self.assertEqual(self.logins, initial + 2)
        await self.hass.async_block_till_done()
        flow = self.hass.config_entries.flow.async_progress_by_handler(DOMAIN)[0]
        self.assertEqual(flow["context"]["source"], "reauth")
        result = await self.hass.config_entries.flow.async_configure(
            flow["flow_id"], {"username": "test", "password": self.password}
        )
        self.assertEqual(result["reason"], "reauth_successful")
        await self.hass.async_block_till_done()
        self.assertEqual((await self.ws(self.admin, "state"))["id"], 1)
        await self.hass.config_entries.async_unload(self.entry.entry_id)
        self.assertIsNone(self.cookie)
        self.assertEqual(await self.ws(self.admin, "state"), "denied")

    async def test_reconfigure_changes_server(self):
        self.hass.config_entries.async_update_entry(
            self.entry, options={"users": [self.user.id]}
        )
        self.assertTrue(await self.ws(self.user))
        app = web.Application()
        app.router.add_route("*", "/api/{path:.*}", self.respond)
        other = TestServer(app)
        await other.start_server()
        self.addAsyncCleanup(other.close)
        result = await self.hass.config_entries.flow.async_init(
            DOMAIN,
            context={"source": "reconfigure", "entry_id": self.entry.entry_id},
            data={**self.config, "url": str(other.make_url("/"))},
        )
        self.assertEqual(result["reason"], "reconfigure_successful")
        await self.hass.async_block_till_done()
        self.assertEqual(self.entry.data["url"], canonical(str(other.make_url("/"))))
        self.assertFalse(await self.ws(self.user))
        self.assertTrue(await self.ws(self.admin))

    async def test_authorization_and_reads(self):
        self.assertEqual(await self.ws(self.user), [])
        self.assertEqual(await self.ws(self.user, "state"), "denied")
        self.assertEqual(
            [v["name"] for v in await self.ws(self.admin)], ["Korando", "Druhé"]
        )
        options = self.hass.config_entries.options
        step = await options.async_init(self.entry.entry_id)
        result = await options.async_configure(
            step["flow_id"], {"users": [self.user.id]}
        )
        self.assertEqual(result["type"], "create_entry")
        self.assertEqual((await self.ws(self.user, "state"))["recent"][0]["key"], "1.2")
        self.assertEqual(
            (
                await self.ws(
                    self.user, "page", filters={"before": {"key": "1.2", "start": 1}}
                )
            )["tags"],
            ["Dovolená"],
        )
        self.assertEqual((await self.ws(self.user, "detail", key="1.2"))["key"], "1.2")
        self.assertNotIn("road", await self.ws(self.user, "detail", key="1.2"))
        matched = await self.ws(self.user, "detail", key="1.2", roads=True)
        self.assertEqual(matched["road"]["segments"][0][1][0], 2)
        self.assertEqual(
            await self.ws(self.user, "detail", car=2, key="1.2", roads=True), "denied"
        )
        self.assertEqual((await self.ws(self.user, "state", car=2))["trips"], False)
        self.assertEqual(await self.ws(self.user, "detail", car=2, key="1.2"), "denied")
        self.assertEqual(await self.ws(self.user, "state", car=3), "denied")
        for view, kwargs in [
            ("edit", {}),
            ("page", {"filters": {"visibility": "all"}}),
            ("page", {"filters": {"vehicles": [2]}}),
            ("detail", {"key": "../edit"}),
            ("detail", {"key": "1.2", "roads": "true"}),
        ]:
            with self.assertRaises(vol.Invalid):
                await self.ws(self.user, view, **kwargs)
        self.cars[0]["can_ha"] = False
        with self.assertRaises(Denied):
            await self.client.detail(1, "1.2")
        self.assertFalse(
            [
                path
                for method, path in self.calls
                if method != "GET" and path not in {"login", "logout", "journal/list"}
            ]
        )
