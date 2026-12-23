package main

import (
	"testing"
	"time"

	"github.com/meshcore-analyzer/gateway"
)

// Between applySwitch's read of the row and its update, an answer can reset
// the count, the owner can turn the switch off, another switch can come or
// the route can change. The update holds against each: the switch is
// refused with the reason that fits, and the row stays as the change left it.
func TestTelemetryAutoSwitch_TheRowChangesBeforeTheUpdate(t *testing.T) {
	r := newTelRig(t)
	m1, m2 := r.hopNode(0x33), r.hopNode(0x44)
	r.optIn(true, gwObserver, withHop(m1), switchAutoOn(true))
	r.pickedADayAgo()
	cases := []struct {
		name, reason, change string
		args                 []interface{}
	}{
		{"an answer came", reasonSwitchNotDue, `awaiting = 0, misses = 0`, nil},
		{"the owner turned the switch off", reasonSwitchNotDue, `auto_switch = 0`, nil},
		{"another switch came", reasonSwitchNotDue, `switched_at = ?`, []interface{}{r.clock.Unix()}},
		{"the route changed", reasonRouteChanged, `hop = ?`, []interface{}{m2}},
		{"the owner picked the route again", reasonSwitchNotDue, `enabled_at = ?`, []interface{}{r.clock.Unix()}},
	}
	for _, c := range cases {
		r.exec(`UPDATE gateway_telemetry_nodes SET hop = ?, auto_switch = 1, switched_at = NULL, enabled_at = ?,
			switched_from_observer = NULL, switched_from_hop = NULL WHERE pubkey = ?`, m1, r.clock.Add(-24*time.Hour).Unix(), r.repHex)
		r.unanswered(3)
		r.tr.afterSwitchRead = func() {
			r.exec(`UPDATE gateway_telemetry_nodes SET `+c.change+` WHERE pubkey = ?`, append(c.args, r.repHex)...)
		}
		res := r.optIn(true, gwObserver, switchTo("", gwObserver, m1))
		r.tr.afterSwitchRead = nil
		if res.Status != gateway.StatusRefused || res.Reason != c.reason {
			t.Errorf("%s: %+v, want refused %s", c.name, res, c.reason)
		}
		if s := r.switchState(); s.fromObserver.Valid || s.fromHop.Valid {
			t.Errorf("%s: switched anyway: %+v", c.name, s)
		}
	}
}
