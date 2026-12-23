package gateway

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

const (
	obsKey    = "B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0B0"
	targetKey = "4fd099cc0e6bd4d1d1c22a0d9db8e8fb8e2b1d5e6f7a8b9c0d1e2f3a4b5c6d7e"
)

func validRequest() Request {
	return Request{
		RequestID: "5d1f0c2b9a8e47f3b6c4d2e1f0a9b8c7",
		CreatedAt: 1796385600000,
		AccountID: "acct1",
		Observer:  obsKey,
		Target:    targetKey,
		Source:    "meshview-devauth",
		TX:        "22004f797fe9b912b15e3027a8e46b4b2a1095ba1299",
	}
}

func TestRequestValidate(t *testing.T) {
	if err := validRequest().Validate(); err != nil {
		t.Fatalf("valid request refused: %v", err)
	}
	console := validRequest()
	console.Via = ViaConsole
	if err := console.Validate(); err != nil {
		t.Fatalf("a request through the console refused: %v", err)
	}
	bad := map[string]func(*Request){
		"another listener":    func(r *Request) { r.Via = "main" },
		"console in capitals": func(r *Request) { r.Via = "Console" },
		"short id":            func(r *Request) { r.RequestID = "5d1f0c2b" },
		"uppercase id":        func(r *Request) { r.RequestID = strings.ToUpper(r.RequestID) },
		"no createdAt":        func(r *Request) { r.CreatedAt = 0 },
		"no account":          func(r *Request) { r.AccountID = "" },
		"lowercase observer":  func(r *Request) { r.Observer = strings.ToLower(r.Observer) },
		"short observer":      func(r *Request) { r.Observer = r.Observer[:62] },
		"uppercase target":    func(r *Request) { r.Target = strings.ToUpper(r.Target) },
		"non-hex target":      func(r *Request) { r.Target = "zz" + r.Target[2:] },
		"no source":           func(r *Request) { r.Source = "" },
		"no tx":               func(r *Request) { r.TX = "" },
		"uppercase tx":        func(r *Request) { r.TX = strings.ToUpper(r.TX) },
		"odd tx":              func(r *Request) { r.TX = r.TX + "0" },
		"non-hex tx":          func(r *Request) { r.TX = "zz" + r.TX[2:] },
		"path in observer id": func(r *Request) { r.Observer = "../" + r.Observer[3:] },
	}
	for name, mutate := range bad {
		r := validRequest()
		mutate(&r)
		if r.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// The queue sorts by requestId and createdAt read from the JSON, so the tags
// must be exactly those.
func TestRequestJSONTags(t *testing.T) {
	b, _ := json.Marshal(validRequest())
	var head struct {
		RequestID string `json:"requestId"`
		CreatedAt int64  `json:"createdAt"`
	}
	if err := json.Unmarshal(b, &head); err != nil || head.RequestID == "" || head.CreatedAt == 0 {
		t.Fatalf("queue head not readable from %s", b)
	}
}

// The command must never carry a raw field: CoreScope stores any JSON with a
// string raw as a heard packet (§2).
func TestCommandAndResultHaveNoRawField(t *testing.T) {
	for _, v := range []interface{}{Command{V: 1, ID: "x", TX: "00", Exp: 1}, Result{V: 1, ID: "x"}} {
		b, _ := json.Marshal(v)
		var m map[string]json.RawMessage
		_ = json.Unmarshal(b, &m)
		if _, ok := m["raw"]; ok {
			t.Fatalf("%s has a raw field", b)
		}
	}
	b, _ := json.Marshal(Command{V: 1, ID: "5d1f", TX: "22", Exp: 1796385630})
	if string(b) != `{"v":1,"id":"5d1f","tx":"22","exp":1796385630}` {
		t.Fatalf("command JSON %s does not match the contract", b)
	}
}

func TestResultParsesTheBenchMessage(t *testing.T) {
	// As the observer firmware publishes it, with a made-up key.
	msg := `{"v":1,"origin_id":"` + obsKey + `","id":"d0010000000000000000000000000000","status":"sent","airtime_ms":304,"left_ms":19696,"at":1796385601}`
	var r Result
	if err := json.Unmarshal([]byte(msg), &r); err != nil {
		t.Fatal(err)
	}
	if r.Status != StatusSent || r.AirtimeMs != 304 || r.LeftMs != 19696 || r.OriginID != obsKey {
		t.Fatalf("parsed %+v", r)
	}
}

func TestResultSanitize(t *testing.T) {
	cases := []struct {
		in, want Result
	}{
		{Result{Reason: "duty_cycle", AirtimeMs: 304, LeftMs: 19696}, Result{Reason: "duty_cycle", AirtimeMs: 304, LeftMs: 19696}},
		{Result{Reason: "busy2", AirtimeMs: 0, LeftMs: MaxResultMs}, Result{Reason: "busy2", AirtimeMs: 0, LeftMs: MaxResultMs}},
		{Result{Reason: strings.Repeat("a", 32)}, Result{Reason: strings.Repeat("a", 32)}},
		{Result{Reason: strings.Repeat("a", 33)}, Result{}},
		{Result{Reason: "<b>hi</b>"}, Result{}},
		{Result{Reason: "Duty"}, Result{}},
		{Result{Reason: "duty cycle"}, Result{}},
		{Result{Reason: "dütÿ"}, Result{}},
		{Result{AirtimeMs: -1, LeftMs: MaxResultMs + 1}, Result{AirtimeMs: 0, LeftMs: MaxResultMs}},
		{Result{AirtimeMs: 1 << 62, LeftMs: -1 << 62}, Result{AirtimeMs: MaxResultMs, LeftMs: 0}},
	}
	for _, c := range cases {
		got := c.in
		got.Sanitize()
		if got != c.want {
			t.Errorf("Sanitize(%+v) = %+v, want %+v", c.in, got, c.want)
		}
	}
}

func TestDownlinkStatusValid(t *testing.T) {
	ok := DownlinkStatus{V: 1, State: StateOn, BudgetMs: 36000, LeftMs: 35000}
	if !ok.Valid() {
		t.Fatal("valid object refused")
	}
	for _, d := range []DownlinkStatus{
		{V: 0, State: StateOn},
		{V: 1, State: "maybe"},
		{V: 1, State: ""},
		{V: 1, State: StateOn, BudgetMs: -1},
		{V: 1, State: StateOn, LeftMs: -1},
	} {
		d := d
		if d.Valid() {
			t.Errorf("%+v accepted", d)
		}
	}
	var nilStatus *DownlinkStatus
	if nilStatus.Valid() {
		t.Error("nil accepted")
	}
}

func TestCommandIDs(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 100; i++ {
		id, err := NewCommandID()
		if err != nil || !ValidCommandID(id) || seen[id] {
			t.Fatalf("bad or repeated id %q (%v)", id, err)
		}
		seen[id] = true
	}
	if ValidCommandID(strings.Repeat("A", 32)) || ValidCommandID(strings.Repeat("a", 31)) {
		t.Fatal("invalid ids accepted")
	}
}

func TestTopicAndKeys(t *testing.T) {
	if CommandTopic(strings.ToLower(obsKey)) != "meshcore/downlink/"+obsKey {
		t.Fatal("command topic must use the uppercase key")
	}
	if NormalizeKey(strings.ToLower(obsKey)) != obsKey || NormalizeKey("abc") != "" {
		t.Fatal("NormalizeKey")
	}
}

func TestConfigGatesAndLimits(t *testing.T) {
	var c *Config
	if c.Requested() {
		t.Fatal("nil config requested")
	}
	l := c.Limits()
	if l.AccountPerHour != 60 || l.AccountBurst != 10 || l.CliPerHour != 30 || l.FloodLoginEvery != 10*time.Minute ||
		l.InstancePerHour != 600 || l.ObserverSpacing != 3*time.Second || l.ObserverFresh != 15*time.Minute ||
		l.LogRetention != 30*24*time.Hour || l.AdminKeysMax != 20 {
		t.Fatalf("defaults %+v", l)
	}
	c = &Config{AccountPerHour: 100000, InstancePerHour: -5, ObserverSpacingSecs: 10, CliPerHour: 601}
	l = c.Limits()
	if l.AccountPerHour != 60 || l.InstancePerHour != 600 || l.ObserverSpacing != 10*time.Second || l.CliPerHour != 30 {
		t.Fatalf("bounded %+v", l)
	}
	if l = (&Config{CliPerHour: 600}).Limits(); l.CliPerHour != 600 {
		t.Fatalf("cliPerHour 600 is allowed: %+v", l)
	}
	if l = (&Config{AdminKeysMax: 100}).Limits(); l.AdminKeysMax != 100 {
		t.Fatalf("adminKeysMax 100 is allowed: %+v", l)
	}
	if l = (&Config{AdminKeysMax: 101}).Limits(); l.AdminKeysMax != 20 {
		t.Fatalf("adminKeysMax 101: %+v", l)
	}
	c.ApplyGates(func(path ...string) bool { return strings.Join(path, ".") == "gateway.enabled" })
	if !c.Requested() {
		t.Fatal("gateway.enabled did not switch it on")
	}
	c.ApplyGates(func(path ...string) bool { return false })
	if c.Requested() {
		t.Fatal("a false gate left it on")
	}
	c.Sources = []string{"a", "b"}
	if !c.HasSource("b") || c.HasSource("c") || c.HasSource("") {
		t.Fatal("HasSource")
	}
}

// gateway.maxHops: the most hops a
// route may have on this instance, 0 (only direct) to MaxRouteHops, default
// 1. Read from JSON, 0 stays 0; a value out of range is the default.
func TestConfigMaxHops(t *testing.T) {
	var nilCfg *Config
	if got := nilCfg.Limits().MaxHops; got != 1 {
		t.Errorf("nil config: %d, want 1", got)
	}
	for js, want := range map[string]int{
		`{}`: 1, `{"maxHops":0}`: 0, `{"maxHops":1}`: 1, `{"maxHops":2}`: 2, `{"maxHops":4}`: 4,
		`{"maxHops":5}`: 1, `{"maxHops":-1}`: 1, `{"maxHops":null}`: 1,
	} {
		var c Config
		if err := json.Unmarshal([]byte(js), &c); err != nil {
			t.Fatalf("%s: %v", js, err)
		}
		if got := c.Limits().MaxHops; got != want {
			t.Errorf("%s: %d, want %d", js, got, want)
		}
	}
	if MaxRouteHops != 4 {
		t.Errorf("MaxRouteHops %d, want 4", MaxRouteHops)
	}
}
