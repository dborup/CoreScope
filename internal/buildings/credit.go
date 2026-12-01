package buildings

import (
	"strings"

	"github.com/meshcore-analyzer/dhm"
)

// The credit of the footprints (#730 research §4, coordinator decision
// 4; #1065 M5). Since #1065 they come straight from GeoDanmark Vektor's
// buildings on Datafordeleren, CC BY 4.0 like DHM; GeoDanmark asks to be
// credited as @geodanmark with a link to its terms (#1065 M0 §4). The
// handle is text only, never a link to an account.
const (
	// DatasetName is the dataset the footprints come from; DatasetURL is
	// its product page on Datafordeleren (the old Dataforsyningen page,
	// data/2677, is a 404).
	DatasetName = "GeoDanmark Vektor – Bygning"
	DatasetURL  = "https://datafordeler.dk/dataoversigt/geodanmark-vektor/"
	// Source is the dataset's own source, credited by its Handle, with
	// SourceTermsURL as the link GeoDanmark's terms ask for.
	Source         = "GeoDanmark"
	SourceHandle   = "@geodanmark"
	SourceTermsURL = "https://www.geodanmark.dk/home/vejledninger/vilkaar-for-data-anvendelse/"
)

// AttributionDerived is the credit of a terrain profile whose surface was
// classified with the footprints: dhm.AttributionDerived, naming the
// footprints and their source after DHM. Every other word is DHM's own
// credit, so the two cannot drift apart:
//
//	Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel og GeoDanmark Vektor – Bygning (GeoDanmark, @geodanmark), CC BY 4.0 — data bearbejdet
var AttributionDerived = strings.Replace(dhm.AttributionDerived, dhm.DatasetName,
	dhm.DatasetName+" og "+DatasetName+" ("+Source+", "+SourceHandle+")", 1)
