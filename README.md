> [!WARNING]
> **Saját webáruházra fejlesztve.** Ezt a megoldást a saját Shopify webáruházam online elállási funkciójához fejlesztettem. A szövegek, alapértékek és folyamatok ehhez igazodnak, ezért más boltban alapos tesztelés nélkül ne használd élesben.
> **Egyedi implementáció:** ha a saját webáruházadra szabott változatra van szükséged (pl. más téma, Shopify Flow vagy ERP-integráció, több nyelv), keress bátran a [lugosidomotor.hu](https://lugosidomotor.hu) oldalon keresztül.
>
> **Built for my own store.** I developed this for the online withdrawal function of my own Shopify store; texts, defaults and flows are tuned to it — test thoroughly before using it elsewhere. **Custom implementation:** for a version tailored to your shop, feel free to get in touch via [lugosidomotor.hu](https://lugosidomotor.hu).

> [!IMPORTANT]
> **Nem jogi tanácsadás.** A megoldás a 45/2014. (II. 26.) Korm. rendelet 22. § (1a)–(1c) bekezdésén és az (EU) 2023/2673 irányelven alapul. Élesítés előtt egyeztesd a szövegeket a saját ÁSZF-eddel és előzetes tájékoztatóddal, szükség esetén jogi szakértővel.

<p align="center">
  <a href="https://github.com/lugosidomotor/online-elallas-shopify/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/lugosidomotor/online-elallas-shopify/ci.yml?style=flat-square&label=CI" alt="CI" /></a>
  <a href="https://github.com/lugosidomotor/online-elallas-shopify/releases/latest"><img src="https://img.shields.io/github/v/release/lugosidomotor/online-elallas-shopify?style=flat-square&color=1e6f3d" alt="Release" /></a>
  <img src="https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1-F38020?style=flat-square" alt="Cloudflare Workers + D1" />
  <img src="https://img.shields.io/badge/Shopify-OS%202.0%20theme-96BF48?style=flat-square" alt="Shopify OS 2.0" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981?style=flat-square" alt="MIT" /></a>
</p>

# Online elállás Shopify-hoz

Kétlépcsős **online elállási funkció („elállási gomb”)** Shopify webáruházakhoz.

- **Felépítés:** Cloudflare Worker + D1 adatbázis + Resend e-mail + egy Shopify OS 2.0 témaszekció.
- **Költség:** nincs havidíjas Shopify-app, a szolgáltatások ingyenes keretei egy kisebb–közepes bolt forgalmát általában lefedik.

## Mit ír elő a jogszabály, és hogyan teljesíti a megoldás

A 2026. június 19-től alkalmazandó 45/2014. Korm. rendelet 22. § (1a)–(1c) előírásai ([NKFH-összefoglaló](https://nkfh.gov.hu/hirek/elallasi_funkcio_gyakorlati_tudnivalok_webaruhazak_reszere), [(EU) 2023/2673](https://eur-lex.europa.eu/legal-content/HU/TXT/HTML/?uri=OJ:L_202302673)):

| Előírás | Megvalósítás |
| :--- | :--- |
| **(1a)** A fogyasztó közölheti a döntését, a nevét, a szerződést azonosító adatokat és az e-mail-címét | Csak ez a három mező kötelező. A termékek felsorolása opcionális („Teljes rendelés”), azonosítóként bármilyen adat megadható |
| **(1b)** „Elállás a szerződéstől” felirat, jól látható, folyamatosan elérhető | Űrlapoldal (`/pages/elallas`), és egy **mindig látható linksáv** a fejléc- vagy lábléc-csoportba, rögzített szöveggel |
| **(1b)** Beküldés „elállás megerősítése” feliratú funkcióval | Külön ellenőrző lépés, **„Elállás megerősítése”** gomb. A két lépést a szerver kényszeríti ki (aláírt, 15 perces token) |
| **(1c)** Átvételi elismervény tartós adathordozón, indokolatlan késedelem nélkül, a tartalommal és a megküldés napjával és időpontjával | Azonnali e-mail: a teljes nyilatkozat, iktatószám, a nyilatkozat elküldésének (beérkezésének) napja és időpontja, a vállalkozás adatai. Sikertelen vagy keret miatt visszatartott küldésnél automatikus újrapróbálás; végleges hibánál újrapróbált riasztás a boltnak |
| Igazolhatóság, nyilvántartás | Minden nyilatkozat **még az e-mail előtt** atomikusan bekerül a D1-be (iktatószám, UTC és helyi idő, kézbesítési státuszok) |
| Bejelentkezés nélkül | Igen. Belépett vásárlónál a téma előtölti a nevet és az e-mailt |

## Architektúra

```mermaid
sequenceDiagram
    participant B as Vásárló (Shopify oldal)
    participant W as Cloudflare Worker
    participant D as D1
    participant R as Resend
    participant S as Shopify Admin API (opcionális)
    B->>W: POST /api/withdrawal/prepare (adatok, Turnstile)
    W->>W: rate limit → validálás → linkek eltávolítása → Turnstile
    W-->>B: összegzés + aláírt megerősítő token (15 perc)
    B->>W: POST /api/withdrawal/confirm („Elállás megerősítése”)
    W->>D: atomi INSERT (UNIQUE token_id → idempotens)
    W->>R: átvételi elismervény (idempotencia-kulcs)
    W-->>B: iktatószám + időpont (nyomtatható)
    W--)S: háttérben: pontos rendelés+e-mail egyezés → tagsAdd + megjegyzés
    W--)R: háttérben: belső értesítő
    Note over W,D: cron 10 percenként (hívási kerettel): visszatartott és sikertelen elismervények, riasztások, Shopify, adattakarítás
```

| Fájl | Szerep |
| :--- | :--- |
| `worker/src/index.js` | Worker belépési pont (csak a default export) |
| `worker/src/core.js` | Végpontok, rögzítés, e-mailek, Shopify-szinkron, cron |
| `worker/src/lib.js` | Tiszta függvények: validálás, linkszűrés, HMAC token, konfiguráció, sablonok |
| `worker/src/tlds.js` | Generált IANA TLD-lista (`scripts/update-tlds.mjs`) |
| `worker/schema.sql` | D1 séma (új telepítés) |
| `worker/upgrade-from-v0.sql` | Frissítés a kiadás előtti változatról |
| `worker/wrangler.example.toml` | Konfigurációs minta (a saját `wrangler.toml` nem kerül gitbe) |
| `shopify/sections/eu-withdrawal.liquid` | Űrlap: 1. adatok → 2. „Elállás megerősítése” → 3. visszaigazolás |
| `shopify/sections/eu-withdrawal-link.liquid` | Mindig látható „Elállás a szerződéstől” link (fejléc vagy lábléc) |
| `shopify/templates/page.elallas.json` | Oldalsablon a `/pages/elallas` oldalhoz |

---

## Telepítés

### 1. Cloudflare Worker + D1

```bash
cd worker
cp wrangler.example.toml wrangler.toml        # töltsd ki a saját adataiddal
npx wrangler login
npx wrangler d1 create online-elallas         # a kapott database_id-t írd be a wrangler.toml-ba
npx wrangler d1 execute online-elallas --remote --file=schema.sql

openssl rand -hex 32 | npx wrangler secret put HMAC_SECRET
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put TURNSTILE_SECRET_KEY  # erősen ajánlott
# opcionális Shopify-integráció:
# npx wrangler secret put SHOPIFY_STORE_DOMAIN   # pl. pelda.myshopify.com
# npx wrangler secret put SHOPIFY_ADMIN_TOKEN

npx wrangler deploy
```

Ezután a Cloudflare Dashboardon (Workers → Settings → Domains & Routes) adj hozzá egy egyedi domaint, pl. `elallas-api.pelda.hu`. Ellenőrzés: `https://elallas-api.pelda.hu/health` → `{"ok":true,…}`. Ha valami hiányzik, a válasz `missing` mezője megmondja, melyik változó az.

### 2. Resend (e-mail)

1. A [Resend](https://resend.com) fiókban **külön küldő aldomaint** hitelesíts (pl. `send.pelda.hu`). Így nem ütközik a fődomain levelezésének (pl. Google Workspace) MX-, SPF- és DKIM-rekordjaival.
2. Vedd fel a Resend által adott DNS-rekordokat.
3. Állítsd be a címeket a `wrangler.toml`-ban:
   - `FROM_EMAIL = "elallas@send.pelda.hu"`;
   - `REPLY_TO_EMAIL` és `ADMIN_NOTIFY_EMAIL`: a szokásos postafiókod.

### 3. Cloudflare Turnstile (erősen ajánlott)

1. Hozz létre egy Turnstile widgetet a storefront domainjeidre.
2. A **secret key** Worker-titok legyen (`TURNSTILE_SECRET_KEY`).
3. A **site key** a témaszekció beállításaiba kerül.

Turnstile nélkül a védelem a rate limitekre és az e-mail-keretekre szűkül.

### 4. Shopify téma

1. **Online Store → Themes → Edit code:**
   - hozd létre a `sections/eu-withdrawal.liquid`, a `sections/eu-withdrawal-link.liquid` és a `templates/page.elallas.json` fájlt a repó tartalmával.
2. **Online Store → Pages → Add page:**
   - cím: „Elállás a szerződéstől”;
   - URL handle: `elallas`;
   - téma sablon: **`elallas`**.
3. **Téma-szerkesztő → az elállás oldal → „Online elállás – űrlap” szekció:**
   - add meg a Worker URL-t (`https://elallas-api.pelda.hu`) és a Turnstile site key-t;
   - add meg a vállalkozás adatait, a visszaküldési címet és az ügyfélszolgálati e-mailt.
4. **Téma-szerkesztő → Fejléc vagy Lábléc csoport → Szekció hozzáadása → „Online elállás – link”.** Ez a mindig látható „Elállás a szerződéstől” link. Az NKFH szerint a funkció nem lehet elrejtve a menüpontok között, ezért ne csak egy lábléc-menüpontra hagyatkozz.
5. **Settings → Notifications → Order confirmation:** tedd bele a linket (`https://pelda.hu/pages/elallas`) a rendelés-visszaigazoló e-mailbe, és egészítsd ki az ÁSZF-et, a visszatérítési szabályzatot és az előzetes tájékoztatót az elállási funkcióval.

### 5. Shopify Admin API (opcionális)

Egyező rendelésszám és e-mail esetén a rendelés `elallas-bejelentve` címkét (`SHOPIFY_TAG`) és egy megjegyzéssort kap az iktatószámmal. A böngészőnek a megoldás soha nem árulja el, hogy létezik-e a rendelés.

- **Hozzáférés:** egyedi app `read_orders` és `write_orders` jogosultsággal. A 60 napnál régebbi rendelésekhez `read_all_orders` is kell. Az `Order.email` mezőhöz a Shopify „protected customer data” hozzáférést kér.
- **API-verzió:** a `SHOPIFY_API_VERSION` beállításnál negyedévente válts egy támogatott verzióra.

Ha az egyeztetés sikertelen (`unmatched`, `ambiguous`, `error:…`), a nyilatkozat ugyanúgy rögzül. A belső értesítő „NEM ellenőrzött”-ként jelzi.

## Konfiguráció

| Változó | Kötelező | Leírás |
| :--- | :---: | :--- |
| `HMAC_SECRET` (titok) | ✔ | Token-aláírás és kulcsolt hash-ek, legalább 32 karakter (`openssl rand -hex 32`) |
| `RESEND_API_KEY` (titok) | ✔ | Resend API-kulcs |
| `ALLOWED_ORIGIN` | ✔ | Az összes storefront origin vesszővel elválasztva (fődomain, `www`, `myshopify.com`) |
| `FROM_EMAIL` | ✔ | Küldő cím a hitelesített aldomainről |
| `ADMIN_NOTIFY_EMAIL` | ✔ | Belső értesítések címe |
| `REPLY_TO_EMAIL` | | Erre válaszol az ügyfél (alapértelmezés: `ADMIN_NOTIFY_EMAIL`) |
| `STORE_NAME`, `COMPANY_NAME`, `COMPANY_ADDRESS` | | A vállalkozás megnevezése a nyilatkozatban és az elismervényben |
| `RETURN_ADDRESS`, `TERMS_URL` | | Visszaküldési cím, ÁSZF-link az elismervényben |
| `SELLER_PAYS_RETURN` | | `true`, ha a visszaküldés költségét a bolt viseli |
| `TIMEZONE` | | Alapértelmezés: `Europe/Budapest` (iktatószám dátuma, helyi időbélyeg) |
| `RETENTION_DAYS` | | `0` = nincs automatikus törlés; pl. `1825` = 5 év után törlődnek a rekordok |
| `TURNSTILE_SECRET_KEY` (titok) | | Cloudflare Turnstile |
| `SHOPIFY_STORE_DOMAIN`, `SHOPIFY_ADMIN_TOKEN` (titok) | | Opcionális rendelés-egyeztetés |
| `SHOPIFY_API_VERSION`, `SHOPIFY_TAG` | | Alapértelmezés: `2026-04`, `elallas-bejelentve` |

Ha egy kötelező beállítás hiányzik, az API `503`-mal áll le, és e-mailes beküldést javasol. Így nem fordulhat elő, hogy a nyilatkozat rögzül, de senki sem kap róla értesítést.

## Biztonság és visszaélés elleni védelem

- **Kétlépcsős token.** HMAC-SHA256-tal aláírt, 15 percig érvényes, egyszer felhasználható. A replay elleni védelmet a D1 `UNIQUE token_id` mezője adja.
  - A token szándékosan **nincs IP-címhez kötve**, mert a vásárló a két lépés között hálózatot válthat (Wi-Fi ↔ mobilnet, IPv4 ↔ IPv6).
  - Az ismételt megerősítés ugyanazt az iktatószámot adja vissza.
- **A rögzítés soha nem bukik el keret miatt.** A címzettenkénti (3/óra) és az óránkénti összesített (60) e-mail-keret felett a nyilatkozat ugyanúgy rögzül.
  - Az elismervény ilyenkor késleltetve megy ki: a cron automatikusan elküldi, amint a keret engedi.
  - A már felhasznált tokennel ismételt kérések sem a keretet, sem az IP-alapú korlátot nem fogyasztják.
  - A lejárt tokennel érkező ismétlés is a már rögzített nyilatkozat elismervényét kapja vissza, nem jön létre duplikátum.
- **Adathalászat ellen.** A szabad szöveges mezőkből még a megerősítés előtt eltávolítja a linkeket, a puszta és az ékezetes domaineket és az e-mail-címeket. Amit a vásárló megerősít, amit a rendszer rögzít, és amit az elismervény tartalmaz, az pontosan ugyanaz.
  - Puszta domainnek csak az útvonallal rendelkező, vagy a hivatalos IANA-listán szereplő TLD-re végződő szöveg számít. Ez a nem latin betűs TLD-kre is igaz (pl. `.рф`, IDNA/punycode alapján). Ugyanezt a listát használják a levelezőprogramok linkfelismerői is.
  - Szóköz nélkül beírt nevek (pl. „Dr.Kiss”) nem sérülnek.
  - A lista frissítése: `node scripts/update-tlds.mjs`.
- **Rate limit.** IP-nként 20 előkészítés és 30 megerősítés 15 percenként, atomi D1-számlálóval.
- **CORS.** Csak a listázott storefront originek kapnak CORS-engedélyt, idegen böngészős kérésre 403. A CORS nem hitelesítés: nem böngészős kliensek ellen a rate limitek, a Turnstile és a keretek védenek.
- **Shopify-keresés.**
  - Csak a már eleve érvényes rendelésnév kerül keresésre (`#` + `[A-Za-z0-9_-]`); a hibás bemenetet a rendszer nem „javítja ki” egy másik rendelés számára.
  - A rendelés nevének és e-mail-címének pontosan egyeznie kell.
  - A GraphQL-hibák nem számítanak sikernek, a címke `tagsAdd`-dal kerül fel, a sikertelen megjegyzés-írást a cron újrapróbálja.
- **Hibatűrés.**
  - Streamelt bájtkorlát (413) a kérés törzsére.
  - Kezeletlen hiba esetén is JSON a válasz, CORS-fejléccel.
  - A Shopify-szinkron és a belső értesítő a háttérben fut (`waitUntil`). Amit nem fejez be, azt a cron pótolja.
  - A Resend idempotencia-kulcsa a levél tartalmához kötött: ugyanaz a levél nem megy ki kétszer, a módosult levél pedig nem kap 409-et.
  - A kézbesítés **legalább egyszeri** (at-least-once). Ritkán előfordulhat duplikált levél: ha egy elfogadott küldés válasza elveszett, és az újrapróbált levél tartalma már eltér (pl. belső értesítő frissebb státusszal), vagy ha az újrapróbálás 24 órán túl történik (a Resend ennyi ideig őrzi a kulcsot). Egy duplikált elismervény vagy értesítő kisebb baj, mint egy elmaradt.
  - A cron futásonként legfeljebb 40 külső hívást indít (az ingyenes Workers-csomag határa alatt), és a hibái, a sikertelen adatbázis-írásokat is beleértve, a Cloudflare-ben is láthatók.
  - A keret miatt visszatartott elismervények a következő órás ablakig „parkolnak”, a sikertelen küldések fokozódó várakozással (5, 10, 20 perc … legfeljebb 6 óra) próbálkoznak újra. Így egy torlódott cím sem tarthatja fel a többi címzettet.

## Adatvédelem (GDPR)

- **Tárolt adatok:** név, e-mail, rendelésszám vagy azonosító, termékek, megjegyzés, iktatószám, időbélyegek, kézbesítési státuszok.
- **IP-cím:** nyersen nem tárolódik. Csak egy kulcsolt hash kerül a rekordba, ez pszeudonim adat, és **30 nap után törlődik**. A böngésző azonosítója (user agent) nem tárolódik.
- **Megőrzés:** a vállalkozás döntése. A `RETENTION_DAYS` beállítással automatikus törlés kapcsolható be (pl. a polgári jogi elévülés lejártával). Az adatkezelési tájékoztatóban szerepeltesd a Cloudflare-t és a Resendet adatfeldolgozóként.

## Üzemeltetés

- **Riasztások:** a belső e-mailek tárgyában a `[KÉZI TEENDŐ]` jelzi, hogy az ügyfél automatikus elismervénye késik, vagy végleg nem ment ki.
  - Végleges hibánál kézzel kell megküldeni.
  - A riasztás saját, újrapróbált állapottal rendelkezik (`alert_status`).
  - Ha a bolt sem érhető el e-mailben, a Worker naplójában `ALERT DELIVERY EXHAUSTED` sor jelenik meg.
- **Lekérdezés:**
  ```bash
  npx wrangler d1 execute online-elallas --remote --command \
    "SELECT reference_code, submitted_at_local, customer_email, order_number, customer_email_status, shopify_sync_status FROM withdrawals ORDER BY id DESC LIMIT 50"
  ```
- **Frissítés a kiadás előtti változatról:**
  1. Készíts mentést: `npx wrangler d1 export <DB> --remote --output=backup.sql`.
  2. Futtasd a frissítést: `npx wrangler d1 execute <DB> --remote --file=upgrade-from-v0.sql`.
  3. Telepítsd: `npx wrangler deploy`.

  A szkript a régi sémán és mintaadaton tesztelt.

## Fejlesztés és tesztek

```bash
node --test tests/                      # 57 teszt: egységtesztek + teljes Worker-folyamatok (D1 helyett node:sqlite) + frissítés
node scripts/update-tlds.mjs            # IANA TLD-lista frissítése (worker/src/tlds.js)
cd worker && npx wrangler dev           # helyi futtatás workerd-ben (helyi D1)
```

- **Lefedett esetek:**
  - CORS-előellenőrzés;
  - teljes folyamat;
  - IP-váltás;
  - idempotens ismétlés;
  - mentési hiba és iktatószám-ütközés;
  - lejárt és hamis token;
  - e-mail-keretek és replay;
  - Turnstile;
  - linkszűrés;
  - Resend-hiba, újrapróbálás és végleges riasztás;
  - visszatartott elismervény kiküldése, a blokkolt sorok parkolása, a fokozódó várakozás;
  - a riasztás újrapróbálása, megszakadt (az utolsó kísérletnél is) riasztás-foglalás;
  - a Shopify kimerülése nem zárja le a belső értesítőt;
  - Shopify-egyezés, GraphQL-hibák és injekció, a sikertelen megjegyzés újrapróbálása;
  - a cron hívási kerete és hibajelzése (lekérdezési és írási hibák);
  - maximális hosszúságú, több bájtos karakterekkel kitöltött űrlap;
  - frissítés a régi sémáról;
  - adattakarítás;
  - kezeletlen hibák.

  A folyamatot valódi workerd-ben (`wrangler dev`, helyi D1) is ellenőriztem, két párhuzamos megerősítéssel együtt.
- **CI:** Node 22 és 24, Wrangler dry-run csomagolás, Shopify Theme Check.

**Ismert korlát:** a Shopify Admin API-t és a Resendet a tesztek emulálják. Élesítés előtt egy valós teszt-rendeléssel ellenőrizd a teljes folyamatot.

---

## English summary

**Online withdrawal function for Shopify stores**, built for Hungarian law: Government Decree 45/2014 § 22 (1a)–(1c), implementing EU Directive 2023/2673 (Art. 11a of 2011/83/EU), applicable from 19 June 2026. It consists of a Cloudflare Worker, D1, Resend and a Shopify OS 2.0 theme section.

What it does:

- a server-enforced two-step flow with an explicit "Elállás megerősítése" button;
- atomic, idempotent recording in D1 before any e-mail is sent;
- a durable-medium acknowledgement containing the full declaration and the submission date and time, with retries, idempotency keys and a final-failure alert;
- a declaration is never rejected because of e-mail quotas;
- links are stripped from free text to prevent phishing;
- optional Turnstile, and optional exact Shopify order matching (tagged via `tagsAdd`);
- an always-visible "Elállás a szerződéstől" link section.

The UI and texts are in Hungarian. Not legal advice. License: MIT.
