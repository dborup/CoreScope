package main

// The daily answers on the telemetry view: the firmware version
// GET_OWNER_INFO reported and the repeaters GET_NEIGHBOURS says it hears
// directly, with their names where the prefix names one known node; and the
// clock ANON_REQ_TYPE_BASIC reported.

import (
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

// Neighbour keys: one known node, two known nodes sharing a 6-byte prefix,
// and nodes just outside the first one's prefix on either side.
var (
	gwNbUnique    = "a1b2c3d4e5f6" + strings.Repeat("0", 52)
	gwNbTwinA     = "bbbbbbbbbbbb" + strings.Repeat("0", 52)
	gwNbTwinB     = "bbbbbbbbbbbb" + strings.Repeat("1", 52)
	gwNbBelow     = "a1b2c3d4e5f5" + strings.Repeat("f", 52)
	gwNbAbove     = "a1b2c3d4e5f7" + strings.Repeat("0", 52)
	gwNbUnknownPf = "cccccccccccc"
)

// seedDaily sets the daily answers on the repeater's row (nil for NULL).
func (e *gwTelEnv) seedDaily(pk string, firmware, firmwareAt, answerAt, total interface{}) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`UPDATE gateway_telemetry_nodes SET firmware = ?, firmware_at = ?, neighbours_answer_at = ?,
		neighbours_total = ? WHERE pubkey = ?`, firmware, firmwareAt, answerAt, total, pk); err != nil {
		e.t.Fatal(err)
	}
}

// seedClock sets the clock's last answer on the repeater's row.
func (e *gwTelEnv) seedClock(pk string, offset, forwardingOff, answerAt interface{}) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`UPDATE gateway_telemetry_nodes SET clock_offset = ?, forwarding_off = ?, clock_answer_at = ?
		WHERE pubkey = ?`, offset, forwardingOff, answerAt, pk); err != nil {
		e.t.Fatal(err)
	}
}

