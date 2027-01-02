package main

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

// A Scout's grants across its owners' links and accounts: they stand
// whichever way a link ends or an account goes; the shared rule pauses
// the rows through the Scout while it has no verified owner, and lets
// them run again once an account links it verified. Node 0 is the Scout's
// node; the asker's repeaters are fixtures.

var (
	grantTarget  = fmt.Sprintf("%064x", 0xe1)
	grantTarget2 = fmt.Sprintf("%064x", 0xe2)
)

// scoutGrants puts the asker's two rows through node 0's Scout, one
// approved by approver and one waiting on a request, and returns the
// Scout's observer id.
func (r *linkRig) scoutGrants(asker, approver string) string {
	r.t.Helper()
	scout := strings.ToUpper(r.nodes[0].pk)
	for _, q := range []struct {
		sql  string
		args []interface{}
	}{
		{`INSERT INTO gateway_telemetry_nodes (pubkey, account_id, observer, enabled_at) VALUES (?, ?, ?, 1), (?, ?, ?, 1)`,
			[]interface{}{grantTarget, asker, scout, grantTarget2, asker, scout}},
		{`INSERT INTO gateway_scout_grants (observer, target, state, requested_at, decided_at, approved_at, decided_by)
			VALUES (?, ?, 'approved', 1, 2, 2, ?), (?, ?, 'requested', 3, NULL, NULL, NULL)`,
			[]interface{}{scout, grantTarget, approver, scout, grantTarget2}},
	} {
		if _, err := r.store.db.Exec(q.sql, q.args...); err != nil {
			r.t.Fatal(err)
		}
	}
	return scout
}

// grantsStand fails unless both pairs are still there in their states.
func (r *linkRig) grantsStand(scout string) {
	r.t.Helper()
	if n := r.count(`SELECT COUNT(*) FROM gateway_scout_grants WHERE observer = ? AND
		((target = ? AND state = 'approved' AND approved_at = 2) OR (target = ? AND state = 'requested'))`, scout, grantTarget, grantTarget2); n != 2 {
		r.t.Fatalf("%d of the 2 pairs stand", n)
	}
}

func (r *linkRig) ruleFor(asker, scout string) (approved, requested string) {
	r.t.Helper()
	answer := func(target string) string {
		runs, reason := rule(r.t, r.store.db, asker, scout, target)
		if runs {
			return "runs"
		}
		return reason
	}
	return answer(grantTarget), answer(grantTarget2)
}

func TestScoutGrantsThroughLinkEnds(t *testing.T) {
	ends := []struct {
		name string
		end  func(r *linkRig, owner string)
	}{
		{"left", func(r *linkRig, owner string) {
			if res := r.cmd(account.Command{Op: account.OpLeave, AccountID: owner, PubKey: r.nodes[0].pk}); res.Status != account.RequestDone {
				r.t.Fatalf("leave: %+v", res)
			}
		}},
		{"removed by the admin", func(r *linkRig, owner string) {
			if res := r.cmd(account.Command{Op: account.OpAdminLinkRemove, LinkID: r.linkID(owner, 0)}); res.Status != account.RequestDone {
				r.t.Fatalf("remove: %+v", res)
			}
		}},
		{"account deleted", func(r *linkRig, owner string) {
			if res := r.cmd(account.Command{Op: account.OpDelete, AccountID: owner}); res.Status != account.RequestDone {
				r.t.Fatalf("delete: %+v", res)
			}
		}},
	}
	for _, e := range ends {
		t.Run(e.name, func(t *testing.T) {
			r := newLinkRig(t, nil)
			r.heard(0, advRepeater)
			owner, asker := r.acct(1), r.acct(9)
			r.linked(owner, 0)
			scout := r.scoutGrants(asker, owner)
			if a, q := r.ruleFor(asker, scout); a != "runs" || q != gateway.ReasonAwaitingApproval {
				t.Fatalf("before: %s, %s", a, q)
			}
			e.end(r, owner)
			if a, q := r.ruleFor(asker, scout); a != gateway.ReasonObserverNotOwned || q != gateway.ReasonObserverNotOwned {
				t.Fatalf("the last owner gone: %s, %s", a, q)
			}
			r.grantsStand(scout)
			// A new verified owner: the approval runs again, the request
			// waits on them.
			r.linked(r.acct(2), 0)
			if a, q := r.ruleFor(asker, scout); a != "runs" || q != gateway.ReasonAwaitingApproval {
				t.Fatalf("a new owner: %s, %s", a, q)
			}
			r.grantsStand(scout)
		})
	}
	// With a second verified owner, the first going changes nothing.
	t.Run("not the last owner", func(t *testing.T) {
		r := newLinkRig(t, nil)
		r.heard(0, advRepeater)
		owner, other, asker := r.acct(1), r.acct(2), r.acct(9)
		r.linked(owner, 0)
		r.linked(other, 0)
		scout := r.scoutGrants(asker, owner)
		r.cmd(account.Command{Op: account.OpLeave, AccountID: owner, PubKey: r.nodes[0].pk})
		if a, q := r.ruleFor(asker, scout); a != "runs" || q != gateway.ReasonAwaitingApproval {
			t.Fatalf("one of two owners gone: %s, %s", a, q)
		}
		r.grantsStand(scout)
	})
	// evicted and upgraded end only self-reported links, which never make
	// an account the Scout's owner: the rule's answer moves only with the
	// verified links, and the grants stand.
	t.Run("evicted", func(t *testing.T) {
		r := newLinkRig(t, &account.Config{NewOwnersPerNodePerDay: 20})
		r.heard(0, advRepeater)
		v1, v2, v3, s1, s2, asker := r.acct(1), r.acct(2), r.acct(3), r.acct(4), r.acct(5), r.acct(9)
		r.linked(v1, 0)
		r.selfReported(s1, 0)
		r.linked(v2, 0)
		r.selfReported(s2, 0)
		r.linked(v3, 0)
		scout := r.scoutGrants(asker, v1)
		r.linked(r.acct(6), 0)
		if n := r.count(`SELECT COUNT(*) FROM account_node_links WHERE account_id = ? AND status = 'evicted'`, s2); n != 1 {
			t.Fatalf("setup: %d evicted links", n)
		}
		if a, q := r.ruleFor(asker, scout); a != "runs" || q != gateway.ReasonAwaitingApproval {
			t.Fatalf("after the eviction: %s, %s", a, q)
		}
		r.grantsStand(scout)
	})
	t.Run("upgraded", func(t *testing.T) {
		r := newLinkRig(t, nil)
		r.heard(0, advRepeater)
		s, asker := r.acct(1), r.acct(9)
		r.selfReported(s, 0)
		scout := r.scoutGrants(asker, s)
		if a, q := r.ruleFor(asker, scout); a != gateway.ReasonObserverNotOwned || q != gateway.ReasonObserverNotOwned {
			t.Fatalf("a self-reported owner only: %s, %s", a, q)
		}
		r.linked(s, 0)
		if n := r.count(`SELECT COUNT(*) FROM account_node_links WHERE account_id = ? AND status = 'upgraded'`, s); n != 1 {
			t.Fatalf("setup: %d upgraded links", n)
		}
		if a, q := r.ruleFor(asker, scout); a != "runs" || q != gateway.ReasonAwaitingApproval {
			t.Fatalf("upgraded to verified: %s, %s", a, q)
		}
		r.grantsStand(scout)
	})
}

