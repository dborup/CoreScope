"""Unit tests for measure.py: python3 -m unittest (in this folder)."""
import json
import os
import sqlite3
import sys
import tempfile
import unittest
import unittest.mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import measure  # noqa: E402

T0, T3 = 1798000000, 1798000000 + 3 * 86400  # 2026-12-23 and -26, 04:26:40Z
iso = measure.iso
SCHEMA = """
  create table observers (id, first_seen, last_seen, last_packet_at);
  create table transmissions (id integer primary key, first_seen, last_seen, created_at, payload_type, from_pubkey);
  create table observations (id integer primary key, transmission_id, observer_idx, timestamp, raw_hex, resolved_path);
  create table nodes (public_key, first_seen, last_seen);
  create table neighbor_edges (node_a, node_b, count, last_seen);
  insert into observers values ('O1',0,0,0), ('O2',0,0,0);
  insert into transmissions values (1,0,0,0,4,'aa'), (2,0,0,0,5,null);
  insert into observations values (1,1,1,9,'R1A',null), (2,1,2,9,'R1B',null), (3,2,2,9,'R2','[null,"aa","bb"]');
  insert into nodes values ('aa',0,0), ('bb',0,0);
  insert into neighbor_edges values ('aa','bb',1,0);
"""


class RestampDB(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.db, self.stream = os.path.join(d, "x.db"), os.path.join(d, "s.jsonl")
        sqlite3.connect(self.db).executescript(SCHEMA).close()
        with open(self.stream, "w") as f:
            f.write('{"topic":"meshcore/AAA/O1/status","payload":{"timestamp":"x"}}\n')
            for o, raw, t in (("O1", "R1A", T0), ("O2", "R1B", T0 + 2), ("O2", "R2", T3)):
                p = {"raw": raw, "timestamp": iso(t)[:-1] + ".250Z"}
                f.write(json.dumps({"topic": f"meshcore/AAA/{o}/packets", "payload": p}) + "\n")

    def q(self, sql):
        c = sqlite3.connect(self.db)
        rows = c.execute(sql).fetchall()
        c.close()
        return rows

    def test_rows_get_the_stream_times(self):
        self.assertEqual(measure.restamp_db(self.db, self.stream), {"2026-12-23": 1, "2026-12-26": 1})
        self.assertEqual(self.q("select timestamp from observations order by id"), [(T0,), (T0 + 2,), (T3,)])
        self.assertEqual(self.q("select first_seen, last_seen, created_at from transmissions order by id"),
                         [(iso(T0), T0 + 2, "2026-12-23 04:26:40"), (iso(T3), T3, "2026-12-26 04:26:40")])
        self.assertEqual(self.q("select first_seen, last_seen, last_packet_at from observers order by id"),
                         [(iso(T0), iso(T0), iso(T0)), (iso(T0 + 2), iso(T3), iso(T3))])
        # aa: advert at T0..T0+2 and relay hop at T3; bb: relay hop only.
        self.assertEqual(self.q("select first_seen, last_seen from nodes order by 1, public_key"),
                         [(iso(T0), iso(T3)), (iso(T3), iso(T3))])
        self.assertEqual(self.q("select count(*) from neighbor_edges"), [(0,)])

    def test_unmatched_observation_changes_nothing(self):
        c = sqlite3.connect(self.db)
        c.execute("update observations set raw_hex='ZZ' where id=3")
        c.commit()
        c.close()
        with self.assertRaises(RuntimeError):
            measure.restamp_db(self.db, self.stream)
        self.assertEqual(self.q("select timestamp from observations where id=1"), [(9,)])


    def test_same_packet_heard_by_two_observers(self):
        c = sqlite3.connect(self.db)
        c.execute("update observations set raw_hex='R1A' where id=2")
        c.commit()
        c.close()
        with open(self.stream, "a") as f:
            f.write(json.dumps({"topic": "meshcore/AAA/O2/packets",
                                "payload": {"raw": "R1A", "timestamp": iso(T0 + 60)}}) + "\n")
        measure.restamp_db(self.db, self.stream)
        self.assertEqual(self.q("select timestamp from observations where id < 3 order by id"), [(T0,), (T0 + 60,)])


class ChildEnv(unittest.TestCase):
    def test_nothing_overrides_the_config(self):
        bad = {"DB_PATH": "/real.db", "MQTT_BROKER": "mqtt://real", "MQTT_TOPIC": "x", "CORESCOPE_INGESTOR_STATS": "y"}
        with unittest.mock.patch.dict(os.environ, bad):
            e = measure.child_env({"CORESCOPE_INGESTOR_STATS": "mine"})
        self.assertEqual([k for k in bad if k in e], ["CORESCOPE_INGESTOR_STATS"])
        self.assertEqual(e["CORESCOPE_INGESTOR_STATS"], "mine")
        self.assertIn("PATH", e)


class FreshDir(unittest.TestCase):
    def test_refuses_a_foreign_directory(self):
        d = tempfile.mkdtemp()
        open(os.path.join(d, "keep.txt"), "w").close()
        with self.assertRaises(SystemExit):
            measure.fresh_dir(d)
        self.assertEqual(os.listdir(d), ["keep.txt"])

    def test_empties_its_own_directory(self):
        d = os.path.join(tempfile.mkdtemp(), "run")
        measure.fresh_dir(d)
        open(os.path.join(d, "old.log"), "w").close()
        measure.fresh_dir(d)
        self.assertEqual(os.listdir(d), [measure.MARK])


class ChannelFrom(unittest.TestCase):
    def test_public_hash(self):
        body = json.dumps({"channels": [{"name": "#x", "hash": "1"}, {"name": "Public", "hash": "17"}]})
        self.assertEqual(measure.channel_from(body.encode()), "17")
