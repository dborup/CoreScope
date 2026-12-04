package main

import (
	"bytes"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
	"github.com/meshcore-analyzer/channelregistry/hardware"
)

// #1017 M1 — the read-only server side of the hardware catalogue:
// GET /api/hardware, the `hardware` station detail (submit, /station, the
// admin list) and ObserverResp.hardware.

const hardwareModel1017 = "ZZMODEL4"

// ── GET /api/hardware ─────────────────────────────────────────────────────

func TestHardware1017_CatalogueRoute(t *testing.T) {
	_, router := setupTestServer(t)
	get := func(hdr ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", "/api/hardware", nil)
		for i := 0; i+1 < len(hdr); i += 2 {
			req.Header.Add(hdr[i], hdr[i+1])
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}
	w := get()
	if w.Code != http.StatusOK || w.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("GET /api/hardware: %d %q", w.Code, w.Header().Get("Content-Type"))
	}
	var resp HardwareCatalogueResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	want := hardware.Get()
	if resp.Version != want.Version || resp.Source != want.Source || len(resp.Entries) != len(want.Entries) {
		t.Fatalf("served version %q source %+v %d entries, want %q %+v %d", resp.Version, resp.Source, len(resp.Entries), want.Version, want.Source, len(want.Entries))
	}
	for i := range want.Entries {
		if resp.Entries[i].Key != want.Entries[i].Key || resp.Entries[i].RepeaterCapable != want.Entries[i].RepeaterCapable {
			t.Fatalf("entry %d: %+v, want %+v", i, resp.Entries[i], want.Entries[i])
		}
	}
	if resp.Source.URL != hardware.FlasherURL {
		t.Fatalf("the flasher is not credited: %+v", resp.Source)
	}
	tag := `"` + hardware.Version() + `"`
	if got := w.Header().Get("ETag"); got != tag {
		t.Fatalf("ETag %q, want %q", got, tag)
	}
	if got := w.Header().Get("Cache-Control"); got != "public, max-age=86400" {
		t.Fatalf("Cache-Control %q", got)
	}
	for _, inm := range []string{tag, "W/" + tag, `"nope", ` + tag, "*"} {
		w2 := get("If-None-Match", inm)
		if w2.Code != http.StatusNotModified || w2.Body.Len() != 0 || w2.Header().Get("ETag") != tag {
			t.Errorf("If-None-Match %s: %d, %d bytes", inm, w2.Code, w2.Body.Len())
		}
	}
	for _, inm := range []string{`"nope"`, `"` + hardware.Version()[:15] + `"`} {
		if w2 := get("If-None-Match", inm); w2.Code != http.StatusOK || !bytes.Equal(w2.Body.Bytes(), w.Body.Bytes()) {
			t.Errorf("If-None-Match %s: %d", inm, w2.Code)
		}
	}
}

// The bytes are marshalled once: a request allocates only the response
// plumbing, not a JSON encoding of 71 entries.
func TestHardware1017_CataloguePreMarshalled(t *testing.T) {
	srv, _ := setupTestServer(t)
	req := httptest.NewRequest("GET", "/api/hardware", nil)
	first := httptest.NewRecorder()
	srv.handleHardwareCatalogue(first, req)
	allocs := testing.AllocsPerRun(200, func() {
		w := httptest.NewRecorder()
		srv.handleHardwareCatalogue(w, req)
	})
	if allocs > 20 {
		t.Fatalf("%.0f allocations per request: the catalogue is re-marshalled", allocs)
	}
	if !bytes.Equal(first.Body.Bytes(), hardwareCatalogueBody()) {
		t.Fatal("the response is not the pre-marshalled body")
	}
	// The handler writes the shared slice itself, not a fresh encoding.
	cw := &captureWriter{ResponseRecorder: httptest.NewRecorder()}
	srv.handleHardwareCatalogue(cw, req)
	body := hardwareCatalogueBody()
	if len(cw.writes) != 1 || len(cw.writes[0]) != len(body) || &cw.writes[0][0] != &body[0] {
		t.Fatal("the handler does not write the pre-marshalled bytes")
	}
}