// Deleting an account, on its own request or after 24 months without a
// sign-in, empties decided_by on the grants it decided, in the same
// transaction; the grants stand, another owner's keep theirs, and the
// deletion goes through.
func TestScoutGrantsAccountDeleted(t *testing.T) {
	for _, how := range []string{"on request", "after 24 months"} {
		t.Run(how, func(t *testing.T) {
			r := newLinkRig(t, nil)
			r.heard(0, advRepeater)
			a, b := r.acct(1), r.acct(2)
			r.linked(a, 0)
			r.linked(b, 0)
			scout := strings.ToUpper(r.nodes[0].pk)
			if _, err := r.store.db.Exec(`INSERT INTO gateway_scout_grants (observer, target, state, requested_at, decided_at, approved_at, decided_by)
				VALUES (?, ?, 'approved', 1, 2, 2, ?), (?, ?, 'declined', 1, 2, NULL, ?), (?, ?, 'approved', 1, 2, 2, ?)`,
				scout, grantTarget, a, scout, grantTarget2, a, scout, fmt.Sprintf("%064x", 0xe3), b); err != nil {
				t.Fatal(err)
			}
			switch how {
			case "on request":
				if res := r.cmd(account.Command{Op: account.OpDelete, AccountID: a}); res.Status != account.RequestDone {
					t.Fatalf("delete: %+v", res)
				}
			default:
				r.clock = r.clock.Add(25 * 31 * 24 * time.Hour)
				if _, err := r.store.db.Exec(`UPDATE accounts SET last_login_at = ? WHERE account_id = ?`, r.clock.UnixMilli(), b); err != nil {
					t.Fatal(err)
				}
				r.acc.Prune(context.Background())
			}
			if n := r.count(`SELECT COUNT(*) FROM accounts WHERE account_id = ?`, a); n != 0 {
				t.Fatal("the account was not deleted")
			}
			if n := r.count(`SELECT COUNT(*) FROM accounts WHERE account_id = ?`, b); n != 1 {
				t.Fatal("the other account went")
			}
			rows, err := r.store.db.Query(`SELECT target, state, decided_by FROM gateway_scout_grants ORDER BY target`)
			if err != nil {
				t.Fatal(err)
			}
			defer rows.Close()
			var got []string
			for rows.Next() {
				var target, state string
				var by sql.NullString
				if err := rows.Scan(&target, &state, &by); err != nil {
					t.Fatal(err)
				}
				got = append(got, fmt.Sprintf("%s %s %v", target[60:], state, by.Valid && by.String == b))
			}
			want := []string{"00e1 approved false", "00e2 declined false", "00e3 approved true"}
			if strings.Join(got, "; ") != strings.Join(want, "; ") {
				t.Fatalf("grants %v, want %v", got, want)
			}
			if n := r.count(`SELECT COUNT(*) FROM gateway_scout_grants WHERE decided_by = ?`, a); n != 0 {
				t.Fatalf("%d grants still name the deleted account", n)
			}
		})
	}
}
