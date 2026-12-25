package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #342 M2 — favorites follow the account, the writer side: the switch is
// off on every account and refuses favorites writes until it is turned on;
// writes name single nodes and "Add all" is a union, so nothing removes a
// favorite it does not name; the cap is counted in the transaction; turning
// the switch off, deleting the account and the inactivity prune remove the
// rows.

var (
	fav342A = strings.Repeat("a3", 32)
	fav342B = strings.Repeat("b3", 32)
	fav342C = strings.Repeat("c3", 32)
	fav342D = strings.Repeat("d3", 32)
)

// favRig is an accountRig with one signed-in account and a request id per
// command.
type favRig struct {
	*accountRig
	aid string
	n   int
}

func newFavRig(t *testing.T, cfg *account.Config) *favRig {
	r := newAccountRig(t, cfg)
	return &favRig{accountRig: r, aid: r.signIn(loginA)}
}

// cmd sends c for the rig's account under generation 1 (unless set), one
// millisecond after the previous command, and returns its result.
func (r *favRig) cmd(c account.Command) account.Result {
	r.t.Helper()
	r.n++
	c.RequestID = "fa00000000000" + string("0123456789abcdef"[r.n/256%16]) + string("0123456789abcdef"[r.n/16%16]) + string("0123456789abcdef"[r.n%16])
	if c.AccountID == "" {
		c.AccountID = r.aid
	}
	if c.Gen == 0 {
		c.Gen = 1
	}
	r.clock = r.clock.Add(time.Millisecond)
	r.send(c)
	return r.res(c.RequestID)
}

func (r *favRig) sync(on bool) account.Result {
	return r.cmd(account.Command{Op: account.OpSyncSet, SyncFavorites: &on})
}
func (r *favRig) add(pk string) account.Result {
	return r.cmd(account.Command{Op: account.OpFavoriteAdd, PubKey: pk})
}
func (r *favRig) remove(pk string) account.Result {
	return r.cmd(account.Command{Op: account.OpFavoriteRemove, PubKey: pk})
}
func (r *favRig) addAll(pks ...string) account.Result {
	return r.cmd(account.Command{Op: account.OpFavoritesAdd, PubKeys: pks})
}

func (r *favRig) favorites(aid string) []string {
	r.t.Helper()
	rows, err := r.store.db.Query(`SELECT pubkey FROM account_favorites WHERE account_id = ? ORDER BY pubkey`, aid)
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var pk string
		rows.Scan(&pk)
		out = append(out, pk)
	}
	return out
}

func (r *favRig) switchOn(aid string) bool {
	return r.count(`SELECT sync_favorites FROM accounts WHERE account_id = ?`, aid) == 1
}

func wantDone(t *testing.T, what string, res account.Result) {
	t.Helper()
	if res.Status != account.RequestDone {
		t.Fatalf("%s: %+v", what, res)
	}
}

func wantRefused(t *testing.T, what string, res account.Result, reason string) {
	t.Helper()
	if res.Status != account.RequestError || !strings.Contains(res.Error, reason) {
		t.Fatalf("%s: %+v, want an error with %q", what, res, reason)
	}
}

func eqKeys(got []string, want ...string) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

// Off by default: nothing is stored until the owner turns the switch on.
func TestFavorites342_OffByDefaultRefusesWrites(t *testing.T) {
	r := newFavRig(t, nil)
	if r.switchOn(r.aid) {
		t.Fatal("a new account keeps its favorites on the account")
	}
	wantRefused(t, "add while off", r.add(fav342A), "not kept")
	wantRefused(t, "add all while off", r.addAll(fav342A, fav342B), "not kept")
	wantRefused(t, "remove while off", r.remove(fav342A), "not kept")
	if got := r.favorites(r.aid); len(got) != 0 {
		t.Fatalf("stored while off: %v", got)
	}
}

