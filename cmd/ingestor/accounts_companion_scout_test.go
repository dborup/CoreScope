package main

import (
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/gateway"
)

// Companion Scouts (owner decisions 2026-12-31): a companion whose key is an
// observer that reports a downlink state can be linked like a repeater, by
// a code and its own advert; a Scout's key is never added as a companion
// while it is a Scout or within ScoutSignInBlockDays of its last downlink
// status. Every advert is signed with a TEST key.

const scoutSource = "meshview"

// setScoutDownlink makes key's observer row (spelt upper- or lower-case) report a
// downlink state now, as a live status does.
func setScoutDownlink(t *testing.T, s *Store, key string, upper bool, at time.Time) {
	t.Helper()
	id := strings.ToLower(key)
	if upper {
		id = strings.ToUpper(key)
	}
	if _, err := s.db.Exec(`INSERT OR IGNORE INTO observers (id, name) VALUES (?, 'Scout')`, id); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateObserverDownlink(id, scoutSource, &gateway.DownlinkStatus{V: 1, State: "ready", BudgetMs: 60000, LeftMs: 60000}, at); err != nil {
		t.Fatal(err)
	}
}

// clearScoutDownlink is a live status without the downlink object: the state is
// cleared, as when the Scout's downlink is turned off.
func clearScoutDownlink(t *testing.T, s *Store, key string) {
	t.Helper()
	if err := s.ClearObserverDownlink(key, scoutSource); err != nil {
		t.Fatal(err)
	}
}

// nodeAdvertScoped sends node i's signed advert as a scoped flood
// (ROUTE_TYPE_TRANSPORT_FLOOD, four bytes of transport codes after the
// header), as a companion with a default scope does.
func (r *linkRig) nodeAdvertScoped(i int, role byte, name string) {
	r.t.Helper()
	r.ts++
	raw, err := hex.DecodeString(buildAdvertHex(r.nodes[i].pub, r.nodes[i].priv, r.ts, firmwareAppdata(role, &claimLat, &claimLon, name)))
	if err != nil || raw[0] != 0x11 {
		r.t.Fatalf("advert header %x: %v", raw[0], err)
	}
	scoped := append([]byte{0x10, 0x12, 0x34, 0x56, 0x78}, raw[1:]...)
	r.ingest(hex.EncodeToString(scoped))
}

// A companion that is a Scout links like a repeater: a code, then its own
// advert with the code in its name, by plain flood or by scoped flood (the
// proof never reads the route type).
func TestCompanionScoutLink_ScoutLinksByItsAdvert(t *testing.T) {
	for _, scoped := range []bool{false, true} {
		t.Run(fmt.Sprintf("scoped=%v", scoped), func(t *testing.T) {
			r := newLinkRig(t, nil)
			a := r.acct(1)
			r.heard(0, advChat)
			setScoutDownlink(t, r.store, r.nodes[0].pk, true, r.clock)
			batch, res := r.link(a, linkCode, 0)
			if res.Status != account.StatusPending {
				t.Fatalf("link code for a companion Scout: %+v", res)
			}
			if scoped {
				r.nodeAdvertScoped(0, advChat, "Pocket "+linkCode)
			} else {
				r.nodeAdvert(0, advChat, "Pocket "+linkCode)
			}
			wantRoute := 1
			if scoped {
				wantRoute = 0
			}
			if n := r.count(`SELECT COUNT(*) FROM transmissions WHERE route_type = ? AND payload_type = 4`, wantRoute); n == 0 {
				t.Fatalf("no advert stored with route type %d", wantRoute)
			}
			if st, ref := r.linkStatus(batch, 0); st != account.StatusProven || ref != "" {
				t.Fatalf("link %s %q, want proven", st, ref)
			}
			if o := r.owners(0); o[a] != account.TierVerified || len(o) != 1 {
				t.Fatalf("owners %v", o)
			}
		})
	}
}