// captureWriter records the slices passed to Write.
type captureWriter struct {
	*httptest.ResponseRecorder
	writes [][]byte
}

func (c *captureWriter) Write(b []byte) (int, error) {
	c.writes = append(c.writes, b)
	return c.ResponseRecorder.Write(b)
}

// ── Submit ────────────────────────────────────────────────────────────────

func TestHardware1017_SubmitRules(t *testing.T) {
	env := newClaim789Env(t, claimAdminKey, detailsOn(func(c *antennaclaim.Config) { c.SubmissionsPerHour = 1000 }), nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	for body, wantErr := range map[string]error{
		`{"details":{"hardware":"heltec-v9"}}`:                         antennaclaim.ErrDetailsHardware,
		`{"details":{"hardware":"Heltec V3"}}`:                         antennaclaim.ErrDetailsHardware,
		`{"details":{"hardwareModel":"CT62"}}`:                         antennaclaim.ErrDetailsHardwareModel,
		`{"details":{"hardware":"heltec-v3","hardwareModel":"CT62"}}`:  antennaclaim.ErrDetailsHardwareModel,
		`{"details":{"hardware":"other","hardwareModel":"https://x"}}`: antennaclaim.ErrDetailsHardwareModel,
	} {
		w := env.post(pk, body)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), wantErr.Error()[:20]) {
			t.Errorf("body %s: %d %s, want 400 %q", body, w.Code, w.Body, wantErr)
		}
	}
	if n := len(env.queued(t)); n != 0 {
		t.Fatalf("%d bad bodies queued", n)
	}
	// Neither a key nor free text under `other` sets the review flag (#1018,
	// 2026-12-03: only photos are reviewed); an unusual gain still does.
	for body, review := range map[string]bool{
		`{"details":{"hardware":"heltec-v3"}}`:                                 false,
		`{"details":{"hardware":"other"}}`:                                     false,
		`{"heightM":12,"details":{"hardware":"rak-4631","gainDbi":5.8}}`:       false,
		`{"details":{"hardware":"other","hardwareModel":"Heltec CT62"}}`:       false,
		`{"details":{"hardware":"other","hardwareModel":"CT62","gainDbi":16}}`: true,
	} {
		if w := env.post(pk, body); w.Code != http.StatusAccepted {
			t.Fatalf("body %s: %d %s", body, w.Code, w.Body)
		}
		cmds := env.queued(t)
		c := cmds[len(cmds)-1]
		if c.NeedsReview != review || c.Details == nil || c.Details.Hardware == "" {
			t.Errorf("body %s: needsReview %v details %+v, want review %v", body, c.NeedsReview, c.Details, review)
		}
	}
}

// ── /station and the admin list ───────────────────────────────────────────

