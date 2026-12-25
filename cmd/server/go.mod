module github.com/corescope/server

go 1.26.0

require (
	github.com/gorilla/mux v1.8.1
	github.com/gorilla/websocket v1.5.3
	github.com/meshcore-analyzer/geofilter v0.0.0
	github.com/meshcore-analyzer/sigvalidate v0.0.0
	modernc.org/sqlite v1.42.2
)

replace github.com/meshcore-analyzer/geofilter => ../../internal/geofilter

replace github.com/meshcore-analyzer/sigvalidate => ../../internal/sigvalidate

require github.com/meshcore-analyzer/packetpath v0.0.0

replace github.com/meshcore-analyzer/packetpath => ../../internal/packetpath

require github.com/meshcore-analyzer/dbconfig v0.0.0

replace github.com/meshcore-analyzer/dbconfig => ../../internal/dbconfig

require github.com/meshcore-analyzer/perfio v0.0.0

replace github.com/meshcore-analyzer/perfio => ../../internal/perfio

require github.com/meshcore-analyzer/dbschema v0.0.0

replace github.com/meshcore-analyzer/dbschema => ../../internal/dbschema

require github.com/meshcore-analyzer/lora v0.0.0

require github.com/meshcore-analyzer/anomaly v0.0.0

replace github.com/meshcore-analyzer/anomaly => ../../internal/anomaly

replace github.com/meshcore-analyzer/lora => ../../internal/lora

require (
	github.com/dustin/go-humanize v1.0.1 // indirect
	github.com/google/uuid v1.6.0 // indirect
	github.com/mattn/go-isatty v0.0.20 // indirect
	github.com/ncruces/go-strftime v0.1.9 // indirect
	github.com/remyoudompheng/bigfft v0.0.0-20230129092748-24d4a6f8daec // indirect
	golang.org/x/image v0.23.0 // indirect
	golang.org/x/sys v0.48.0
	golang.org/x/text v0.42.0 // indirect
	modernc.org/libc v1.66.10 // indirect
	modernc.org/mathutil v1.7.1 // indirect
	modernc.org/memory v1.11.0 // indirect
)

require github.com/meshcore-analyzer/prunequeue v0.0.0

replace github.com/meshcore-analyzer/prunequeue => ../../internal/prunequeue

require (
	github.com/meshcore-analyzer/mbcapqueue v0.0.0
	golang.org/x/sync v0.23.0
)

replace github.com/meshcore-analyzer/mbcapqueue => ../../internal/mbcapqueue

require github.com/meshcore-analyzer/regions v0.0.0

replace github.com/meshcore-analyzer/regions => ../../internal/regions

require github.com/meshcore-analyzer/channelregistry v0.0.0

replace github.com/meshcore-analyzer/channelregistry => ../../internal/channelregistry

require github.com/meshcore-analyzer/brokerurl v0.0.0

replace github.com/meshcore-analyzer/brokerurl => ../../internal/brokerurl

require github.com/meshcore-analyzer/pprofbind v0.0.0

replace github.com/meshcore-analyzer/pprofbind => ../../internal/pprofbind

require github.com/meshcore-analyzer/dhm v0.0.0

replace github.com/meshcore-analyzer/dhm => ../../internal/dhm

require github.com/meshcore-analyzer/mastedb v0.0.0

replace github.com/meshcore-analyzer/mastedb => ../../internal/mastedb

// internal/profilecard (#727): the share-card renderer. It draws through
// internal/cardkit (#811 M1), which brings golang.org/x/image, pinned
// there at v0.23.0 to keep go 1.22, and golang.org/x/text.
require github.com/meshcore-analyzer/profilecard v0.0.0

replace github.com/meshcore-analyzer/profilecard => ../../internal/profilecard

// internal/nodecard (#811 M2): the node share-card renderer, served by
// GET /api/nodes/{pubkey}/card.png since #811 M3.
require github.com/meshcore-analyzer/nodecard v0.0.0

replace github.com/meshcore-analyzer/nodecard => ../../internal/nodecard

// internal/packetcard (#812 M1): the packet share-card renderer, served by
// GET /api/packets/{hash}/card.png since #812 M2.
require github.com/meshcore-analyzer/packetcard v0.0.0

replace github.com/meshcore-analyzer/packetcard => ../../internal/packetcard

// internal/areacard (#1030 M2): the DAGI area share-card renderer, served
// by area_card.go.
require github.com/meshcore-analyzer/areacard v0.0.0

replace github.com/meshcore-analyzer/areacard => ../../internal/areacard

// internal/growthcard (#1038 M4): the network-growth share-card renderer,
// served by growth_card.go. growth_card.go formats its preview text with
// cardkit.FmtCount, so cardkit is a direct requirement too.
require (
	github.com/meshcore-analyzer/cardkit v0.0.0
	github.com/meshcore-analyzer/growthcard v0.0.0
)

replace github.com/meshcore-analyzer/growthcard => ../../internal/growthcard

// internal/timelapse (#1038 M6): the network-growth timelapse GIF renderer,
// served by growth_timelapse.go.
require github.com/meshcore-analyzer/timelapse v0.0.0

replace github.com/meshcore-analyzer/timelapse => ../../internal/timelapse

require (
	github.com/fxamacker/cbor/v2 v2.9.4 // indirect
	github.com/go-viper/mapstructure/v2 v2.5.0 // indirect
	github.com/go-webauthn/x v0.3.1 // indirect
	github.com/golang-jwt/jwt/v5 v5.3.1 // indirect
	github.com/google/go-tpm v0.9.8 // indirect
	github.com/philhofer/fwd v1.2.0 // indirect
	github.com/tinylib/msgp v1.6.4 // indirect
	github.com/x448/float16 v0.8.4 // indirect
	golang.org/x/crypto v0.57.0 // indirect
	golang.org/x/exp v0.0.0-20250620022241-b7579e27df2b // indirect
)

replace github.com/meshcore-analyzer/cardkit => ../../internal/cardkit

require github.com/meshcore-analyzer/copdem v0.0.0

replace github.com/meshcore-analyzer/copdem => ../../internal/copdem

require github.com/meshcore-analyzer/heritage v0.0.0

replace github.com/meshcore-analyzer/heritage => ../../internal/heritage

require github.com/meshcore-analyzer/buildings v0.0.0

replace github.com/meshcore-analyzer/buildings => ../../internal/buildings

require github.com/meshcore-analyzer/skraafoto v0.0.0

replace github.com/meshcore-analyzer/skraafoto => ../../internal/skraafoto

require (
	github.com/go-webauthn/webauthn v0.18.2
	github.com/meshcore-analyzer/configkey v0.0.0
)

replace github.com/meshcore-analyzer/configkey => ../../internal/configkey

// internal/scopeguide (#1035): meshguide.dk's scope rules (vendored) and
// the neutral verdict, served by GET /api/nodes/{pubkey}/scope-check (M2).
require github.com/meshcore-analyzer/scopeguide v0.0.0

replace github.com/meshcore-analyzer/scopeguide => ../../internal/scopeguide

require github.com/meshcore-analyzer/gateway v0.0.0

replace github.com/meshcore-analyzer/gateway => ../../internal/gateway

require github.com/meshcore-analyzer/dagi v0.0.0

replace github.com/meshcore-analyzer/dagi => ../../internal/dagi

// internal/channel (#1326 M3c): the MAC check behind the meshguide usage
// counts (VerifyMAC; nothing is decrypted).
require github.com/meshcore-analyzer/channel v0.0.0

replace github.com/meshcore-analyzer/channel => ../../internal/channel
