#!/usr/bin/env python3
"""Release comparison harness (#1723). Linux only (reads /proc). Stdlib only.

Subcommands (each writes one JSON result to --out):

  server   start a server build on a copy of a database and measure start-up,
           memory, goroutines, DB connections and GET latency (cold and warm),
           then memory again at --rest-seconds after the start
  ingest   start an ingestor (and a server) on a copy of a database, measure
           CPU at a steady message rate and the burst throughput
  migrate  run a newer ingestor on a copy of an older database, time the
           migrations, then check the older ingestor and server still open it
  summary  print markdown tables from the result files

See README.md for the full procedure. Ports and paths are arguments; nothing
here talks to anything but 127.0.0.1.
"""
import argparse
import calendar
import glob
import json
import os
import re
import shutil
import signal
import sqlite3
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.request

HZ = os.sysconf("SC_CLK_TCK")

# The 25 GET endpoints the SPA calls most (page loads of home, packets, nodes,
# map, channels, observers and the analytics tabs), all present in v0.2.13.
# {pk} {obs} {hash} {chan} are filled from the database / first answers.
ENDPOINTS = [
    "/api/config/client",
    "/api/stats",
    "/api/nodes?limit=50&offset=0",
    "/api/nodes?limit=10000",
    "/api/nodes/{pk}",
    "/api/nodes/{pk}/health",
    "/api/nodes/search?q=Synth-R-01",
    "/api/nodes/bulk-health",
    "/api/nodes/network-status",
    "/api/nodes/clock-skew",
    "/api/observers",
    "/api/observers/{obs}",
    "/api/observers/metrics/summary",
    "/api/packets?limit=50&groupByHash=true",
    "/api/packets?limit=50&observer={obs}",
    "/api/packets/{hash}",
    "/api/channels",
    "/api/channels/{chan}/messages?limit=200",
    "/api/config/geo-filter",
    "/api/config/regions",
    "/api/analytics/rf",
    "/api/analytics/topology",
    "/api/analytics/hash-sizes",
    "/api/analytics/neighbor-graph",
    "/api/analytics/hop-depth",
]


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, file=sys.stderr, flush=True)


# ---------------------------------------------------------------- process

def cpu_ticks(pid):
    with open(f"/proc/{pid}/stat") as f:
        parts = f.read().rsplit(")", 1)[1].split()
    return int(parts[11]) + int(parts[12])  # utime + stime


def rss_kb(pid):
    with open(f"/proc/{pid}/status") as f:
        for line in f:
            if line.startswith("VmRSS:"):
                return int(line.split()[1])
    return None


def db_fds(pid, db):
    """Open file descriptors on the database file: one per SQLite connection."""
    db = os.path.realpath(db)
    n = {"db": 0, "wal": 0, "shm": 0}
    for fd in os.listdir(f"/proc/{pid}/fd"):
        try:
            t = os.readlink(f"/proc/{pid}/fd/{fd}")
        except OSError:
            continue
        if t == db:
            n["db"] += 1
        elif t == db + "-wal":
            n["wal"] += 1
        elif t == db + "-shm":
            n["shm"] += 1
    return n


def cpu_pct(pid, seconds):
    a = cpu_ticks(pid)
    time.sleep(seconds)
    return (cpu_ticks(pid) - a) * 100.0 / HZ / seconds


def wait_quiet(pid, t0, threshold=5.0, need=5, timeout=300):
    """First time after which the process used < threshold % of one core for
    `need` consecutive 1 s samples. Returns seconds since t0 (start of the
    quiet stretch) or None on timeout."""
    quiet = 0
    start_quiet = None
    end = time.time() + timeout
    while time.time() < end:
        s = time.time()
        p = cpu_pct(pid, 1.0)
        if p < threshold:
            if quiet == 0:
                start_quiet = s
            quiet += 1
            if quiet >= need:
                return round(start_quiet - t0, 2)
        else:
            quiet = 0
    return None


JOB_START = re.compile(r'\[(async-migration\] "[^"]+"|[\w-]+\]) (?:starting|waiting)')


