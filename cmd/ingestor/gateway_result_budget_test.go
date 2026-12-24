package main

import (
	"strconv"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// A result's left_ms is the budget the observer had when it decided the
// command. A Scout keeps a result while its downlink slot is offline and
// sends it once the slot is back, with "at" read only then, so an old
// left_ms can come after a newer status and look new. The stored budget
// follows a result only when the result came through the source of the
// stored status and its command was published no earlier than that status
// arrived.
func TestGatewayResultBudgetOnlyFromANewerResultOfTheStatusSource(t *testing.T) {
	const (
		statusLeft = 35777
		resultLeft = 19696
		other      = "other"
	)
	cases := []struct {
		name         string
		statusSource string
		statusAfter  time.Duration // the status arrived this long after the command was published
		want         int
	}{
		{"an older result from another source", other, 5 * time.Second, statusLeft},
		{"a newer result from the same source", gwSource, -5 * time.Second, resultLeft},
		{"a result published in the status's second", gwSource, 0, resultLeft},
		{"an older result from the same source", gwSource, time.Second, statusLeft},
		{"a newer result from another source", other, -5 * time.Second, statusLeft},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := newGwRig(t)
			req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
			if res := r.send(req); res.Status != gateway.StatusPublished {
				t.Fatalf("result %+v", res)
			}
			statusAt := r.clock.Add(c.statusAfter)
			d := &gateway.DownlinkStatus{V: 1, State: gateway.StateOn, BudgetMs: 36000, LeftMs: statusLeft}
			if err := r.store.UpdateObserverDownlink(gwObserver, c.statusSource, d, statusAt); err != nil {
				t.Fatal(err)
			}
			// The result comes through the source its command went out on,
			// stamped after both the publish and the status, as a kept
			// result is.
			at := r.clock
			if statusAt.After(at) {
				at = statusAt
			}
			msg := newMockMsg("meshcore/AAR/"+gwObserver+"/txresult", `{"v":1,"origin_id":"`+gwObserver+
				`","id":"`+req.RequestID+`","status":"sent","airtime_ms":304,"left_ms":`+strconv.Itoa(resultLeft)+
				`,"at":`+strconv.FormatInt(at.Unix()+1, 10)+`}`)
			handleMessage(r.store, "test", MQTTSource{Name: gwSource}, msg, nil, nil, gatewayTestConfig())
			if status, _, _ := r.logRow(req.RequestID); status != gateway.StatusSent {
				t.Fatalf("log status %q: the result itself was not taken", status)
			}
			if n := r.count(`SELECT downlink_left_ms FROM observers WHERE id = ?`, gwObserver); n != c.want {
				t.Fatalf("observer budget left %d, want %d", n, c.want)
			}
		})
	}
}
