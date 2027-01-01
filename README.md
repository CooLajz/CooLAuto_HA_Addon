# CooL Auto pro Home Assistant

[![Otevřít v Marketplace](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/marketplace_repository/?owner=CooLajz&repository=CooLAuto_HA_Addon&category=integration)
[![Ověření integrace](https://github.com/CooLajz/CooLAuto_HA_Addon/actions/workflows/validate.yaml/badge.svg?branch=main)](https://github.com/CooLajz/CooLAuto_HA_Addon/actions/workflows/validate.yaml)

Pomocí osmi karet můžete sledovat polohu auta, přehrát si cestu podle silnic OpenStreetMap a porovnat spotřebu i ujeté kilometry. **Pro použití potřebujete kompatibilní server CooL Auto.**

Integrace data pouze čte. Názvy, štítky, rozdělení, spojení a skrytí jízd upravujte v Journalu na serveru. Karty změny převezmou při obnovení dat.

## Instalace přes Marketplace

1. V Home Assistantu od verze 2026.11 otevřete **Nastavení → Tržiště (Marketplace) → Přidat z odkazu** nebo použijte tlačítko výše.
2. Vložte `https://github.com/CooLajz/CooLAuto_HA_Addon`. Pokud Vás Marketplace vyzve k propojení s GitHubem, dokončete propojení. Při výběru typu zvolte **Integrace**.
3. Otevřete **CooL Auto**, vyberte **Nainstalovat** a restartujte Home Assistant.

**Starší Home Assistant od verze 2026.2.3** podporuje instalaci přes HACS. V nabídce **HACS → ⋮ → Vlastní repozitáře** přidejte stejnou adresu s typem **Integrace**, stáhněte CooL Auto a restartujte Home Assistant.

Při ruční instalaci zkopírujte pouze [složku cool_auto](custom_components/cool_auto) do `/config/custom_components/` a restartujte Home Assistant.

## Připojení účtu a karet

1. V části **Nastavení → Zařízení a služby → Přidat integraci** vyhledejte **CooL Auto**.
2. Zadejte adresu HTTPS svého serveru bez cesty a přihlašovací údaje k účtu CooL Auto.
3. Obnovte stránku nástěnky, vyberte **Upravit nástěnku → Přidat kartu** a vyhledejte **CooL Auto**. V editoru vyberte vůz. Karty se registrují automaticky.
4. Pro propojení mapy, grafu a kapitol zvolte ve všech třech kartách stejné vozidlo ze stejného účtu. Původní integraci Chytré auto můžete ponechat vedle CooL Auto.

## Aktualizace z větve main

Repozitář používá výchozí větev `main` bez vydání a tagů. Po kontrole změn nabídne Marketplace nejnovější commit v **Nastavení → Aktualizace**. Číslo v manifestu integrace může zůstat stejné. Po instalaci aktualizace restartujte Home Assistant a obnovte nástěnku.

Další informace najdete v [návodu k Marketplace](https://www.home-assistant.io/integrations/marketplace/) a v [dokumentaci HACS](https://www.hacs.xyz/docs/publish/start/#versions).

## Senzory a poloha na mapě

Od verze 0.3.0 integrace vytvoří pro každý přístupný vůz samostatné zařízení. Výběr se synchronizuje na pozadí přibližně každých pět sekund jedním dotazem za účet. Karty můžete mít zavřené. Stačí stávající přihlášení ke kompatibilnímu serveru CooL Auto.

1. Na webu otevřete **Správa → Vozidla** a vyberte vůz.
2. V **Katalogu senzorů** zaškrtněte hodnoty ve sloupci **Home Assistant** a zvolte **Uložit nastavení**. Číselné a textové údaje se zobrazí jako `sensor`, zapalování a pohyb jako `binary_sensor`. Výběr je nezávislý na sloupci **Historie**.
3. Pro běžnou mapu a zóny HA otevřete u vozu **Home Assistant** a zapněte **Zobrazovat vůz na mapě Home Assistantu**. Volba se uloží ihned. Ve výchozím stavu je vypnutá. Entita `device_tracker` používá poslední známou polohu GPS.
4. Odškrtnutím odeberete příslušnou entitu z HA. Při výpadku spojení nebo chybějícím měření zůstane entita v registru jako nedostupná. Po obnovení spojení se uplatní aktuální výběr.

Od verze 0.3.1 se režim spánku a stav vozidla zobrazují v jazyce rozhraní HA. Například v češtině uvidíte „Hluboký spánek online“ a „Stojí“. V automatizacích používejte interní hodnoty. U režimu spánku zůstávají kódy `0` až `4`. U stavu vozidla se známé hodnoty zapisují malými písmeny, například `stopped` místo `Stopped`. Původní údaj najdete v atributu `raw_value`.

Výběr platí pro daný účet a vůz. Přístup k entitám včetně polohy a uchování jejich historie řídí Home Assistant. Omezení uživatelů v nastavení karet se vztahuje pouze na karty. Odstranění entity nemaže starší záznamy historie HA ani data v CooL Auto.

## Karty

| Karta | Typ pro ruční konfiguraci | Co můžete zobrazit a ovládat |
| --- | --- | --- |
| Přehled auta | `custom:cool-auto-prehled` | Rychlost, stav jízdy, čas, vzdálenost, parkování, polohu, napětí a zapalování. Klepnutím na polohu otevřete mapu. |
| Živá jízda | `custom:cool-auto-zive` | Zaparkovaný vůz nebo probíhající jízdu s trasou, rychlostí, posledním časem GPS a průběžnou spotřebou podle dostupných dat. |
| Kniha jízd | `custom:cool-auto-jizdy` | Výběr podle data a štítků, stránkování, trasu na celou obrazovku, přehrávání, sledování vozu, přeskočení zastávek a zvýraznění rychlosti nad zvoleným limitem. |
| Rychlost | `custom:cool-auto-rychlost` | Průběh rychlosti vybrané jízdy. Posunem v grafu zvýrazníte odpovídající místo na trase. |
| Kapitoly jízdy | `custom:cool-auto-kapitoly` | Zastávky mezi částmi spojené jízdy a uložené události volnoběhu. Výběrem kapitoly přesunete přehrávač na její začátek. |
| Spotřeba | `custom:cool-auto-spotreba` | Jednotlivé jízdy, denní a měsíční průměry podle spotřebovaných litrů a příslušné vzdálenosti. |
| Ujeté kilometry | `custom:cool-auto-kilometry` | Denní a měsíční součty. Klepnutím na sloupec v přehledech omezíte knihu na příslušné období. |
| Heatmapa jízd | `custom:cool-auto-heatmap` | Četnost průjezdů, startů a cílů. Výchozí období je posledních 30 dní včetně dneška. V editoru můžete změnit počet dní nebo zvolit celou historii. |

Pro ruční konfiguraci přidejte nejprve jednu kartu v editoru a zkopírujte z ní hodnotu `vehicle`. Obsahuje identifikátor připojení v HA a číslo vozidla na serveru. Heslo do nástěnky nepatří.

### Trasa podle silnic OpenStreetMap

Od verze 0.2.1 můžete v **Knize jízd** přepnout původní trasu na vyhlazenou tlačítkem s křivkou vpravo na mapě. Funguje i v zobrazení přes celé okno. Modré tlačítko označuje zapnutou volbu. Přepnutím se zachová čas přehrávání i výběr v grafu. Přerušované spojnice u startu a cíle slouží jen k orientaci.

Při odbočování na křižovatce se vyhlazená trasa zaoblí podle směru obou ulic. Značka vozu se během přehrávání natáčí podle oblouku i na šedých úsecích bez naměřené rychlosti. Původní polohy, časy měření a statistiky zůstávají beze změny.

Chcete-li vyhlazenou trasu používat při otevření nástěnky, zapněte v editoru karty **Vyhladit trasu podle silnic OSM při otevření**. V ruční konfiguraci odpovídá této volbě `smooth_route: true`. Výchozí hodnota je `false`. Tlačítko na mapě dočasně přepíná pohled pro propojené karty daného vozu bez změny uloženého nastavení.

Silniční stopu připravuje CooL Auto po dokončení jízdy pomocí OSRM. Zpracování vyžaduje dostupná data pro dané území. Pokud server stopu neposkytne, karta ponechá původní trasu. U spojené jízdy je vyžadována stopa pro každou část. Probíhající jízda zobrazuje zaznamenané body. Home Assistant nepotřebuje vlastní silniční databázi ani přístup k OSRM.

## Oprávnění a uložení dat

- Na serveru potřebujete pro daný vůz oprávnění **Home Assistant** a **Stav a aktuální poloha**. Pro historii, souhrny a doplnění již projeté části živé trasy potřebujete také **Knihu jízd**.
- Ke kartám mají v Home Assistantu přístup správci. V nastavení integrace můžete vybrat další uživatele HA. Získají přístup ke všem vozům, které daný účet zpřístupňuje integraci, včetně povolené historie. Při změně adresy serveru je vyberte znovu.
- Home Assistant ukládá adresu, přihlašovací údaje a nastavení přístupu do konfigurace integrace. Chraňte také zálohy HA. Prohlížeč dostává data přes HA, heslo a relace CooL Auto zůstávají na straně HA. Po změně hesla obnovte přihlášení v integraci.
- Integrace nemá vlastní databázi ani služby pro úpravy vozidel. Výběr jízdy, filtry a přehrávání nemění data auta na serveru.

## Obnovování dat a omezení

Viditelné karty sdílejí dotazy pro stejný vůz. Za jízdy ověřují stav přibližně po 2 sekundách, při stání po 10 sekundách. Kniha a souhrny se obnovují přibližně po 30 sekundách, heatmapa po minutě. Při výpadku se karty zkusí znovu připojit. Offline archiv není k dispozici.

Souhrny respektují dny v časovém pásmu Europe/Prague jako Journal. Odhady rychlosti z GPS slouží pouze k přehrávání a jsou označené. Spojené části se přes pauzu nepropojují. Údaje, které server nemá, mohou v kartách chybět. Starší jízdy bez uloženého volnoběhu tuto kapitolu nezobrazí.

Heatmapa se počítá v paměti prohlížeče z viditelných dokončených jízd. Četnosti se mohou lišit od původní integrace Chytré auto. Pro rozsáhlou historii počítejte s delším prvním načtením. Server může na vyžádání přibalit krátké trasy k výsledkům `POST /api/journal/list` s volbou `include_polyline`. U jízd bez přiložené trasy si karta vyžádá detail.

## Kontroly a licence

Při každém pushi a pull requestu se spustí [Hassfest, kontrola HACS a testy karet i integrace](https://github.com/CooLajz/CooLAuto_HA_Addon/actions). Testy používají modelová data a místní testovací rozhraní. Nepotřebujete účet CooL Auto.

Projekt používá [licenci MIT](LICENSE).