def wait_jobs(logfile, t0, timeout=1800, min_wait=90):
    """Seconds until every background job the log announced as "starting" or
    "waiting" has logged its "done" line (async migrations, backfills). Some
    jobs only announce themselves after the first neighbour-graph build (60 s
    tick), so nothing counts as done before min_wait. None on timeout."""
    end = time.time() + timeout
    while time.time() < end:
        txt = open(logfile, errors="replace").read()
        tags = set(JOB_START.findall(txt))
        pending = [t for t in tags if not re.search(re.escape("[" + t) + r" done", txt)]
        if not pending and time.time() - t0 >= min_wait:
            last = 0.0
            for t in tags:  # when the last job finished, from its log line
                for m in re.finditer(r"^(\d{4}/\d\d/\d\d \d\d:\d\d:\d\d).*" + re.escape("[" + t) + r" done", txt, re.M):
                    last = max(last, time.mktime(time.strptime(m.group(1), "%Y/%m/%d %H:%M:%S")))
            return (round(last - t0, 1) if last else 0.0), sorted(tags)
        time.sleep(0.5)
    return None, sorted(set(JOB_START.findall(open(logfile, errors="replace").read())))


def start(cmd, cwd, logfile, env=None):
    e = dict(os.environ)
    e.update(env or {})
    f = open(logfile, "w")
    return subprocess.Popen(cmd, cwd=cwd, stdout=f, stderr=subprocess.STDOUT, env=e)


def stop(proc, timeout=30):
    if proc.poll() is not None:
        return proc.returncode
    proc.send_signal(signal.SIGINT)
    try:
        return proc.wait(timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        return proc.wait()


def port_free(port):
    import socket
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)  # ignore TIME_WAIT
    try:
        s.bind(("127.0.0.1", port))
        return True
    except OSError:
        return False
    finally:
        s.close()


# ---------------------------------------------------------------- http

def get(url, timeout=120):
    t = time.perf_counter()
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            body = r.read()
            code = r.status
    except urllib.error.HTTPError as e:
        body = e.read()
        code = e.code
    return code, body, (time.perf_counter() - t) * 1000.0


def first_answer(base, proc, t0, timeout=600):
    """Seconds until the first HTTP answer (any status) and until /api/healthz
    says ready (200)."""
    first = ready = None
    end = time.time() + timeout
    while time.time() < end and proc.poll() is None:
        try:
            code, _, _ = get(base + "/api/healthz", timeout=5)
            now = time.time()
            if first is None:
                first = round(now - t0, 3)
            if code == 200:
                ready = round(now - t0, 3)
                break
        except (urllib.error.URLError, ConnectionError, OSError):
            pass
        time.sleep(0.05)
    return first, ready


def pprof_mem(pport, gc=False):
    url = f"http://127.0.0.1:{pport}/debug/pprof/heap?debug=1" + ("&gc=1" if gc else "")
    _, body, _ = get(url)
    out = {}
    for k in ("HeapAlloc", "HeapInuse", "HeapSys", "Sys", "NumGC"):
        m = re.search(rb"# " + k.encode() + rb" = (\d+)", body)
        if m:
            out[k] = int(m.group(1))
    return out


def goroutines(pport):
    _, body, _ = get(f"http://127.0.0.1:{pport}/debug/pprof/goroutine?debug=1")
    m = re.match(rb"goroutine profile: total (\d+)", body)
    return int(m.group(1)) if m else None


def snapshot(pid, pport, db, gc=False):
    s = {"rss_mb": round(rss_kb(pid) / 1024, 1), "db_fds": db_fds(pid, db)}
    m = pprof_mem(pport)
    s["heap_alloc_mb"] = round(m.get("HeapAlloc", 0) / 2**20, 1)
    s["heap_inuse_mb"] = round(m.get("HeapInuse", 0) / 2**20, 1)
    s["go_sys_mb"] = round(m.get("Sys", 0) / 2**20, 1)
    if gc:
        g = pprof_mem(pport, gc=True)
        s["heap_live_after_gc_mb"] = round(g.get("HeapAlloc", 0) / 2**20, 1)
    s["goroutines"] = goroutines(pport)
    return s


# ---------------------------------------------------------------- params

def pick_params(db):
    """Same node / observer / packet for every run: chosen from the DB."""
    c = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    pk = c.execute("select public_key from nodes where name='Synth-R-0000'").fetchone()
    if not pk:
        pk = c.execute("select public_key from nodes order by public_key limit 1").fetchone()
    obs = c.execute("select id from observers order by id limit 1").fetchone()
    h = c.execute("select t.hash from transmissions t join observations o on o.transmission_id=t.id "
                  "group by t.id order by count(*) desc, t.id limit 1").fetchone()
    c.close()
    return {"pk": pk[0], "obs": obs[0], "hash": h[0]}


def fill(path, p):
    for k, v in p.items():
        path = path.replace("{" + k + "}", urllib.request.quote(str(v), safe=""))
    return path


