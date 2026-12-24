package main

import (
	"context"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// Updates through MeshView (Scout, contract §6 and §9): a Scout's downlink
// object on MeshView's connection carries update. The ingestor stores it
// with the rest of the object, in observers.downlink_update, and clears it
// with it. Only a JSON true counts; left out it is false, and a value that
// is not a boolean makes the object malformed, which clears the state.

func downlinkUpdate(t *testing.T, s *Store) *int64 {
	t.Helper()
	var v *int64
	if err := s.db.QueryRow(`SELECT downlink_update FROM observers WHERE id = ?`, gwObserver).Scan(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestStatusDownlinkStoresUpdate(t *testing.T) {
	topic := "meshcore/AAR/" + gwObserver + "/status"
	store := newTestStore(t)
	cfg := gatewayTestConfig()
	send := func(obj string) {
		handleMessage(store, "test", MQTTSource{Name: gwSource}, newMockMsg(topic, statusJSON(obj)), nil, nil, cfg)
	}
	steps := []struct {
		name   string
		obj    string
		state  string // "" = cleared
		update int64  // -1 = NULL
	}{
		{"on, update on", `{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"cli":true,"update":true}`, "on", 1},
		{"on, update off", `{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"cli":true,"update":false}`, "on", 0},
		// Downlink off and updates on: the Scout sends the object only for
		// update, with state "off" (§6). It is stored like any other.
		{"sent only for update", `{"v":1,"state":"off","budget_ms":36000,"left_ms":36000,"cli":true,"update":true}`, "off", 1},
		{"an observer without updates", `{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"cli":true}`, "on", 0},
		{"update on again", `{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"update":true}`, "on", 1},
		{"null reads as false", `{"v":1,"state":"on","budget_ms":36000,"left_ms":35000,"update":null}`, "on", 0},
		{"update on before a bad one", `{"v":1,"state":"off","budget_ms":36000,"left_ms":36000,"update":true}`, "off", 1},
		{"a string is malformed", `{"v":1,"state":"off","budget_ms":36000,"left_ms":36000,"update":"true"}`, "", -1},
		{"update on before a number", `{"v":1,"state":"off","budget_ms":36000,"left_ms":36000,"update":true}`, "off", 1},
		{"a number is malformed", `{"v":1,"state":"off","budget_ms":36000,"left_ms":36000,"update":1}`, "", -1},
		{"update on before both switches go off", `{"v":1,"state":"off","budget_ms":36000,"left_ms":36000,"update":true}`, "off", 1},
		// Both switches off: no object, so the column is cleared with it.
		{"no object", ``, "", -1},
	}
	for _, st := range steps {
		send(st.obj)
		state, _, _ := downlinkState(t, store)
		update := downlinkUpdate(t, store)
		gotState := ""
		if state != nil {
			gotState = *state
		}
		gotUpdate := int64(-1)
		if update != nil {
			gotUpdate = *update
		}
		if gotState != st.state || gotUpdate != st.update {
			t.Fatalf("%s: state %q update %d, want %q %d", st.name, gotState, gotUpdate, st.state, st.update)
		}
	}
}

// The gateway reads update with the rest of the observer's state, and a
// cleared state reads as no update.
func TestObserverDownlinkReadsUpdate(t *testing.T) {
	store := newTestStore(t)
	if err := store.UpsertObserverAt(gwObserver, "bench", "XXX", nil, ""); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	for _, want := range []bool{true, false, true} {
		d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOff, BudgetMs: 36000, LeftMs: 36000, Update: want}
		if err := store.UpdateObserverDownlink(gwObserver, gwSource, d, time.Unix(1_800_000_000, 0)); err != nil {
			t.Fatal(err)
		}
		got, err := store.ObserverDownlink(ctx, gwObserver)
		if err != nil || got.Update != want || got.State != gateway.StateOff {
			t.Fatalf("stored update %v, read %+v (%v)", want, got, err)
		}
	}
	if err := store.ClearObserverDownlink(gwObserver, gwSource); err != nil {
		t.Fatal(err)
	}
	if got, err := store.ObserverDownlink(ctx, gwObserver); err != nil || got.Update || got.State != "" {
		t.Fatalf("after the clear: %+v (%v)", got, err)
	}
	if v := downlinkUpdate(t, store); v != nil {
		t.Fatalf("downlink_update %d after the clear, want NULL", *v)
	}
}