func (e *gwTelEnv) seedNeighbour(pk, prefix string, heardSecs int64, snr float64) {
	e.t.Helper()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO gateway_telemetry_neighbours (pubkey, prefix, heard_secs, snr) VALUES (?, ?, ?, ?)`,
		pk, prefix, heardSecs, snr); err != nil {
		e.t.Fatal(err)
	}
}

// seedDailyAnswers seeds an opted-in repeater that answered both daily
// requests, and returns what the view should show.
func (e *gwTelEnv) seedDailyAnswers() (*GatewayTelemetryFirmware, *GatewayTelemetryNeighbours) {
	e.t.Helper()
	now := e.clock.Unix()
	e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
	for pk, name := range map[string]string{gwNbUnique: "Bakken", gwNbTwinA: "Twin A", gwNbTwinB: "Twin B", gwNbBelow: "Below", gwNbAbove: "Above"} {
		e.addNode(pk, name, "repeater", false)
	}
	answerAt := now - 100
	e.seedDaily(e.target, "v1.19.0", now-200, answerAt, 14)
	e.seedNeighbour(e.target, gwNbTwinA[:12], 7200, -3.75)
	e.seedNeighbour(e.target, gwNbUnique[:12], 30, 10.25)
	e.seedNeighbour(e.target, gwNbUnknownPf, 600, 4.5)
	unique, name := gwNbUnique, "Bakken"
	return &GatewayTelemetryFirmware{Version: "v1.19.0", At: now - 200},
		&GatewayTelemetryNeighbours{At: answerAt, Total: 14, List: []GatewayTelemetryNeighbour{
			{Prefix: gwNbUnique[:12], Pubkey: &unique, Name: &name, HeardAt: answerAt - 30, SNR: 10.25},
			{Prefix: gwNbUnknownPf, HeardAt: answerAt - 600, SNR: 4.5},
			{Prefix: gwNbTwinA[:12], HeardAt: answerAt - 7200, SNR: -3.75},
		}}
}

// The owner and everyone else see the firmware version and the neighbours,
// strongest first; a prefix that names exactly one known node shows that
// node, any other prefix only itself.
func TestGatewayTelemetry_DailyAnswers(t *testing.T) {
	e := newGwTelEnv(t, nil)
	fw, nb := e.seedDailyAnswers()
	w, own := e.get("/api/gateway/telemetry/" + e.target)
	if w.Code != http.StatusOK || !reflect.DeepEqual(own.Firmware, fw) || !reflect.DeepEqual(own.Neighbours, nb) {
		t.Fatalf("owner: %d %s", w.Code, w.Body)
	}
	w, pub := e.gwPublic(e.target)
	if w.Code != http.StatusOK || !reflect.DeepEqual(pub.Firmware, fw) || !reflect.DeepEqual(pub.Neighbours, nb) {
		t.Fatalf("public: %d %s", w.Code, w.Body)
	}
	// The wire names the page reads; an unresolved prefix has null key and name.
	for _, want := range []string{`"firmware":{"version":"v1.19.0","at":`, `"neighbours":{"at":`, `"total":14,"list":[{"prefix":"a1b2c3d4e5f6","pubkey":"` + gwNbUnique + `","name":"Bakken","heardAt":`,
		`"snr":10.25}`, `{"prefix":"cccccccccccc","pubkey":null,"name":null,"heardAt":`} {
		if !strings.Contains(w.Body.String(), want) {
			t.Fatalf("public body lacks %s: %s", want, w.Body)
		}
	}
}

// Nothing shows before the repeater answered: not the firmware before
// GET_OWNER_INFO did, not neighbour rows before GET_NEIGHBOURS did, and
// nothing for a repeater no longer opted in (its rows wait for the prune).
// An answer with no neighbours is an empty list, not null.
func TestGatewayTelemetry_DailyBeforeAnAnswer(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
	e.seedNeighbour(e.target, gwNbUnknownPf, 10, 1)
	e.seedNeighbour(pk789("9"), gwNbUnknownPf, 10, 1)
	both := func(name, want string) {
		t.Helper()
		for _, w := range []interface{ String() string }{e.req("GET", "/api/gateway/telemetry/"+e.target, "", withCookie(e.tok)).Body,
			e.req("GET", "/api/gateway/telemetry/"+e.target, "").Body} {
			if !strings.Contains(w.String(), want) {
				t.Fatalf("%s: want %s in %s", name, want, w)
			}
		}
	}
	both("no answers", `"firmware":null,"neighbours":null,"clock":null`)
	if w := e.req("GET", "/api/gateway/telemetry/"+pk789("9"), ""); !strings.HasSuffix(w.Body.String(), `"firmware":null,"neighbours":null,"clock":null,"via":null}`+"\n") {
		t.Fatalf("not opted in: %s", w.Body)
	}
	e.seedDaily(e.target, "v1.19.0", now-200, nil, nil)
	both("the firmware only", `"firmware":{"version":"v1.19.0","at":`+jsonInt(now-200)+`},"neighbours":null`)
	e.seedDaily(e.target, nil, nil, now-100, 0)
	if _, err := e.srv.db.conn.Exec(`DELETE FROM gateway_telemetry_neighbours WHERE pubkey = ?`, e.target); err != nil {
		t.Fatal(err)
	}
	both("no neighbours", `"firmware":null,"neighbours":{"at":`+jsonInt(now-100)+`,"total":0,"list":[]}`)
}

// A neighbour the node page hides is left out, as in every other neighbour
// list: a blacklisted key, or a hidden node or observer name.
// A prefix two known nodes share is left out when either is hidden.
func TestGatewayTelemetry_DailyHidesHiddenNeighbours(t *testing.T) {
	for name, tc := range map[string]struct {
		hide func(e *gwTelEnv)
		left []string
	}{
		"blacklisted": {func(e *gwTelEnv) { e.srv.cfg.SetNodeBlacklist([]string{strings.ToUpper(gwNbUnique)}) },
			[]string{gwNbUnknownPf, gwNbTwinA[:12]}},
		"observer-blacklisted": {func(e *gwTelEnv) { e.srv.cfg.ObserverBlacklist = []string{gwNbUnique} },
			[]string{gwNbUnknownPf, gwNbTwinA[:12]}},
		"a hidden name": {func(e *gwTelEnv) { e.srv.cfg.SetHiddenNamePrefixes([]string{"Bak"}) },
			[]string{gwNbUnknownPf, gwNbTwinA[:12]}},
		"a hidden observer name": {func(e *gwTelEnv) {
			if _, err := e.srv.db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, 'Secret uplink', 'XXX')`, strings.ToUpper(gwNbUnique)); err != nil {
				e.t.Fatal(err)
			}
			e.srv.cfg.SetHiddenNamePrefixes([]string{"Secret"})
		}, []string{gwNbUnknownPf, gwNbTwinA[:12]}},
		"one of two sharing a prefix": {func(e *gwTelEnv) { e.srv.cfg.SetNodeBlacklist([]string{gwNbTwinB}) },
			[]string{gwNbUnique[:12], gwNbUnknownPf}},
	} {
		t.Run(name, func(t *testing.T) {
			e := newGwTelEnv(t, nil)
			e.seedDailyAnswers()
			tc.hide(e)
			_, own := e.get("/api/gateway/telemetry/" + e.target)
			_, pub := e.gwPublic(e.target)
			for view, nb := range map[string]*GatewayTelemetryNeighbours{"owner": own.Neighbours, "public": pub.Neighbours} {
				var got []string
				for _, n := range nb.List {
					got = append(got, n.Prefix)
				}
				if !reflect.DeepEqual(got, tc.left) || nb.Total != 14 {
					t.Fatalf("%s: %v (total %d)", view, got, nb.Total)
				}
			}
		})
	}
}

