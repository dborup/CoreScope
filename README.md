# CoreScope for MeshView

[![CI](https://github.com/dborup/CoreScope/actions/workflows/deploy.yml/badge.svg?branch=master)](https://github.com/dborup/CoreScope/actions/workflows/deploy.yml)

This repository contains the CoreScope fork used by MeshView, a community service for exploring the Danish MeshCore network. It builds on the [upstream CoreScope project](https://github.com/Kpa-clawbot/CoreScope) with changes maintained for MeshView.

**Explore MeshView:** [meshview.dk](https://meshview.dk) · [API documentation](https://meshview.dk/api/docs) · [OpenAPI specification](https://meshview.dk/api/spec)

CoreScope collects MeshCore packets from MQTT brokers, decodes them, and presents a web interface with live packet feeds, maps, channel messages, packet tracing, and node analytics. MeshView is the hosted service; this repository contains the software you can also run on your own infrastructure.

Many of the MeshView additions use Danish public data (terrain, administrative areas, aerial photos). They are optional: each one is off until the operator turns it on in `config.json`, and several need a free key from the Danish data agencies. See [Danish map features](#danish-map-features-optional) below.

## Features

The screenshots below are examples inherited from upstream CoreScope. They illustrate the software's features and may differ from the current MeshView interface and data.

### Live Trace Map

Watch packet routes on an animated map, or use the VCR controls to replay recorded activity and move through the timeline. **Follow a packet** replays how one packet spread across the mesh. Optional **Moments** cards point out notable events, such as a node back online or a record distance ([docs/user-guide/moments.md](docs/user-guide/moments.md)). Packets can be coloured by scope and filtered by area.

**TV mode** builds a kiosk link (`#/live?kiosk=1`) for a wall screen or TV: a full-screen map with large number tiles and an optional tour of configured areas. The operator can set defaults for all kiosk screens ([kiosk preset](docs/CUSTOMIZATION.md#live-kiosk-preset-operator-configjson)).

![Upstream CoreScope example: live VCR playback](docs/screenshots/MeshVCR.gif)

### Packet Feed

Filter the packet stream with a Wireshark-style filter language, save filters, inspect individual bytes, resize table columns, and focus on your own nodes. Filter by observer, region, configured area or Danish administrative area.

![Upstream CoreScope example: packets view](docs/screenshots/packets1.png)

### Network Overview

Explore node counts, packet volume, and observer coverage.

![Upstream CoreScope example: network overview](docs/screenshots/mesh-overview.png)

### Node Pages

Inspect a node's activity, packet types, SNR, hop counts, neighbouring nodes, and activity over time. A node's **Reach** page maps its two-way radio links and ranks it against the rest of the network. Repeater and room server pages also show:

- observed advert intervals;
- the scopes [meshguide.dk](https://meshguide.dk) recommends where the node stands (information only);
- the owner's station data, when set (see [Owner accounts and station data](#owner-accounts-and-station-data)).

On My Mesh, a claimed repeater or room server can also be checked against recommended advert settings, with the CLI command to fix a deviation (`nodes.recommendedAdverts`, off by default).

![Upstream CoreScope example: node analytics](docs/screenshots/node-analytics.png)

### Channel Messages

Read decoded group messages when the corresponding channel keys are available. Hashtag channel keys can be derived automatically. Visitors can add their own channel keys in the browser, where they are decrypted locally and never sent to the server. When the operator enables it, visitors can also suggest public hashtag channels for review ([docs/user-guide/channels.md](docs/user-guide/channels.md)).

![Upstream CoreScope example: channels](docs/screenshots/channels1.png)

### Mobile Interface

Use touch controls, mobile navigation, and the compact playback controls on a phone.

<img src="docs/screenshots/Live-view-iOS.png" alt="Upstream CoreScope example: live view on a phone" width="300">

### Analytics

The Analytics page has tabs for overview, RF and signal, topology, channels, hash sizes and hash collisions, route patterns, nodes, your own repeaters, repeater metrics, distance, the neighbour graph, RF health, clock health, roles, advert intervals, scopes (including a scope audit), foreign traffic, wardriving, configured areas, and a prefix tool. Two tabs summarise the owners' station data: **Hardware** (ESP32, nRF52 and other devices by role) and **Power cut** (which stations keep running when the mains fails). See [docs/user-guide/analytics.md](docs/user-guide/analytics.md).

### Danish Administrative Areas (DAGI)

Pick a kommune, landsdel, region or postnummer to filter the Nodes, Packets, Map, Live and Analytics pages. With an area selected, the **Areas (DAGI)** analytics tab shows an overview of that area, compares areas (for example by repeater density), and can colour every area on a map by the chosen measure. A **Share** button hands out a link to the selected area. The boundaries are embedded in the server (`dagi.enabled`, on by default). See [docs/user-guide/area-filter.md](docs/user-guide/area-filter.md#danish-areas-dagi).

### Maps, Terrain and Reach

- **Danish base maps:** Skærmkort, Natur- og Friluftskort and a spring orthophoto, besides the OpenStreetMap defaults and other optional tile providers.
- **Terrain overlays** from Danmarks Højdemodel (DHM): hillshade of the terrain and of the surface, contour lines, and colour by elevation ([docs/user-guide/map.md](docs/user-guide/map.md#height-model-layers)).
- **Terrain profile** between two nodes or map points, with line of sight, Fresnel clearance, buildings and the owners' antenna heights. Profiles that cross into Germany or Sweden can optionally be filled with Copernicus terrain data ([below](#cross-border-terrain-profiles-optional)). See [docs/user-guide/terrain-profile.md](docs/user-guide/terrain-profile.md).
- **Predicted reach:** pick a node or a map point and see where a radio there is predicted to be heard, shaded by signal margin.
- **Skråfoto:** oblique aerial photos of a node's site or a map point, from four directions and straight down.
- **Antenna sites** from Mastedatabasen, with a hint when a cellular transmitter close by may desensitise an 868 MHz receiver.
- **Protected ancient monuments** and their protection zones, with a warning on the terrain profile ([docs/user-guide/ancient-monuments.md](docs/user-guide/ancient-monuments.md)).

The Danish layers and services cover Denmark only and are off by default. See [Danish map features](#danish-map-features-optional) for the keys they need.

### Owner Accounts and Station Data

Node owners can sign in with their companion radio: no password and no e-mail. Either the companion signs a one-time challenge over Bluetooth or USB (Chrome, Edge and Brave), or the owner puts a short code in the companion's name and sends a flood advert (any browser). Signed in, an owner's **My Mesh** list follows them to every device, and they can link the repeaters and room servers they run to their account.

Owners of a linked node can set its station data: hardware, antenna type, gain and direction, installation, power sources, TX power, cable loss and an optional public contact. Changes take effect at once. The values appear in the node's **Station** block and are used by the terrain profile and predicted reach. Owners can also prove their antenna height with a code in the node's name; a height proven this way waits for an administrator unless the operator turns on `antennaClaims.autoApproveProven`.

Accounts and station data are off by default (`accounts`, `antennaClaims`). See [docs/user-guide/owner-account.md](docs/user-guide/owner-account.md) and [docs/user-guide/antenna-height-claims.md](docs/user-guide/antenna-height-claims.md).

### Share Links and Link Previews

Links to a node, a packet, a packet's path, a terrain profile or a Danish area can be shared as `/p?…` links. Pasted into a chat service, they show a 1200×630 preview card drawn by the server; opened in a browser, they go straight to the page. Each link type is off by default. See [docs/share-previews.md](docs/share-previews.md) and [docs/node-share-previews.md](docs/node-share-previews.md).

### Privacy and Hidden Nodes

An owner can hide a node from the dashboard by renaming it to start with `🚫` (`hiddenNamePrefixes`) and sending an advert. A hidden node is left out of the node list, search and node page, its adverts are not served, and it is not named in the paths of the packets it relayed. One exception: Analytics → Requests names it, so nobody can hide how much they ask other people's nodes for. Renamed back, it is shown again. Hiding is not deleting: the adverts are still sent on the radio. See [Hidden nodes](docs/user-guide/configuration.md#hidden-nodes).

The operator can also publish a fixed privacy notice at `#/privacy` (`privacy.enabled`, off by default).

### More Tools

- **Node directory**: search nodes, inspect their roles, view adverts, and open node details.
- **Packet tracing**: follow packets across observers with SNR and RSSI measurements.
- **Observers**: health, packet counts, airtime, neighbours, and side-by-side comparison of two observers.
- **Regions**: the observed relay footprint of each scope ([docs/regions-observed.md](docs/regions-observed.md)).
- **Tools page**: new nodes, node changes, a network digest, position-fix gaps, suspicious GPS positions, the path inspector, the trace viewer, observer neighbours, and Ping Scores.
- **Mobile RX coverage**: a coverage map built from what mobile companions hear, when enabled ([docs/client-rx-coverage.md](docs/client-rx-coverage.md)).
- **Multiple MQTT sources**: collect data from several brokers with source-specific region filters.
- **Themes and customization**: choose light or dark mode, adjust the interface, and export theme settings ([docs/CUSTOMIZATION.md](docs/CUSTOMIZATION.md)).
- **Shareable views**: tabs, filters and selections are kept in the URL, so you can link directly to nodes, packets, channels, and filtered views.

## Run Your Own Instance

### Build This Fork

You need Git and Docker. Build the image from this repository to run the MeshView fork:

```bash
git clone --branch master https://github.com/dborup/CoreScope.git
cd CoreScope
docker build -t corescope-meshview:local .
```

The `corescope-meshview:local` tag is created on your machine. The published `ghcr.io/kpa-clawbot/corescope` images belong to upstream CoreScope.

### Configure a Local Instance

The container can start with its built-in defaults. To configure the MQTT source explicitly, create a data directory and save the following as `data/config.json`. This example uses the broker included in the container and contains no MeshView deployment settings.

```bash
mkdir -p data
```

```json
{
  "mqttSources": [
    {
      "name": "local",
      "broker": "mqtt://localhost:1883",
      "topics": ["meshcore/#"]
    }
  ]
}
```

Start the container from the repository root:

```bash
docker run -d --name corescope-meshview \
  --restart=unless-stopped \
  -p 127.0.0.1:8080:80 \
  -p 127.0.0.1:1883:1883 \
  -e DISABLE_MOSQUITTO=false \
  --mount "type=bind,source=$(pwd)/data,target=/app/data" \
  corescope-meshview:local
```

Open [http://localhost:8080](http://localhost:8080). The included Caddy proxy forwards HTTP requests to the Go server. The database and configuration persist in `./data`; packets appear once an observer publishes to the local MQTT broker.

This example exposes HTTP and MQTT on the Docker host's loopback interface. The included broker is opt-in, which is what `-e DISABLE_MOSQUITTO=false` does; a publisher on that host can then connect to `mqtt://localhost:1883`. To collect from an external broker, replace `mqttSources` with that broker's connection settings, drop `-e DISABLE_MOSQUITTO=false` and the MQTT port mapping, and recreate the container.

```bash
docker logs -f corescope-meshview
docker restart corescope-meshview
```

For a public deployment, configure your domain and HTTPS using Caddy or your own reverse proxy. The included broker allows anonymous connections; configure broker authentication before exposing it beyond the host. Owner accounts need HTTPS (or localhost), because the session cookie is `Secure`. See [deployment documentation](docs/deployment.md) for the available components and options, using the locally built image above for this fork.

### Configuration Reference

The container reads `config.json` from the directory mounted at `/app/data`. [config.example.json](config.example.json) documents every setting, with a `_comment` beside most blocks; [docs/user-guide/configuration.md](docs/user-guide/configuration.md) explains the common ones. Adapt individual settings to your own network: the example file also contains upstream example brokers, areas and geographic filters.

| Setting | Purpose |
|---------|---------|
| `mqttSources` | MQTT brokers, subscriptions, credentials, and optional `iataFilter` values. |
| `channelKeys` | Keys for channels you want to decode. Hashtag channel keys can be derived automatically. |
| `branding` | Instance name, tagline, logo, and related links. Set `branding.publicBaseUrl` when you enable share-link previews. |
| `areas` | Named map areas (polygons or bounding boxes) for the area filter, area tabs and kiosk tours. |
| `hiddenNamePrefixes` | Name prefixes that hide a node (default `🚫`). |
| `packetStore.maxMemoryMB` | Estimated in-memory packet-store budget; total process memory also includes other allocations. |
| `packetStore.retentionHours` | Packet history retained in memory. |
| `retention.packetDays` | Packet retention in SQLite, managed by the ingestor. |
| `retention.channelDays` | Optional longer SQLite retention for channel messages, managed by the ingestor. Takes effect only when greater than `retention.packetDays`; `0` = channel messages follow `packetDays`. |
| `apiKey` | Key for protected administration endpoints. Omit it to leave those endpoints disabled; use a unique strong key if you enable them. Owner accounts and antenna claims also need a strong key. |
| `accounts`, `antennaClaims` | Owner accounts, station data and antenna height claims. Off by default. |
| `map`, `share`, `dagi` | Danish map features, share-link previews and DAGI areas; see below. |
| `kiosk`, `moments` | Defaults for Live TV/kiosk screens, and Live Moments. |

The standard container starts the server on internal port `3000` with database `/app/data/meshcore.db`; change the host-facing Docker port mapping to choose a different external port. If you set `DISABLE_CADDY=true`, publish internal port `3000` instead of `80` and let your own reverse proxy handle HTTP/HTTPS.

When running the Go binaries directly, use the server's `-port` and `-db` flags for explicit overrides. The server uses `DB_PATH` only when `dbPath` is absent from its configuration; `PORT` is not a server configuration override. `GOMEMLIMIT` and the `runtime` settings control the Go runtime's soft memory limit separately from the packet-store budget.

### Danish Map Features (Optional)

The map features above call Danish public services. Each is switched on in the `map` block of `config.json`, and `config.example.json` documents its limits, caches and rate limits.

| Feature | Setting | Needs |
|---------|---------|-------|
| DHM overlays, terrain profile, colour by elevation, orthophoto, buildings | `map.dhm`, plus `map.dhm.ortho.enabled` for the orthophoto and `map.dhm.profile.buildings.enabled` for buildings | A Datafordeleren API key in `map.datafordeler.apiKey` (server only, never sent to browsers). |
| Exaggerated hillshade, Skråfoto search | `map.dhm.layer`, `map.skraafoto` | A Dataforsyningen token in `map.dhm.token` (server only). |
| Predicted reach | `map.coverage.enabled` | Terrain: `map.dhm`, or the cross-border fill. |
| Antenna sites (Mastedatabasen) | `map.masts` | Nothing. |
| Protected ancient monuments | `map.heritage` | Nothing. |
| Skærmkort base map | `map.tiles.providers.datafordeler` | A separate Datafordeleren key, which is sent to browsers. |
| Natur- og Friluftskort base map | `map.tiles.providers.dataforsyningen` | A separate Dataforsyningen token, which is sent to browsers. |

Datafordeleren keys are created in Datafordeler Administration, and Dataforsyningen tokens on [dataforsyningen.dk](https://dataforsyningen.dk). Never reuse a server-only key for a base map: the server refuses to send a value that contains one of its own keys to browsers.

### Cross-Border Terrain Profiles (Optional)

The Map page's path profile uses Danmarks Højdemodel (`map.dhm`), which covers Denmark only, so a path into Germany or across Øresund is partial with no verdict. Setting `map.dhm.profile.foreignFill.enabled` fills the samples DHM does not cover from [Copernicus DEM GLO-30](https://registry.opendata.aws/copernicus-dem/), and the profile gets a verdict on the mixed terrain model. Predicted reach uses the same fill. See `map.dhm.profile.foreignFill` in [config.example.json](config.example.json) for the limits.

- **Off by default.** When on, the server sends anonymous HTTPS range requests to the AWS Open Data bucket `copernicus-dem-30m` (no token, no account): one header read per 1° tile and one read per block, about 6.4 MB for a cold 80 km profile from Copenhagen into Skåne. No client data is sent, but the bucket sees which tiles and byte ranges are read, which reveals the coarse area being profiled.
- **Coarser, surface-influenced data abroad.** GLO-30 is a ~30 m surface model: forests and towns read high, which can only make a verdict more pessimistic. A mixed profile has no surface (DSM) verdict. GLO-30 heights (EGM2008) are not adjusted to DHM's (DVR90); the step at the border is sub-metre.
- **Scope.** Only profiles with at least one DHM sample are filled, with at most 16 upstream calls each (falling back to the ½ overview, ~60 m). With the 80 km path limit, Sweden and Germany are in reach, and Norway and Poland effectively are not. If the fill fails, the profile stays partial with no verdict.

## Architecture

```text
MeshCore observers
        │
        ▼
MQTT broker(s) ──► Go ingestor ──► SQLite database
                                         │
                                         ▼
                                  Go HTTP server
                                ┌────────┴────────┐
                                │                 │
                          REST + static UI    WebSocket
                                │                 │
                                └────────┬────────┘
                                         ▼
                                Caddy / reverse proxy
                                         │
                                         ▼
                                      Browser
```

The ingestor owns packet ingestion, decoding, database migrations, and retention, and it makes every database write. The HTTP server opens SQLite read-only, maintains an indexed packet store with configurable memory and time limits, and polls for new data to broadcast over WebSocket. Responses use a combination of in-memory data, cached analytics, and SQLite queries; older packet windows can fall back to SQLite. Map services that need a key are reached through the server, which caches the answers and never sends its keys to browsers.

The frontend is plain HTML, CSS, and JavaScript served directly by Go, with no frontend build step. The Docker image runs the Go server and ingestor under supervisord and includes Mosquitto and Caddy as optional services.

Memory use and query latency depend on the dataset, enabled analytics, retention settings, and host. Tune the packet-store and runtime memory settings for your deployment rather than treating historical benchmark figures as guarantees for MeshView or other instances.

## Connect Observers

Configure a MeshCore observer and a compatible MQTT publisher, such as [meshcoretomqtt](https://github.com/Cisien/meshcoretomqtt), following that publisher's setup instructions. Point it at your broker and choose the appropriate IATA region code. Packet topics use the form `meshcore/{IATA}/{PUBKEY}/packets`; the `meshcore/#` subscription in the example above also receives related status topics.

## Project Structure

```text
CoreScope/
├── cmd/
│   ├── server/              # Read-only SQLite access, REST API, WebSocket, static UI
│   ├── ingestor/            # MQTT ingestion, decoding, SQLite writes and migrations
│   ├── decrypt/             # Channel decryption CLI
│   ├── migrate/             # Database migration CLI, also used for test fixtures
│   ├── smoke/               # Manual check of the external map services' request shapes
│   └── anomaly/             # Experimental offline analysis tool, not in the image
├── internal/                # Shared Go packages (each its own module)
├── public/                  # HTML, CSS, and vanilla JavaScript
├── docs/                    # User guide, configuration, deployment, and API notes
├── proto/                   # Protocol buffer definitions
├── docker/                  # Supervisor, Mosquitto, Caddy, and entrypoint configuration
├── Dockerfile               # Go build and Alpine runtime image
├── config.example.json      # Configuration reference with upstream examples
├── ops/                     # Optional operator scripts (meshguide.dk area sync)
├── sites/                   # Source of the static MeshView information pages
├── test-fixtures/           # Database fixtures for local and CI browser tests
├── test-*.js                # Frontend unit and browser tests
├── scripts/                 # Test, coverage, data-build, and maintenance scripts
└── tools/                   # Development utilities
```

## Development and Tests

Use Go 1.26 or newer (CI and the Docker image use Go 1.27.1) and Node.js 22 for the frontend tests, as in CI. Run these commands from the repository root:

```bash
# Go backend; each command leaves the shell in the repository root.
(cd cmd/server && go build ./... && go test ./...)
(cd cmd/ingestor && go build ./... && go test ./...)

# Each package under internal/ is its own Go module, for example:
(cd internal/dhm && go test ./...)

# Frontend unit tests: a quick subset, then every unit file that needs no server.
npm run test:unit
sh test-all.sh
```

`test-all.sh` runs every JavaScript unit test that needs no server; `npm test` runs the same list with a coverage report. The full server test suite is large: CI splits it into shards ([AGENTS.md](AGENTS.md#go-server-test-shards-ci)).

Browser tests need Chromium and a running local Go server with a populated test database. For the fixture preparation, migrations, and server startup used by CI, see [.github/workflows/deploy.yml](.github/workflows/deploy.yml). Run browser tests against a local test instance, not the public MeshView service:

```bash
npm ci
npx playwright install chromium
BASE_URL=http://localhost:3000 node test-e2e-playwright.js
```

Set `BASE_URL` to your local test server's port, or set `CHROMIUM_PATH` if using an existing Chromium installation. The CI workflow runs many more browser suites beyond this entry point, split into shards.

The [CI workflow for this fork](https://github.com/dborup/CoreScope/actions/workflows/deploy.yml) runs tests and builds the container image locally in CI. Registry publishing, release uploads, deployment, and badge-file commits are restricted to the upstream repository by the workflow guards.

## Contributing and Upstream

Open issues and pull requests in [dborup/CoreScope](https://github.com/dborup/CoreScope). Read [AGENTS.md](AGENTS.md) for the project's development conventions and validation requirements.

CoreScope was developed in the [upstream Kpa-clawbot/CoreScope project](https://github.com/Kpa-clawbot/CoreScope). This fork retains that history and attribution while maintaining changes for MeshView. MeshCore firmware is developed separately at [meshcore-dev/MeshCore](https://github.com/meshcore-dev/MeshCore).

## License

[GPL-3.0-or-later](LICENSE).

The data sources below are used under their own terms. The app shows each credit where the data appears.

### Elevation Data

Terrain profiles, predicted reach, the hillshade and contour overlays and colour by elevation use Danmarks Højdemodel: "Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel, CC BY 4.0" (derived views add "— data bearbejdet"). With the optional cross-border fill they also use Copernicus DEM GLO-30. A profile with filled samples carries the notice "produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved" ([Copernicus DEM licence](https://documentation.dataspace.copernicus.eu/APIs/SentinelHub/Data/DEM/resources/license/License-COPDEM-30.pdf)).

The organisations in charge of the Copernicus programme by law or by delegation do not incur any liability for any use of the Copernicus WorldDEM-30.

### Map Data

The terrain profile's coverage gate (Danish land and sea) and the Denmark outline in the link-preview image are derived from Topografisk Landpolygon: "Indeholder data fra Klimadatastyrelsen, Topografisk Landpolygon, november 2026" ([Vilkår for brug af frie geografiske data](https://www.sdfe.dk/Media/638052180760639799/)).

The kommune, landsdel, region and postnummer boundaries in `internal/dagi/dagi/` are simplified from DAGI (Danmarks Administrative Geografiske Inddeling), generation 271, downloaded 2026-11-26: "Indeholder data fra Klimadatastyrelsen, DAGI, november 2026, CC BY 4.0 — data bearbejdet" ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), [Vilkår for brug af data](https://dataforsyningen.dk/terms)). `scripts/build-dagi.py` makes them from the GeoPackage download. The area preview cards draw the neighbouring countries from [Natural Earth](https://www.naturalearthdata.com/) (public domain), credited "Made with Natural Earth".

The optional Danish map layers carry these credits:

- Skærmkort: "Indeholder data fra Klimadatastyrelsen og GeoDanmark, Skærmkort, CC BY 4.0".
- Natur- og Friluftskort: "Indeholder data fra Klimadatastyrelsen, Natur- og Friluftskort, CC BY 4.0".
- Orthophoto: "Indeholder data fra GeoDanmark (@geodanmark), Ortofoto forår, CC BY 4.0".
- Buildings in the terrain profile: "Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel og GeoDanmark Vektor – Bygning (GeoDanmark, @geodanmark), CC BY 4.0 — data bearbejdet".
- Skråfoto: "Klimadatastyrelsen, Skråfotos, CC BY 4.0".
- Antenna sites: "Antenna positions: Mastedatabasen, Digitaliseringsstyrelsen (CC0)".
- Protected ancient monuments: "© Slots- og Kulturstyrelsen".

OpenStreetMap and the other optional tile providers show their own credits on the map.

### Other Data

- The recommended scopes use an unmodified copy of the [meshguide.dk](https://github.com/twinoak/meshguide.dk) scope engine and region data, under the WTFPL v2 ([internal/scopeguide/meshguide/README.md](internal/scopeguide/meshguide/README.md)).
- The station hardware catalogue is generated from the device list of the official MeshCore web flasher ([internal/channelregistry/hardware/README.md](internal/channelregistry/hardware/README.md)).
