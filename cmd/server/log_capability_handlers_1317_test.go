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
// prints capTag(id) instead, and error text that names the id (queue and
// photo file paths) is scrubbed too. Each case drives one log line through
// its route and checks that the id is absent and its tag present: the tag
// proves the line under test was written, not some other one.

// assertCapLogged fails when logs hold id, or lack the line's tag.
func assertCapLogged(t *testing.T, logs, line, id string) {
	t.Helper()
	if !strings.Contains(logs, line) {
		t.Fatalf("no %q line was logged:\n%s", line, logs)
	}
	if strings.Contains(logs, id) {
		t.Fatalf("the log holds the capability id %s…:\n%s", id[:4], logs)
	}
	if !strings.Contains(logs, capTag(id)) {
		t.Fatalf("the log lacks the tag %s:\n%s", capTag(id), logs)
	}
}

// closeDB makes every query of the server and its services fail.
func closeDB(t *testing.T, db *sql.DB) {
	t.Helper()
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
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

	t.Run("status", func(t *testing.T) {
		env := newClaim789Env(t, claimAdminKey, claimsOn(nil), nil)
		closeDB(t, env.srv.db.conn)
		logs := captureLog(func() { env.do("GET", "/api/antenna-claims/requests/"+id, "", "") })
		assertCapLogged(t, logs, "[antenna-claims] status ", id)
	})
	t.Run("lookup", func(t *testing.T) {
		env := newClaim789Env(t, claimAdminKey, claimsOn(nil), nil)
		blockQueueResult(t, env.queue, id)
		logs := captureLog(func() { env.do("GET", "/api/antenna-claims/requests/"+id, "", "") })
		assertCapLogged(t, logs, "[antenna-claims] lookup ", id)
	})
	t.Run("admin get", func(t *testing.T) {
		env := newClaim789Env(t, claimAdminKey, claimsOn(nil), nil)
		closeDB(t, env.srv.db.conn)
		logs := captureLog(func() { env.do("POST", "/api/admin/antenna-claims/"+id+"/approve", "", claimAdminKey) })
		assertCapLogged(t, logs, "[antenna-claims] get ", id)
	})
	t.Run("newer-claim check", func(t *testing.T) {
		const newer = "a000000000000002"
		env := newClaim789Env(t, claimAdminKey, claimsOn(nil), nil)
		env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
		env.insertClaim(t, id, pk, &h, antennaclaim.StatusProven, est789Lat, est789Lon)
		env.insertClaim(t, newer, pk, &h, antennaclaim.StatusApproved, est789Lat, est789Lon)
		// Reading the claim's own row works; the check's read of the other
		// approved claim fails (json() of a bare hex string).
		viewOverTable1317(t, env.srv.db.conn, "node_antenna_claims", map[string]string{
			"proven_at": "CASE WHEN request_id = '" + newer + "' THEN json(request_id) ELSE proven_at END",
		})
		logs := captureLog(func() {
			if w := env.do("POST", "/api/admin/antenna-claims/"+id+"/approve", "", claimAdminKey); w.Code != http.StatusInternalServerError {
				t.Errorf("approve: %d %s", w.Code, w.Body)
			}
		})
		assertCapLogged(t, logs, "[antenna-claims] newer-claim check ", id)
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

	t.Run("upload", func(t *testing.T) {
		env := photosEnv(t, nil)
		closeDB(t, env.srv.db.conn)
		logs := captureLog(func() { env.upload(photoClaim, "image/jpeg", encodeTestJPEG(t, quadImage(64, 48))) })
		assertCapLogged(t, logs, "[antenna-claims] photo upload ", photoClaim)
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
		env := photosEnv(t, nil)
		closeDB(t, env.srv.db.conn)
		logs := captureLog(func() { env.do("GET", "/api/antenna-claims/photos/"+photoIDTest, "", "") })
		assertCapLogged(t, logs, "[antenna-claims] photo status ", photoIDTest)
	})
	t.Run("photo lookup", func(t *testing.T) {
		env := photosEnv(t, nil)
		blockQueueResult(t, env.queue, photoIDTest)
		logs := captureLog(func() { env.do("GET", "/api/antenna-claims/photos/"+photoIDTest, "", "") })
		assertCapLogged(t, logs, "[antenna-claims] photo lookup ", photoIDTest)
	})
	t.Run("admin photo", func(t *testing.T) {
		env := photosEnv(t, nil)
		closeDB(t, env.srv.db.conn)
		logs := captureLog(func() { env.do("GET", "/api/admin/antenna-claims/photos/"+photoIDTest, "", claimAdminKey) })
		assertCapLogged(t, logs, "[antenna-claims] admin photo ", photoIDTest)
	})
	t.Run("admin photo decision", func(t *testing.T) {
		env := photosEnv(t, nil)
		closeDB(t, env.srv.db.conn)
		logs := captureLog(func() {
			env.do("POST", "/api/admin/antenna-claims/photos/"+photoIDTest+"/approve", "", claimAdminKey)
		})
		assertCapLogged(t, logs, "[antenna-claims] photo ", photoIDTest)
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
		closeDB(t, ps.srv.db.conn)
		logs := captureLog(func() { ps.do("POST", "/api/admin/channel-proposals/"+id+"/approve", "", strongTestKey) })
		assertCapLogged(t, logs, "[channel-proposals] get ", id)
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

	t.Run("login status", func(t *testing.T) {
		e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
		closeDB(t, e.srv.db.conn)
		logs := captureLog(func() { e.req("GET", "/api/account/login/"+id, "") })
		assertCapLogged(t, logs, "[accounts] status ", id)
	})
	t.Run("login lookup", func(t *testing.T) {
		e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
		blockQueueResult(t, e.svc.queue, id)
		logs := captureLog(func() { e.req("GET", "/api/account/login/"+id, "") })
		assertCapLogged(t, logs, "[accounts] lookup ", id)
	})
	t.Run("redeem", func(t *testing.T) {
		e := newAcc1018Env(t, accountAdminKey, accountsOn(nil))
		closeDB(t, e.srv.db.conn)
		logs := captureLog(func() { e.redeem(id, accSecret) })
		assertCapLogged(t, logs, "[accounts] redeem ", id)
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
		if _, err := e.srv.db.conn.Exec(`DROP TABLE account_proofs`); err != nil {
			t.Fatal(err)
		}
		logs := captureLog(func() { e.req("GET", "/api/account/identities/requests/"+id, "", withCookie(tok)) })
		assertCapLogged(t, logs, "[accounts] companion status ", id)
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
		viewOverTable1317(t, e.srv.db.conn, "account_proofs", map[string]string{"batch_id": ""})
		logs := captureLog(func() { e.req("GET", "/api/account/links/requests/"+id, "", withCookie(tok)) })
		assertCapLogged(t, logs, "[accounts] link status ", id)
		if !strings.Contains(logs, "no such column: batch_id") {
			t.Fatalf("not the query's error:\n%s", logs)
		}
	})
	t.Run("link status row", func(t *testing.T) {
		e, tok := linksEnv(t, nil)
		ms := e.now.UnixMilli()
		if _, err := e.srv.db.conn.Exec(`INSERT INTO account_proofs (request_id, kind, account_id, pubkey, code, status, created_at, expires_at, batch_id)
			VALUES (?, 'link', ?, ?, '7KX9QM', 'pending', ?, ?, ?)`, fmt.Sprintf("%016x", 1), accAID, pk789("1"), ms, ms+3600000, id); err != nil {
			t.Fatal(err)
		}
		viewOverTable1317(t, e.srv.db.conn, "account_proofs", map[string]string{
			"expires_at": "CASE WHEN kind = 'link' THEN 'not a time' ELSE expires_at END",
		})
		logs := captureLog(func() { e.req("GET", "/api/account/links/requests/"+id, "", withCookie(tok)) })
		assertCapLogged(t, logs, "[accounts] link status ", id)
		// The same words as the query's line: the row's Scan error tells
		// them apart.
		if !strings.Contains(logs, "Scan error") {
			t.Fatalf("not the row's error:\n%s", logs)
		}
	})
}