def channel_param(base):
    code, body, _ = get(base + "/api/channels")
    try:
        data = json.loads(body)
        chans = data.get("channels", data) if isinstance(data, dict) else data
        for ch in chans:
            if str(ch.get("name", "")).lower() == "public":
                return ch.get("hash") or ch.get("channelHash") or ch.get("name")
        return chans[0].get("hash")
    except Exception:
        return "Public"


def pctl(xs, q):
    xs = sorted(xs)
    if not xs:
        return None
    i = max(0, min(len(xs) - 1, int(round(q * (len(xs) - 1)))))
    return xs[i]


# ---------------------------------------------------------------- server

def copy_db(src, dst_dir):
    os.makedirs(dst_dir, exist_ok=True)
    dst = os.path.join(dst_dir, "meshcore.db")
    shutil.copyfile(src, dst)
    return dst


def write_config(path, cfg_template, db, port, broker):
    cfg = json.load(open(cfg_template))
    cfg["port"] = port
    cfg["dbPath"] = db
    cfg["mqttSources"] = [{"name": "local", "broker": f"mqtt://{broker}", "topics": ["meshcore/#"]}]
    with open(path, "w") as f:
        json.dump(cfg, f, indent=1)


def cmd_server(a):
    for p in (a.port, a.pprof_port):
        if not port_free(p):
            sys.exit(f"port {p} is busy")
    run = os.path.abspath(a.run_dir)
    if os.path.exists(run):
        shutil.rmtree(run)
    db = copy_db(a.db, run)
    write_config(os.path.join(run, "config.json"), a.config, db, a.port, a.broker)
    params = pick_params(db)
    base = f"http://127.0.0.1:{a.port}"
    env = {"ENABLE_PPROF": "true", "PPROF_HOST_SERVER": "127.0.0.1", "PPROF_PORT_SERVER": str(a.pprof_port)}
    t0 = time.time()
    proc = start([a.bin, "-config-dir", run, "-port", str(a.port), "-db", db, "-public", a.public],
                 run, os.path.join(run, "server.log"), env)
    res = {"kind": "server", "label": a.label, "bin": a.bin, "db": a.db, "started": time.strftime("%Y-%m-%dT%H:%M:%S")}
    try:
        first, ready = first_answer(base, proc, t0)
        res["first_answer_s"], res["ready_s"] = first, ready
        if ready is None:
            raise RuntimeError("server never became ready; see server.log")
        res["quiet_s"] = wait_quiet(proc.pid, t0)
        res["cpu_s_to_quiet"] = round(cpu_ticks(proc.pid) / HZ, 2)
        res["at_start"] = snapshot(proc.pid, a.pprof_port, db)
        log(a.label, "first", first, "ready", ready, "quiet", res["quiet_s"], res["at_start"])

        params["chan"] = channel_param(base)
        paths = [fill(e, params) for e in ENDPOINTS]
        res["params"] = params
        cold, warm, codes, sizes = {}, {e: [] for e in ENDPOINTS}, {}, {}
        for e, p in zip(ENDPOINTS, paths):
            code, body, ms = get(base + p)
            cold[e], codes[e], sizes[e] = round(ms, 2), code, len(body)
        for _ in range(a.warm_rounds):
            for e, p in zip(ENDPOINTS, paths):
                _, _, ms = get(base + p)
                warm[e].append(ms)
        res["endpoints"] = {e: {"code": codes[e], "bytes": sizes[e], "cold_ms": cold[e],
                                "warm_median_ms": round(statistics.median(warm[e]), 2),
                                "warm_p95_ms": round(pctl(warm[e], 0.95), 2)} for e in ENDPOINTS}
        res["after_requests"] = snapshot(proc.pid, a.pprof_port, db)
        wait = a.rest_seconds - (time.time() - t0)
        log(a.label, f"requests done; resting {wait:.0f}s")
        time.sleep(max(0, wait))
        res["at_rest"] = snapshot(proc.pid, a.pprof_port, db, gc=True)
        res["at_rest"]["t_s"] = round(time.time() - t0, 1)
        res["cpu_s_total"] = round(cpu_ticks(proc.pid) / HZ, 2)
        log(a.label, "at rest", res["at_rest"])
    finally:
        res["exit"] = stop(proc)
        shutil.copyfile(os.path.join(run, "server.log"), a.out + ".server.log")
        with open(os.path.join(run, "server.log"), errors="replace") as f:
            res["log_errors"] = sum(1 for l in f if re.search(r"(?i)\b(panic|fatal)\b", l))
    with open(a.out, "w") as f:
        json.dump(res, f, indent=1)
    if not a.keep:
        shutil.rmtree(run, ignore_errors=True)


# ---------------------------------------------------------------- ingest