// A plain companion is refused at issue, as before. So is a sensor whose
// key reports a downlink state, and an admin-login link to a companion
// Scout: a companion has no admin login.
func TestCompanionScoutLink_OthersRefused(t *testing.T) {
	r := newLinkRig(t, nil)
	a := r.acct(1)
	r.heard(0, advChat)
	if _, res := r.link(a, linkCode, 0); res.Status != account.RequestError || res.Error != errNotLinkable.Error() {
		t.Fatalf("a plain companion: %+v", res)
	}
	r.heard(1, advSensor)
	setScoutDownlink(t, r.store, r.nodes[1].pk, true, r.clock)
	if _, res := r.link(a, linkCode, 1); res.Status != account.RequestError || res.Error != errNotLinkable.Error() {
		t.Fatalf("a sensor that reports a downlink state: %+v", res)
	}
	setScoutDownlink(t, r.store, r.nodes[0].pk, true, r.clock)
	if res := r.adminLogin(a, 0); res.Status != account.RequestError || res.Error != errNotLinkable.Error() {
		t.Fatalf("an admin-login link to a companion Scout: %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_node_links`); n != 0 {
		t.Fatalf("%d links", n)
	}
}

// The observer id may be stored in either case (as its topic spells it):
// the rule reads both.
func TestCompanionScoutLink_ObserverIDInEitherCase(t *testing.T) {
	for _, upper := range []bool{true, false} {
		t.Run(fmt.Sprintf("upper=%v", upper), func(t *testing.T) {
			r := newLinkRig(t, nil)
			a := r.acct(1)
			r.heard(0, advChat)
			setScoutDownlink(t, r.store, r.nodes[0].pk, upper, r.clock)
			if _, res := r.link(a, linkCode, 0); res.Status != account.StatusPending {
				t.Fatalf("link: %+v", res)
			}
		})
	}
}

// A companion that stops being a Scout between the code and its advert is
// not linked: its advert leaves the code waiting (a companion advert of a
// key that is not a Scout never uses a code up), and the next advert links
// once the Scout reports its downlink state again.
func TestCompanionScoutLink_LostScoutStatusLeavesTheCodeWaiting(t *testing.T) {
	r := newLinkRig(t, nil)
	a := r.acct(1)
	r.heard(0, advChat)
	setScoutDownlink(t, r.store, r.nodes[0].pk, true, r.clock)
	batch, _ := r.link(a, linkCode, 0)
	clearScoutDownlink(t, r.store, r.nodes[0].pk)
	r.nodeAdvert(0, advChat, "Pocket "+linkCode)
	if st, _ := r.linkStatus(batch, 0); st != account.StatusPending {
		t.Fatalf("status %s after the Scout went quiet, want pending", st)
	}
	if len(r.owners(0)) != 0 {
		t.Fatal("linked without being a Scout")
	}
	setScoutDownlink(t, r.store, r.nodes[0].pk, true, r.clock)
	r.nodeAdvert(0, advChat, "Pocket "+linkCode)
	if o := r.owners(0); o[a] != account.TierVerified {
		t.Fatalf("not linked once a Scout again: %v", o)
	}
}

// The Scout's key may be a companion (a sign-in key) on the linking
// account or on another one: a link does not read identities, so both
// link. Signing in with such a key is refused on its own (below).
func TestCompanionScoutLink_KeyIsACompanionOnAnAccount(t *testing.T) {
	for _, same := range []bool{true, false} {
		t.Run(fmt.Sprintf("same=%v", same), func(t *testing.T) {
			r := newLinkRig(t, nil)
			a, b := r.acct(1), r.acct(2)
			holder := b
			if same {
				holder = a
			}
			if _, err := r.store.db.Exec(`INSERT INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES (?, ?, ?, ?)`,
				fmt.Sprintf("%032x", 0x5c0), holder, r.nodes[0].pk, r.clock.UnixMilli()); err != nil {
				t.Fatal(err)
			}
			r.heard(0, advChat)
			setScoutDownlink(t, r.store, r.nodes[0].pk, true, r.clock)
			batch, res := r.link(a, linkCode, 0)
			if res.Status != account.StatusPending {
				t.Fatalf("link: %+v", res)
			}
			r.nodeAdvert(0, advChat, "Pocket "+linkCode)
			if st, ref := r.linkStatus(batch, 0); st != account.StatusProven || ref != "" {
				t.Fatalf("link %s %q", st, ref)
			}
			if r.identityOf(r.nodes[0].pk) != holder {
				t.Fatal("linking moved the companion")
			}
		})
	}
}

// The hook stays O(1) for companion adverts, now that they reach it: a miss
// allocates nothing however many codes wait on other keys.
func TestCompanionScoutLink_HookMissOnACompanionAdvertAllocatesNothing(t *testing.T) {
	for _, n := range []int{0, 5000} {
		r := benchLinkRunner(n)
		p := &Payload{PubKey: strings.Repeat("f", 64), Name: "Pocket " + linkCode, SignatureValid: boolPtr(true), Flags: &AdvertFlags{Chat: true, Type: 1}}
		if a := testing.AllocsPerRun(200, func() { r.observeLinkAdvert(p, "h", true) }); a != 0 {
			t.Fatalf("%d pending: %v allocs per miss", n, a)
		}
	}
}

// BenchmarkCompanionScoutLink_ObserveCompanionAdvert is the hook's cost per
// companion advert with 0, 500 and 5000 codes waiting on other keys: a
// miss, as nearly every companion advert is.
func BenchmarkCompanionScoutLink_ObserveCompanionAdvert(b *testing.B) {
	for _, n := range []int{0, 500, 5000} {
		b.Run(fmt.Sprintf("pending=%d", n), func(b *testing.B) {
			r := benchLinkRunner(n)
			p := &Payload{PubKey: strings.Repeat("f", 64), Name: "Pocket", SignatureValid: boolPtr(true), Flags: &AdvertFlags{Chat: true, Type: 1}}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				r.observeLinkAdvert(p, "h", true)
			}
		})
	}
}

