package main

import (
	"context"
	"crypto/ed25519"
	"database/sql"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// #1018 M2a — node links, the writer side: one code for several nodes, each
// proven by its own repeater or room advert (only a new, signature-valid
// advert newer than the last applied one, #1050), several owners per node
// with a cap, notices to the existing owners, objections and the
// administrator's decisions. Every advert is signed with a TEST key.

const (
	linkCode       = "7KX9QM"
	linkCode2      = "8PW2ZG"
	advSensor byte = 0x04
)

type linkNode struct {
	pub  ed25519.PublicKey
	priv ed25519.PrivateKey
	pk   string
}

type linkRig struct {
	*accountRig
	nodes []linkNode
	seq   int
}

func newLinkRig(t *testing.T, cfg *account.Config) *linkRig {
	t.Helper()
	r := &linkRig{accountRig: newAccountRig(t, cfg)}
	for i := 0; i < 8; i++ {
		pub, priv := testKey(byte(20 + i))
		r.nodes = append(r.nodes, linkNode{pub: pub, priv: priv, pk: hex.EncodeToString(pub)})
	}
	return r
}

// acct creates account i directly (a fixture: M1's sign-in is tested on its
// own) and returns its id.
func (r *linkRig) acct(i int) string {
	r.t.Helper()
	aid := fmt.Sprintf("%032x", 0xa000+i)
	if _, err := r.store.db.Exec(`INSERT OR IGNORE INTO accounts (account_id, created_at, last_login_at) VALUES (?, ?, ?)`,
		aid, r.clock.UnixMilli(), r.clock.UnixMilli()); err != nil {
		r.t.Fatal(err)
	}
	if _, err := r.store.db.Exec(`INSERT OR IGNORE INTO account_identities (identity_id, account_id, pubkey, added_at) VALUES (?, ?, ?, ?)`,
		fmt.Sprintf("%032x", 0xd000+i), aid, fmt.Sprintf("%064x", 0xb000+i), r.clock.UnixMilli()); err != nil {
		r.t.Fatal(err)
	}
	return aid
}

func (r *linkRig) id() string {
	r.seq++
	return fmt.Sprintf("%016x", 0xc0000+r.seq)
}

// nodeAdvert sends a signed advert of node i with role and name, a newer
// timestamp each time (as a new advert is).
func (r *linkRig) nodeAdvert(i int, role byte, name string) string {
	r.t.Helper()
	r.ts++
	raw := buildAdvertHex(r.nodes[i].pub, r.nodes[i].priv, r.ts, firmwareAppdata(role, &claimLat, &claimLon, name))
	r.ingest(raw)
	return raw
}

// heard makes node i a known repeater (one plain advert).
func (r *linkRig) heard(i int, role byte) { r.nodeAdvert(i, role, fmt.Sprintf("Node %d", i)) }

func (r *linkRig) link(aid, code string, nodes ...int) (string, account.Result) {
	r.t.Helper()
	keys := make([]string, len(nodes))
	for i, n := range nodes {
		keys[i] = r.nodes[n].pk
	}
	id := r.id()
	r.send(account.Command{RequestID: id, Op: account.OpLink, AccountID: aid, Gen: 1, Code: code, PubKeys: keys})
	return id, r.res(id)
}

func (r *linkRig) cmd(c account.Command) account.Result {
	r.t.Helper()
	c.RequestID = r.id()
	if c.Gen == 0 && !account.IsAdminOp(c.Op) {
		c.Gen = 1
	}
	r.send(c)
	return r.res(c.RequestID)
}

func (r *linkRig) linkStatus(batch string, node int) (status, refusal string) {
	r.t.Helper()
	var ref sql.NullString
	if err := r.store.db.QueryRow(`SELECT status, refusal FROM account_proofs WHERE batch_id = ? AND pubkey = ?`, batch, r.nodes[node].pk).Scan(&status, &ref); err != nil {
		r.t.Fatalf("link proof %s node %d: %v", batch, node, err)
	}
	return status, ref.String
}

// owners is node i's active links by account: account id → tier.
func (r *linkRig) owners(i int) map[string]string {
	r.t.Helper()
	rows, err := r.store.db.Query(`SELECT account_id, tier FROM account_node_links WHERE pubkey = ? AND status = 'active'`, r.nodes[i].pk)
	if err != nil {
		r.t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var a, tier string
		if err := rows.Scan(&a, &tier); err != nil {
			r.t.Fatal(err)
		}
		out[a] = tier
	}
	return out
}

func (r *linkRig) linkID(aid string, node int) string {
	r.t.Helper()
	var id string
	if err := r.store.db.QueryRow(`SELECT link_id FROM account_node_links WHERE account_id = ? AND pubkey = ? AND status = 'active'`,
		aid, r.nodes[node].pk).Scan(&id); err != nil {
		r.t.Fatalf("link of %s to node %d: %v", aid, node, err)
	}
	return id
}

func (r *linkRig) notices(aid, kind string) int {
	return r.count(`SELECT COUNT(*) FROM account_notices WHERE account_id = ? AND kind = ?`, aid, kind)
}

// linked links account aid to node i: a code, then the node's advert.
func (r *linkRig) linked(aid string, node int) {
	r.t.Helper()
	code := fmt.Sprintf("%c%c%c%c%c%c", "23456789"[r.seq%8], 'K', 'X', '9', 'Q', "ABCDEFGH"[r.seq/8%8])
	batch, res := r.link(aid, code, node)
	if res.Status != account.StatusPending {
		r.t.Fatalf("link code for node %d: %+v", node, res)
	}
	r.nodeAdvert(node, advRepeater, "Hill "+code)
	if st, ref := r.linkStatus(batch, node); st != account.StatusProven || ref != "" {
		r.t.Fatalf("node %d not linked to %s: %s %s", node, aid, st, ref)
	}
	r.clock = r.clock.Add(time.Second)
}

// selfReported writes an active self-reported link (a fixture: M2c makes
// them; M2a must count and evict them).
func (r *linkRig) selfReported(aid string, node int) {
	r.t.Helper()
	if _, err := r.store.db.Exec(`INSERT INTO account_node_links (link_id, account_id, pubkey, tier, method, status, created_at)
		VALUES (?, ?, ?, 'self_reported', 'admin_login', 'active', ?)`, fmt.Sprintf("%032x", 0x5e1f000+r.seq), aid, r.nodes[node].pk, r.clock.UnixMilli()); err != nil {
		r.t.Fatal(err)
	}
	r.seq++
	r.clock = r.clock.Add(time.Second)
}

// One code proves each node by that node's own advert; a node whose advert
// has not come stays pending.
func TestLinks1018_OneCodeProvesEachNodeSeparately(t *testing.T) {
	r := newLinkRig(t, nil)
	a := r.acct(1)
	r.heard(0, advRepeater)
	r.heard(1, advRoom)
	batch, res := r.link(a, linkCode, 0, 1)
	if res.Status != account.StatusPending {
		t.Fatalf("link: %+v", res)
	}
	r.nodeAdvert(0, advRepeater, "Hilltop "+linkCode)
	if st, _ := r.linkStatus(batch, 0); st != account.StatusProven {
		t.Fatalf("node 0: %s", st)
	}
	if st, _ := r.linkStatus(batch, 1); st != account.StatusPending {
		t.Fatalf("node 1 proven by node 0's advert: %s", st)
	}
	if o := r.owners(0); o[a] != account.TierVerified || len(o) != 1 {
		t.Fatalf("node 0 owners %v", o)
	}
	if len(r.owners(1)) != 0 {
		t.Fatal("node 1 linked without its advert")
	}
	r.nodeAdvert(1, advRoom, "Club room "+linkCode)
	if o := r.owners(1); o[a] != account.TierVerified {
		t.Fatalf("a room server's advert did not link it: %v", o)
	}
	var hash string
	r.store.db.QueryRow(`SELECT proof_hash FROM account_node_links WHERE pubkey = ?`, r.nodes[1].pk).Scan(&hash)
	if hash == "" {
		t.Fatal("the link has no proof advert hash")
	}
}

// Only a repeater or room advert links; a companion, a sensor, another
// node, a forged signature, a copy, a code past the budget, an expired code
// or a substring never does.
func TestLinks1018_RefusedAdverts(t *testing.T) {
	cases := []struct {
		name string
		send func(r *linkRig)
	}{
		{"companion advert", func(r *linkRig) { r.nodeAdvert(0, advChat, "Hill "+linkCode) }},
		{"sensor advert", func(r *linkRig) { r.nodeAdvert(0, advSensor, "Hill "+linkCode) }},
		{"another node", func(r *linkRig) { r.nodeAdvert(1, advRepeater, "Hill "+linkCode) }},
		{"forged signature", func(r *linkRig) {
			r.ts++
			r.ingest(buildAdvertHex(r.nodes[0].pub, r.nodes[1].priv, r.ts, firmwareAppdata(advRepeater, &claimLat, &claimLon, "Hill "+linkCode)))
		}},
		{"past the 23-byte budget", func(r *linkRig) { r.nodeAdvert(0, advRepeater, strings.Repeat("x", 18)+" "+linkCode) }},
		{"substring", func(r *linkRig) { r.nodeAdvert(0, advRepeater, "Hill x"+linkCode) }},
		{"expired", func(r *linkRig) {
			r.clock = r.clock.Add(account.LinkCodeHours*time.Hour + time.Second)
			r.nodeAdvert(0, advRepeater, "Hill "+linkCode)
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := newLinkRig(t, nil)
			a := r.acct(1)
			r.heard(0, advRepeater)
			r.heard(1, advRepeater)
			batch, _ := r.link(a, linkCode, 0)
			c.send(r)
			if st, _ := r.linkStatus(batch, 0); st != account.StatusPending {
				t.Fatalf("status %s, want pending", st)
			}
			if n := r.count(`SELECT COUNT(*) FROM account_node_links`); n != 0 {
				t.Fatalf("%d links", n)
			}
		})
	}
}

// #1050: only an advert newer than the last one applied for the node
// proves. A copy of a stored advert is not new; an advert whose signed
// timestamp is older than the one applied minutes ago (an interleaved late
// copy) is skipped by the node write and must not prove either, even with
// a new content hash.
func TestLinks1018_OnlyANewerAdvertProves(t *testing.T) {
	r := newLinkRig(t, nil)
	a := r.acct(1)
	r.heard(0, advRepeater) // applied at r.ts
	newest := r.ts
	batch, _ := r.link(a, linkCode, 0)
	// An advert signed with an OLDER timestamp carrying the code.
	older := buildAdvertHex(r.nodes[0].pub, r.nodes[0].priv, newest-5, firmwareAppdata(advRepeater, &claimLat, &claimLon, "Hill "+linkCode))
	r.ingest(older)
	if st, _ := r.linkStatus(batch, 0); st != account.StatusPending {
		t.Fatalf("an older advert proved the link: %s", st)
	}
	// The same timestamp as the applied one: not newer either.
	same := buildAdvertHex(r.nodes[0].pub, r.nodes[0].priv, newest, firmwareAppdata(advRepeater, &claimLat, &claimLon, "Hill "+linkCode))
	r.ingest(same)
	if st, _ := r.linkStatus(batch, 0); st != account.StatusPending {
		t.Fatalf("an advert with the applied timestamp proved the link: %s", st)
	}
	raw := r.nodeAdvert(0, advRepeater, "Hill "+linkCode)
	if st, _ := r.linkStatus(batch, 0); st != account.StatusProven {
		t.Fatalf("the newer advert did not prove: %s", st)
	}
	// The proving advert again (a copy) proves no second code.
	batch2, _ := r.link(r.acct(2), linkCode, 0)
	r.ingest(raw)
	if st, _ := r.linkStatus(batch2, 0); st != account.StatusPending {
		t.Fatalf("a copy proved a second link: %s", st)
	}
	// The hook itself: not applied means not proven.
	r.acc.observeLinkAdvert(&Payload{PubKey: r.nodes[0].pk, Name: "Hill " + linkCode, SignatureValid: boolPtr(true),
		Flags: &AdvertFlags{Repeater: true, Type: 2}}, "h", false)
	if st, _ := r.linkStatus(batch2, 0); st != account.StatusPending {
		t.Fatalf("a skipped advert proved: %s", st)
	}
}

// A new verified owner adds an owner; it never removes one. The existing
// owners get a notice, the new one does not.
func TestLinks1018_AddingACoOwnerNeverRemovesOne(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b, c := r.acct(1), r.acct(2), r.acct(3)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	r.linked(b, 0)
	r.linked(c, 0)
	o := r.owners(0)
	if len(o) != 3 || o[a] != account.TierVerified || o[b] != account.TierVerified || o[c] != account.TierVerified {
		t.Fatalf("owners %v", o)
	}
	if r.notices(a, account.NoticeCoOwnerAdded) != 2 || r.notices(b, account.NoticeCoOwnerAdded) != 1 || r.notices(c, account.NoticeCoOwnerAdded) != 0 {
		t.Fatalf("notices a=%d b=%d c=%d", r.notices(a, account.NoticeCoOwnerAdded), r.notices(b, account.NoticeCoOwnerAdded), r.notices(c, account.NoticeCoOwnerAdded))
	}
	var nl, nk string
	r.store.db.QueryRow(`SELECT link_id, tier FROM account_notices WHERE account_id = ? ORDER BY created_at DESC LIMIT 1`, a).Scan(&nl, &nk)
	if nl != r.linkID(c, 0) || nk != account.TierVerified {
		t.Fatalf("the notice names link %q tier %q, want c's link", nl, nk)
	}
	// An owner asking again is refused; nothing changes.
	if _, res := r.link(a, linkCode, 0); res.Status != account.RequestError || !strings.Contains(res.Error, "already a verified owner") {
		t.Fatalf("an owner's second code: %+v", res)
	}
	if len(r.owners(0)) != 3 || r.notices(b, account.NoticeCoOwnerAdded) != 1 {
		t.Fatal("the owners or notices changed")
	}
}

// The cap: at most maxOwnersPerNode owners. With none to evict, a sixth is
// refused when the code is asked for, and at proof time when two codes
// raced past the issue check.
func TestLinks1018_CapRefusesAtIssueAndAtProof(t *testing.T) {
	r := newLinkRig(t, &account.Config{NewOwnersPerNodePerDay: 20})
	r.heard(0, advRepeater)
	for i := 1; i <= 4; i++ {
		r.linked(r.acct(i), 0)
	}
	// Two codes while the node has 4 owners: both pass the issue check.
	b5, res5 := r.link(r.acct(5), linkCode, 0)
	b6, res6 := r.link(r.acct(6), linkCode2, 0)
	if res5.Status != account.StatusPending || res6.Status != account.StatusPending {
		t.Fatalf("issue at 4 owners: %+v %+v", res5, res6)
	}
	r.nodeAdvert(0, advRepeater, "Hill "+linkCode)
	r.nodeAdvert(0, advRepeater, "Hill "+linkCode2)
	if st, ref := r.linkStatus(b5, 0); st != account.StatusProven || ref != "" {
		t.Fatalf("fifth: %s %s", st, ref)
	}
	if st, ref := r.linkStatus(b6, 0); st != account.StatusProven || ref != account.RefusalCap {
		t.Fatalf("sixth at proof: %s %q, want proven with refusal cap", st, ref)
	}
	if n := len(r.owners(0)); n != 5 {
		t.Fatalf("%d owners, want 5", n)
	}
	_, res := r.link(r.acct(7), linkCode, 0)
	if res.Status != account.RequestError || !strings.Contains(res.Error, "maximum number of owners") {
		t.Fatalf("issue at the cap: %+v", res)
	}
}

// At the cap a verified proof evicts the NEWEST self-reported link and
// keeps every verified owner and the older self-reported one (rule 2: a
// verified owner always wins, and never loses to a self-reported one).
func TestLinks1018_VerifiedAtCapEvictsTheNewestSelfReported(t *testing.T) {
	r := newLinkRig(t, &account.Config{NewOwnersPerNodePerDay: 20})
	r.heard(0, advRepeater)
	v1, v2, v3 := r.acct(1), r.acct(2), r.acct(3)
	s1, s2 := r.acct(4), r.acct(5)
	r.linked(v1, 0)
	r.selfReported(s1, 0) // older
	r.linked(v2, 0)
	r.selfReported(s2, 0) // newest
	r.linked(v3, 0)
	if n := len(r.owners(0)); n != 5 {
		t.Fatalf("%d owners before", n)
	}
	n := r.acct(6)
	r.linked(n, 0)
	o := r.owners(0)
	if len(o) != 5 || o[n] != account.TierVerified || o[s1] != account.TierSelfReported || o[v1] == "" || o[v2] == "" || o[v3] == "" {
		t.Fatalf("owners after %v", o)
	}
	if _, ok := o[s2]; ok {
		t.Fatal("the newest self-reported link was kept")
	}
	var status, by string
	r.store.db.QueryRow(`SELECT status, ended_by FROM account_node_links WHERE account_id = ?`, s2).Scan(&status, &by)
	if status != account.LinkEvicted || by != account.EndedByVerifiedAtCap {
		t.Fatalf("evicted link: %s %s", status, by)
	}
	if r.notices(s2, account.NoticeEvictedAtCap) != 1 ||
		r.count(`SELECT COUNT(*) FROM account_notices WHERE account_id = ? AND link_id = ?`, s2, r.linkID(n, 0)) != 0 {
		t.Fatal("the evicted owner got no eviction notice, or a notice about the owner that replaced it")
	}
	if r.notices(s1, account.NoticeCoOwnerAdded) < 1 {
		t.Fatal("the remaining self-reported owner was not told")
	}
}

// The account's own self-reported link becomes verified: the old row is
// kept as upgraded, the owner counts once, and nobody is evicted for it.
func TestLinks1018_OwnSelfReportedIsUpgraded(t *testing.T) {
	r := newLinkRig(t, &account.Config{NewOwnersPerNodePerDay: 20})
	r.heard(0, advRepeater)
	for i := 1; i <= 4; i++ {
		r.linked(r.acct(i), 0)
	}
	s := r.acct(5)
	r.selfReported(s, 0)
	r.linked(s, 0)
	o := r.owners(0)
	if len(o) != 5 || o[s] != account.TierVerified {
		t.Fatalf("owners %v", o)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_node_links WHERE account_id = ? AND status = 'upgraded' AND ended_by = 'upgrade'`, s); n != 1 {
		t.Fatalf("%d upgraded rows", n)
	}
}

// A node gains at most newOwnersPerNodePerDay owners in 24 h.
func TestLinks1018_NewOwnersPerNodePerDay(t *testing.T) {
	r := newLinkRig(t, &account.Config{NewOwnersPerNodePerDay: 2})
	r.heard(0, advRepeater)
	r.linked(r.acct(1), 0)
	r.linked(r.acct(2), 0)
	batch, _ := r.link(r.acct(3), linkCode, 0)
	r.nodeAdvert(0, advRepeater, "Hill "+linkCode)
	if st, ref := r.linkStatus(batch, 0); st != account.StatusProven || ref != account.RefusalRate {
		t.Fatalf("third in a day: %s %q", st, ref)
	}
	r.clock = r.clock.Add(24 * time.Hour)
	r.linked(r.acct(3), 0)
	if len(r.owners(0)) != 3 {
		t.Fatal("not allowed a day later")
	}
}

// Leaving ends only the sender's own link; nothing an account sends ends
// another owner's link (rule 3: only the administrator removes an owner).
func TestLinks1018_NoAccountOpRemovesAnotherOwner(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.heard(1, advRepeater)
	r.linked(a, 0)
	r.linked(b, 0)
	aLink := r.linkID(a, 0)
	on := true
	note := "x"
	empty := ""
	for _, c := range []account.Command{
		{Op: account.OpLeave, PubKey: r.nodes[1].pk},
		{Op: account.OpLinkVisibility, PubKey: r.nodes[0].pk, ShowPublic: &on},
		{Op: account.OpNoticesRead, NoticeID: aLink},
		{Op: account.OpObject, LinkID: aLink, Reason: account.ObjectionOther, Note: &note},
		{Op: account.OpObjectionWithdraw, ObjectionID: aLink},
		{Op: account.OpMyNodeRemove, PubKey: r.nodes[0].pk},
		{Op: account.OpMyNodesSet},
		{Op: account.OpProfileSet, DisplayName: &empty},
		{Op: account.OpSignOutAll},
	} {
		c.AccountID = b
		r.cmd(c)
		if r.owners(0)[a] != account.TierVerified {
			t.Fatalf("%s from b ended a's link", c.Op)
		}
	}
	// Leaving: b ends its own link; a is told.
	res := r.cmd(account.Command{Op: account.OpLeave, AccountID: a, PubKey: r.nodes[0].pk})
	if res.Status != account.RequestDone {
		t.Fatalf("leave: %+v", res)
	}
	o := r.owners(0)
	if _, ok := o[a]; ok || o[b] != account.TierVerified {
		t.Fatalf("after a left: %v", o)
	}
	if r.notices(b, account.NoticeCoOwnerLeft) != 1 {
		t.Fatal("the remaining owner was not told")
	}
	var status, by string
	r.store.db.QueryRow(`SELECT status, ended_by FROM account_node_links WHERE link_id = ?`, aLink).Scan(&status, &by)
	if status != account.LinkLeft || by != account.EndedByOwner {
		t.Fatalf("left link: %s %s", status, by)
	}
}

// Objections: by a verified owner linked before the new one, within the
// window; one open objection per owner and link; the administrator
// dismisses or upholds; every step leaves a notice.
func TestLinks1018_ObjectionFlow(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	r.linked(b, 0)
	bLink, aLink := r.linkID(b, 0), r.linkID(a, 0)
	object := func(by, link string) account.Result {
		return r.cmd(account.Command{Op: account.OpObject, AccountID: by, LinkID: link, Reason: account.ObjectionNotAnOwner})
	}
	if res := object(b, aLink); res.Status != account.RequestError {
		t.Fatalf("the newer owner objected to the older one: %+v", res)
	}
	if res := object(a, aLink); res.Status != account.RequestError {
		t.Fatalf("an owner objected to their own link: %+v", res)
	}
	if res := object(a, bLink); res.Status != account.RequestDone {
		t.Fatalf("objection: %+v", res)
	}
	// Refused by the rule, with its own words (the partial unique index
	// would refuse it too, but only as a storage error).
	if res := object(a, bLink); res.Status != account.RequestError || !strings.Contains(res.Error, "already have an open objection") {
		t.Fatalf("a second open objection: %+v", res)
	}
	if r.notices(b, account.NoticeObjectionOpened) != 1 {
		t.Fatal("the objected owner was not told")
	}
	var oid string
	r.store.db.QueryRow(`SELECT objection_id FROM link_objections WHERE link_id = ? AND status = 'open'`, bLink).Scan(&oid)
	if res := r.cmd(account.Command{Op: account.OpAdminObjectionDecide, ObjectionID: oid, Decision: account.ObjectionDismissed}); res.Status != account.RequestDone {
		t.Fatalf("dismiss: %+v", res)
	}
	if r.owners(0)[b] == "" || r.count(`SELECT COUNT(*) FROM account_notices WHERE account_id = ? AND kind = 'objection_decided' AND outcome = 'dismissed'`, a) != 1 {
		t.Fatal("dismiss removed the owner or sent no notice")
	}
	if res := object(a, bLink); res.Status != account.RequestDone {
		t.Fatalf("a new objection after a dismissal: %+v", res)
	}
	r.store.db.QueryRow(`SELECT objection_id FROM link_objections WHERE link_id = ? AND status = 'open'`, bLink).Scan(&oid)
	if res := r.cmd(account.Command{Op: account.OpAdminObjectionDecide, ObjectionID: oid, Decision: account.ObjectionUpheld}); res.Status != account.RequestDone {
		t.Fatalf("uphold: %+v", res)
	}
	o := r.owners(0)
	if _, ok := o[b]; ok || o[a] == "" {
		t.Fatalf("after uphold: %v", o)
	}
	var status, by string
	r.store.db.QueryRow(`SELECT status, ended_by FROM account_node_links WHERE link_id = ?`, bLink).Scan(&status, &by)
	if status != account.LinkRemoved || by != account.EndedByAdmin {
		t.Fatalf("upheld link: %s %s", status, by)
	}
	if r.notices(b, account.NoticeLinkRemovedByAdmin) != 1 ||
		r.count(`SELECT COUNT(*) FROM account_notices WHERE account_id = ? AND kind = 'objection_decided' AND outcome = 'upheld'`, a) != 1 {
		t.Fatal("uphold notices missing")
	}
	if res := r.cmd(account.Command{Op: account.OpAdminObjectionDecide, ObjectionID: oid, Decision: account.ObjectionDismissed}); res.Status != account.RequestError {
		t.Fatalf("deciding a decided objection: %+v", res)
	}
}

// The window: objectionDays after the new link, inclusive; then closed. A
// self-reported owner cannot object.
func TestLinks1018_ObjectionWindowAndTier(t *testing.T) {
	r := newLinkRig(t, &account.Config{ObjectionDays: 2})
	a, b, s := r.acct(1), r.acct(2), r.acct(3)
	r.heard(0, advRepeater)
	r.selfReported(s, 0)
	r.linked(a, 0)
	r.linked(b, 0)
	bLink := r.linkID(b, 0)
	var created int64
	r.store.db.QueryRow(`SELECT created_at FROM account_node_links WHERE link_id = ?`, bLink).Scan(&created)
	if res := r.cmd(account.Command{Op: account.OpObject, AccountID: s, LinkID: bLink, Reason: account.ObjectionOther}); res.Status != account.RequestError {
		t.Fatalf("a self-reported owner objected: %+v", res)
	}
	r.clock = time.UnixMilli(created + 2*24*3600*1000)
	if res := r.cmd(account.Command{Op: account.OpObject, AccountID: a, LinkID: bLink, Reason: account.ObjectionOther}); res.Status != account.RequestDone {
		t.Fatalf("on the last moment of the window: %+v", res)
	}
	r.cmd(account.Command{Op: account.OpObjectionWithdraw, AccountID: a, ObjectionID: r.objection(a, bLink)})
	r.clock = r.clock.Add(time.Millisecond)
	if res := r.cmd(account.Command{Op: account.OpObject, AccountID: a, LinkID: bLink, Reason: account.ObjectionOther}); res.Status != account.RequestError ||
		!strings.Contains(res.Error, "cannot object") {
		t.Fatalf("after the window: %+v", res)
	}
}

func (r *linkRig) objection(by, link string) string {
	r.t.Helper()
	var id string
	r.store.db.QueryRow(`SELECT objection_id FROM link_objections WHERE link_id = ? AND by_account = ? ORDER BY created_at DESC LIMIT 1`, link, by).Scan(&id)
	return id
}

func TestLinks1018_WithdrawAndOpenObjectionCap(t *testing.T) {
	r := newLinkRig(t, &account.Config{NewOwnersPerNodePerDay: 20, MaxOwnersPerNode: 20})
	a := r.acct(1)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	var links []string
	for i := 2; i <= account.MaxOpenObjectionsPerAccount+2; i++ {
		b := r.acct(i)
		r.linked(b, 0)
		links = append(links, r.linkID(b, 0))
	}
	for i, l := range links {
		res := r.cmd(account.Command{Op: account.OpObject, AccountID: a, LinkID: l, Reason: account.ObjectionOther})
		want := account.RequestDone
		if i >= account.MaxOpenObjectionsPerAccount {
			want = account.RequestError
		}
		if res.Status != want {
			t.Fatalf("objection %d: %+v", i, res)
		}
	}
	oid := r.objection(a, links[0])
	if res := r.cmd(account.Command{Op: account.OpObjectionWithdraw, AccountID: r.acct(2), ObjectionID: oid}); res.Status != account.RequestError {
		t.Fatalf("someone else withdrew it: %+v", res)
	}
	if res := r.cmd(account.Command{Op: account.OpObjectionWithdraw, AccountID: a, ObjectionID: oid}); res.Status != account.RequestDone {
		t.Fatalf("withdraw: %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM link_objections WHERE objection_id = ? AND status = 'withdrawn'`, oid); n != 1 {
		t.Fatal("not withdrawn")
	}
	res := r.cmd(account.Command{Op: account.OpObject, AccountID: a, LinkID: links[len(links)-1], Reason: account.ObjectionOther})
	if res.Status != account.RequestDone {
		t.Fatalf("a slot freed by the withdrawal: %+v", res)
	}
}

// The administrator removes any link; its open objections are upheld.
func TestLinks1018_AdminRemove(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	r.linked(b, 0)
	bLink := r.linkID(b, 0)
	r.cmd(account.Command{Op: account.OpObject, AccountID: a, LinkID: bLink, Reason: account.ObjectionDefaultPassword})
	if res := r.cmd(account.Command{Op: account.OpAdminLinkRemove, LinkID: bLink}); res.Status != account.RequestDone {
		t.Fatalf("remove: %+v", res)
	}
	if r.owners(0)[b] != "" || r.notices(b, account.NoticeLinkRemovedByAdmin) != 1 || r.notices(a, account.NoticeCoOwnerLeft) != 1 {
		t.Fatal("remove: owner kept or notices missing")
	}
	if n := r.count(`SELECT COUNT(*) FROM link_objections WHERE link_id = ? AND status = 'upheld'`, bLink); n != 1 {
		t.Fatal("the open objection was not upheld")
	}
	if res := r.cmd(account.Command{Op: account.OpAdminLinkRemove, LinkID: bLink}); res.Status != account.RequestError {
		t.Fatalf("removing an ended link: %+v", res)
	}
}

// Visibility: an owner of either tier opts in (#1114 owner decision 1),
// a non-owner does not; notices-read marks up to the given notice.
func TestLinks1018_VisibilityAndNoticesRead(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b, s := r.acct(1), r.acct(2), r.acct(3)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	r.selfReported(s, 0)
	r.linked(b, 0)
	on := true
	if res := r.cmd(account.Command{Op: account.OpLinkVisibility, AccountID: a, PubKey: r.nodes[0].pk, ShowPublic: &on}); res.Status != account.RequestDone {
		t.Fatalf("visibility: %+v", res)
	}
	if n := r.count(`SELECT show_public FROM account_node_links WHERE link_id = ?`, r.linkID(a, 0)); n != 1 {
		t.Fatal("not opted in")
	}
	if res := r.cmd(account.Command{Op: account.OpLinkVisibility, AccountID: s, PubKey: r.nodes[0].pk, ShowPublic: &on}); res.Status != account.RequestDone {
		t.Fatalf("a self-reported owner could not opt in: %+v", res)
	}
	if n := r.count(`SELECT show_public FROM account_node_links WHERE link_id = ?`, r.linkID(s, 0)); n != 1 {
		t.Fatal("the self-reported owner is not opted in")
	}
	if n := r.count(`SELECT show_public FROM account_node_links WHERE link_id = ?`, r.linkID(b, 0)); n != 0 {
		t.Fatal("another owner was opted in")
	}
	if res := r.cmd(account.Command{Op: account.OpLinkVisibility, AccountID: a, PubKey: r.nodes[1].pk, ShowPublic: &on}); res.Status != account.RequestError || res.Error != errNotAnOwner.Error() {
		t.Fatalf("a non-owner opted in: %+v", res)
	}
	var nid string
	r.store.db.QueryRow(`SELECT notice_id FROM account_notices WHERE account_id = ? ORDER BY created_at DESC LIMIT 1`, a).Scan(&nid)
	r.cmd(account.Command{Op: account.OpNoticesRead, AccountID: a, NoticeID: nid})
	if n := r.count(`SELECT COUNT(*) FROM account_notices WHERE account_id = ? AND read_at IS NULL`, a); n != 0 {
		t.Fatalf("%d unread", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_notices WHERE account_id = ? AND read_at IS NULL`, s); n == 0 {
		t.Fatal("another account's notices were marked read")
	}
}

// #1114 (owner decision on the #1115 review): an opt-in stores the label
// it was given under; an opt-in without one, and an opt-out, store
// ConsentNodeCount. An ended link is never changed: the owner left, so the
// opt-in is refused and the old row keeps its values.
func TestLinks1114_VisibilityConsent(t *testing.T) {
	r := newLinkRig(t, nil)
	a := r.acct(1)
	r.heard(0, advRepeater)
	r.heard(1, advRepeater)
	r.linked(a, 0)
	r.linked(a, 1)
	on, off := true, false
	ids := []string{r.linkID(a, 0), r.linkID(a, 1)}
	consent := func(node int) (show, label int) {
		t.Helper()
		show = r.count(`SELECT show_public FROM account_node_links WHERE link_id = ?`, ids[node])
		label = r.count(`SELECT show_public_consent FROM account_node_links WHERE link_id = ?`, ids[node])
		return
	}
	set := func(node int, v *bool, label int) account.Result {
		t.Helper()
		return r.cmd(account.Command{Op: account.OpLinkVisibility, AccountID: a, PubKey: r.nodes[node].pk, ShowPublic: v, Consent: label})
	}
	if res := set(0, &on, account.ConsentOwnerList); res.Status != account.RequestDone {
		t.Fatalf("opt in under the owner-list label: %+v", res)
	}
	if show, label := consent(0); show != 1 || label != account.ConsentOwnerList {
		t.Fatalf("after the owner-list opt-in: show %d label %d", show, label)
	}
	if res := set(0, &on, account.ConsentNodeCount); res.Status != account.RequestDone {
		t.Fatalf("opt in under the old label: %+v", res)
	}
	if show, label := consent(0); show != 1 || label != account.ConsentNodeCount {
		t.Fatalf("an old-label opt-in kept the owner-list consent: show %d label %d", show, label)
	}
	set(0, &on, account.ConsentOwnerList)
	if res := set(0, &off, 0); res.Status != account.RequestDone {
		t.Fatalf("opt out: %+v", res)
	}
	if show, label := consent(0); show != 0 || label != account.ConsentNodeCount {
		t.Fatalf("after the opt-out: show %d label %d", show, label)
	}
	// Leave node 1, then try to opt in on it: refused, the ended row unchanged.
	if res := r.cmd(account.Command{Op: account.OpLeave, AccountID: a, PubKey: r.nodes[1].pk}); res.Status != account.RequestDone {
		t.Fatalf("leave: %+v", res)
	}
	if res := set(1, &on, account.ConsentOwnerList); res.Status != account.RequestError || res.Error != errNotAnOwner.Error() {
		t.Fatalf("an ended link opted in: %+v", res)
	}
	if show, label := consent(1); show != 0 || label != 0 {
		t.Fatalf("the ended link changed: show %d label %d", show, label)
	}
}

// Pending link codes are bounded per node (all accounts) and per account;
// a stale generation is refused; sign out everywhere ends the account's
// waiting link codes.
func TestLinks1018_PendingLimitsAndGeneration(t *testing.T) {
	r := newLinkRig(t, &account.Config{MaxNodesPerCode: 2})
	r.heard(0, advRepeater)
	r.heard(1, advRepeater)
	r.heard(2, advRepeater)
	for i := 1; i <= account.MaxPendingLinksPerNode; i++ {
		if _, res := r.link(r.acct(i), linkCode, 0); res.Status != account.StatusPending {
			t.Fatalf("code %d: %+v", i, res)
		}
	}
	if _, res := r.link(r.acct(9), linkCode, 0); res.Status != account.RequestError {
		t.Fatalf("over the per-node limit: %+v", res)
	}
	a := r.acct(1)
	if _, res := r.link(a, linkCode2, 1, 2); res.Status != account.RequestError {
		t.Fatalf("over the per-account limit (1 waiting + 2): %+v", res)
	}
	if _, res := r.link(a, linkCode2, 1); res.Status != account.StatusPending {
		t.Fatalf("within the per-account limit: %+v", res)
	}
	id := r.id()
	r.send(account.Command{RequestID: id, Op: account.OpLink, AccountID: a, Gen: 2, Code: linkCode, PubKeys: []string{r.nodes[2].pk}})
	if res := r.res(id); res.Status != account.RequestError || !strings.Contains(res.Error, "session has ended") {
		t.Fatalf("stale generation: %+v", res)
	}
	r.cmd(account.Command{Op: account.OpSignOutAll, AccountID: a})
	if n := r.count(`SELECT COUNT(*) FROM account_proofs WHERE kind = 'link' AND account_id = ? AND status = 'pending'`, a); n != 0 {
		t.Fatalf("%d link codes still waiting after sign out everywhere", n)
	}
	// An unknown node, and a companion, cannot be linked.
	_, res := r.link(r.acct(10), linkCode, 5)
	if res.Status != account.RequestError {
		t.Fatalf("an unknown node: %+v", res)
	}
	r.heard(6, advChat)
	if _, res := r.link(r.acct(10), linkCode, 6); res.Status != account.RequestError {
		t.Fatalf("a companion: %+v", res)
	}
}

// Deleting an account removes its links, notices and objections; the other
// owners are told; their links stay.
func TestLinks1018_DeleteRemovesLinks(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	r.linked(b, 0)
	r.cmd(account.Command{Op: account.OpObject, AccountID: a, LinkID: r.linkID(b, 0), Reason: account.ObjectionOther})
	if res := r.cmd(account.Command{Op: account.OpDelete, AccountID: a}); res.Status != account.RequestDone {
		t.Fatalf("delete: %+v", res)
	}
	for _, q := range []string{
		`SELECT COUNT(*) FROM account_node_links WHERE account_id = ?`,
		`SELECT COUNT(*) FROM account_notices WHERE account_id = ?`,
		`SELECT COUNT(*) FROM link_objections WHERE by_account = ?`,
		`SELECT COUNT(*) FROM account_proofs WHERE account_id = ?`,
	} {
		if n := r.count(q, a); n != 0 {
			t.Fatalf("%s: %d left", q, n)
		}
	}
	if r.owners(0)[b] == "" || r.notices(b, account.NoticeCoOwnerLeft) != 1 {
		t.Fatal("the other owner lost the link or was not told")
	}
}

// The co_owner_left notices a delete writes keep the notified owner within
// MaxNoticesPerAccount, newest kept (review PR#1062 N2: the bulk insert
// skipped addNotice's trim, so an owner went past the cap until their next
// notice).
func TestLinks1018_DeleteKeepsTheOtherOwnersNoticeCap(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.heard(1, advRepeater)
	r.linked(a, 0)
	r.linked(b, 0)
	r.linked(a, 1)
	r.linked(b, 1)
	r.store.db.Exec(`DELETE FROM account_notices`)
	for i := 0; i < account.MaxNoticesPerAccount; i++ {
		if _, err := r.store.db.Exec(`INSERT INTO account_notices (notice_id, account_id, kind, pubkey, created_at) VALUES (?, ?, 'co_owner_left', ?, ?)`,
			fmt.Sprintf("%032x", 0xd000+i), b, r.nodes[0].pk, 1000+i); err != nil {
			t.Fatal(err)
		}
	}
	if res := r.cmd(account.Command{Op: account.OpDelete, AccountID: a}); res.Status != account.RequestDone {
		t.Fatalf("delete: %+v", res)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_notices WHERE account_id = ?`, b); n != account.MaxNoticesPerAccount {
		t.Fatalf("%d notices, want the cap %d", n, account.MaxNoticesPerAccount)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_notices WHERE account_id = ? AND created_at > 1000000`, b); n != 2 {
		t.Fatalf("%d new notices kept, want both (one per node)", n)
	}
}

// Retention: notices after 180 days, ended links and decided objections
// after 180 days; active links stay.
func TestLinks1018_Prune(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(a, 0)
	r.linked(b, 0)
	r.cmd(account.Command{Op: account.OpLeave, AccountID: b, PubKey: r.nodes[0].pk})
	r.clock = r.clock.Add(181 * 24 * time.Hour)
	r.store.db.Exec(`UPDATE accounts SET last_login_at = ?`, r.clock.UnixMilli())
	r.acc.Prune(context.Background())
	if n := r.count(`SELECT COUNT(*) FROM account_notices`); n != 0 {
		t.Fatalf("%d notices kept", n)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_node_links WHERE status != 'active'`); n != 0 {
		t.Fatalf("%d ended links kept", n)
	}
	if r.owners(0)[a] == "" {
		t.Fatal("an active link was pruned")
	}
}

// The notices of one account are capped at MaxNoticesPerAccount, newest
// kept.
func TestLinks1018_NoticeCap(t *testing.T) {
	r := newLinkRig(t, nil)
	a := r.acct(1)
	ctx := context.Background()
	tx, err := r.store.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < account.MaxNoticesPerAccount+5; i++ {
		if err := addNotice(ctx, tx, notice{account: a, kind: account.NoticeCoOwnerLeft, pubkey: r.nodes[0].pk}, int64(1000+i)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_notices WHERE account_id = ?`, a); n != account.MaxNoticesPerAccount {
		t.Fatalf("%d notices", n)
	}
	if n := r.count(`SELECT MIN(created_at) FROM account_notices WHERE account_id = ?`, a); n != 1005 {
		t.Fatalf("oldest kept %d, want 1005", n)
	}
}

// The link hook is O(1) on the ingest path: a map lookup by the advert's
// key. A miss costs no allocation however many codes wait on other keys.
func TestLinks1018_HookMissAllocatesNothing(t *testing.T) {
	for _, n := range []int{0, 5000} {
		r := benchLinkRunner(n)
		p := &Payload{PubKey: strings.Repeat("f", 64), Name: "Hill " + linkCode, SignatureValid: boolPtr(true), Flags: &AdvertFlags{Repeater: true, Type: 2}}
		if a := testing.AllocsPerRun(200, func() { r.observeLinkAdvert(p, "h", true) }); a != 0 {
			t.Fatalf("%d pending: %v allocs per miss", n, a)
		}
	}
}

func benchLinkRunner(n int) *accountRunner {
	r := &accountRunner{now: time.Now, pending: map[string][]pendingLogin{}, links: map[string][]pendingLink{}}
	exp := time.Now().Add(time.Hour).UnixMilli()
	for i := 0; i < n; i++ {
		pk := fmt.Sprintf("%064x", i+1)
		r.links[pk] = append(r.links[pk], pendingLink{id: "x", code: linkCode, expiresAt: exp})
	}
	return r
}

// BenchmarkLinks1018_ObserveLinkAdvert is the ingest hook's cost per new
// repeater advert with 0, 500 and 5000 link codes waiting on other keys
// (#1018 M2 plan §4.12): it must not grow with them.
func BenchmarkLinks1018_ObserveLinkAdvert(b *testing.B) {
	for _, n := range []int{0, 500, 5000} {
		b.Run(fmt.Sprintf("pending=%d", n), func(b *testing.B) {
			r := benchLinkRunner(n)
			// A key that has a code waiting, with a name that does not
			// carry it: the lookup and the scan run, nothing is proven.
			pk := fmt.Sprintf("%064x", 1)
			p := &Payload{PubKey: pk, Name: "Hilltop 2", SignatureValid: boolPtr(true), Flags: &AdvertFlags{Repeater: true, Type: 2}}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				r.observeLinkAdvert(p, "h", true)
			}
		})
	}
}

// Two codes of one account for one node, both proven: the second adds no
// owner and tells nobody.
func TestLinks1018_SecondCodeOfAnOwnerAddsNothing(t *testing.T) {
	r := newLinkRig(t, nil)
	a, b := r.acct(1), r.acct(2)
	r.heard(0, advRepeater)
	r.linked(b, 0)
	b1, _ := r.link(a, linkCode, 0)
	b2, _ := r.link(a, linkCode2, 0)
	r.nodeAdvert(0, advRepeater, "Hill "+linkCode)
	r.nodeAdvert(0, advRepeater, "Hill "+linkCode2)
	for _, batch := range []string{b1, b2} {
		if st, ref := r.linkStatus(batch, 0); st != account.StatusProven || ref != "" {
			t.Fatalf("%s: %s %s", batch, st, ref)
		}
	}
	if n := r.count(`SELECT COUNT(*) FROM account_node_links WHERE account_id = ?`, a); n != 1 {
		t.Fatalf("%d links for one owner", n)
	}
	if n := r.notices(b, account.NoticeCoOwnerAdded); n != 1 {
		t.Fatalf("%d notices to the other owner", n)
	}
}

// The proof is bound to the node the code was issued for: if the in-memory
// map ever held a code under another key than its row (a bug, a race), an
// advert of that other key proves nothing and links no node.
func TestLinks1018_MapAndTableNeverCrossKeys(t *testing.T) {
	r := newLinkRig(t, nil)
	a := r.acct(1)
	r.heard(0, advRepeater)
	r.heard(1, advRepeater)
	batch, _ := r.link(a, linkCode, 0)
	var proofID string
	r.store.db.QueryRow(`SELECT request_id FROM account_proofs WHERE batch_id = ?`, batch).Scan(&proofID)
	r.acc.mu.Lock()
	r.acc.links = pendingCodes[pendingLink]{r.nodes[1].pk: {{id: proofID, code: linkCode, expiresAt: r.clock.Add(time.Hour).UnixMilli()}}}
	r.acc.mu.Unlock()
	r.nodeAdvert(1, advRepeater, "Ridge "+linkCode)
	if st, _ := r.linkStatus(batch, 0); st != account.StatusPending {
		t.Fatalf("node 1's advert proved node 0's code: %s", st)
	}
	if n := r.count(`SELECT COUNT(*) FROM account_node_links`); n != 0 {
		t.Fatalf("%d links", n)
	}
}