def obs_count(db):
    c = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=30)
    try:
        return c.execute("select count(*) from observations").fetchone()[0]
    finally:
        c.close()


def pub(a, args):
    r = subprocess.run([a.relcmp, "pub", "-broker", a.broker] + args, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    return r.stderr.strip()


def wait_subscribed(logfile, timeout=300):
    end = time.time() + timeout
    while time.time() < end:
        with open(logfile, errors="replace") as f:
            if "subscribed to" in f.read():
                return True
        time.sleep(0.1)
    return False


def drain(db, target, timeout):
    """Wait until the observation count reaches target; returns the time the
    last row landed (or None) and the final count."""
    end = time.time() + timeout
    n = obs_count(db)
    while time.time() < end and n < target:
        time.sleep(0.2)
        n = obs_count(db)
    return (time.time() if n >= target else None), n


def packet_lines(path, skip, limit):
    n = 0
    with open(path) as f:
        for i, line in enumerate(f):
            if i < skip:
                continue
            if i >= skip + limit:
                break
            if '/packets"' in line:
                n += 1
    return n


def cmd_ingest(a):
    run = os.path.abspath(a.run_dir)
    if os.path.exists(run):
        shutil.rmtree(run)
    db = copy_db(a.db, run)
    cfg = os.path.join(run, "config.json")
    write_config(cfg, a.config, db, a.port, a.broker)
    res = {"kind": "ingest", "label": a.label, "bin": a.ingestor, "db": a.db, "run_dir_fs": a.run_dir,
           "started": time.strftime("%Y-%m-%dT%H:%M:%S")}
    env = {"ENABLE_PPROF": "true", "PPROF_HOST_INGESTOR": "127.0.0.1", "PPROF_PORT_INGESTOR": str(a.pprof_port),
           "PPROF_HOST_SERVER": "127.0.0.1", "PPROF_PORT_SERVER": str(a.pprof_port + 1)}
    t0 = time.time()
    ing = start([a.ingestor, "-config", cfg], run, os.path.join(run, "ingestor.log"), env)
    srv = None
    try:
        if not wait_subscribed(os.path.join(run, "ingestor.log")):
            raise RuntimeError("ingestor never subscribed; see ingestor.log")
        res["ingestor_subscribed_s"] = round(time.time() - t0, 2)
        res["ingestor_quiet_s"] = wait_quiet(ing.pid, t0, timeout=600)
        res["ingestor_jobs_done_s"], res["ingestor_jobs"] = wait_jobs(os.path.join(run, "ingestor.log"), t0)
        res["ingestor_at_rest"] = snapshot(ing.pid, a.pprof_port, db)
        log(a.label, "ingestor subscribed", res["ingestor_subscribed_s"], "quiet", res["ingestor_quiet_s"])
        if a.server:
            ts = time.time()
            srv = start([a.server, "-config-dir", run, "-port", str(a.port), "-db", db, "-public", a.public],
                        run, os.path.join(run, "server.log"), env)
            _, ready = first_answer(f"http://127.0.0.1:{a.port}", srv, ts)
            if ready is None:
                raise RuntimeError("server never became ready")
            wait_quiet(srv.pid, ts)
        # Steady rate: CPU of both processes over the measured window
        # (skipped with --steady-seconds 0).
        n_steady = int(a.rate * (a.steady_seconds + a.warmup_seconds)) if a.steady_seconds > 0 else 0
        if n_steady:
            before = obs_count(db)
            p = subprocess.Popen([a.relcmp, "pub", "-broker", a.broker, "-in", a.stream, "-skip", "100",
                                  "-limit", str(n_steady), "-rate", str(a.rate), "-restamp"],
                                 stderr=subprocess.PIPE, text=True)
            time.sleep(a.warmup_seconds)
            i0, s0, w0 = cpu_ticks(ing.pid), (cpu_ticks(srv.pid) if srv else 0), time.time()
            time.sleep(a.steady_seconds - 2)
            i1, s1, w1 = cpu_ticks(ing.pid), (cpu_ticks(srv.pid) if srv else 0), time.time()
            p.wait()
            res["steady"] = {"rate": a.rate, "seconds": round(w1 - w0, 1),
                             "ingestor_cpu_pct": round((i1 - i0) * 100 / HZ / (w1 - w0), 2),
                             "server_cpu_pct": round((s1 - s0) * 100 / HZ / (w1 - w0), 2) if srv else None,
                             "ingestor_rss_mb": round(rss_kb(ing.pid) / 1024, 1),
                             "server_rss_mb": round(rss_kb(srv.pid) / 1024, 1) if srv else None}
            expected = packet_lines(a.stream, 100, n_steady)
            _, n = drain(db, before + expected, 60)
            res["steady"]["rows_expected"], res["steady"]["rows_landed"] = expected, n - before
            log(a.label, "steady", res["steady"])
        # Burst: as fast as the broker accepts; time until the last row lands.
        skip = 100 + n_steady
        expected = packet_lines(a.stream, skip, a.burst)
        before = obs_count(db)
        tb = time.time()
        res["burst_pub"] = pub(a, ["-in", a.stream, "-skip", str(skip), "-limit", str(a.burst), "-restamp"])
        done, n = drain(db, before + expected, a.burst_timeout)
        res["burst"] = {"messages": expected, "rows_landed": n - before,
                        "seconds": round(done - tb, 2) if done else None,
                        "msg_per_s": round(expected / (done - tb), 1) if done else None}
        with open(os.path.join(run, "ingestor.log"), errors="replace") as f:
            txt = f.read()
        m = re.findall(r"dropped (\d+) message", txt)
        res["burst"]["buffer_drops"] = int(m[-1]) if m else 0
        log(a.label, "burst", res["burst"])
        res["ingestor_after"] = snapshot(ing.pid, a.pprof_port, db)
    finally:
        if srv:
            res["server_exit"] = stop(srv)
        res["ingestor_exit"] = stop(ing)
    with open(a.out, "w") as f:
        json.dump(res, f, indent=1)
    if not a.keep:
        shutil.rmtree(run, ignore_errors=True)


# ---------------------------------------------------------------- migrate

def cmd_migrate(a):
    run = os.path.abspath(a.run_dir)
    if os.path.exists(run):
        shutil.rmtree(run)
    db = copy_db(a.db, run)
    cfg = os.path.join(run, "config.json")
    write_config(cfg, a.config, db, a.port, a.broker)
    res = {"kind": "migrate", "label": a.label, "new": a.new_ingestor, "old": a.old_ingestor,
           "db_mb_before": round(os.path.getsize(db) / 2**20, 1), "started": time.strftime("%Y-%m-%dT%H:%M:%S")}
    t0 = time.time()
    lg = os.path.join(run, "migrate.log")
    ing = start([a.new_ingestor, "-config", cfg], run, lg)
    try:
        if not wait_subscribed(lg, timeout=1800):
            raise RuntimeError("new ingestor never subscribed")
        res["subscribed_s"] = round(time.time() - t0, 2)
        res["quiet_s"] = wait_quiet(ing.pid, t0, timeout=1800)
        res["jobs_done_s"], res["jobs"] = wait_jobs(lg, t0)
        res["cpu_s"] = round(cpu_ticks(ing.pid) / HZ, 2)
    finally:
        res["new_exit"] = stop(ing, timeout=120)
    txt = open(lg, errors="replace").read()
    res["migration_lines"] = len(re.findall(r"\[migration\]", txt))
    res["async_done"] = re.findall(r'\[async-migration\] "([^"]+)" done', txt)
    res["fatal"] = len(re.findall(r"(?i)\bfatal\b|panic", txt))
    res["db_mb_after"] = round(os.path.getsize(db) / 2**20, 1)
    if a.save_migrated:
        con = sqlite3.connect(db)
        con.execute("pragma wal_checkpoint(TRUNCATE)")
        con.close()
        shutil.copyfile(db, a.save_migrated)
    # Can the older release still open it?
    lg2 = os.path.join(run, "old-ingestor.log")
    old = start([a.old_ingestor, "-config", cfg], run, lg2)
    try:
        res["old_ingestor_subscribed"] = wait_subscribed(lg2, timeout=600)
        before = obs_count(db)
        pub(a, ["-in", a.stream, "-skip", "100", "-limit", "200", "-restamp"])
        want = packet_lines(a.stream, 100, 200)
        done, n = drain(db, before + want, 120)
        res["old_ingestor_rows"] = {"expected": want, "landed": n - before}
        ts = time.time()
        srv = start([a.old_server, "-config-dir", run, "-port", str(a.port), "-db", db, "-public", a.public],
                    run, os.path.join(run, "old-server.log"))
        try:
            _, ready = first_answer(f"http://127.0.0.1:{a.port}", srv, ts)
            res["old_server_ready_s"] = ready
            if ready is not None:
                code, body, _ = get(f"http://127.0.0.1:{a.port}/api/stats")
                st = json.loads(body)
                res["old_server_stats"] = {k: st.get(k) for k in ("totalPackets", "totalTransmissions",
                                                                  "totalObservations", "totalNodes", "totalObservers")}
                code, body, _ = get(f"http://127.0.0.1:{a.port}/api/packets?limit=50&groupByHash=true")
                res["old_server_packets_code"] = code
        finally:
            res["old_server_exit"] = stop(srv)
    finally:
        res["old_ingestor_exit"] = stop(old)
    txt = open(lg2, errors="replace").read() + open(os.path.join(run, "old-server.log"), errors="replace").read()
    res["old_fatal"] = len(re.findall(r"(?i)\bfatal\b|panic", txt))
    log(a.label, json.dumps(res))
    with open(a.out, "w") as f:
        json.dump(res, f, indent=1)
    if not a.keep:
        shutil.rmtree(run, ignore_errors=True)


# ---------------------------------------------------------------- builddb

def iso(t):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))


