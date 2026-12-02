package main

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
)

// #1023 M2, review round (PR #1094): the doors the first round left open.
// The ping-bot reply on the Channels page, the node filter of the packet
// list, a hidden identity that is also an observer on the packet path, and
// the WebSocket poller's same-poll ordering.

const (
	hopPingHash    = "b2d0000000000010" // "ping" on #test, relayed by hidPK, then visPK
	hopObsPathHash = "b2d0000000000011" // GRP_TXT heard by obs1 and by hidPK as an observer
)

// hopPingFixture is hopFixture plus a ping on #test relayed by the hidden
// node and then the visible TestRepeater, heard by obs1.
func hopPingFixture(t *testing.T, mode string) *hidFixture {
	t.Helper()
	name := "🚫HideMe"
	if mode == "blacklist" || mode == "none" {
		name = "HideMe"
	}
	return hidSetupWith(t, mode, name, func(db *DB) {
		now := time.Now().Add(-5 * time.Minute)
		res, err := db.conn.Exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type, decoded_json, channel_hash)
			VALUES ('1500AABBCCDD', ?, ?, 1, 5, '{"type":"CHAN","channel":"#test","text":"Eve: ping","sender":"Eve"}', '#test')`,
			hopPingHash, now.UTC().Format(time.RFC3339))
		if err != nil {
			t.Fatal(err)
		}
		id, _ := res.LastInsertId()
		hopObs(t, db, int(id), `["c0","aa"]`, hopRP(hidPK, visPK), now)
	})
}

func hopBotReplyText(t *testing.T, body []byte) string {
	t.Helper()
	var res struct {
		Messages []struct {
			BotReply *struct {
				Text string `json:"text"`
			} `json:"botReply"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		t.Fatalf("bad JSON: %v: %.300s", err, body)
	}
	for _, m := range res.Messages {
		if m.BotReply != nil {
			return m.BotReply.Text
		}
	}
	t.Fatalf("no bot reply served: %.400s", body)
	return ""
}

// The ping-bot reply names the relays of a packet that stays served: a
// hidden relay is shown by its raw path prefix, as the Packets page shows
// an unresolved hop, never by its name or full key.
func TestHiddenHops1023_ChannelPingBotReply(t *testing.T) {
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			f := hopPingFixture(t, mode)
			w := f.get("/api/channels/" + url.PathEscape("#test") + "/messages")
			if w.Code != 200 {
				t.Fatalf("messages: %d %s", w.Code, w.Body.String())
			}
			assertNoHiddenIdentity(t, "channel messages", w.Body.String())
			if got, want := hopBotReplyText(t, w.Body.Bytes()), "2 hops (via c0 → TestRepeater)"; !strings.Contains(got, want) {
				t.Errorf("bot reply = %q, want it to contain %q", got, want)
			}
		})
	}
	t.Run("unnamed hidden relay", func(t *testing.T) {
		f := hopPingFixture(t, "blacklist")
		f.srv.db.conn.Exec(`UPDATE nodes SET name = NULL WHERE public_key = ?`, hidPK)
		w := f.get("/api/channels/" + url.PathEscape("#test") + "/messages")
		assertNoHiddenIdentity(t, "channel messages", w.Body.String())
	})
	t.Run("control", func(t *testing.T) {
		f := hopPingFixture(t, "none")
		w := f.get("/api/channels/" + url.PathEscape("#test") + "/messages")
		if got, want := hopBotReplyText(t, w.Body.Bytes()), "2 hops (via HideMe → TestRepeater)"; !strings.Contains(got, want) {
			t.Errorf("control bot reply = %q, want it to contain %q", got, want)
		}
	})
}

