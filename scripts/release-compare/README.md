# Release comparison: speed and memory of two builds (#1723)

Compares two CoreScope releases on the same synthetic data: start-up time,
memory, goroutines, database connections, the 25 most used `GET` endpoints,
ingest throughput and CPU, and the migration from the older database.
Linux only (it reads `/proc`). Needs Go, Python 3 (stdlib only) and
`sqlite3` is handy for spot checks. Nothing here talks to anything but
`127.0.0.1`.

| File | What it does |
|---|---|
| `main.go`, `gen.go`, `mqtt.go` | `relcmp`: `gen` writes the MQTT message stream (signed adverts, Public channel messages the ingestor decrypts, the other packet types as opaque payloads; same seed = same bytes), `broker` is a minimal MQTT 3.1.1 broker, `pub` publishes a stream as fast as possible or at `-rate` |
| `measure.py` | `builddb`, `migrate`, `server`, `ingest`, `summary` (see `--help`) |

## Procedure

Pick free ports first (`ss -ltn`); the examples use 18080 (HTTP), 18060/18061
(pprof) and 18883 (MQTT). Run one measurement at a time: the numbers are
only comparable on an otherwise quiet machine, and the order should
alternate between the builds.

```bash
W=/path/to/scratch; R=scripts/release-compare
# 1. Build both releases with the same Go, as the Dockerfile does.
git archive vOLD | tar -x -C $W/old            # the new one is the checkout
for v in old new; do for c in server ingestor; do
  (cd $W/$v/cmd/$c && CGO_ENABLED=0 go build -trimpath -o $W/bin/$c-$v .); done; done
(cd $R && go build -o $W/bin/relcmp .)

# 2. Data: 100,000 packets, 2,000 nodes, 60 observers over 7 days; and a
#    live stream with the same nodes and different packets.
$W/bin/relcmp gen -out $W/msgs.jsonl            # ends now; -end pins it
$W/bin/relcmp gen -packet-seed 2 -tx 20000 -days 0.01 -out $W/live.jsonl
$W/bin/relcmp broker -addr 127.0.0.1:18883 &

# 3. Configs: cfg-minimal.json is port, dbPath and mqttSources only;
#    cfg-off.json adds the switches that turn default-on features off;
#    cfg-on.json turns the optional features on (see the issue comment).

# 4. The older release's database, built by the older ingestor. Use tmpfs:
#    on a slow disk the ingestor commits ~90 messages/s and the 50,000
#    message ingest buffer would drop the rest.
python3 $R/measure.py builddb --ingestor $W/bin/ingestor-old --relcmp $W/bin/relcmp \
  --stream $W/msgs.jsonl --config cfg-minimal.json --work-dir /dev/shm/relcmp/build --out $W/base-old.db

# 5. Migration: new ingestor on a copy, then the old ingestor and server on it.
python3 $R/measure.py migrate --label migrate --db $W/base-old.db --config cfg-minimal.json \
  --run-dir $W/runs/m --public $W/old/public --out res/migrate-1.json \
  --new-ingestor $W/bin/ingestor-new --old-ingestor $W/bin/ingestor-old --old-server $W/bin/server-old \
  --relcmp $W/bin/relcmp --stream $W/live.jsonl --save-migrated $W/base-new.db

# 6. Server runs, alternating, at least three each (about 11 minutes a run).
for i in 1 2 3; do
  python3 $R/measure.py server --label old --bin $W/bin/server-old --db $W/base-old.db \
    --config cfg-off.json --run-dir $W/runs/s --public $W/old/public --out res/server-old-$i.json
  python3 $R/measure.py server --label new --bin $W/bin/server-new --db $W/base-new.db \
    --config cfg-off.json --run-dir $W/runs/s --public public --out res/server-new-$i.json
done

# 7. Ingest runs, alternating: CPU of ingestor and server at a steady 10 msg/s,
#    then a burst. --run-dir on disk measures the disk; on /dev/shm the code.
python3 $R/measure.py ingest --label old --ingestor $W/bin/ingestor-old --server $W/bin/server-old \
  --db $W/base-old.db --config cfg-off.json --run-dir $W/runs/i --public $W/old/public \
  --relcmp $W/bin/relcmp --stream $W/live.jsonl --out res/ingest-old-1.json

# 8. Tables (baseline label first).
python3 $R/measure.py summary --results res --labels old,new
```

## What is measured, and how

- **First answer / ready**: polls `/api/healthz` every 50 ms; first answer is
  the first HTTP response of any status, ready the first `200`.
- **Background done**: the start of the first 5 s stretch in which the
  process used under 5 % of one core. For the ingestor also the time the
  last background job that logged `starting` or `waiting` logged `done`
  (never before 90 s: some jobs wait for the first neighbour-graph build).
- **Memory**: `VmRSS` from `/proc`, and `HeapAlloc`/`HeapInuse`/`Sys` from
  the pprof heap profile (`ENABLE_PPROF=true`, bound to 127.0.0.1); at rest
  also the live heap after a forced GC. Taken when start-up is quiet, after
  the requests, and at `--rest-seconds` (600) after the start.
- **Goroutines**: the pprof goroutine profile total.
- **Database connections**: file descriptors open on the database file
  (one per SQLite connection; `-wal`/`-shm` are counted separately).
- **Endpoints**: the list in `measure.py` (`ENDPOINTS`): the calls the SPA
  makes most on its main pages, all present in both releases. Cold is the
  first request after start-up; warm is 20 more rounds, median and p95.
  Node, observer, packet and channel parameters come from the database, so
  every run asks for the same rows.
- **Ingest**: steady rate (default 10 msg/s, 20 s warm-up, 120 s window)
  with CPU of both processes from `/proc/<pid>/stat`; burst: `--burst`
  messages as fast as the broker accepts, until the last observation row is
  in the database. Keep the burst under the ingest buffer (50,000) or
  messages are dropped by design; drops are reported.
- **Migration**: time until the new ingestor subscribes (synchronous
  migrations) and until its background jobs log `done`; then the old
  ingestor must ingest 200 messages and the old server must answer
  `/api/stats` with the full counts.

The server runs alone on a static database copy (no ingestor), so the
numbers are the server's own; `--ingestor` adds one next to it.

## Pitfalls seen in the v0.2.14 run

- **Data age matters.** The stream ends at `gen -end`, and the database does
  not get newer while you measure. Some work depends on how old the newest
  packet is, in both releases. `/api/observers` and `/api/observers/{id}`
  took ~260 ms while the newest packet was under about an hour old, and
  ~1 ms after that. Background CPU in the 10 minutes at rest was 30 s in most
  runs and 130–390 s in runs where the newest packet was 33–63 minutes old.
  Build the databases right before the server runs, alternate the builds,
  and compare runs made at the same data age. For endpoint latency only,
  `--rest-seconds 0` gives a run in about 30 s.
- **A disk with slow fsync limits ingest** to tens of messages per second
  (one commit per message). Build databases on tmpfs, and run the ingest
  measurement on both disk and tmpfs.
- **`score` must be an integer.** The server reads `observations.score` as
  INTEGER and drops a row whose score is fractional at load (both releases),
  so `gen` writes integers.