func TestFavorites342_AddRemoveAndUnion(t *testing.T) {
	r := newFavRig(t, nil)
	wantDone(t, "sync on", r.sync(true))
	if !r.switchOn(r.aid) {
		t.Fatal("the switch did not turn on")
	}
	wantDone(t, "add A", r.add(fav342A))
	wantDone(t, "add A again", r.add(fav342A))
	wantDone(t, "add B", r.add(fav342B))
	wantDone(t, "remove B", r.remove(fav342B))
	wantDone(t, "remove a key that is not there", r.remove(fav342D))
	if got := r.favorites(r.aid); !eqKeys(got, fav342A) {
		t.Fatalf("after add, add, add, remove: %v", got)
	}
	// "Add all" adds this browser's stars to what the account has: A stays
	// although the browser did not name it.
	wantDone(t, "add all", r.addAll(fav342B, fav342C))
	if got := r.favorites(r.aid); !eqKeys(got, fav342A, fav342B, fav342C) {
		t.Fatalf("after add all: %v", got)
	}
}

// The cap is counted in the transaction: an add past it is refused, an add
// of a favorite the account has is not, and an "Add all" that does not fit
// is refused whole (never cut, so nothing is dropped without a word).
func TestFavorites342_Cap(t *testing.T) {
	r := newFavRig(t, &account.Config{MaxFavorites: 2})
	wantDone(t, "sync on", r.sync(true))
	wantDone(t, "add A", r.add(fav342A))
	wantDone(t, "add B", r.add(fav342B))
	wantRefused(t, "add C past the cap", r.add(fav342C), "full")
	wantDone(t, "add A at the cap", r.add(fav342A))
	wantDone(t, "remove B", r.remove(fav342B))
	wantRefused(t, "add all past the cap", r.addAll(fav342A, fav342C, fav342D), "full")
	if got := r.favorites(r.aid); !eqKeys(got, fav342A) {
		t.Fatalf("a refused add all changed the list: %v", got)
	}
	wantDone(t, "add all that fits (A is there)", r.addAll(fav342A, fav342C))
	if got := r.favorites(r.aid); !eqKeys(got, fav342A, fav342C) {
		t.Fatalf("after add all: %v", got)
	}
}

// Turning the switch off deletes the account's favorites on the server;
// writes queued after it are refused, and turning it on again starts empty.
func TestFavorites342_TurningOffDeletesTheStoredList(t *testing.T) {
	r := newFavRig(t, nil)
	wantDone(t, "sync on", r.sync(true))
	wantDone(t, "add all", r.addAll(fav342A, fav342B))
	wantDone(t, "sync off", r.sync(false))
	if r.switchOn(r.aid) || len(r.favorites(r.aid)) != 0 {
		t.Fatalf("after off: on=%v %v", r.switchOn(r.aid), r.favorites(r.aid))
	}
	wantRefused(t, "add from another device after off", r.add(fav342C), "not kept")
	wantDone(t, "sync on again", r.sync(true))
	if got := r.favorites(r.aid); len(got) != 0 {
		t.Fatalf("turning on again brought back %v", got)
	}
}