def restamp_db(db, stream):
    """Give the rows of a freshly built database (stamped at ingest, #1370)
    the times of their messages in the stream: observations exactly;
    transmissions, observers and nodes (adverts, relay hops) from those.
    Neighbour edges are deleted for the ingestor's next start to rebuild.
    Returns transmissions per day."""
    when = {}
    with open(stream) as f:
        for line in f:
            m = json.loads(line)
            if m["topic"].endswith("/packets"):
                ts = m["payload"]["timestamp"][:19]
                when[(m["topic"].split("/")[2], m["payload"]["raw"])] = calendar.timegm(
                    time.strptime(ts, "%Y-%m-%dT%H:%M:%S"))
    c = sqlite3.connect(db)
    c.create_function("iso", 1, iso)
    c.execute("create temp table st (oid text, raw text, ts integer, primary key (oid, raw))")
    c.executemany("insert or replace into st values (?, ?, ?)", ((o, r, t) for (o, r), t in when.items()))
    c.execute("create temp table ot as select o.id, st.ts from observations o "
              "left join observers ob on ob.rowid = o.observer_idx "
              "left join st on st.oid = ob.id and st.raw = upper(o.raw_hex)")
    missing = c.execute("select count(*) from ot where ts is null").fetchone()[0]
    if missing:
        c.close()
        raise RuntimeError(f"{missing} observations are not in {stream}")
    c.executescript("""
      create index temp.ot_id on ot (id);
      update observations set timestamp = (select ts from ot where ot.id = observations.id);
      update transmissions set first_seen = iso(a.lo), last_seen = a.hi, created_at = datetime(a.lo, 'unixepoch')
        from (select transmission_id i, min(timestamp) lo, max(timestamp) hi from observations group by 1) a
        where a.i = transmissions.id;
      update observers set first_seen = iso(a.lo), last_seen = iso(a.hi), last_packet_at = iso(a.hi)
        from (select observer_idx i, min(timestamp) lo, max(timestamp) hi from observations group by 1) a
        where a.i = observers.rowid;
      delete from neighbor_edges;
    """)
    seen = {}
    for pk, t in c.execute("select t.from_pubkey, o.timestamp from transmissions t join observations o "
                           "on o.transmission_id = t.id where t.payload_type = 4 and t.from_pubkey is not null"):
        seen.setdefault(pk, []).append(t)
    for path, t in c.execute("select resolved_path, timestamp from observations where resolved_path like '[%'"):
        for pk in json.loads(path):
            if pk:
                seen.setdefault(pk, []).append(t)
    c.executemany("update nodes set first_seen = ?, last_seen = ? where public_key = ?",
                  ((iso(min(ts)), iso(max(ts)), pk) for pk, ts in seen.items()))
    per_day = dict(c.execute("select substr(first_seen, 1, 10), count(*) from transmissions group by 1"))
    c.commit()
    c.close()
    return per_day


