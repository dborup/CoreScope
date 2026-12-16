module github.com/meshcore-analyzer/growthcard

go 1.22

require (
	// The area card's palette (#1030 M2): the same five theme keys, the
	// same shipped values and the same theme merge, so cmd/server resolves
	// one palette for both cards.
	github.com/meshcore-analyzer/areacard v0.0.0
	// The shared card primitives (#811 M1): fonts, canvas, colours, PNG.
	github.com/meshcore-analyzer/cardkit v0.0.0
	// Pinned at cardkit's versions (see internal/areacard/go.mod).
	golang.org/x/image v0.23.0 // indirect
	golang.org/x/text v0.21.0 // indirect
)

replace github.com/meshcore-analyzer/cardkit => ../cardkit

replace github.com/meshcore-analyzer/areacard => ../areacard