// Two devices: changes to different nodes never conflict; for the same
// node the change the ingestor applies last (queue order) wins. Device 2's
// "Add all" from an older view of the list removes nothing device 1 added.
func TestFavorites342_TwoDevices(t *testing.T) {
	r := newFavRig(t, nil)
	wantDone(t, "sync on", r.sync(true))
	wantDone(t, "device 1 adds A", r.add(fav342A))
	wantDone(t, "device 2 adds all (B), not knowing A", r.addAll(fav342B))
	wantDone(t, "device 1 adds C", r.add(fav342C))
	wantDone(t, "device 2 removes C", r.remove(fav342C))
	wantDone(t, "device 1 removes B", r.remove(fav342B))
	wantDone(t, "device 2 adds B again", r.add(fav342B))
	if got := r.favorites(r.aid); !eqKeys(got, fav342A, fav342B) {
		t.Fatalf("after the interleaved writes: %v", got)
	}
	// Two queued at once are applied in the order the server received them
	// (createdAt), whichever request id sorts first.
	t0 := r.clock.Add(time.Second).UnixMilli()
	if err := r.aq.EnqueueValue("fb00000000000002", account.Command{RequestID: "fb00000000000002", Op: account.OpFavoriteRemove, AccountID: r.aid, Gen: 1, PubKey: fav342D, CreatedAt: t0 + 1}, 100); err != nil {
		t.Fatal(err)
	}
	if err := r.aq.EnqueueValue("fb00000000000009", account.Command{RequestID: "fb00000000000009", Op: account.OpFavoriteAdd, AccountID: r.aid, Gen: 1, PubKey: fav342D, CreatedAt: t0}, 100); err != nil {
		t.Fatal(err)
	}
	r.clock = r.clock.Add(2 * time.Second)
	r.acc.RunOnce(context.Background())
	wantDone(t, "the add received first", r.res("fb00000000000009"))
	wantDone(t, "the remove received last", r.res("fb00000000000002"))
	if got := r.favorites(r.aid); !eqKeys(got, fav342A, fav342B) {
		t.Fatalf("the remove received last did not win: %v", got)
	}
}

