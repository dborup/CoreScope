package gateway

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Updates through MeshView (Scout, contract §3, §5, §6 and §9): the queue
// file the server writes for the ingestor, the message the ingestor
// publishes, and the operator's switch and limit.

func validOperatorUpdate() UpdateRequest {
	return UpdateRequest{
		RequestID: "7a3e9c1d5b2f4086a1c3e5f7092b4d6e",
		CreatedAt: 1796385600000,
		Operator:  true,
		Observer:  obsKey,
		Source:    "meshview-devauth",
	}
}

func validSiteAdminUpdate() UpdateRequest {
	r := validOperatorUpdate()
	r.Operator, r.AccountID, r.SiteAdmin = false, "acct1", true
	return r
}

func TestUpdateRequestValidate(t *testing.T) {
	if err := validOperatorUpdate().Validate(); err != nil {
		t.Fatalf("the operator's request refused: %v", err)
	}
	if err := validSiteAdminUpdate().Validate(); err != nil {
		t.Fatalf("a site admin's request refused: %v", err)
	}
	cases := map[string]func(*UpdateRequest){
		"no id":                   func(r *UpdateRequest) { r.RequestID = "" },
		"id in uppercase":         func(r *UpdateRequest) { r.RequestID = strings.ToUpper(r.RequestID) },
		"id too short":            func(r *UpdateRequest) { r.RequestID = r.RequestID[:30] },
		"no time":                 func(r *UpdateRequest) { r.CreatedAt = 0 },
		"observer in lowercase":   func(r *UpdateRequest) { r.Observer = strings.ToLower(obsKey) },
		"observer not a key":      func(r *UpdateRequest) { r.Observer = "B0B0" },
		"no source":               func(r *UpdateRequest) { r.Source = "" },
		"nobody asked":            func(r *UpdateRequest) { r.Operator = false },
		"operator and an account": func(r *UpdateRequest) { r.AccountID = "acct1" },
		"operator as site admin":  func(r *UpdateRequest) { r.SiteAdmin = true },
		// The owner's own door comes later (M5): an account asks only as a
		// site admin for now.
		"an account, not a site admin": func(r *UpdateRequest) { r.Operator, r.AccountID = false, "acct1" },
		"a site admin with no account": func(r *UpdateRequest) { r.Operator, r.SiteAdmin = false, true },
	}
	for name, mod := range cases {
		r := validOperatorUpdate()
		mod(&r)
		if err := r.Validate(); err == nil {
			t.Errorf("%s: %+v validated", name, r)
		}
	}
}

// The queue sorts by requestId and createdAt read from the JSON, so the tags
// must be exactly those.
func TestUpdateRequestJSON(t *testing.T) {
	b, _ := json.Marshal(validOperatorUpdate())
	if string(b) != `{"requestId":"7a3e9c1d5b2f4086a1c3e5f7092b4d6e","createdAt":1796385600000,"operator":true,`+
		`"observer":"`+obsKey+`","source":"meshview-devauth"}` {
		t.Fatalf("operator's request %s", b)
	}
	b, _ = json.Marshal(validSiteAdminUpdate())
	if string(b) != `{"requestId":"7a3e9c1d5b2f4086a1c3e5f7092b4d6e","createdAt":1796385600000,"accountId":"acct1",`+
		`"siteAdmin":true,"observer":"`+obsKey+`","source":"meshview-devauth"}` {
		t.Fatalf("site admin's request %s", b)
	}
}

