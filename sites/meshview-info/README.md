# MeshView informationssider

Kilden til de syv selvstændige informationssider på meshview.dk. De ligger uden for
CoreScopes `public/` og deployes ikke automatisk.

| Fil her | Offentlig rute | Fil på webserveren |
| --- | --- | --- |
| index.html | /velkommen/ | velkommen/index.html |
| guider.html | /guider/ | guider/index.html |
| faq.html | /faq/ | faq/index.html |
| observer.html | /observer/ | observer/index.html |
| hardware.html | /hardware/ | hardware/index.html |
| radio.html | /radio/ | radio/index.html |
| vaerktoejer.html | /vaerktoejer/ | vaerktoejer/index.html |
| assets/ | /meshview-info-assets/ | meshview-info-assets/ |

Ruten uden afsluttende skråstreg (fx `/faq`) viderestiller til ruten med (`/faq/`).
Alle interne links skrives med skråstregen.

## Assets

HTML bruger `/meshview-info-assets/site.css`. Alle sider undtagen `/velkommen/` bruger
`/meshview-info-assets/nav-status.js` (LIVE-prikken i menuen), observer bruger desuden
`/meshview-info-assets/copy-commands.js`, og guider bruger
`/meshview-info-assets/guider.js` og miniaturerne i `assets/guider/`. Fonts hentes relativt til CSS-filen.

## Fra repo til site

Siderne serveres som statiske filer på ruterne ovenfor (skrivebeskyttet, uden om
CoreScopes `public/`). Vejen fra en rettelse til den er live:

