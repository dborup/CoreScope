package main

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"unsafe"

	sqlite "modernc.org/sqlite"
)

// lateInterruptGate is an SQL function that blocks inside a running
// statement until the test lets it go, so the test decides when a statement
// is active. gate(x) blocks only while armed and only for x = 1.
var lateInterruptGate = struct {
	once    sync.Once
	mu      sync.Mutex
	entered chan struct{} // receives once per blocked call
	release chan struct{} // closed to let the blocked call return
}{}

func registerLateInterruptGate(t *testing.T) {
	t.Helper()
	lateInterruptGate.once.Do(func() {
		sqlite.MustRegisterScalarFunction("late_interrupt_gate", 1,
			func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
				if n, ok := args[0].(int64); ok && n == 1 {
					lateInterruptGate.mu.Lock()
					entered, release := lateInterruptGate.entered, lateInterruptGate.release
					lateInterruptGate.mu.Unlock()
					if entered != nil {
						entered <- struct{}{}
						<-release
					}
				}
				return int64(1), nil
			})
	})
}

// armLateInterruptGate makes the next gate(1) call block. It returns a
// channel that receives when the call is inside the statement and a
// function that lets it return.
func armLateInterruptGate() (<-chan struct{}, func()) {
	entered, release := make(chan struct{}, 1), make(chan struct{})
	lateInterruptGate.mu.Lock()
	lateInterruptGate.entered, lateInterruptGate.release = entered, release
	lateInterruptGate.mu.Unlock()
	return entered, func() {
		lateInterruptGate.mu.Lock()
		lateInterruptGate.entered, lateInterruptGate.release = nil, nil
		lateInterruptGate.mu.Unlock()
		close(release)
	}
}