// A write queued before "sign out everywhere" is refused after it; deleting
// the account removes its favorites and nobody else's.
func TestFavorites342_GenerationDeleteAndOtherAccounts(t *testing.T) {
	r := newFavRig(t, nil)
	other := strings.Repeat("0e", 16)
	if _, err := r.store.db.Exec(`INSERT INTO accounts (account_id, created_at, last_login_at, sync_favorites) VALUES (?, ?, ?, 1)`,
		other, r.clock.UnixMilli(), r.clock.UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if _, err := r.store.db.Exec(`INSERT INTO account_favorites (account_id, pubkey, added_at) VALUES (?, ?, 1)`, other, fav342A); err != nil {
		t.Fatal(err)
	}
	wantDone(t, "sync on", r.sync(true))
	wantDone(t, "add B", r.add(fav342B))
	wantDone(t, "remove A (not this account's)", r.remove(fav342A))
	if got := r.favorites(other); !eqKeys(got, fav342A) {
		t.Fatalf("another account's favorites changed: %v", got)
	}
	wantDone(t, "sign out everywhere", r.cmd(account.Command{Op: account.OpSignOutAll}))
	wantRefused(t, "add under the old generation", r.add(fav342C), "session has ended")
	wantRefused(t, "sync off under the old generation", r.sync(false), "session has ended")
	if got := r.favorites(r.aid); !eqKeys(got, fav342B) || !r.switchOn(r.aid) {
		t.Fatalf("a stale command changed the favorites: %v", got)
	}
	wantDone(t, "delete", r.cmd(account.Command{Op: account.OpDelete, Gen: 2}))
	if got := r.favorites(r.aid); len(got) != 0 {
		t.Fatalf("delete left %v", got)
	}
	if got := r.favorites(other); !eqKeys(got, fav342A) {
		t.Fatalf("delete touched another account: %v", got)
	}
}

// An account nobody signed in to for 24 months goes with its favorites.
func TestFavorites342_PruneRemovesFavorites(t *testing.T) {
	r := newFavRig(t, nil)
	wantDone(t, "sync on", r.sync(true))
	wantDone(t, "add A", r.add(fav342A))
	r.clock = r.clock.Add(25 * 31 * 24 * time.Hour)
	r.acc.Prune(context.Background())
	if n := r.count(`SELECT COUNT(*) FROM accounts`) + r.count(`SELECT COUNT(*) FROM account_favorites`); n != 0 {
		t.Fatalf("%d rows left after 25 months without a sign-in", n)
	}
}

// deleteAccounts removes the favorites itself, not only through the
// cascade: with foreign keys off (a connection that did not turn them on)
// they still go.
func TestFavorites342_DeleteIsExplicit(t *testing.T) {
	r := newFavRig(t, nil)
	wantDone(t, "sync on", r.sync(true))
	wantDone(t, "add A", r.add(fav342A))
	ctx := context.Background()
	conn, err := r.store.db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, `PRAGMA foreign_keys = OFF`); err != nil {
		t.Fatal(err)
	}
	defer conn.ExecContext(ctx, `PRAGMA foreign_keys = ON`)
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := deleteAccounts(ctx, tx, r.clock.UnixMilli(), `account_id = ?`, r.aid); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var n int
	conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM account_favorites`).Scan(&n)
	if n != 0 {
		t.Fatalf("%d favorites left without the cascade", n)
	}
}

// Review F1: turning the switch off answers with what it deleted, so the
// browser that turned it off keeps every favorite, including one another
// device added after that browser last read the account. Oldest first, at
// most maxFavorites (the list GET /api/account serves); every row goes.
func TestFavorites342_TurningOffReturnsTheDeletedKeys(t *testing.T) {
	r := newFavRig(t, &account.Config{MaxFavorites: 3})
	on := r.sync(true)
	wantDone(t, "sync on", on)
	if on.FavoritesOff != nil {
		t.Fatalf("turning on carries a deleted list: %+v", on.FavoritesOff)
	}
	wantDone(t, "device A adds all", r.addAll(fav342B, fav342A))
	// Device B stars C after device A last read the account.
	added := r.add(fav342C)
	wantDone(t, "device B adds C", added)
	if added.FavoritesOff != nil {
		t.Fatalf("an add carries a deleted list: %+v", added.FavoritesOff)
	}
	off := r.sync(false)
	wantDone(t, "device A turns it off", off)
	if off.FavoritesOff == nil || off.FavoritesOff.AccountID != r.aid ||
		!eqKeys(off.FavoritesOff.Deleted, fav342A, fav342B, fav342C) {
		t.Fatalf("deleted: %+v", off.FavoritesOff)
	}
	if got := r.favorites(r.aid); len(got) != 0 {
		t.Fatalf("rows left: %v", got)
	}

	// Already off: an empty list, still there (the browser knows nothing
	// was deleted).
	again := r.sync(false)
	wantDone(t, "off again", again)
	if again.FavoritesOff == nil || again.FavoritesOff.Deleted == nil || len(again.FavoritesOff.Deleted) != 0 {
		t.Fatalf("off again: %+v", again.FavoritesOff)
	}

	// maxFavorites lowered since: at most the new cap, the oldest, and
	// every row still deleted.
	wantDone(t, "sync on", r.sync(true))
	wantDone(t, "add all", r.addAll(fav342A, fav342B, fav342C))
	r.acc.limits.MaxFavorites = 2
	capped := r.sync(false)
	wantDone(t, "off with a lower cap", capped)
	if capped.FavoritesOff == nil || len(capped.FavoritesOff.Deleted) != 2 {
		t.Fatalf("capped: %+v", capped.FavoritesOff)
	}
	if got := r.favorites(r.aid); len(got) != 0 {
		t.Fatalf("rows left after the capped off: %v", got)
	}

	// A refused off (signed out everywhere since) deletes nothing and
	// carries nothing.
	wantDone(t, "sync on", r.sync(true))
	wantDone(t, "add D", r.add(fav342D))
	stale := r.cmd(account.Command{Op: account.OpSyncSet, SyncFavorites: new(bool), Gen: 7})
	if stale.Status != account.RequestError || stale.FavoritesOff != nil {
		t.Fatalf("stale generation: %+v", stale)
	}
	if got := r.favorites(r.aid); !eqKeys(got, fav342D) {
		t.Fatalf("a refused off deleted: %v", got)
	}
}
