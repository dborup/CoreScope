package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/channelregistry"
	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1317: every handler error line that used to print a capability id (a
// claim, photo, proposal or sign-in request id, or a link code's batch id)
// prints capTag(id) instead, and error text that names the id is scrubbed
// too. Each case drives one log line through its route with an error whose
// text holds the id (a queue or photo file path, SQLite's "bad JSON path",
// a Scan error quoting the value) and checks that the id is absent and its
// tag present: the tag proves the line under test was written.

// assertCapLogged fails when logs hold id, or any 8 hex characters of it in
// a row (a truncated id such as id[:8] is still half the key), or lack the
// line's tag.
func assertCapLogged(t *testing.T, logs, line, id string) {
	t.Helper()
	if !strings.Contains(logs, line) {
		t.Fatalf("no %q line was logged:\n%s", line, logs)
	}
	if strings.Contains(logs, id) {
		t.Fatalf("the log holds the capability id %s…:\n%s", id[:4], logs)
	}
	for i := 0; i+capWindow1317 <= len(id); i++ {
		if strings.Contains(logs, id[i:i+capWindow1317]) {
			t.Fatalf("the log holds characters %d-%d of the capability id:\n%s", i, i+capWindow1317-1, logs)
		}
	}
	if !strings.Contains(logs, capTag(id)) {
		t.Fatalf("the log lacks the tag %s:\n%s", capTag(id), logs)
	}
}

// capWindow1317 is the shortest run of an id's hex characters that
// assertCapLogged rejects.
const capWindow1317 = 8

// assertLogHas fails unless logs hold s: the error came from where the
// case meant it to.
func assertLogHas(t *testing.T, logs, s string) {
	t.Helper()
	if !strings.Contains(logs, s) {
		t.Fatalf("the log lacks %q:\n%s", s, logs)
	}
}

// failRowEchoingID puts a view over table whose status column fails, for
// the row whose key column is id, with SQLite's "bad JSON path: '<id>'":
// the error the handler logs then holds the id itself.
func failRowEchoingID(t *testing.T, db *sql.DB, table, key, id string) {
	t.Helper()
	viewOverTable1317(t, db, table, map[string]string{
		"status": "CASE WHEN " + key + " = '" + id + "' THEN json_extract('{}', " + key + ") ELSE status END",
	})
}

// blockQueueFile replaces each file in q's directory whose name holds id
// with a non-empty directory: reading a result there fails with an error
// that names the file, and so the id, and an enqueue's rename onto a
// command there fails the same way.
func blockQueueFile(t *testing.T, q *channelregistry.Queue, id string) {
	t.Helper()
	entries, err := os.ReadDir(q.Dir())
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, e := range entries {
		if e.IsDir() || !strings.Contains(e.Name(), id) {
			continue
		}
		p := filepath.Join(q.Dir(), e.Name())
		if err := os.Remove(p); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(p, "x"), 0o700); err != nil {
			t.Fatal(err)
		}
		n++
	}
	if n == 0 {
		t.Fatalf("no queue file holds %s…", id[:4])
	}
}

// blockQueueResult makes the queue's result for id unreadable.
func blockQueueResult(t *testing.T, q *channelregistry.Queue, id string) {
	t.Helper()
	if err := q.CompleteValue(id, struct{}{}); err != nil {
		t.Fatal(err)
	}
	blockQueueFile(t, q, id)
}