// /api/packets?node=<hidden key or name> must not re-link the packets the
// hidden identity relayed or sent: it answers an empty list, as M1's
// node detail answers 404. Store and SQL fallback, flat and grouped, and
// the multi-node filter.
func TestHiddenHops1023_NodeQueryByHiddenKey(t *testing.T) {
	assertNoHopPackets := func(t *testing.T, label, body string) {
		t.Helper()
		for _, h := range []string{hopRelayHash, hopSenderHash} {
			if strings.Contains(body, h) {
				t.Errorf("%s lists %s: %.400s", label, h, body)
			}
		}
		var res struct {
			Total int `json:"total"`
		}
		json.Unmarshal([]byte(body), &res)
		if res.Total != 0 {
			t.Errorf("%s: total = %d, want 0", label, res.Total)
		}
	}
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			f := hopFixture(t, mode)
			name := "HideMe"
			if mode == "prefix" {
				name = "🚫HideMe"
			}
			paths := []string{
				"/api/packets?limit=50&node=" + hidPK,
				"/api/packets?limit=50&node=" + strings.ToUpper(hidPK),
				"/api/packets?limit=50&groupByHash=true&node=" + hidPK,
				"/api/packets?limit=50&node=" + url.QueryEscape(name),
				"/api/packets?limit=50&nodes=" + hidPK,
			}
			for _, store := range []bool{true, false} {
				if !store {
					f.srv.store = nil
					f.router = mux.NewRouter()
					f.srv.RegisterRoutes(f.router)
				}
				for _, p := range paths {
					w := f.get(p)
					if w.Code != 200 {
						t.Fatalf("%s: %d %s", p, w.Code, w.Body.String())
					}
					assertNoHopPackets(t, p, w.Body.String())
				}
			}
		})
	}
	t.Run("control", func(t *testing.T) {
		f := hopFixture(t, "none")
		for _, p := range []string{"/api/packets?limit=50&node=" + hidPK, "/api/packets?limit=50&nodes=" + hidPK} {
			if body := f.get(p).Body.String(); !strings.Contains(body, hopSenderHash) {
				t.Errorf("control %s lost the node's packets: %.400s", p, body)
			}
		}
	})
}

// A hidden identity that is also an observer (observer id = its key) is
// not served on /api/packets/{hash}/path: its observation is left out
// whole, as the share card's filterPingScorePath drops its branch. The
// visible observer's branch stays.
func TestHiddenHops1023_HiddenObserverOnPath(t *testing.T) {
	seed := func(t *testing.T) func(db *DB) {
		return func(db *DB) {
			res, err := db.conn.Exec(`INSERT INTO observers (id, name, iata) VALUES (?, 'Relay Obs', 'CPH')`, hidPK)
			if err != nil {
				t.Fatal(err)
			}
			idx, _ := res.LastInsertId()
			now := time.Now().Add(-3 * time.Minute)
			id := hopTx(t, db, hopObsPathHash, PayloadGRP_TXT, hopGrpJSON(), now)
			hopObs(t, db, id, `["aa"]`, hopRP(visPK), now)
			hopObsBy(t, db, int(idx), id, `["aa"]`, hopRP(visPK), now.Add(time.Second))
		}
	}
	for _, mode := range hopModes {
		t.Run(mode, func(t *testing.T) {
			name := "🚫HideMe"
			if mode != "prefix" {
				name = "HideMe"
			}
			f := hidSetupWith(t, mode, name, seed(t))
			w := f.get("/api/packets/" + hopObsPathHash + "/path")
			if w.Code != 200 {
				t.Fatalf("path: %d %s", w.Code, w.Body.String())
			}
			assertNoHiddenIdentity(t, "path", w.Body.String())
			if strings.Contains(w.Body.String(), "Relay Obs") {
				t.Errorf("path names the hidden observer: %s", w.Body.String())
			}
			if !strings.Contains(w.Body.String(), visPK) {
				t.Errorf("visible branch lost: %s", w.Body.String())
			}
		})
	}
	t.Run("control", func(t *testing.T) {
		f := hidSetupWith(t, "none", "HideMe", seed(t))
		if body := f.get("/api/packets/" + hopObsPathHash + "/path").Body.String(); !strings.Contains(body, "Relay Obs") {
			t.Errorf("control path lost the observer: %s", body)
		}
	})
}

// The poller takes the hop predicate after M1's per-poll refresh: a node
// renamed to 🚫 by an advert in the same poll as a packet it relayed is
// already hidden as that packet's hop.
func TestHiddenHops1023_WSSamePollRename(t *testing.T) {
	f := hidSetupWith(t, "prefix", "HideMe", func(db *DB) {})
	ws := newHidWS(f)
	now := time.Now()
	insertHidTx(t, f.srv.db, hidHashNew, 4, hidAdvertJSON("🚫HideMe"), now)
	id := hopTx(t, f.srv.db, "b2d00000000000f3", PayloadGRP_TXT, hopGrpJSON(), now)
	hopObs(t, f.srv.db, id, `["c0","aa"]`, hopRP(hidPK, visPK), now)
	frames := ws.tick()
	assertNoHiddenIdentity(t, "ws same poll", frames)
	if !strings.Contains(frames, "b2d00000000000f3") || !strings.Contains(frames, visPK) {
		t.Fatalf("relayed packet or its visible hop not broadcast: %.400s", frames)
	}
}
