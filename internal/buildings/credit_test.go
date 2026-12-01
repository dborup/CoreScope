package buildings

import (
	"strings"
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// TestAttributionDerived (#730 M2, #1065 M5): the profile's credit with the
// footprints is the coordinator's line, word for word, built from DHM's
// own credit; it is plain text, and the handle is no link.
func TestAttributionDerived(t *testing.T) {
	const want = "Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel og GeoDanmark Vektor – Bygning (GeoDanmark, @geodanmark), CC BY 4.0 — data bearbejdet"
	if AttributionDerived != want {
		t.Fatalf("AttributionDerived = %q, want %q", AttributionDerived, want)
	}
	head, tail, ok := strings.Cut(dhm.AttributionDerived, dhm.DatasetName)
	if !ok || !strings.HasPrefix(AttributionDerived, head+dhm.DatasetName) || !strings.HasSuffix(AttributionDerived, tail) {
		t.Fatalf("AttributionDerived %q is not DHM's derived credit %q with the footprints added", AttributionDerived, dhm.AttributionDerived)
	}
	for _, part := range []string{dhm.Owner, dhm.DatasetName, DatasetName, Source, SourceHandle, dhm.LicenseName, dhm.DerivedNote} {
		if !strings.Contains(AttributionDerived, part) {
			t.Errorf("AttributionDerived lacks %q", part)
		}
	}
	for name, v := range map[string]string{"DatasetName": DatasetName, "Source": Source, "SourceHandle": SourceHandle, "AttributionDerived": AttributionDerived} {
		if strings.ContainsAny(v, "<>&\"'") || strings.Contains(v, "://") {
			t.Errorf("%s must be plain text without a link: %q", name, v)
		}
	}
	for name, u := range map[string]string{"DatasetURL": DatasetURL, "SourceTermsURL": SourceTermsURL} {
		if !strings.HasPrefix(u, "https://") {
			t.Errorf("%s = %q, want an absolute https URL", name, u)
		}
	}
}

// TestCreditLinksAreLive (#1065 M5): the footprints now come from
// GeoDanmark Vektor on Datafordeleren, so the dataset link is its product
// page there; the old Dataforsyningen page (data/2677) is a 404. The
// terms link is the one GeoDanmark's own terms ask for. Both were checked
// live on 2026-12-01 (HTTP 200).
func TestCreditLinksAreLive(t *testing.T) {
	if DatasetName != "GeoDanmark Vektor – Bygning" {
		t.Fatalf("DatasetName %q", DatasetName)
	}
	if DatasetURL != "https://datafordeler.dk/dataoversigt/geodanmark-vektor/" {
		t.Fatalf("DatasetURL %q", DatasetURL)
	}
	if SourceTermsURL != "https://www.geodanmark.dk/home/vejledninger/vilkaar-for-data-anvendelse/" {
		t.Fatalf("SourceTermsURL %q", SourceTermsURL)
	}
	for _, v := range []string{DatasetName, DatasetURL, AttributionDerived} {
		if strings.Contains(v, "INSPIRE") || strings.Contains(v, "dataforsyningen.dk") {
			t.Fatalf("stale INSPIRE / Dataforsyningen credit: %q", v)
		}
	}
}
