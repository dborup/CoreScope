package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/anomaly"
)

// #1645 M2 review F1: the stream key holds the route class, so a flood
// sender and a scoped (transport-flood) sender on one channel, behind one
// first repeater, are two entries. The API names the class, so the page can
// keep them apart. All bytes, names and times are made up.

// asScopedTx is asTx with route type 0 (ROUTE_TYPE_TRANSPORT_FLOOD): the
// frame carries 4 bytes of transport codes before the path length
// (firmware docs/packet_format.md).
func asScopedTx(hash string, ch byte, n int) *StoreTx {
	pt, rt := PayloadGRP_TXT, 0
	frame := []byte{byte(PayloadGRP_TXT << 2), 0x12, 0x34, 0x00, 0x00, 0x00, ch, 0xaa, 0xbb}
	for len(frame) < 6+n {
		frame = append(frame, byte(len(frame)))
	}
	return &StoreTx{Hash: hash, RawHex: strings.ToUpper(hex64(frame)), PayloadType: &pt, RouteType: &rt}
}

func hex64(b []byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 2*len(b))
	for i, c := range b {
		out[2*i], out[2*i+1] = digits[c>>4], digits[c&15]
	}
	return string(out)
}

// scopedPulse is pulse for a scoped message.
func (h *asHarness) scopedPulse(hash string, ch byte, t time.Time, firstHop string) {
	tx := asScopedTx(hash, ch, 99)
	path := `["` + firstHop + `","0102"]`
	var recs []asRecord
	for i := 1; i <= 3; i++ {
		recs = append(recs, h.hear(tx, t.Add(time.Duration(i)*time.Second), path))
	}
	h.w.feedAll(recs)
}

func TestAutomaticSendersRouteClassKeepsSendersApart1645(t *testing.T) {
	h := newASHarness(t, nil)
	start := asAt(time.Hour)
	for i := 0; i < 10; i++ {
		t0 := start.Add(time.Duration(i) * 10 * time.Minute)
		h.pulse("f"+string(rune('a'+i)), 0x7f, t0, "68CE", "")
		h.advance(t0.Add(10 * time.Second))
		t1 := t0.Add(3 * time.Minute)
		h.scopedPulse("s"+string(rune('a'+i)), 0x7f, t1, "68CE")
		h.advance(t1.Add(10 * time.Second))
	}
	h.advance(start.Add(100 * time.Minute))
	s := h.snap()
	if len(s.entries) != 2 {
		t.Fatalf("%d entries, want 2 (flood and scoped): %+v", len(s.entries), s.entries)
	}
	got := map[anomaly.RouteClass]int{}
	for _, e := range s.entries {
		if e.Channel != 0x7f || e.hopHex() != "68CE" || !e.Running {
			t.Fatalf("entry %+v: want channel 7F via 68CE, running", e)
		}
		got[e.Route]++
	}
	if got[anomaly.RouteClassFlood] != 1 || got[anomaly.RouteClassTransportFlood] != 1 {
		t.Fatalf("route classes %v, want one flood and one tflood", got)
	}
}

func TestAutomaticSendersRouteClassInTheAPI1645(t *testing.T) {
	flood, scoped := asView("e-flood", "68CE"), asView("e-scoped", "68CE")
	flood.Route, scoped.Route = anomaly.RouteClassFlood, anomaly.RouteClassTransportFlood
	direct := asView("e-direct", "")
	direct.Route = anomaly.RouteClassFlood
	snap := &asSnapshot{clock: asAt(3 * time.Hour).UnixNano(), coverageFrom: asAt(0).UnixNano(),
		rule: defaultAutomaticSendersConfig().ruleView(), entries: []asEntryView{flood, scoped, direct}}
	_, r := asServer(t, &Config{Port: 3000}, snap, nil)
	code, body, resp := asGet(t, r, "/api/analytics/automatic-senders")
	if code != 200 {
		t.Fatalf("status %d: %s", code, body)
	}
	byID := asByID(resp)
	for id, want := range map[string]string{"e-flood": "flood", "e-scoped": "tflood", "e-direct": "flood"} {
		if got := byID[id].RouteClass; got != want {
			t.Errorf("%s routeClass %q, want %q", id, got, want)
		}
	}
	// Every value the field can take is documented.
	var entries []map[string]json.RawMessage
	var top map[string]json.RawMessage
	json.Unmarshal([]byte(body), &top)
	json.Unmarshal(top["entries"], &entries)
	for _, e := range entries {
		if _, ok := e["routeClass"]; !ok {
			t.Errorf("entry without routeClass: %s", body)
		}
	}
	doc := automaticSendersSchemas()["AutomaticSenderEntry"]
	raw, _ := json.Marshal(doc)
	var schema struct {
		Properties map[string]struct {
			Enum        []string `json:"enum"`
			Description string   `json:"description"`
		} `json:"properties"`
	}
	json.Unmarshal(raw, &schema)
	p, ok := schema.Properties["routeClass"]
	if !ok || !strings.Contains(p.Description, "scoped") {
		t.Fatalf("routeClass not documented: %s", raw)
	}
	for c := anomaly.RouteClassUnknown; c <= anomaly.RouteClassMixed; c++ {
		found := false
		for _, v := range p.Enum {
			found = found || v == c.String()
		}
		if !found {
			t.Errorf("routeClass enum %v lacks %q", p.Enum, c.String())
		}
	}
}
