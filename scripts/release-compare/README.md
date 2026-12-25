# Release comparison: speed and memory of two builds (#1723)

Compares two CoreScope releases on the same synthetic data: start-up,
memory, goroutines, DB connections, the 25 most used `GET` endpoints, ingest
throughput and CPU, and the migration of the older database. Linux only
(`/proc`); needs Go and Python 3 (stdlib only).

| File | What it does |
|---|---|
| `main.go`, `gen.go`, `mqtt.go` | `relcmp`: `gen` writes the MQTT stream (signed adverts, decryptable Public channel messages, other types as opaque payloads; same seed = same bytes), `broker` is a minimal QoS 0 MQTT broker, `pub` publishes a stream at full speed or at `-rate` |
| `measure.py` | `builddb`, `migrate`, `server`, `ingest`, `summary` (see `--help`) |
| `cfg-minimal.json` | port, `dbPath`, `mqttSources` only (`measure.py` sets all three per run) |
| `cfg-off.json` | also turns the default-on optional features off (a release ignores keys it lacks) |
| `cfg-on.json` | turns on the optional features that need no secret and do not connect out |
| `*_test.go`, `test_measure.py` | `go test ./...` and `python3 -m unittest` here. No CI job runs them: run them by hand |

## Procedure

Check the ports are free (`ss -ltn`): 18080 (HTTP), 18060/18061 (pprof), 18883
(MQTT). One measurement at a time, on a quiet machine. `--run-dir`/`--work-dir`
must be new, empty or made by `measure.py` (marker `.relcmp-scratch`).

```bash
W=/path/to/scratch; R=$PWD/scripts/release-compare   # in the new checkout
# 1. Build both releases with the same Go, as the Dockerfile does. Offline,
#    run `go mod download` in both trees first.
mkdir -p $W/old $W/bin res && git archive vOLD | tar -x -C $W/old
for c in server ingestor; do
  (cd $W/old/cmd/$c && CGO_ENABLED=0 go build -trimpath -o $W/bin/$c-old .)
  (cd cmd/$c && CGO_ENABLED=0 go build -trimpath -o $W/bin/$c-new .); done
(cd $R && go build -o $W/bin/relcmp .)

# 2. Data: 100,000 packets, 2,000 nodes, 60 observers over 7 days; and a
#    live stream with the same nodes and different packets.
$W/bin/relcmp gen -out $W/msgs.jsonl            # ends now; -end pins it
$W/bin/relcmp gen -packet-seed 2 -tx 20000 -days 0.01 -out $W/live.jsonl
$W/bin/relcmp broker -addr 127.0.0.1:18883 &

# 3. The older release's database, built by its ingestor, on tmpfs (a slow
#    disk commits ~90 msg/s and the ingest buffer drops the rest).
python3 $R/measure.py builddb --ingestor $W/bin/ingestor-old --relcmp $W/bin/relcmp \
  --stream $W/msgs.jsonl --config $R/cfg-minimal.json --work-dir /dev/shm/relcmp/build --out $W/base-old.db

# 4. Migration: new ingestor on a copy, then the old ingestor and server on it.
python3 $R/measure.py migrate --label migrate --db $W/base-old.db --config $R/cfg-minimal.json \
  --run-dir $W/runs/m --public $W/old/public --out res/migrate-1.json \
  --new-ingestor $W/bin/ingestor-new --old-ingestor $W/bin/ingestor-old --old-server $W/bin/server-old \
  --relcmp $W/bin/relcmp --stream $W/live.jsonl --save-migrated $W/base-new.db

# 5. Server runs in ABBA order (old new new old ...), at least three each,
#    about 11 minutes a run; --rest-seconds 0 gives a 30 s endpoint run.
srv() { python3 $R/measure.py server --label $1 --bin $W/bin/server-$1 --db $W/base-$1.db \
  --config $R/cfg-off.json --run-dir $W/runs/s --public $2 --out res/server-$1-$3.json; }
srv old $W/old/public 1; srv new public 1; srv new public 2; srv old $W/old/public 2
srv old $W/old/public 3; srv new public 3

# 6. Ingest runs, same order: CPU of ingestor and server at a steady 10 msg/s,
#    then a burst. --run-dir on disk measures the disk; on /dev/shm the code.
python3 $R/measure.py ingest --label old --ingestor $W/bin/ingestor-old --server $W/bin/server-old \
  --db $W/base-old.db --config $R/cfg-off.json --run-dir $W/runs/i --public $W/old/public \
  --relcmp $W/bin/relcmp --stream $W/live.jsonl --out res/ingest-old-1.json

# 7. Tables (baseline label first).
python3 $R/measure.py summary --results res --labels old,new
```

## What is measured, and how

- **First answer / ready**: `/api/healthz` polled every 50 ms; any status /
  the first `200`.
- **Quiet**: the start of the first 5 s under 5 % of one core (1 s samples).
  For the server it only times the start-up snapshot: it lands one sample
  after ready and shows no background work, so it is not reported. For the
  ingestor, jobs done is when the last job that logged `starting`/`waiting`
  logged `done` (not before 90 s).
- **Memory**: `VmRSS`, and `HeapAlloc`/`HeapInuse`/`Sys` from pprof
  (`ENABLE_PPROF=true`, on 127.0.0.1); at rest also the live heap after GC.
  Taken at start-up quiet, after the requests and at `--rest-seconds` (600).
- **Goroutines**: pprof total. **DB connections**: file descriptors on the
  database file (one per SQLite connection).
- **Endpoints**: `ENDPOINTS` in `measure.py`, the calls the SPA makes most,
  all present in both releases. Cold is the first request of each after
  start-up, in a fixed order; what a release computes or caches during
  start-up is cold in name only. Warm is 20 more rounds, median and p95.
  Parameters come from the database (the channel from the cold
  `/api/channels` answer), so every run asks for the same rows.
- **Ingest**: CPU of both processes at a steady rate (10 msg/s, 20 s
  warm-up, 120 s window), then `--burst` messages at full speed until the
  last row lands (keep it under the 50,000 ingest buffer; drops are reported).
- **Migration**: time until the new ingestor subscribes and its jobs log
  `done`; then the old ingestor must ingest 200 messages and the old server
  answer `/api/stats` with the full counts.

The server runs alone on a static database copy, so its numbers are its own.

## Network

The harness talks only to `127.0.0.1`. The server under test listens on
`:<port>`, all interfaces, in both releases (no option binds it to one), so
it is reachable from the LAN during a run: use a firewalled machine or
network. `cfg-on.json` leaves out every feature that connects out (map
layers, `knownChannelsUrl`, peer node sources, gateway).

## Pitfalls seen in the v0.2.14 run

- **The ingestor stamps rows with the ingest time**, not the envelope time
  (#1370, both releases). `builddb` rewrites the times in its own copy
  (`restamp_db`, logs transmissions per day): observations get their
  message's time, transmissions, observers and nodes follow, and the
  ingestor's restart rebuilds the neighbour edges and applies retention.
  Without it the whole database is minutes old and ages as one block (the
  first v0.2.14 run: `/api/observers*` ~260 ms while the newest packet was
  under an hour old, ~1 ms after). The data still ends at `gen -end`: build
  the databases right before the runs and keep the ABBA order.
- **Slow fsync limits ingest** to tens of messages per second (one commit
  per message): build on tmpfs; measure ingest on disk and on tmpfs.
- **`score` must be an integer.** The server reads `observations.score` as
  INTEGER and drops a row whose score is fractional at load (both releases),
  so `gen` writes integers.
