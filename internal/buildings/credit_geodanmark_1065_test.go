package buildings

import (
	"testing"

	"github.com/meshcore-analyzer/dhm"
)

// #1065 M4: the orthophoto credits GeoDanmark the same way as the
// footprints, with dhm's constants. The two must not drift apart; they
// stay literals here because test-issue-730-buildings-ui.js reads them
// from this package's source.
func TestGeoDanmarkCreditMatchesDHM1065(t *testing.T) {
	if SourceHandle != dhm.GeoDanmarkHandle || SourceTermsURL != dhm.GeoDanmarkTermsURL {
		t.Fatalf("buildings %q/%q, dhm %q/%q", SourceHandle, SourceTermsURL, dhm.GeoDanmarkHandle, dhm.GeoDanmarkTermsURL)
	}
}