def cmd_builddb(a):
    """Ingest the stream with the older ingestor into a fresh database, give
    the rows the stream's times, restart the ingestor once so start-up jobs
    and retention see them, and save the checkpointed file."""
    work = os.path.abspath(a.work_dir)
    if os.path.exists(work):
        shutil.rmtree(work)
    os.makedirs(work)
    db = os.path.join(work, "meshcore.db")
    cfg = os.path.join(work, "config.json")
    write_config(cfg, a.config, db, 0, a.broker)
    lg = os.path.join(work, "ingestor.log")
    ing = start([a.ingestor, "-config", cfg], work, lg)
    try:
        if not wait_subscribed(lg):
            raise RuntimeError("ingestor never subscribed")
        want = packet_lines(a.stream, 0, 10**9)
        log("builddb: publishing", want, "packet messages at", a.rate, "msg/s")
        pub(a, ["-in", a.stream, "-rate", str(a.rate)])
        done, n = drain(db, want, 1800)
        if not done:
            raise RuntimeError(f"only {n} of {want} observations landed")
        wait_jobs(lg, time.time())
        wait_quiet(ing.pid, time.time())
    finally:
        stop(ing, timeout=120)
    log("builddb: transmissions per day", restamp_db(db, a.stream))
    lg2 = os.path.join(work, "ingestor-settle.log")
    ing = start([a.ingestor, "-config", cfg], work, lg2)
    try:
        wait_subscribed(lg2)
        wait_jobs(lg2, time.time())
        wait_quiet(ing.pid, time.time())
    finally:
        stop(ing, timeout=120)
    txt = open(lg, errors="replace").read()
    if "buffer full" in txt:
        raise RuntimeError("ingest buffer dropped messages; lower --rate")
    con = sqlite3.connect(db)
    con.execute("pragma wal_checkpoint(TRUNCATE)")
    counts = {t: con.execute(f"select count(*) from {t}").fetchone()[0]
              for t in ("transmissions", "observations", "nodes", "observers")}
    con.close()
    shutil.copyfile(db, a.out)
    log("builddb:", a.out, counts)