// viewOverTable1317 renames table and puts a view of the same name in its
// place: the rowid (queries may ORDER BY it), then each column as stored, or
// as exprs[column] when set ("" leaves the column out). The view makes one
// query, or one row, fail on demand.
func viewOverTable1317(t *testing.T, db *sql.DB, table string, exprs map[string]string) {
	t.Helper()
	rows, err := db.Query(`SELECT name FROM pragma_table_info(?) ORDER BY cid`, table)
	if err != nil {
		t.Fatal(err)
	}
	cols := []string{"rowid AS rowid"}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		if expr, ok := exprs[name]; !ok {
			cols = append(cols, name)
		} else if expr != "" {
			cols = append(cols, expr+" AS "+name)
		}
	}
	rows.Close()
	if len(cols) == 1 {
		t.Fatalf("table %s has no columns", table)
	}
	raw := table + "_raw_1317"
	if _, err := db.Exec(`ALTER TABLE ` + table + ` RENAME TO ` + raw); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE VIEW ` + table + ` AS SELECT ` + strings.Join(cols, ", ") + ` FROM ` + raw); err != nil {
		t.Fatal(err)
	}
}

// ── Antenna claims ────────────────────────────────────────────────────────

func TestServerLog1317_AntennaClaims(t *testing.T) {
	const id = "a000000000000001"
	pk := pk789("a")
	h := 18.0

	claimEchoingID := func(t *testing.T) *claim789Env {
		env := newClaim789Env(t, claimAdminKey, claimsOn(nil), nil)
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		env.insertClaim(t, id, pk, &h, antennaclaim.StatusProven, est789Lat, est789Lon)
		failRowEchoingID(t, env.srv.db.conn, "node_antenna_claims", "request_id", id)
		return env
	}

	t.Run("status", func(t *testing.T) {
		env := claimEchoingID(t)
		logs := captureLog(func() { env.do("GET", "/api/antenna-claims/requests/"+id, "", "") })
		assertCapLogged(t, logs, "[antenna-claims] status ", id)
		assertLogHas(t, logs, "bad JSON path")
	})
	t.Run("lookup", func(t *testing.T) {
		env := newClaim789Env(t, claimAdminKey, claimsOn(nil), nil)
		blockQueueResult(t, env.queue, id)
		logs := captureLog(func() { env.do("GET", "/api/antenna-claims/requests/"+id, "", "") })
		assertCapLogged(t, logs, "[antenna-claims] lookup ", id)
	})
	t.Run("admin get", func(t *testing.T) {
		env := claimEchoingID(t)
		logs := captureLog(func() { env.do("POST", "/api/admin/antenna-claims/"+id+"/approve", "", claimAdminKey) })
		assertCapLogged(t, logs, "[antenna-claims] get ", id)
		assertLogHas(t, logs, "bad JSON path")
	})
	t.Run("newer-claim check", func(t *testing.T) {
		const newer = "a000000000000002"
		env := newClaim789Env(t, claimAdminKey, claimsOn(nil), nil)
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		env.insertClaim(t, id, pk, &h, antennaclaim.StatusProven, est789Lat, est789Lon)
		env.insertClaim(t, newer, pk, &h, antennaclaim.StatusApproved, est789Lat, est789Lon)
		// Reading the claim's own row works; the check's read of the other
		// approved claim fails, with the claim's id (newer's, last digit
		// 1) as the bad JSON path.
		viewOverTable1317(t, env.srv.db.conn, "node_antenna_claims", map[string]string{
			"proven_at": "CASE WHEN request_id = '" + newer + "' THEN json_extract('{}', substr(request_id, 1, 15) || '1') ELSE proven_at END",
		})
		logs := captureLog(func() {
			if w := env.do("POST", "/api/admin/antenna-claims/"+id+"/approve", "", claimAdminKey); w.Code != http.StatusInternalServerError {
				t.Errorf("approve: %d %s", w.Code, w.Body)
			}
		})
		assertCapLogged(t, logs, "[antenna-claims] newer-claim check ", id)
		assertLogHas(t, logs, "bad JSON path")
	})
	t.Run("enqueue", func(t *testing.T) {
		env := newClaim789Env(t, claimAdminKey, claimsOn(nil), nil)
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		if w := env.post(pk, `{"heightM":12}`); w.Code != http.StatusAccepted {
			t.Fatalf("claim: %d %s", w.Code, w.Body)
		}
		cmd := env.queued(t)[0]
		blockQueueFile(t, env.queue, cmd.RequestID)
		logs := captureLog(func() {
			if env.svc.enqueue(httptest.NewRecorder(), cmd) {
				t.Error("enqueue onto a blocked command file succeeded")
			}
		})
		assertCapLogged(t, logs, "[antenna-claims] enqueue ", cmd.RequestID)
	})
}

// ── Station photos ────────────────────────────────────────────────────────

func TestServerLog1317_StationPhotos(t *testing.T) {
	pk := pk789("a")

	photoEchoingID := func(t *testing.T) *claim789Env {
		env := photosEnv(t, nil)
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		env.approvedStation(t, photoClaim, pk)
		env.storePhoto(t, photoIDTest, photoClaim, pk, antennaclaim.PhotoPending)
		failRowEchoingID(t, env.srv.db.conn, "node_claim_photos", "photo_id", photoIDTest)
		return env
	}

	t.Run("upload", func(t *testing.T) {
		env := photosEnv(t, nil)
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		env.approvedStation(t, photoClaim, pk)
		failRowEchoingID(t, env.srv.db.conn, "node_antenna_claims", "request_id", photoClaim)
		logs := captureLog(func() { env.upload(photoClaim, "image/jpeg", encodeTestJPEG(t, quadImage(64, 48))) })
		assertCapLogged(t, logs, "[antenna-claims] photo upload ", photoClaim)
		assertLogHas(t, logs, "bad JSON path")
	})
	t.Run("writing photo", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root ignores the read-only inbox")
		}
		env := photosEnv(t, nil)
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		env.approvedStation(t, photoClaim, pk)
		inbox := filepath.Join(env.svc.photos.root, antennaclaim.PhotoInboxName)
		if err := os.MkdirAll(inbox, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(inbox, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.Chmod(inbox, 0o700) })
		logs := captureLog(func() {
			if w := env.upload(photoClaim, "image/jpeg", encodeTestJPEG(t, quadImage(64, 48))); w.Code != http.StatusInternalServerError {
				t.Errorf("upload: %d %s", w.Code, w.Body)
			}
		})
		// The photo id is drawn inside the handler: no 16-hex id may follow
		// "photo " or ".tmp-" (the inbox entry the server failed to make).
		if !regexp.MustCompile(`writing photo id:[0-9a-f]{8} failed: .*\.tmp-id:[0-9a-f]{8}`).MatchString(logs) {
			t.Fatalf("no tagged writing-photo line:\n%s", logs)
		}
		if m := regexp.MustCompile(`(photo |\.tmp-)[0-9a-f]{16}`).FindString(logs); m != "" {
			t.Fatalf("the log holds a photo id (%s…):\n%s", m[:10], logs)
		}
	})
	t.Run("photo status", func(t *testing.T) {
		env := photoEchoingID(t)
		logs := captureLog(func() { env.do("GET", "/api/antenna-claims/photos/"+photoIDTest, "", "") })
		assertCapLogged(t, logs, "[antenna-claims] photo status ", photoIDTest)
		assertLogHas(t, logs, "bad JSON path")
	})
	t.Run("photo lookup", func(t *testing.T) {
		env := photosEnv(t, nil)
		blockQueueResult(t, env.queue, photoIDTest)
		logs := captureLog(func() { env.do("GET", "/api/antenna-claims/photos/"+photoIDTest, "", "") })
		assertCapLogged(t, logs, "[antenna-claims] photo lookup ", photoIDTest)
	})
	t.Run("admin photo", func(t *testing.T) {
		env := photoEchoingID(t)
		logs := captureLog(func() { env.do("GET", "/api/admin/antenna-claims/photos/"+photoIDTest, "", claimAdminKey) })
		assertCapLogged(t, logs, "[antenna-claims] admin photo ", photoIDTest)
		assertLogHas(t, logs, "bad JSON path")
	})
	t.Run("admin photo decision", func(t *testing.T) {
		env := photoEchoingID(t)
		logs := captureLog(func() {
			env.do("POST", "/api/admin/antenna-claims/photos/"+photoIDTest+"/approve", "", claimAdminKey)
		})
		assertCapLogged(t, logs, "[antenna-claims] photo ", photoIDTest)
		assertLogHas(t, logs, "bad JSON path")
	})
}

// ── Channel proposals ─────────────────────────────────────────────────────

func TestServerLog1317_ChannelProposals(t *testing.T) {
	const id = "b000000000000001"

	t.Run("lookup", func(t *testing.T) {
		ps := newProposalServer(t, strongTestKey, enabledConfig(nil), true)
		blockQueueResult(t, ps.queue, id)
		logs := captureLog(func() { ps.do("GET", "/api/channel-proposals/requests/"+id, "", "") })
		assertCapLogged(t, logs, "[channel-proposals] lookup ", id)
	})
	t.Run("admin get", func(t *testing.T) {
		ps := newProposalServer(t, strongTestKey, enabledConfig(nil), true)
		ps.insert(id, "#Channel", channelregistry.StatusPending)
		failRowEchoingID(t, ps.srv.db.conn, "channel_proposals", "id", id)
		logs := captureLog(func() { ps.do("POST", "/api/admin/channel-proposals/"+id+"/approve", "", strongTestKey) })
		assertCapLogged(t, logs, "[channel-proposals] get ", id)
		assertLogHas(t, logs, "bad JSON path")
	})
	t.Run("enqueue", func(t *testing.T) {
		ps := newProposalServer(t, strongTestKey, enabledConfig(nil), true)
		if w := ps.do("POST", "/api/channel-proposals", `{"name":"#Channel"}`, ""); w.Code != http.StatusAccepted {
			t.Fatalf("submit: %d %s", w.Code, w.Body)
		}
		pending, err := ps.queue.Pending()
		if err != nil || len(pending) != 1 {
			t.Fatalf("pending %v %v", pending, err)
		}
		cmd := pending[0].Command
		blockQueueFile(t, ps.queue, cmd.RequestID)
		logs := captureLog(func() {
			if ps.srv.enqueueProposalCommand(httptest.NewRecorder(), ps.svc, cmd) {
				t.Error("enqueue onto a blocked command file succeeded")
			}
		})
		assertCapLogged(t, logs, "[channel-proposals] enqueue ", cmd.RequestID)
	})
}

// ── Accounts ──────────────────────────────────────────────────────────────

func TestServerLog1317_Accounts(t *testing.T) {
	const id = "c000000000000001"

	loginEchoingID := func(t *testing.T) *acc1018Env {
		e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
		e.proven(id, pk789("a"), e.now)
		failRowEchoingID(t, e.srv.db.conn, "account_proofs", "request_id", id)
		return e
	}

	t.Run("login status", func(t *testing.T) {
		e := loginEchoingID(t)
		logs := captureLog(func() { e.req("GET", "/api/account/login/"+id, "") })
		assertCapLogged(t, logs, "[accounts] status ", id)
		assertLogHas(t, logs, "bad JSON path")
	})
	t.Run("login lookup", func(t *testing.T) {
		e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
		blockQueueResult(t, e.svc.queue, id)
		logs := captureLog(func() { e.req("GET", "/api/account/login/"+id, "") })
		assertCapLogged(t, logs, "[accounts] lookup ", id)
	})
	t.Run("redeem", func(t *testing.T) {
		e := loginEchoingID(t)
		logs := captureLog(func() { e.redeem(id, accSecret) })
		assertCapLogged(t, logs, "[accounts] redeem ", id)
		assertLogHas(t, logs, "bad JSON path")
	})
	t.Run("enqueue", func(t *testing.T) {
		e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
		pk := pk789("a")
		e.addNode(pk, "Anna", "companion", false)
		var got AccountLoginIssuedResponse
		if w := e.req("POST", "/api/account/login", `{"pubkey":"`+pk+`"}`); w.Code != http.StatusAccepted ||
			json.Unmarshal(w.Body.Bytes(), &got) != nil {
			t.Fatalf("login: %d %s", w.Code, w.Body)
		}
		cmds := e.queued()
		if len(cmds) != 1 || cmds[0].Op != account.OpLogin {
			t.Fatalf("queued %+v", cmds)
		}
		cmd := cmds[0]
		blockQueueFile(t, e.svc.queue, cmd.RequestID)
		logs := captureLog(func() {
			if e.svc.enqueue(httptest.NewRecorder(), cmd) {
				t.Error("enqueue onto a blocked command file succeeded")
			}
		})
		assertCapLogged(t, logs, "[accounts] enqueue ", cmd.RequestID)
	})
	t.Run("companion status", func(t *testing.T) {
		e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
		tok := e.signedIn(pk789("a"))
		ms := e.now.UnixMilli()
		if _, err := e.srv.db.conn.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at)
			VALUES (?, 'identity', ?, ?, 'X', 'pending', ?, ?)`, id, accAID, pk789("c"), ms, ms+60000); err != nil {
			t.Fatal(err)
		}
		failRowEchoingID(t, e.srv.db.conn, "account_proofs", "request_id", id)
		logs := captureLog(func() { e.req("GET", "/api/account/identities/requests/"+id, "", withCookie(tok)) })
		assertCapLogged(t, logs, "[accounts] companion status ", id)
		assertLogHas(t, logs, "bad JSON path")
	})
	t.Run("companion lookup", func(t *testing.T) {
		e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
		tok := e.signedIn(pk789("a"))
		blockQueueResult(t, e.svc.queue, id)
		logs := captureLog(func() { e.req("GET", "/api/account/identities/requests/"+id, "", withCookie(tok)) })
		assertCapLogged(t, logs, "[accounts] lookup ", id)
	})
	t.Run("link status query", func(t *testing.T) {
		e, tok := linksEnv(t, nil)
		insertLinkRow(t, e, id)
		failRowEchoingID(t, e.srv.db.conn, "account_proofs", "batch_id", id)
		logs := captureLog(func() { e.req("GET", "/api/account/links/requests/"+id, "", withCookie(tok)) })
		assertCapLogged(t, logs, "[accounts] link status ", id)
		assertLogHas(t, logs, "bad JSON path")
	})
	t.Run("link status row", func(t *testing.T) {
		e, tok := linksEnv(t, nil)
		insertLinkRow(t, e, id)
		// The row reads, but its expires_at is the batch id: the Scan error
		// quotes the value.
		viewOverTable1317(t, e.srv.db.conn, "account_proofs", map[string]string{
			"expires_at": "CASE WHEN batch_id = '" + id + "' THEN batch_id ELSE expires_at END",
		})
		logs := captureLog(func() { e.req("GET", "/api/account/links/requests/"+id, "", withCookie(tok)) })
		assertCapLogged(t, logs, "[accounts] link status ", id)
		// The same words as the query's line: the row's Scan error tells
		// them apart.
		assertLogHas(t, logs, "Scan error")
	})
}

