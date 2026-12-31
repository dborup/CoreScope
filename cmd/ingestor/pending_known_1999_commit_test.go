package main

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
)

// A commit that fails leaves no code in the matcher, and the advert with it
// proves nothing. The transaction is real: its context is cancelled after
// the insert, so database/sql refuses the commit and rolls back.
func TestPending1999_FailedCommitLeavesNoCode(t *testing.T) {
	r := newAccountRig(t, nil)
	r.acc.RunOnce(context.Background())
	// Another key's code, already known, must stay.
	r.use(2)
	other := r.pk
	r.login(loginB, "4JR8ZC")
	r.use(1)
	ctx, cancel := context.WithCancel(context.Background())
	tx, err := r.store.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	exp := r.clock.Add(time.Hour).UnixMilli()
	if _, err := tx.ExecContext(ctx, `INSERT INTO account_proofs (request_id, kind, pubkey, code, redeem_hash, status, created_at, expires_at)
		VALUES (?, 'login', ?, ?, ?, 'pending', ?, ?)`, loginA, r.pk, loginCode, r.hash, r.clock.UnixMilli(), exp); err != nil {
		t.Fatal(err)
	}
	cancel()
	add := pendingCodes[pendingLogin]{r.pk: {{id: loginA, kind: account.ProofKindLogin, code: loginCode, expiresAt: exp}}}
	if err := r.acc.logins().commit(tx, add); err == nil {
		t.Fatal("the commit of a cancelled transaction succeeded")
	}
	if _, ok := r.knownLogin(r.pk, loginA); ok {
		t.Fatal("the code of a failed commit stayed in the matcher")
	}
	if _, ok := r.knownLogin(other, loginB); !ok {
		t.Fatal("the failed commit took another code out")
	}
	if n := r.count(`SELECT COUNT(*) FROM account_proofs WHERE request_id = ?`, loginA); n != 0 {
		t.Fatalf("%d rows after the failed commit", n)
	}
	r.typedAdvert(advChat, "Anna "+loginCode, false)
	if n := r.count(`SELECT COUNT(*) FROM account_identities WHERE pubkey = ?`, r.pk); n != 0 {
		t.Fatal("an advert proved the code of a failed commit")
	}
}

// While the runner's lock is held, the commit must not have run: the code
// goes in before the row is visible.
func TestPending1999_CodeIsKnownBeforeTheCommit(t *testing.T) {
	r := newAccountRig(t, nil)
	r.acc.RunOnce(context.Background())
	ro, err := sql.Open("sqlite", "file:"+r.store.path+"?mode=ro&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	tx, err := r.store.db.BeginTx(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	exp := r.clock.Add(time.Hour).UnixMilli()
	if _, err := tx.Exec(`INSERT INTO account_proofs (request_id, kind, pubkey, code, redeem_hash, status, created_at, expires_at)
		VALUES (?, 'login', ?, ?, ?, 'pending', ?, ?)`, loginA, r.pk, loginCode, r.hash, r.clock.UnixMilli(), exp); err != nil {
		t.Fatal(err)
	}
	add := pendingCodes[pendingLogin]{r.pk: {{id: loginA, kind: account.ProofKindLogin, code: loginCode, expiresAt: exp}}}
	r.acc.mu.Lock()
	done := make(chan error, 1)
	go func() { done <- r.acc.logins().commit(tx, add) }()
	visible := false
	for i := 0; i < 40 && !visible; i++ {
		var n int
		ro.QueryRow(`SELECT COUNT(*) FROM account_proofs WHERE request_id = ?`, loginA).Scan(&n)
		visible = n > 0
		time.Sleep(5 * time.Millisecond)
	}
	r.acc.mu.Unlock()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if visible {
		t.Fatal("the row was visible while the code could not yet be in the matcher")
	}
	if _, ok := r.knownLogin(r.pk, loginA); !ok {
		t.Fatal("code not in the matcher after the commit")
	}
}