# ---------------------------------------------------------------- summary

def spread(xs):
    xs = [x for x in xs if x is not None]
    if not xs:
        return "–"
    med = statistics.median(xs)
    if len(xs) == 1:
        return f"{med:g}"
    return f"{med:g} ({min(xs):g}–{max(xs):g})"


def med(xs):
    xs = [x for x in xs if x is not None]
    return statistics.median(xs) if xs else None


def change(a, b):
    if a in (None, 0) or b is None:
        return "–"
    return f"{(b - a) / a * 100:+.0f} %"


def cmd_summary(a):
    runs = [json.load(open(p)) for p in sorted(glob.glob(os.path.join(a.results, "*.json")))]
    labels = a.labels.split(",")
    by = {l: [r for r in runs if r.get("label") == l] for l in labels}
    srv = {l: [r for r in by[l] if r["kind"] == "server"] for l in labels}

    def row(name, f):
        vals = [[f(r) for r in srv[l]] for l in labels]
        cells = [spread(v) for v in vals]
        ch = change(med(vals[0]), med(vals[1])) if len(labels) > 1 else ""
        print(f"| {name} | " + " | ".join(cells) + f" | {ch} |")

    if not any(srv.values()):
        return cmd_summary_ingest(labels, by)
    print("| Server, at rest | " + " | ".join(f"{l} (n={len(srv[l])})" for l in labels) + " | change |")
    print("|---|" + "---|" * len(labels) + "---|")
    row("first answer (s)", lambda r: r["first_answer_s"])
    row("ready, /api/healthz 200 (s)", lambda r: r["ready_s"])
    row("background done, CPU quiet (s)", lambda r: r["quiet_s"])
    row("CPU used until quiet (s)", lambda r: r["cpu_s_to_quiet"])
    for when in ("at_start", "at_rest"):
        row(f"RSS {when} (MB)", lambda r, w=when: r[w]["rss_mb"])
        row(f"heap in use {when} (MB)", lambda r, w=when: r[w]["heap_inuse_mb"])
        row(f"goroutines {when}", lambda r, w=when: r[w]["goroutines"])
        row(f"DB connections {when}", lambda r, w=when: r[w]["db_fds"]["db"])
    row("live heap after GC at rest (MB)", lambda r: r["at_rest"].get("heap_live_after_gc_mb"))
    row("CPU used in the first 10 min (s)", lambda r: r.get("cpu_s_total"))
    print()
    print("| Endpoint | " + " | ".join(f"{l} cold" for l in labels) + " | " +
          " | ".join(f"{l} warm median / p95" for l in labels) + " | warm median change |")
    print("|---|" + "---|" * (2 * len(labels) + 1))
    for e in ENDPOINTS:
        cold = [spread([r["endpoints"][e]["cold_ms"] for r in srv[l]]) for l in labels]
        wm = [[r["endpoints"][e]["warm_median_ms"] for r in srv[l]] for l in labels]
        wp = [[r["endpoints"][e]["warm_p95_ms"] for r in srv[l]] for l in labels]
        codes = {r["endpoints"][e]["code"] for l in labels for r in srv[l]}
        warm = [f"{spread(m)} / {spread(p)}" for m, p in zip(wm, wp)]
        ch = change(med(wm[0]), med(wm[1])) if len(labels) > 1 else ""
        flag = "" if codes == {200} else f" (HTTP {sorted(codes)})"
        print(f"| `{e}`{flag} | " + " | ".join(cold) + " | " + " | ".join(warm) + f" | {ch} |")
    print()
    cmd_summary_ingest(labels, by)