// The message is exactly §3's: v, id, do and exp, in that order, and never
// a tx (a message with tx is a packet command, whatever else it carries)
// or a raw field (CoreScope stores any JSON with a string raw as a packet).
func TestUpdateCommandJSON(t *testing.T) {
	b, err := json.Marshal(NewUpdateCommand("7a3e9c1d5b2f4086a1c3e5f7092b4d6e", 1796385630))
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"v":1,"id":"7a3e9c1d5b2f4086a1c3e5f7092b4d6e","do":"update","exp":1796385630}` {
		t.Fatalf("update message %s does not match the contract", b)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"tx", "raw"} {
		if _, ok := m[k]; ok {
			t.Fatalf("%s has a %s field", b, k)
		}
	}
}

type fakeValueQueue struct {
	id  string
	v   interface{}
	max int
	err error
}

func (q *fakeValueQueue) EnqueueValue(id string, v interface{}, maxQueued int) error {
	q.id, q.v, q.max = id, v, maxQueued
	return q.err
}

// EnqueueUpdate is the one way a request goes into the queue: checked
// first, under its own id, bounded as the packet queue is.
func TestEnqueueUpdate(t *testing.T) {
	q := &fakeValueQueue{}
	r := validSiteAdminUpdate()
	if err := EnqueueUpdate(q, r); err != nil {
		t.Fatal(err)
	}
	if q.id != r.RequestID || q.max != MaxQueued || q.v != r {
		t.Fatalf("queued %q %v (max %d)", q.id, q.v, q.max)
	}
	bad := r
	bad.SiteAdmin = false
	q = &fakeValueQueue{}
	if err := EnqueueUpdate(q, bad); err == nil || q.id != "" {
		t.Fatalf("an invalid request went in (%v, %q)", err, q.id)
	}
	full := errors.New("full")
	if err := EnqueueUpdate(&fakeValueQueue{err: full}, r); !errors.Is(err, full) {
		t.Fatalf("the queue's error %v", err)
	}
}

func TestUpdateQueueDir(t *testing.T) {
	db := filepath.Join("data", "meshcore.db")
	got := UpdateQueueDir(db)
	if got != filepath.Join("data", "gateway-update-requests") || got == QueueDir(db) || got == TelemetryQueueDir(db) {
		t.Fatalf("update queue %q", got)
	}
}

// gateway.updates.enabled is read from that exact key only, and needs the
// gateway on. Off by default.
func TestUpdatesGate(t *testing.T) {
	on := func(keys ...string) func(path ...string) bool {
		return func(path ...string) bool {
			p := strings.Join(path, ".")
			for _, k := range keys {
				if k == p {
					return true
				}
			}
			return false
		}
	}
	for name, tc := range map[string]struct {
		cfg  *Config
		keys []string
		want bool
	}{
		"nil":                     {nil, nil, false},
		"no updates block":        {&Config{}, []string{"gateway.enabled"}, false},
		"gateway off":             {&Config{Updates: &UpdatesConfig{}}, []string{"gateway.updates.enabled"}, false},
		"updates off":             {&Config{Updates: &UpdatesConfig{}}, []string{"gateway.enabled"}, false},
		"both on":                 {&Config{Updates: &UpdatesConfig{}}, []string{"gateway.enabled", "gateway.updates.enabled"}, true},
		"a key in the wrong case": {&Config{Updates: &UpdatesConfig{}}, []string{"gateway.enabled", "gateway.updates.Enabled"}, false},
	} {
		// The JSON value is ignored: only the exact key, through ApplyGates.
		if tc.cfg != nil && tc.cfg.Updates != nil {
			yes := true
			tc.cfg.Updates.Enabled = &yes
		}
		tc.cfg.ApplyGates(on(tc.keys...))
		if got := tc.cfg.UpdatesRequested(); got != tc.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}

// gateway.updates.perScoutHours: at most one update a Scout answered
// started in this many hours, 1 to 168, default 6.
func TestUpdatePerScout(t *testing.T) {
	var nilCfg *Config
	if got := nilCfg.UpdatePerScout(); got != 6*time.Hour {
		t.Errorf("nil config: %v", got)
	}
	for js, want := range map[string]time.Duration{
		`{}`: 6 * time.Hour, `{"updates":{}}`: 6 * time.Hour, `{"updates":{"perScoutHours":1}}`: time.Hour,
		`{"updates":{"perScoutHours":24}}`: 24 * time.Hour, `{"updates":{"perScoutHours":168}}`: 168 * time.Hour,
		`{"updates":{"perScoutHours":0}}`: 6 * time.Hour, `{"updates":{"perScoutHours":-1}}`: 6 * time.Hour,
		`{"updates":{"perScoutHours":169}}`: 6 * time.Hour,
	} {
		var c Config
		if err := json.Unmarshal([]byte(js), &c); err != nil {
			t.Fatalf("%s: %v", js, err)
		}
		if got := c.UpdatePerScout(); got != want {
			t.Errorf("%s: %v, want %v", js, got, want)
		}
	}
}

// A Scout answers an update message started (§6). It is an observer's
// status; the ingestor takes it only for an update message's row.
func TestStartedIsAnObserverStatus(t *testing.T) {
	if !IsObserverStatus(StatusStarted) || StatusStarted != "started" {
		t.Fatal("started is not an observer status")
	}
	for _, s := range []string{StatusPublished, StatusPublishFailed, StatusRefused, "start", ""} {
		if IsObserverStatus(s) {
			t.Errorf("%q taken as an observer status", s)
		}
	}
}

// One request per Scout at a time: an update holds its Scout while it waits
// for its first answer, and longer once the Scout started it. Both windows
// are shorter than the shortest per-Scout limit, so a started update is
// held by the limit after its window ends.
func TestUpdateWindows(t *testing.T) {
	if UpdateAnswerWindow <= CommandTTL || UpdateAnswerWindow >= UpdateRunWindow {
		t.Fatalf("answer window %v, command ttl %v, run window %v", UpdateAnswerWindow, CommandTTL, UpdateRunWindow)
	}
	if UpdateRunWindow >= time.Hour {
		t.Fatalf("run window %v is not below the shortest limit", UpdateRunWindow)
	}
}