1. Ret siden her, kør testene (se [Test](#test)), og åbn en PR. CI kører de samme tests.
2. Efter merge kopieres filerne manuelt til webserveren, og kun efter ejerens
   godkendelse: hver side som `index.html` i mappen med rutens navn, og `assets/`
   som `meshview-info-assets/` (se tabellen).
3. Før kopieringen: sammenlign serverens filer med de filer, der sidst blev deployet
   herfra (fx med sha256). Er de forskellige, er der rettet direkte på serveren. Stop,
   og kopiér først den rettelse tilbage hertil (se næste afsnit).
4. Efter kopieringen: tjek, at sider, scripts, fonts og CSS svarer med HTTP 200 og
   korrekt MIME-type.

Deploy aldrig HTML alene; `assets/` skal med. Kopiér ikke tests, `site-server.cjs`
eller denne README til webroden.

En ny side kræver også opsætning uden for dette repo (ruten på webserveren og sidens
cache-regler). Aftal det med ejeren.

## Rettelser direkte på serveren

En rettelse, der laves direkte på serveren, findes kun dér. Den skal kopieres tilbage
hertil i en PR, før næste deploy herfra. Ellers overskriver deployet rettelsen.

- Kopiér fra filerne på serveren, ikke fra den offentlige side. CDN'et indsætter selv et
  script i den HTML, der serveres, så den offentlige side er ikke byte-ens med filen.
- Læg filerne ind efter tabellen ovenfor, og ret testene, så de beskriver siderne, som de er.
- Skriv i PR'en, hvor filerne her afviger fra serveren, og hvorfor.

Sidst afstemt med serveren 2026-12-02: alle sider og assets svarede byte for byte til
serverens filer, bortset fra to rettelser, som den dag kun fandtes her:

- `faq.html` har `scroll-margin-top:180px` på `.faq-group` og `.faq-item` (130px på
  serveren), så et dybt link ikke lander under menuen på en smal telefon.
- `index.html` har `html { scroll-padding-top:110px; }` ved bredder op til 900 px (reglen
  findes ikke på serveren), så overskriften i guide-afsnittet ikke lander under menuen
  efter "Kom i gang".

## Menu og footer

Alle syv sider har samme topmenu og samme footer. `test-nav.cjs` har listerne og fejler,
hvis en side afviger:

- Menu: Live · Noder · Kom i gang · Guider · FAQ · Værktøjer, med logo til venstre og
  LIVE-prikken til højre. `/velkommen/` sætter selv prikken ud fra sine data; de andre sider
  bruger `assets/nav-status.js` (ét kald til `/api/health` ved indlæsning og derefter ét
  i minuttet, mens fanen er synlig).
- Footer: MeshCore · Guider · Bliv observer · FAQ · Status · MeshGuide · Wiki · Kontakt.
  De to links til GitHub-repoerne blev fjernet 2026-12-01 og skal ikke tilbage.
- Egne sider og visninger i appen åbner i samme fane. Andre sites åbner i ny fane med
  `rel="noopener"`; statussiden er MeshViews egen og åbner i samme fane.
- "Kom i gang" går til guide-afsnittet på `/velkommen/`. Siden ruller derhen og fjerner
  `#guide` fra adressen igen. Op til 900 px ombrydes menuen og bliver op til 170 px høj;
  `scroll-padding-top` på `html` holder afsnittets overskrift fri af den. Brug ikke
  `scroll-margin-top` på afsnittet i stedet: panelerne lige over henter data, efter siden
  har rullet, og så flytter afsnittet sig op under menuen igen.

## Værktøjer (/vaerktoejer/)

`vaerktoejer.html` er kun værktøjernes oversigtsside. Signal Tester, som den linker til,
er et tredjepartsprojekt. Det ligger ved siden af oversigtssiden på serveren og er ikke
en del af dette repo. En deploy af oversigtssiden må derfor kun erstatte den ene
`index.html`, aldrig hele mappen.

## Test

Fra repoet, med Playwright tilgængelig:

```sh
bash scripts/run-info-site-tests.sh
```

Scriptet kører alle `test-*.cjs` og `test-*.js` i denne mappe (CI bruger det samme).
De kan også køres enkeltvis:

```sh
node sites/meshview-info/test-copy-commands.js
node sites/meshview-info/test-nav-status.js
node sites/meshview-info/test-xss.cjs
node sites/meshview-info/test-mobile.cjs
node sites/meshview-info/test-guider.cjs
node sites/meshview-info/test-faq.cjs
node sites/meshview-info/test-nav.cjs
```

Browser-testene starter og lukker selv en lokal server på en ledig loopback-port
(`site-server.cjs`, som også har listen over sider), bruger syntetiske API-data og
blokerer eksterne browserrequests. En ny side skal ind i listen i `site-server.cjs`;
så tester mobil-, menu-, guider- og FAQ-testen den også. Mobiltesten tester
Chromium ved 320/375/390/768/1280 px. `SCREENSHOT_DIR` kan sættes for billeder.
Det er ikke en test på fysisk iPhone/Safari eller af produktionens API-data.

## Videoguider (/guider)

Hver guide er et kort i `guider.html` med `data-youtube=""`. Når videoen er lagt
på YouTube, sættes dens 11-tegns id (fx `data-youtube="dQw4w9WgXcQ"`). Et kort
uden gyldigt id vises som "Video på vej" og kan ikke afspilles.

Afspilning sker først ved klik: `assets/guider.js` skifter miniaturen ud med en
`youtube-nocookie.com`-afspiller. Før klikket hentes intet fra YouTube;
miniaturerne ligger lokalt i `assets/guider/` (640×360 jpg, taget fra videoen).
Ny guide: læg miniaturen i `assets/guider/`, kopiér et kort, og link til den
matchende side i `docs/user-guide/`.

## FAQ (/faq)

Hvert spørgsmål er et `<details class="faq-item" id="…">` i en gruppe. `id` er
det dybe link (fx `/faq/#skjul-node`), som åbner svaret; ændr ikke et id, der
allerede er linket til. Hvert svar får automatisk et "Kopiér link til svaret"-link,
og adressen følger det spørgsmål, der er åbent. `scroll-margin-top` på `.faq-group`
og `.faq-item` skal være større end menuens højde på en smal telefon (testen måler
ved 320, 375 og 390 px); ellers lander et dybt link under menuen. Svarene om data og privatliv skal passe med serverens
indstillinger (`retention` inkl. `nodeChangeDays` og `inactiveNodeDays`, `healthThresholds`, `hiddenNamePrefixes`, kanalnøgler); ret dem, når
indstillingerne ændres.

## Fonts

Uændrede TTF-filer hentet 2026-09-16 fra google/fonts, med OFL-licenser:

- https://github.com/google/fonts/tree/main/ofl/syne
- https://github.com/google/fonts/tree/main/ofl/sharetechmono

Begge serveres lokalt med `font-display: swap`; ingen Google Fonts requests.

## Indholdskontrol 2026-09-16

- [MeshCore CLI](https://github.com/meshcore-dev/MeshCore/blob/main/docs/cli_commands.md)
  og [CommonCLI.cpp](https://github.com/meshcore-dev/MeshCore/blob/main/src/helpers/CommonCLI.cpp):
  kontrolleret hash-mode 1 = 2 byte, loop-detect, delay-parametre og advert-intervaller.
  Lokale værdier er ikke firmwaredefaults. Scopeteksten er rettet: regioner
  kan begrænse flood-videresendelse; wildcard gælder unscoped trafik.
- Frekvens 869.618, BW 62.5, SF8, CR8 og den lokale delay-tabel er bevaret,
  men er ikke uafhængigt bekræftet som aktuelle for hele Danmark.
  Formuleringer om landsdækkende garanti og obligatorisk uges indlæring er fjernet.
- [T096](https://heltec.org/project/t096/): nRF52840/SX1262/GNSS bekræftet.
  Den ubekræftede specifikke 0.96-tommer-skærmpåstand er fjernet.
- [Wireless Tracker V2](https://heltec.org/project/wireless-tracker-v2/): ESP32-S3/SX1262/GNSS bekræftet.
- [L1](https://wiki.seeedstudio.com/wio_tracker_l1_node/) og
  [P1-Pro](https://www.seeedstudio.com/SenseCAP-Solar-Node-P1-Pro-for-Meshtastic-LoRa-p-6412.html):
  nRF52840/SX1262 bekræftet. Produktlinks går nu til producentens MeshCore-varianter.
- [Station-salgssiden](https://store.bqvoy.com/product/mesh-device-station-edition/)
  er omlagt fra G2 til G3. Modellerne må ikke forveksles; guiden har nu en note.
- Eksterne hardware/radio-links returnerede HTTP 200, bortset fra
  meshguide.dk som returnerede 455 til automatisk curl. Linket er bevaret;
  adgang i almindelig browser skal bekræftes før publicering.
- Ingen fysisk hardwaretest, købstest eller fuld firmwarekompatibilitetstest
  af hver model. Uunderbyggede generelle batteri-/test-/popularitetspåstande er nedtonet.

Ændret siden kontrollen (2026-11-29 og 2026-12-01):

- Radio-siden viser nu kun grundindstillingerne (frekvens, BW, SF, CR og
  `path.hash.mode`). Delay-tabellen og rækkerne om adverts, agc, multi.acks, rxdelay,
  loop.detect og txdelay er fjernet; de følger den fælles danske anbefaling på
  meshguide.dk, som siden linker til.
- Hardware-kortene for Heltec V3/V4, T-Beam, RAK4631 og Station G2 linker til
  produktsider. Station G2 linker til producentens wiki, fordi salgssiden nu viser G3.
- Siderne linker til wiki.meshnet.dk for uddybning.

## HTML-injektion i API-visning

Den oprindelige forside interpolerede API-felter direkte i `innerHTML`.
En isoleret Chromium-regression med syntetiske felter reproducerede
HTML-injektion og eksekvering af en ufarlig lokal testmarkør. Testen har
blokeret netværk og blev ikke kørt på produktion. Ingest/API-kædens mulighed
for at levere et angriberstyret payload er ikke undersøgt, og der er ingen
konklusion om faktisk misbrug.

Regressionen dækker navne, fallbackfelter, role-attribut, numeriske felter,
bevarelse af bogstavelig tekst og normal formatering i de tre renderere.
Rettelsen HTML-escaper tekst, begrænser rolleklasser til kendte værdier og
normaliserer numeriske felter før interpolation. De eksisterende API-kald
og maksimumantal viste rækker er uændrede. Rettelsen er publiceret:
regressionstesten består mod den forside, der lå på serveren 2026-12-02.
