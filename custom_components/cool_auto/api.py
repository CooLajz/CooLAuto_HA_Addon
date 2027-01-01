"""Úzce vymezená čtení API serveru CooL Auto. Relace žije jen v paměti HA."""

import asyncio
from contextlib import suppress
from urllib.parse import urlsplit

from aiohttp import ClientError
from homeassistant.const import CONF_PASSWORD, CONF_URL, CONF_USERNAME

DOMAIN = "cool_auto"


class ServerError(Exception):
    """Server není dostupný nebo nevrátil očekávaná data."""


class LoginError(ServerError):
    """Přihlašovací údaje neplatí."""


class Denied(ServerError):
    """Vůz nebo jízda už nejsou sdílené."""


def canonical(url):
    address = urlsplit(url.strip())
    if (
        not address.hostname
        or address.username is not None
        or address.query
        or address.fragment
        or address.path.strip("/")
        or any(c.isspace() or c == "\\" for c in address.netloc)
        or not (
            address.scheme == "https"
            or (address.scheme == "http" and address.hostname in {"127.0.0.1", "::1"})
        )
    ):
        raise ValueError
    host = address.hostname
    if ":" in host:
        host = f"[{host}]"
    port = address.port
    if port == 0:
        raise ValueError
    if port and port != (443 if address.scheme == "https" else 80):
        host += f":{port}"
    return f"{address.scheme}://{host}"


class Client:
    def __init__(self, session, config):
        self.session = session
        self.url = canonical(config[CONF_URL])
        self._credentials = {
            "username": config[CONF_USERNAME],
            "password": config[CONF_PASSWORD],
        }
        self._account = config.get("account")
        self._lock = asyncio.Lock()
        self._cookie = None
        self._closed = False
        self._invalid = False
        self._tiles = asyncio.Semaphore(6)

    async def _request(self, path, cookie=None, body=None, *, tile=False):
        try:
            async with (
                asyncio.timeout(20),
                self.session.request(
                    "POST" if body is not None else "GET",
                    self.url + "/api/" + path,
                    headers={
                        "X-Cool-Auto": "1",
                        "User-Agent": "Home Assistant / CooL Auto",
                        **({"Referer": self.url + "/"} if tile else {}),
                    },
                    cookies={"ca_session": cookie} if cookie else {},
                    json=body,
                    allow_redirects=False,
                ) as response,
            ):
                if response.status == 401 or (
                    path == "login" and response.status == 422
                ):
                    raise LoginError
                if response.status in (403, 404):
                    raise Denied
                if response.status != 200:
                    raise ServerError
                if path == "logout":
                    return None
                if tile:
                    if response.content_type != "image/png":
                        raise ServerError
                    return await response.read()
                data = await response.json()
                if not isinstance(data, dict):
                    raise ServerError
                if path == "login":
                    token = response.cookies.get("ca_session")
                    if not token or not token.value or not data.get("ok"):
                        raise ServerError
                    return token.value
                return data
        except (ClientError, TimeoutError, ValueError) as err:
            raise ServerError from err

    async def _read(self, path, body=None, *, tile=False):
        for attempt in range(2):
            async with self._lock:
                if self._closed:
                    raise Denied
                if self._invalid:
                    raise LoginError
                if self._cookie is None:
                    try:
                        self._cookie = await self._request(
                            "login", body=self._credentials
                        )
                    except LoginError:
                        self._invalid = True
                        raise
                cookie = self._cookie
            try:
                return await self._request(path, cookie, body, tile=tile)
            except LoginError:
                # Souběžné karty obnoví prošlou relaci společně, nejvýš jednou.
                if self._cookie == cookie:
                    self._cookie = None
                if attempt:
                    raise

    async def close(self):
        async with self._lock:
            self._closed = True
            if self._cookie:
                with suppress(ServerError, TimeoutError):
                    async with asyncio.timeout(4):
                        await self._request("logout", self._cookie, {})
                self._cookie = None
            self.session.detach()

    async def entities(self):
        data = await self._read("ha/entities")
        if type(data.get("account_id")) is not int:
            raise ServerError
        if data["account_id"] != self._account:
            raise LoginError
        return data

    async def vehicles(self):
        profile = await self._read("me")
        account = profile.get("id")
        if type(account) is not int or not isinstance(profile.get("vehicles"), list):
            raise ServerError
        if self._account is not None and account != self._account:
            raise LoginError
        cars = {
            car["id"]: {"name": car["name"], "trips": car.get("trips") is True}
            for car in profile["vehicles"]
            if isinstance(car, dict)
            and type(car.get("id")) is int
            and isinstance(car.get("name"), str)
            and car.get("can_ha") is True
            and car.get("live") is True
        }
        return account, cars

    async def access(self, vehicle, *, history=True):
        _, cars = await self.vehicles()
        if vehicle not in cars or (history and not cars[vehicle]["trips"]):
            raise Denied
        return cars[vehicle]

    async def state(self, vehicle):
        car = await self.access(vehicle, history=False)
        data = await self._read(f"vehicles/{vehicle}/state")
        if data.get("id") != vehicle or any(
            key not in data
            or (data[key] is not None and not isinstance(data[key], dict))
            for key in ("sample", "position")
        ):
            raise ServerError
        data["trips"] = car["trips"]
        if car["trips"]:
            # První řádek může být živá jízda. Další určuje čas posledního dojezdu.
            latest = await self._read(f"vehicles/{vehicle}/trips/list?limit=2")
            data["recent"] = latest["items"]
        return data

    async def page(self, vehicle, **filters):
        await self.access(vehicle)
        if before := filters.get("before"):
            filters["before"] = {**before, "vehicle": vehicle}
        # Journal přijímá filtry v těle POST. Výběr je vždy viditelná kniha jednoho vozu.
        return await self._read("journal/list", {"vehicles": [vehicle], **filters})

    async def detail(self, vehicle, key, *, roads=False):
        await self.access(vehicle)
        # Kniha na rozdíl od detailu Journalu nevydá skryté ani seskupené části.
        path = f"vehicles/{vehicle}/trips/{key}"
        return await self._read(path + ("?roads=true" if roads else ""))

    async def tile(self, z, x, y):
        async with self._tiles:
            return await self._read(f"tiles/{z}/{x}/{y}.png", tile=True)
