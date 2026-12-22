module github.com/meshcore-analyzer/timelapse

go 1.22

require (
	// The area card's palette and map projection (#1030 M2), so the
	// timelapse and the area card draw one map the same way.
	github.com/meshcore-analyzer/areacard v0.0.0
	// The shared card primitives (#811 M1): fonts, canvas, colours.
	github.com/meshcore-analyzer/cardkit v0.0.0
	// Pinned at cardkit's versions (see internal/areacard/go.mod).
	golang.org/x/image v0.23.0 // indirect
	golang.org/x/text v0.21.0 // indirect
)

replace github.com/meshcore-analyzer/cardkit => ../cardkit

replace github.com/meshcore-analyzer/areacard => ../areacard
