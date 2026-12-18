package main

import (
	"encoding/json"
	"net/http"
	"sync"

	"github.com/meshcore-analyzer/channelregistry/hardware"
)

// HardwareCatalogueResponse is GET /api/hardware (#1017): the station
// hardware catalogue, built from the official MeshCore flasher device list
// (credited in source), with `other` last.
type HardwareCatalogueResponse struct {
	Version string           `json:"version"`
	Source  hardware.Source  `json:"source"`
	Entries []hardware.Entry `json:"entries"`
}

// hardwareCatalogueMaxAge is the catalogue's Cache-Control max-age: it
// changes only with a server release, and the ETag revalidates it.
const hardwareCatalogueMaxAge = "86400"

var (
	hardwareBodyOnce sync.Once
	hardwareBody     []byte
	hardwareETag     string
)

// hardwareCatalogueBody is the response body, marshalled once: the
// catalogue is embedded in the binary and never changes while it runs.
func hardwareCatalogueBody() []byte {
	hardwareBodyOnce.Do(func() {
		c := hardware.Get()
		b, err := json.Marshal(HardwareCatalogueResponse{Version: c.Version, Source: c.Source, Entries: c.Entries})
		if err != nil {
			panic(err) // plain structs of strings, numbers and bools
		}
		hardwareBody = append(b, '\n')
		hardwareETag = `"` + c.Version + `"`
	})
	return hardwareBody
}

// GET /api/hardware: public (the picker, the node page and analytics read
// it), with an ETag of the catalogue version and a 304 on a match.
func (s *Server) handleHardwareCatalogue(w http.ResponseWriter, r *http.Request) {
	body := hardwareCatalogueBody()
	h := w.Header()
	h.Set("Cache-Control", "public, max-age="+hardwareCatalogueMaxAge)
	h.Set("ETag", hardwareETag)
	if etagNoneMatchHits(r.Header.Values("If-None-Match"), hardwareETag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Type", "application/json")
	w.Write(body)
}

// observerHardware is the catalogue key an observer's reported model
// matches, or "" (a pre-fill only, #1017).
func observerHardware(model *string) string {
	if model == nil {
		return ""
	}
	return hardware.Match(*model)
}