// Owner decision (c): a Scout's key is never added as a companion, by
// signature or by code, while it reports a downlink state, nor after its
// downlink is turned off until ScoutSignInBlockDays have passed since its
// last downlink status; then it is. A companion that is not a Scout is
// added as before.
func TestCompanionScoutSignIn_ScoutKeyIsNotAdded(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(nextID())

	r.use(2)
	pk2 := r.pk
	setScoutDownlink(t, r.store, pk2, true, r.clock)
	if _, res := r.addSigned(aid, 1); res.Status != account.RequestError || res.Error != errIdentityScout.Error() {
		t.Fatalf("signed add of a Scout's key: %+v", res)
	}
	// The server refuses a Scout's key before a code; a code whose key
	// became a Scout's since expires at its proof, as a blacklisted key's.
	id := r.addByCode(aid, 1, true)
	if st, _ := r.proof(id); st != account.StatusExpired || r.refusal(id) != "" {
		t.Fatalf("code add of a Scout's key: %s refusal %q, want expired", st, r.refusal(id))
	}
	// Its downlink turned off: still refused within the period.
	r.clock = r.clock.Add(time.Hour)
	clearScoutDownlink(t, r.store, pk2)
	if _, res := r.addSigned(aid, 1); res.Status != account.RequestError || res.Error != errIdentityScout.Error() {
		t.Fatalf("signed add within the period after the downlink went off: %+v", res)
	}
	if r.identityOf(pk2) != "" {
		t.Fatal("a Scout's key was added")
	}
	// A companion that is not a Scout is added meanwhile.
	r.use(3)
	if _, res := r.addSigned(aid, 1); res.Status != account.StatusProven {
		t.Fatalf("a plain companion: %+v", res)
	}
	// The period over: the key is added.
	r.use(2)
	r.clock = r.clock.Add(account.ScoutSignInBlockDays*24*time.Hour - time.Hour + time.Second)
	if _, res := r.addSigned(aid, 1); res.Status != account.StatusProven || r.identityOf(pk2) != aid {
		t.Fatalf("after the period: %+v, on %q", res, r.identityOf(pk2))
	}
}

// A sign-in whose key became a Scout's after its code (the server refuses
// a Scout's key before one) is not proven at the advert: the code expires,
// as a code add's does, so no account is made with that key as its only
// companion. A plain companion's sign-in is proven as before.
func TestCompanionScoutSignIn_ScoutSinceTheCodeMakesNoAccount(t *testing.T) {
	r := newAccountRig(t, nil)
	// Another key's pending sign-in, and a second code for the same key:
	// only the code the advert carries expires.
	r.use(4)
	other := nextID()
	r.login(other, loginCode)
	r.use(1)
	second := nextID()
	r.login(second, "4JR8ZC")
	id := nextID()
	r.login(id, loginCode)
	setScoutDownlink(t, r.store, r.pk, false, r.clock)
	r.typedAdvert(advChat, "Anna "+loginCode, false)
	if st, aid := r.proof(id); st != account.StatusExpired || aid != "" {
		t.Fatalf("sign-in of a key that became a Scout's: %s on %q, want expired", st, aid)
	}
	for _, p := range []struct{ name, id string }{{"another key's sign-in", other}, {"the same key's other code", second}} {
		if st, _ := r.proof(p.id); st != account.StatusPending {
			t.Fatalf("%s: %s, want pending", p.name, st)
		}
	}
	if n := r.count(`SELECT COUNT(*) FROM accounts`); n != 0 {
		t.Fatalf("%d accounts made", n)
	}
	if r.identityOf(r.pk) != "" {
		t.Fatal("the key is a companion")
	}
	r.use(3)
	r.signIn(nextID())
}