def cmd_summary_ingest(labels, by):
    ing = {l: [r for r in by[l] if r["kind"] == "ingest"] for l in labels}
    if any(ing.values()):
        print("| Ingest | " + " | ".join(f"{l} (n={len(ing[l])})" for l in labels) + " | change |")
        print("|---|" + "---|" * len(labels) + "---|")

        def irow(name, f):
            def safe(r):
                try:
                    return f(r)
                except (KeyError, TypeError, ZeroDivisionError):
                    return None
            vals = [[safe(r) for r in ing[l]] for l in labels]
            print(f"| {name} | " + " | ".join(spread(v) for v in vals) + f" | {change(med(vals[0]), med(vals[1])) if len(labels) > 1 else ''} |")
        irow("ingestor start → subscribed (s)", lambda r: r["ingestor_subscribed_s"])
        irow("ingestor start → quiet (s)", lambda r: r["ingestor_quiet_s"])
        irow("ingestor RSS at rest (MB)", lambda r: r["ingestor_at_rest"]["rss_mb"])
        irow("ingestor goroutines at rest", lambda r: r["ingestor_at_rest"]["goroutines"])
        irow("ingestor DB connections at rest", lambda r: r["ingestor_at_rest"]["db_fds"]["db"])
        irow("ingestor CPU at steady rate (% of a core)", lambda r: r["steady"]["ingestor_cpu_pct"])
        irow("server CPU at steady rate (% of a core)", lambda r: r["steady"]["server_cpu_pct"])
        irow("burst throughput (msg/s)", lambda r: r["burst"]["msg_per_s"])
        irow("burst rows landed / sent", lambda r: r["burst"]["rows_landed"] / max(1, r["burst"]["messages"]))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p):
        p.add_argument("--label", required=True)
        p.add_argument("--db", required=True, help="database to copy for this run")
        p.add_argument("--config", required=True, help="config template (port, dbPath, mqttSources are set here)")
        p.add_argument("--run-dir", required=True)
        p.add_argument("--port", type=int, default=18080)
        p.add_argument("--broker", default="127.0.0.1:18883")
        p.add_argument("--public", required=True, help="the release's public/ directory")
        p.add_argument("--out", required=True)
        p.add_argument("--keep", action="store_true", help="keep the run directory")

    p = sub.add_parser("server")
    common(p)
    p.add_argument("--bin", required=True)
    p.add_argument("--pprof-port", type=int, default=18060)
    p.add_argument("--warm-rounds", type=int, default=20)
    p.add_argument("--rest-seconds", type=int, default=600)
    p.set_defaults(fn=cmd_server)

    p = sub.add_parser("ingest")
    common(p)
    p.add_argument("--ingestor", required=True)
    p.add_argument("--server", help="also run this server (its CPU at the steady rate is reported)")
    p.add_argument("--relcmp", required=True)
    p.add_argument("--stream", required=True, help="live stream from relcmp gen -packet-seed")
    p.add_argument("--pprof-port", type=int, default=18061)
    p.add_argument("--rate", type=float, default=10)
    p.add_argument("--warmup-seconds", type=int, default=20)
    p.add_argument("--steady-seconds", type=int, default=120)
    p.add_argument("--burst", type=int, default=3000)
    p.add_argument("--burst-timeout", type=int, default=600)
    p.set_defaults(fn=cmd_ingest)

    p = sub.add_parser("migrate")
    common(p)
    p.add_argument("--new-ingestor", required=True)
    p.add_argument("--old-ingestor", required=True)
    p.add_argument("--old-server", required=True)
    p.add_argument("--relcmp", required=True)
    p.add_argument("--stream", required=True)
    p.add_argument("--save-migrated", help="copy the migrated database here")
    p.set_defaults(fn=cmd_migrate)

    p = sub.add_parser("builddb", help="ingest the whole stream into a fresh database (use tmpfs)")
    p.add_argument("--ingestor", required=True)
    p.add_argument("--relcmp", required=True)
    p.add_argument("--stream", required=True)
    p.add_argument("--config", required=True)
    p.add_argument("--broker", default="127.0.0.1:18883")
    p.add_argument("--work-dir", required=True, help="scratch directory; tmpfs makes this minutes, not hours")
    p.add_argument("--rate", type=float, default=3000)
    p.add_argument("--out", required=True)
    p.set_defaults(fn=cmd_builddb)

    p = sub.add_parser("summary")
    p.add_argument("--results", required=True)
    p.add_argument("--labels", required=True, help="comma-separated, baseline first")
    p.set_defaults(fn=cmd_summary)

    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
