package main

import (
	"database/sql"
	"strconv"
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// sendBudgetResult delivers the observer's "sent" result for command id,
// with budget left, through the source the command went out on, stamped
// at, as handleMessage gets it.
func sendBudgetResult(t *testing.T, r *gwRig, id string, left int, at time.Time) {
	t.Helper()
	msg := newMockMsg("meshcore/AAR/"+gwObserver+"/txresult", `{"v":1,"origin_id":"`+gwObserver+
		`","id":"`+id+`","status":"sent","airtime_ms":304,"left_ms":`+strconv.Itoa(left)+
		`,"at":`+strconv.FormatInt(at.Unix(), 10)+`}`)
	handleMessage(r.store, "test", MQTTSource{Name: gwSource}, msg, nil, nil, gatewayTestConfig())
	if status, _, _ := r.logRow(id); status != gateway.StatusSent {
		t.Fatalf("log status %q: the result itself was not taken", status)
	}
}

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
			// The result is stamped after both the publish and the status,
			// as a kept result is.
			at := r.clock
			if statusAt.After(at) {
				at = statusAt
			}
			sendBudgetResult(t, r, req.RequestID, resultLeft, at.Add(time.Second))
			if n := r.count(`SELECT downlink_left_ms FROM observers WHERE id = ?`, gwObserver); n != c.want {
				t.Fatalf("observer budget left %d, want %d", n, c.want)
			}
		})
	}
}

// Two results are ordered by their commands' publish times too, not only
// against the stored status: the stored budget follows a result only when
// its command was published no earlier than the command of the last result
// that moved it; of two published in one second, the later to arrive wins.
// A status starts the comparison afresh, as does a status that clears the
// object. A result for a command no broker got (its published_at cleared,
// still taken as a result) never moves the budget.
func TestGatewayResultBudgetFollowsTheNewestDecision(t *testing.T) {
	const (
		firstLeft  = 36000 // the rig's status
		aLeft      = 35000
		bLeft      = 30000
		notSent    = 25000
		statusLeft = 33000
	)
	type step struct {
		do       string // "A", "B" or "N": that command's result; "status" or "clear": a status with or without the object
		wantLeft int64  // the stored budget after the step, 0 for none
		wantPub  string // the command whose published_at the comparison holds after the step, "" for none
	}
	cases := []struct {
		name      string
		oneSecond bool // B's published_at is A's
		steps     []step
	}{
		{"B's result then A's keeps B's budget", false, []step{{"B", bLeft, "B"}, {"A", bLeft, "B"}}},
		{"A's result then B's moves to B's", false, []step{{"A", aLeft, "A"}, {"B", bLeft, "B"}}},
		{"of two published in one second the later to arrive wins", true, []step{{"B", bLeft, "B"}, {"A", aLeft, "A"}}},
		{"a status after a result starts the comparison afresh", false, []step{
			{"B", bLeft, "B"}, {"status", statusLeft, ""}, {"A", aLeft, "A"}}},
		{"a cleared object starts it afresh", false, []step{
			{"B", bLeft, "B"}, {"clear", 0, ""}, {"status", statusLeft, ""}, {"A", aLeft, "A"}}},
		{"a not-sent command's result leaves the status's budget", false, []step{{"N", firstLeft, ""}}},
		{"a not-sent command's result leaves a result's budget", false, []step{{"A", aLeft, "A"}, {"N", aLeft, "A"}}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := newGwRig(t) // its status arrived at t0
			publish := func(down bool) (string, int64) {
				t.Helper()
				req := r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))
				r.pub.down = down
				res := r.send(req)
				r.pub.down = false
				if (res.Status == gateway.StatusPublished) == down {
					t.Fatalf("send (connection down %v): %+v", down, res)
				}
				var at sql.NullInt64
				if err := r.store.db.QueryRow(`SELECT published_at FROM gateway_log WHERE id = ?`, req.RequestID).Scan(&at); err != nil {
					t.Fatal(err)
				}
				if at.Valid == down {
					t.Fatalf("published_at %v with the connection down %v", at, down)
				}
				return req.RequestID, at.Int64
			}
			// A at t1, B at t2 > t1, both after the status; N found no
			// connection, so its published_at is cleared.
			r.clock = r.clock.Add(time.Second)
			idA, atA := publish(false)
			r.clock = r.clock.Add(5 * time.Second)
			idB, atB := publish(false)
			r.clock = r.clock.Add(5 * time.Second)
			idN, _ := publish(true)
			if c.oneSecond {
				// The observer's spacing keeps two of its commands out of one
				// second; this is the order the comparison cannot tell.
				r.exec(`UPDATE gateway_log SET published_at = ? WHERE id = ?`, atA, idB)
				atB = atA
			}
			ids := map[string]string{"A": idA, "B": idB, "N": idN}
			left := map[string]int{"A": aLeft, "B": bLeft, "N": notSent}
			pubAt := map[string]int64{"A": atA, "B": atB}
			resultAt := r.clock.Add(time.Minute)
			for i, s := range c.steps {
				switch s.do {
				case "status":
					// Stamped in A's second, before B's publish, as after a
					// step back of the clock: only a fresh comparison lets
					// A's result through.
					payload := `{"downlink":{"v":1,"state":"on","budget_ms":36000,"left_ms":` + strconv.Itoa(statusLeft) + `}}`
					if err := storeDownlinkStatus(r.store, gatewayTestConfig().Gateway, gwSource, gwObserver, gwObserver,
						[]byte(payload), time.Unix(atA, 0)); err != nil {
						t.Fatal(err)
					}
				case "clear":
					if err := storeDownlinkStatus(r.store, gatewayTestConfig().Gateway, gwSource, gwObserver, gwObserver,
						[]byte(`{}`), resultAt); err != nil {
						t.Fatal(err)
					}
				default:
					sendBudgetResult(t, r, ids[s.do], left[s.do], resultAt)
				}
				resultAt = resultAt.Add(time.Second)
				var gotLeft, gotPub sql.NullInt64
				if err := r.store.db.QueryRow(`SELECT downlink_left_ms, downlink_result_published_at FROM observers WHERE id = ?`,
					gwObserver).Scan(&gotLeft, &gotPub); err != nil {
					t.Fatal(err)
				}
				if gotLeft.Int64 != s.wantLeft || gotLeft.Valid != (s.wantLeft != 0) {
					t.Fatalf("step %d (%s): budget left %v, want %d", i, s.do, gotLeft, s.wantLeft)
				}
				if want, ok := pubAt[s.wantPub]; gotPub.Int64 != want || gotPub.Valid != ok {
					t.Fatalf("step %d (%s): the comparison holds %v, want %q's published_at (%d, %v)", i, s.do, gotPub, s.wantPub, want, ok)
				}
			}
		})
	}
}