// A key whose downlink was turned off after its code (the state cleared,
// the last status within the period) still cannot sign in: the proof reads
// the period, not the state now, so no account is made.
func TestCompanionScoutSignIn_TurnedOffSinceTheCodeStillExpires(t *testing.T) {
	r := newAccountRig(t, nil)
	id := nextID()
	r.login(id, loginCode)
	setScoutDownlink(t, r.store, r.pk, true, r.clock)
	clearScoutDownlink(t, r.store, strings.ToUpper(r.pk))
	var state any
	if err := r.store.db.QueryRow(`SELECT downlink_state FROM observers WHERE id = ?`, strings.ToUpper(r.pk)).Scan(&state); err != nil || state != nil {
		t.Fatalf("state %v (err %v) after the clear, want none", state, err)
	}
	r.typedAdvert(advChat, "Anna "+loginCode, false)
	if st, aid := r.proof(id); st != account.StatusExpired || aid != "" {
		t.Fatalf("sign-in of a key whose downlink was turned off: %s on %q, want expired", st, aid)
	}
	if n := r.count(`SELECT COUNT(*) FROM accounts`); n != 0 {
		t.Fatalf("%d accounts made", n)
	}
}

// An ingestor older than downlink_seen_at, run again after a newer one
// made the column (a rollback), moves only downlink_at: the later of the
// two times counts, so a key whose state is fresh is not added however old
// its downlink_seen_at is.
func TestCompanionScoutSignIn_FreshStateBeatsAStaleSeen(t *testing.T) {
	r := newAccountRig(t, nil)
	aid := r.signIn(nextID())
	r.use(2)
	pk2 := r.pk
	setScoutDownlink(t, r.store, pk2, true, r.clock)
	if _, err := r.store.db.Exec(`UPDATE observers SET downlink_seen_at = ? WHERE id = ?`,
		r.clock.Add(-30*24*time.Hour).Unix(), strings.ToUpper(pk2)); err != nil {
		t.Fatal(err)
	}
	if _, res := r.addSigned(aid, 1); res.Status != account.RequestError || res.Error != errIdentityScout.Error() {
		t.Fatalf("signed add of a key with a fresh state and a stale downlink_seen_at: %+v", res)
	}
	if r.identityOf(pk2) != "" {
		t.Fatal("the key was added")
	}
}

// The time of the last downlink status survives the clear (a status
// without the object), so turning the downlink off does not end the
// period; a new status moves it.
func TestCompanionScoutSignIn_SeenAtSurvivesTheClear(t *testing.T) {
	r := newAccountRig(t, nil)
	key := strings.Repeat("c3", 32)
	first := r.clock
	setScoutDownlink(t, r.store, key, true, first)
	clearScoutDownlink(t, r.store, key)
	var state, at, seen any
	if err := r.store.db.QueryRow(`SELECT downlink_state, downlink_at, downlink_seen_at FROM observers WHERE id = ?`,
		strings.ToUpper(key)).Scan(&state, &at, &seen); err != nil {
		t.Fatal(err)
	}
	if state != nil || at != nil {
		t.Fatalf("state %v at %v after the clear, want both cleared", state, at)
	}
	if seen != first.Unix() {
		t.Fatalf("downlink_seen_at %v, want %d", seen, first.Unix())
	}
	later := first.Add(time.Hour)
	setScoutDownlink(t, r.store, key, true, later)
	if n := r.count(`SELECT downlink_seen_at FROM observers WHERE id = ?`, strings.ToUpper(key)); int64(n) != later.Unix() {
		t.Fatalf("downlink_seen_at %d after a new status, want %d", n, later.Unix())
	}
}
