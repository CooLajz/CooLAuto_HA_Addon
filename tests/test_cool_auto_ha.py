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
        self.enterContext(patch("homeassistant.components.zeroconf.install_multiple_zeroconf_catcher"))
        http = {"server_host": "127.0.0.1", "server_port": unused_port()}
        await bootstrap.async_from_config_dict({"homeassistant": settings, "http": http}, hass)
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
            next(key.default() for key in flow["data_schema"].schema if key == "url"), ""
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
        self.assertEqual(await self.ws(self.user, "detail", car=2, key="1.2", roads=True), "denied")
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