// The neighbours' keys and names never come from anywhere but nodes: a
// name the response carries is the one the node list shows.
func TestGatewayTelemetry_DailyNamesAreTheNodeList(t *testing.T) {
	e := newGwTelEnv(t, nil)
	e.seedDailyAnswers()
	if _, err := e.srv.db.conn.Exec(`UPDATE nodes SET name = '' WHERE public_key = ?`, gwNbUnique); err != nil {
		t.Fatal(err)
	}
	_, pub := e.gwPublic(e.target)
	first := pub.Neighbours.List[0]
	if first.Pubkey == nil || *first.Pubkey != gwNbUnique || first.Name != nil {
		b, _ := json.Marshal(first)
		t.Fatalf("a nameless node: %s", b)
	}
}

// The owner and everyone else see the clock's last answer: how far the
// repeater's clock was from ours (positive: ahead), whether its forwarding
// was off, and when it answered. Null before the first answer.
func TestGatewayTelemetry_Clock(t *testing.T) {
	e := newGwTelEnv(t, nil)
	now := e.clock.Unix()
	e.seedNode(e.target, accAID, gwTestObserver, now-3600, now-60, now-55, nil, nil, nil)
	views := func() (*GatewayTelemetryClock, *GatewayTelemetryClock, string) {
		t.Helper()
		w, own := e.get("/api/gateway/telemetry/" + e.target)
		if w.Code != http.StatusOK {
			t.Fatalf("owner: %d %s", w.Code, w.Body)
		}
		w, pub := e.gwPublic(e.target)
		if w.Code != http.StatusOK {
			t.Fatalf("public: %d %s", w.Code, w.Body)
		}
		return own.Clock, pub.Clock, w.Body.String()
	}
	if own, pub, _ := views(); own != nil || pub != nil {
		t.Fatalf("before an answer: %+v %+v", own, pub)
	}
	e.seedClock(e.target, 201330, 0, now-50)
	want := &GatewayTelemetryClock{OffsetSeconds: 201330, ForwardingOff: false, At: now - 50}
	own, pub, body := views()
	if !reflect.DeepEqual(own, want) || !reflect.DeepEqual(pub, want) {
		t.Fatalf("ahead: %+v %+v", own, pub)
	}
	if !strings.Contains(body, `"clock":{"offsetSeconds":201330,"forwardingOff":false,"at":`+jsonInt(now-50)+`}`) {
		t.Fatalf("the wire names the page reads: %s", body)
	}
	e.seedClock(e.target, -700, 1, now-20)
	want = &GatewayTelemetryClock{OffsetSeconds: -700, ForwardingOff: true, At: now - 20}
	if own, pub, _ := views(); !reflect.DeepEqual(own, want) || !reflect.DeepEqual(pub, want) {
		t.Fatalf("behind, forwarding off: %+v %+v", own, pub)
	}
}