// The commands the server queues on its own draw their request id
// (newRequestID); with it fixed, the command file can be blocked first, and
// the enqueue error names it.
func TestServerLog1317_AccountsOwnCommands(t *testing.T) {
	blockCmd := func(t *testing.T, e *acc1018Env, id string) {
		t.Helper()
		e.svc.requestID = func() string { return id }
		if err := os.MkdirAll(filepath.Join(e.svc.queue.Dir(), "cmd-"+id+".json", "x"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Run("sign-in touch", func(t *testing.T) {
		const id = "d1e2f3a4b5c6d7e8"
		e := newPasskeyEnv(t, nil)
		blockCmd(t, e, id)
		logs := captureLog(func() { e.svc.touchLastSignIn(signInTouch{aid: accAID, gen: 1}, e.now.UnixMilli()) })
		assertCapLogged(t, logs, "[accounts] the sign-in touch was skipped: ", id)
		assertLogHas(t, logs, "cmd-"+capTag(id)+".json")
	})
	t.Run("passkey use", func(t *testing.T) {
		const id = "e8d7c6b5a4f3e2d1"
		e := newPasskeyEnv(t, nil)
		blockCmd(t, e, id)
		logs := captureLog(func() { e.svc.queuePasskeyUse(accAID, 1, "QUJDREVGR0hJSktMTU5PUA", 3, e.now.UnixMilli()) })
		assertCapLogged(t, logs, "[accounts] recording a passkey's use skipped: ", id)
		assertLogHas(t, logs, "cmd-"+capTag(id)+".json")
	})
}

// insertLinkRow writes, as the ingestor would (test fixture), one pending
// link of the signed-in account under batch id.
func insertLinkRow(t *testing.T, e *acc1018Env, batch string) {
	t.Helper()
	ms := e.now.UnixMilli()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at, batch_id)
		VALUES (?, 'link', ?, ?, '7KX9QM', 'pending', ?, ?, ?)`, fmt.Sprintf("%016x", 1), accAID, pk789("1"), ms, ms+3600000, batch); err != nil {
		t.Fatal(err)
	}
}
