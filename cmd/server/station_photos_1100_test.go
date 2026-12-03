package main

import (
	"bytes"
	"encoding/binary"
	"net/http"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// PR #1100 review N2: the per-IP budget is refunded only for an upload
// refused before its decode. One refused after a full decode has cost the
// decode and keeps its place in the budget, so a claim holder cannot repeat
// expensive refused uploads for free.
func TestStationPhotos1100_RefundOnlyBeforeDecode(t *testing.T) {
	env := photosEnv(t, func(c *antennaclaim.Config) { c.Photos = &antennaclaim.PhotoConfig{UploadsPerHourPerIP: 2} })
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	env.approvedStation(t, photoClaim, pk)
	decodes := countDecodes(t)
	jpg := encodeTestJPEG(t, quadImage(64, 48))
	// The header is whole and the scan is cut: the probe passes it, the
	// decoder refuses it.
	sos := bytes.Index(jpg, []byte{0xFF, 0xDA})
	cut := jpg[:sos+2+int(binary.BigEndian.Uint16(jpg[sos+2:]))+4]

	// Refused before the decode, three times: nothing spent.
	for i := 0; i < 3; i++ {
		if w := env.upload(photoClaim, "image/jpeg", jpegHeaderOnly(30000, 30000, 0xC0, 0x22)); w.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("bomb %d: %d %s", i+1, w.Code, w.Body)
		}
		if w := env.upload(photoClaim, "image/jpeg", jpegHeaderOnly(4000, 3000, 0xC2, 0x22)); w.Code != http.StatusRequestEntityTooLarge ||
			!strings.Contains(w.Body.String(), "baseline JPEG") {
			t.Fatalf("12 MP progressive %d: %d %s (#1100 N3)", i+1, w.Code, w.Body)
		}
	}
	if n := decodes.Load(); n != 0 {
		t.Fatalf("%d decodes for header refusals", n)
	}
	// Refused after the decode: spends one of the two.
	if w := env.upload(photoClaim, "image/jpeg", cut); w.Code != http.StatusBadRequest {
		t.Fatalf("cut scan: %d %s", w.Code, w.Body)
	}
	if n := decodes.Load(); n != 1 {
		t.Fatalf("%d decodes, want 1", n)
	}
	for i, want := range []int{http.StatusAccepted, http.StatusTooManyRequests} {
		if w := env.upload(photoClaim, "image/jpeg", jpg); w.Code != want {
			t.Fatalf("upload %d after the decoded refusal: %d %s, want %d", i+1, w.Code, w.Body, want)
		}
	}
}