func TestHardware1017_StationCarriesHardware(t *testing.T) {
	env := newClaim789Env(t, claimAdminKey, detailsOn(nil), nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	row := stationRow("a000000000000001", pk)
	row.hardware = "heltec-v3"
	env.insert898(t, row)
	got := env.station(t, pk)
	if got.Details == nil || got.Details.Hardware != "heltec-v3" || got.Details.HardwareModel != "" || got.Details.AntennaType != "omni" {
		t.Fatalf("station %+v", got.Details)
	}
	pk2 := pk789("b")
	env.addNode(t, pk2, "Hill", "repeater", est789Lat, est789Lon)
	other := stationRow("a000000000000002", pk2)
	other.hardware, other.hardwareModel = "other", hardwareModel1017
	env.insert898(t, other)
	if got := env.station(t, pk2); got.Details == nil || got.Details.Hardware != "other" || got.Details.HardwareModel != hardwareModel1017 {
		t.Fatalf("station other %+v", got.Details)
	}
	list := decode[AdminAntennaClaimListResponse](t, env.do("GET", "/api/admin/antenna-claims", "", claimAdminKey))
	seen := 0
	for _, c := range list.Claims {
		if c.Details == nil {
			continue
		}
		switch c.ID {
		case row.id:
			if c.Details.Hardware != "heltec-v3" {
				t.Errorf("admin row %+v", c.Details)
			}
			seen++
		case other.id:
			if c.Details.Hardware != "other" || c.Details.HardwareModel != hardwareModel1017 {
				t.Errorf("admin row %+v", c.Details)
			}
			seen++
		}
	}
	if seen != 2 {
		t.Fatalf("admin list showed %d of the 2 rows", seen)
	}
}

// A key this server does not know (a newer ingestor's catalogue) is left
// out of /station and logged once; the rest of the details still serve.
func TestHardware1017_UnknownKeyDropped(t *testing.T) {
	var logs bytes.Buffer
	prev := log.Writer()
	log.SetOutput(&logs)
	defer log.SetOutput(prev)
	env := newClaim789Env(t, claimAdminKey, detailsOn(nil), nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	row := stationRow("a000000000000001", pk)
	row.hardware = "future-board-9"
	env.insert898(t, row)
	for i := 0; i < 3; i++ {
		got := env.station(t, pk)
		if got.Details == nil || got.Details.Hardware != "" || got.Details.AntennaType != "omni" {
			t.Fatalf("station %+v", got.Details)
		}
		env.svc.invalidateOwners()
	}
	if n := strings.Count(logs.String(), "future-board-9"); n != 1 {
		t.Fatalf("unknown key logged %d times, want once:\n%s", n, logs.String())
	}
}

// The free-text model is public only on /station, and only once approved:
// a pending or proven claim's model reaches no public route.
func TestHardware1017_ModelOnlyOnStationOnceApproved(t *testing.T) {
	env := newClaim789Env(t, claimAdminKey, detailsOn(nil), nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof Repeater", "repeater", est789Lat, est789Lon)
	approved := stationRow("a000000000000001", pk)
	approved.hardware, approved.hardwareModel = "other", hardwareModel1017
	env.insert898(t, approved)
	for i, status := range []string{antennaclaim.StatusPending, antennaclaim.StatusProven} {
		r := stationRow("a00000000000001"+string(rune('a'+i)), pk)
		r.status, r.dIn, r.hardware, r.hardwareModel = status, false, "other", "ZZUNREVIEWED"+string(rune('A'+i))
		env.insert898(t, r)
	}
	var targets []string
	fill := map[string]string{"pubkey": pk, "id": approved.id, "requestId": approved.id, "hash": "abcd"}
	for key, meta := range routeDescriptions() {
		if meta.Auth || !strings.HasPrefix(key, "GET ") {
			continue
		}
		targets = append(targets, pathParam.ReplaceAllStringFunc(strings.TrimPrefix(key, "GET "), func(m string) string {
			if v, ok := fill[m[1:len(m)-1]]; ok {
				return v
			}
			return "x"
		}))
	}
	targets = append(targets, "/api/nodes", "/api/nodes/"+pk, "/api/antenna-claims/requests/a00000000000001a", "/api/antenna-claims/requests/a00000000000001b")
	sort.Strings(targets)
	station := "/api/nodes/" + pk + "/station"
	saw := false
	for _, path := range targets {
		body := env.do("GET", path, "", "").Body.String()
		if strings.Contains(body, "ZZUNREVIEWED") {
			t.Errorf("GET %s carries an unreviewed hardware model", path)
		}
		if strings.Contains(body, hardwareModel1017) {
			if path != station {
				t.Errorf("GET %s carries the hardware model; only /station may", path)
			}
			saw = true
		}
	}
	if !saw {
		t.Fatal("/station did not serve the approved model: the walk proves nothing")
	}
}

// ── ObserverResp.hardware ─────────────────────────────────────────────────

func TestHardware1017_ObserverHardware(t *testing.T) {
	srv, router := setupTestServer(t)
	for id, model := range map[string]string{"hw-v3": "Heltec V3", "hw-generic": "Generic ESP32", "hw-v43": "Heltec V4.3 OLED"} {
		if _, err := srv.db.conn.Exec(`INSERT INTO observers (id, name, iata, last_seen, first_seen, model) VALUES (?, ?, 'CPH', '2026-11-28T10:00:00Z', '2026-01-01T00:00:00Z', ?)`, id, id, model); err != nil {
			t.Fatal(err)
		}
	}
	want := map[string]string{"hw-v3": "heltec-v3", "hw-generic": "", "hw-v43": "heltec-v4"}
	for _, path := range []string{"/api/observers", "/api/observers?x=1"} {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		var resp struct {
			Observers []map[string]json.RawMessage `json:"observers"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		found := 0
		for _, o := range resp.Observers {
			var id string
			json.Unmarshal(o["id"], &id)
			wk, ok := want[id]
			if !ok {
				continue
			}
			found++
			raw, has := o["hardware"]
			if wk == "" {
				if has {
					t.Errorf("%s %s: hardware %s, want absent", path, id, raw)
				}
				continue
			}
			if string(raw) != `"`+wk+`"` {
				t.Errorf("%s %s: hardware %s, want %q", path, id, raw, wk)
			}
		}
		if found != 3 {
			t.Fatalf("%s: found %d of 3 observers", path, found)
		}
	}
	for id, wk := range want {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest("GET", "/api/observers/"+id, nil))
		var o ObserverResp
		if err := json.Unmarshal(w.Body.Bytes(), &o); err != nil || o.Hardware != wk {
			t.Errorf("/api/observers/%s: hardware %q (%v), want %q", id, o.Hardware, err, wk)
		}
	}
}

// /api/nodes keeps its key set with hardware on an approved claim.
func TestHardware1017_NodesKeySetUnchanged(t *testing.T) {
	env := newClaim789Env(t, claimAdminKey, detailsOn(nil), nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	keys := func() string {
		t.Helper()
		var resp struct {
			Nodes []map[string]json.RawMessage `json:"nodes"`
		}
		if err := json.Unmarshal(env.do("GET", "/api/nodes", "", "").Body.Bytes(), &resp); err != nil || len(resp.Nodes) == 0 {
			t.Fatalf("/api/nodes: %v", err)
		}
		var ks []string
		for k := range resp.Nodes[0] {
			ks = append(ks, k)
		}
		sort.Strings(ks)
		return strings.Join(ks, ",")
	}
	before := keys()
	row := stationRow("a000000000000001", pk)
	row.hardware = "heltec-v3"
	env.insert898(t, row)
	env.station(t, pk)
	after := keys()
	if after != before || strings.Contains(after, "hardware") {
		t.Fatalf("/api/nodes keys changed:\n before %s\n after  %s", before, after)
	}
}

// The claim route's OpenAPI text documents the #1017 details fields, the
// field replacement (its count is pinned by the M3 test) and, since #1018
// (2026-12-03, only photos are reviewed), that a hardwareModel is not flagged.
func TestOpenAPI1017_ClaimDescribesHardware(t *testing.T) {
	routes := routeDescriptions()
	post := routes["POST /api/nodes/{pubkey}/antenna-claims"].Description
	for _, want := range []string{"hardware, hardwareModel,", "key of GET /api/hardware", "only with hardware other", "no @ or #", "a hardwareModel is not flagged"} {
		if !strings.Contains(post, want) {
			t.Errorf("POST antenna-claims description lacks %q", want)
		}
	}
	if strings.Contains(post, "six fields") {
		t.Error("POST antenna-claims description still says six fields")
	}
	if strings.Contains(post, "a hardwareModel always is") {
		t.Error("POST antenna-claims description still says a hardwareModel is always flagged")
	}
	if list := routes["GET /api/admin/antenna-claims"].Description; strings.Contains(list, "free-text hardwareModel") {
		t.Error("admin list description still names the free-text model as a review reason")
	}
	if st := routes["GET /api/nodes/{pubkey}/station"].Description; strings.Contains(st, "always reviewed") {
		t.Error("station description still says the hardwareModel is always reviewed")
	}
}