// driverConnMutex returns the driver connection behind c and the mutex the
// driver takes in conn.interrupt and conn.Close. Holding it parks the
// driver's interrupt goroutine right where the late-interrupt window opens.
func driverConnMutex(t *testing.T, c *sql.Conn) (uintptr, *sync.Mutex) {
	t.Helper()
	var ptr uintptr
	var mu *sync.Mutex
	if err := c.Raw(func(dc any) error {
		v := reflect.ValueOf(dc)
		if v.Kind() != reflect.Pointer {
			return errors.New("driver conn is not a pointer")
		}
		f := v.Elem().FieldByName("Mutex")
		if !f.IsValid() || f.Type() != reflect.TypeOf(sync.Mutex{}) {
			return errors.New("driver conn has no embedded sync.Mutex")
		}
		ptr = v.Pointer()
		mu = (*sync.Mutex)(unsafe.Pointer(f.UnsafeAddr()))
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return ptr, mu
}

// allGoroutines returns the whole stack dump, growing the buffer until
// nothing is cut off: a truncated dump could hide the parked goroutine.
func allGoroutines() string {
	buf := make([]byte, 1<<16)
	for {
		n := runtime.Stack(buf, true)
		if n < len(buf) {
			return string(buf[:n])
		}
		buf = make([]byte, 2*len(buf))
	}
}

func stackHas(s string) bool {
	return strings.Contains(allGoroutines(), s)
}

// goroutineBlocked reports whether some goroutine is waiting for a
// sync.Mutex with every one of want in its stack and none of not.
func goroutineBlocked(want []string, not []string) bool {
next:
	for _, g := range strings.Split(allGoroutines(), "\n\n") {
		if !strings.Contains(g, "sync.(*Mutex).Lock") {
			continue
		}
		for _, w := range want {
			if !strings.Contains(g, w) {
				continue next
			}
		}
		for _, n := range not {
			if strings.Contains(g, n) {
				continue next
			}
		}
		return true
	}
	return false
}

func waitLateInterrupt(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

// recvLateInterrupt waits for ch, failing on a query that ends early or
// after 10 s instead of hanging until the package timeout.
func recvLateInterrupt[T any](t *testing.T, what string, ch <-chan T, early <-chan error) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case err := <-early:
		t.Fatalf("waiting for %s: query ended early: %v", what, err)
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
	panic("unreachable")
}

// A request cancelled while its query runs must never interrupt a later,
// unrelated query on the same pooled connection (#1492). modernc.org/sqlite
// before v1.42.2 let the cancel goroutine win the done flag, then call
// sqlite3_interrupt after the query had returned and the connection was
// back in the pool: the next request on that connection failed with
// "interrupted". v1.42.2 makes the query wait for an interrupt that won the
// flag (donemu), so the interrupt always lands inside the cancelled call.
//
// Deterministic: an SQL function holds each statement open, and the test
// holds the driver connection's mutex so the cancel goroutine parks after
// it won the done flag and before sqlite3_interrupt. The goroutine stacks
// say which driver behaviour is in play; each step polls for a state, never
// sleeps for a guessed time.
func TestLateInterruptSparesLaterQueryOnPooledConn(t *testing.T) {
	registerLateInterruptGate(t)

	path := filepath.Join(t.TempDir(), "late-interrupt.db")
	w, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)")
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	if _, err := w.Exec(`CREATE TABLE t (id INTEGER PRIMARY KEY)`); err != nil {
		t.Fatal(err)
	}

	// The server's read-only DSN (OpenDB) on a one-connection pool, so the
	// later query must reuse the connection. Not OpenDB itself: its schema
	// healer would run its own queries on that one connection.
	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	ctx := context.Background()
	c, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	connPtr, connMu := driverConnMutex(t, c)
	c.Close() // back to the pool

	connMu.Lock()
	locked := true
	defer func() {
		if locked {
			connMu.Unlock()
		}
	}()

	// 1. A request whose query is running when its client goes away.
	entered, release := armLateInterruptGate()
	qctx, cancel := context.WithCancel(ctx)
	defer cancel()
	q1 := make(chan error, 1)
	go func() {
		var v int64
		q1 <- db.QueryRowContext(qctx, `SELECT late_interrupt_gate(1)`).Scan(&v)
	}()
	recvLateInterrupt(t, "the cancelled query to enter its statement", entered, q1)
	cancel()
	// The cancel goroutine has won the done flag and waits for the
	// connection's mutex, before sqlite3_interrupt.
	waitLateInterrupt(t, "the cancel goroutine to park in conn.interrupt", func() bool {
		return goroutineBlocked([]string{"(*conn).interrupt"}, nil)
	})
	release()

	// 2. The cancelled query finishes its statement. Before v1.42.2 it
	// returns with the interrupt still pending; from v1.42.2 its done
	// function waits for that interrupt.
	var q1Err error
	q1Returned := false
	waitLateInterrupt(t, "the cancelled query to return or wait for its interrupt", func() bool {
		select {
		case q1Err = <-q1:
			q1Returned = true
			return true
		default:
		}
		return goroutineBlocked([]string{"interruptOnDone"}, []string{"(*conn).interrupt"})
	})

	if !q1Returned {
		// v1.42.2+: the interrupt lands inside the cancelled call.
		connMu.Unlock()
		locked = false
		q1Err = recvLateInterrupt(t, "the cancelled query to return", q1, nil)
	}
	if !errors.Is(q1Err, context.Canceled) {
		t.Fatalf("cancelled query: err = %v, want context.Canceled", q1Err)
	}
	if locked {
		// Before v1.42.2 the cancelled query's connection went back to the
		// pool as the only one, so the next request runs on it. (From
		// v1.42.2 the interrupt has landed already and IsValid discards
		// that connection, so there is nothing to check.)
		c, err := db.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var ptr uintptr
		if err := c.Raw(func(dc any) error { ptr = reflect.ValueOf(dc).Pointer(); return nil }); err != nil {
			t.Fatal(err)
		}
		c.Close()
		if ptr != connPtr {
			t.Fatalf("pool handed out a new connection; the test needs the cancelled query's one")
		}
	}

	// 3. The next request takes the pooled connection and is mid-statement
	// when a still-pending interrupt is let go.
	entered, release = armLateInterruptGate()
	q2 := make(chan error, 1)
	go func() {
		var v int64
		q2 <- db.QueryRowContext(ctx, `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 20000)
			SELECT sum(late_interrupt_gate(x)) FROM n`).Scan(&v)
	}()
	recvLateInterrupt(t, "the later query to enter its statement", entered, q2)
	if locked {
		// Only before v1.42.2: let the late interrupt through while the
		// later query runs, and wait until it has been delivered.
		connMu.Unlock()
		locked = false
		waitLateInterrupt(t, "the late interrupt to be delivered", func() bool {
			return !stackHas("(*conn).interrupt")
		})
	}
	release()
	if err := recvLateInterrupt(t, "the later query to return", q2, nil); err != nil {
		t.Fatalf("later query on the pooled connection: %v (a cancelled request's interrupt reached it)", err)
	}
}
