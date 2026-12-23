package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/meshcore-analyzer/gateway"
)

// The 500s and the 503 that POST /api/gateway/tx writes itself all come
// before anything is queued, and say so with queued: false. A proxy in front
// of CoreScope can answer 500 or 503 with a JSON error of its own after
// CoreScope queued the command, and the page can only tell the two apart by
// the marker.

// notQueuedAnswer reads an answer's error and its queued marker; Queued is
// nil when the answer has no marker.
type notQueuedAnswer struct {
	Error  string `json:"error"`
	Queued *bool  `json:"queued"`
}

func readNotQueued(t *testing.T, w *httptest.ResponseRecorder) notQueuedAnswer {
	t.Helper()
	var a notQueuedAnswer
	if err := json.Unmarshal(w.Body.Bytes(), &a); err != nil {
		t.Fatalf("answer %d is not JSON: %v %s", w.Code, err, w.Body)
	}
	return a
}

func wantNotQueued(t *testing.T, w *httptest.ResponseRecorder, code int, msg string) {
	t.Helper()
	a := readNotQueued(t, w)
	if w.Code != code || a.Error != msg || a.Queued == nil || *a.Queued {
		t.Fatalf("want %d %q with queued: false, got %d %s", code, msg, w.Code, w.Body)
	}
}

func TestGatewayTx_QueueFullSaysNotQueued(t *testing.T) {
	e := newGwEnv(t, nil)
	for i := 0; i < gateway.MaxQueued; i++ {
		id, _ := gateway.NewCommandID()
		if err := e.g.queue.EnqueueValue(id, gateway.Request{RequestID: id}, gateway.MaxQueued); err != nil {
			t.Fatal(err)
		}
	}
	w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, e.req1()), withCookie(e.tok))
	wantNotQueued(t, w, http.StatusServiceUnavailable, "the gateway is busy, please try again")
	if got := w.Header().Get("Retry-After"); got != "5" {
		t.Fatalf("Retry-After %q", got)
	}
}

func TestGatewayTx_FailureSaysNotQueued(t *testing.T) {
	e := newGwEnv(t, nil)
	if _, err := e.srv.db.conn.Exec(`ALTER TABLE transmissions RENAME TO transmissions_gone`); err != nil {
		t.Fatal(err)
	}
	w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, e.req1()), withCookie(e.tok))
	wantNotQueued(t, w, http.StatusInternalServerError, "could not check the packet")
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d queued", n)
	}
}

// The allowCompanions check is the first thing the send route reads; when it
// fails, nothing is queued either.
func TestGatewayTx_AllowCheckFailureSaysNotQueued(t *testing.T) {
	e := newGwEnv(t, nil)
	e.allowOnly(pk789("a"))
	// A query that fails as a broken database would; renaming its table
	// would fail the session check first.
	e.g.allowSQL = `SELECT COUNT(*) FROM account_identities_gone WHERE account_id = ? AND pubkey IN (?)`
	w := e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, e.req1()), withCookie(e.tok))
	wantNotQueued(t, w, http.StatusInternalServerError, "could not check the account")
	if n := len(e.queued()); n != 0 {
		t.Fatalf("%d queued", n)
	}
	// The observers list reads the same check; its answer is not a send's
	// and carries no marker.
	w = e.req("GET", "/api/gateway/observers", "", withCookie(e.tok))
	if a := readNotQueued(t, w); w.Code != http.StatusInternalServerError || a.Queued != nil {
		t.Fatalf("observers: %d %s", w.Code, w.Body)
	}
}

// A 4xx needs no marker (the page takes any 4xx as a refusal), and the 202
// has none.
func TestGatewayTx_RefusalsAndAcceptHaveNoMarker(t *testing.T) {
	e := newGwEnv(t, nil)
	w := e.req("POST", "/api/gateway/tx", `{"observer":"x"}`, withCookie(e.tok))
	if a := readNotQueued(t, w); w.Code != http.StatusBadRequest || a.Queued != nil {
		t.Fatalf("bad body: %d %s", w.Code, w.Body)
	}
	e.setObserver(gwTestObserver, gateway.StateOff, 1, gwTestSource, e.clock)
	w = e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, e.req1()), withCookie(e.tok))
	if a := readNotQueued(t, w); w.Code != http.StatusConflict || a.Queued != nil {
		t.Fatalf("observer off: %d %s", w.Code, w.Body)
	}
	e.setObserver(gwTestObserver, gateway.StateOn, 1, gwTestSource, e.clock)
	w = e.req("POST", "/api/gateway/tx", gwBody(gwTestObserver, e.target, e.req1()), withCookie(e.tok))
	if a := readNotQueued(t, w); w.Code != http.StatusAccepted || a.Queued != nil {
		t.Fatalf("accepted: %d %s", w.Code, w.Body)
	}
}
