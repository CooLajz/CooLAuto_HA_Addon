"""Přihlášení ke konkrétnímu účtu a samostatný přístup uživatelů HA ke kartám."""

import voluptuous as vol
from homeassistant.config_entries import ConfigFlow, OptionsFlow
from homeassistant.const import CONF_PASSWORD, CONF_URL, CONF_USERNAME
from homeassistant.core import callback
from homeassistant.helpers.selector import (
    SelectOptionDict,
    SelectSelector,
    SelectSelectorConfig,
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
)

from . import create_client
from .api import DOMAIN, LoginError, ServerError, canonical


class CoolAutoFlow(ConfigFlow, domain=DOMAIN):
    VERSION = 1

    @staticmethod
    @callback
    def async_get_options_flow(config_entry):
        return AccessOptions()

    async def async_step_user(self, user_input=None):
        return await self._form("user", user_input)

    async def async_step_reauth(self, entry_data):
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(self, user_input=None):
        return await self._form("reauth_confirm", user_input, self._get_reauth_entry())

    async def async_step_reconfigure(self, user_input=None):
        return await self._form(
            "reconfigure", user_input, self._get_reconfigure_entry()
        )

    async def _form(self, step, data, entry=None):
        errors = {}
        original = entry.data if entry else {}
        values = data or original
        if data is not None:
            try:
                url = canonical(
                    original[CONF_URL] if step == "reauth_confirm" else data[CONF_URL]
                )
            except ValueError:
                errors["base"] = "invalid_url"
            else:
                username = data[CONF_USERNAME].strip().lower()
                config = {
                    CONF_URL: url,
                    CONF_USERNAME: username,
                    CONF_PASSWORD: data[CONF_PASSWORD],
                }
                client = create_client(self.hass, config)
                try:
                    account, cars = await client.vehicles()
                except LoginError:
                    errors["base"] = "invalid_auth"
                except ServerError:
                    errors["base"] = "cannot_connect"
                else:
                    if not cars:
                        errors["base"] = "no_vehicles"
                    elif entry and account != original.get("account"):
                        errors["base"] = "wrong_account"
                    else:
                        config["account"] = account
                        unique = f"{url}/{account}"
                        title = f"{username} · {url.split('://')[1]}"
                        if entry:
                            if any(
                                e.entry_id != entry.entry_id and e.unique_id == unique
                                for e in self._async_current_entries()
                            ):
                                return self.async_abort(reason="already_configured")
                            return self.async_update_reload_and_abort(
                                entry,
                                title=title,
                                data=config,
                                unique_id=unique,
                                options=entry.options
                                if original[CONF_URL] == url
                                else {},
                            )
                        await self.async_set_unique_id(unique)
                        self._abort_if_unique_id_configured()
                        return self.async_create_entry(title=title, data=config)
                finally:
                    await client.close()

        fields = {}
        if step != "reauth_confirm":
            fields[vol.Required(CONF_URL, default=values.get(CONF_URL, ""))] = str
        fields[vol.Required(CONF_USERNAME, default=values.get(CONF_USERNAME, ""))] = str
        fields[vol.Required(CONF_PASSWORD)] = TextSelector(
            TextSelectorConfig(type=TextSelectorType.PASSWORD)
        )
        return self.async_show_form(
            step_id=step, data_schema=vol.Schema(fields), errors=errors
        )


class AccessOptions(OptionsFlow):
    async def async_step_init(self, user_input=None):
        users = [
            SelectOptionDict(label=u.name or u.id, value=u.id)
            for u in await self.hass.auth.async_get_users()
            if u.is_active and not u.system_generated and not u.is_admin
        ]
        allowed = {u["value"] for u in users}
        if user_input is not None:
            return self.async_create_entry(
                data={
                    "users": [
                        uid for uid in user_input.get("users", []) if uid in allowed
                    ]
                }
            )
        current = [
            uid for uid in self.config_entry.options.get("users", []) if uid in allowed
        ]
        return self.async_show_form(
            step_id="init",
            data_schema=vol.Schema(
                {
                    vol.Optional("users", default=current): SelectSelector(
                        SelectSelectorConfig(options=users, multiple=True)
                    )
                }
            ),
        )
