package main

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/account"
	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1150 — the server reads installation_note into every details shape it
// serves (the public /station, the admin list and the owner change log),
// and its claim routes accept the 13 installations.

const note1150 = "Grain silo"

func TestInstallations1150_StationAndAdminRowCarryNote(t *testing.T) {
	env := newClaim789Env(t, claimAdminKey, detailsOn(nil), nil)
	pk := pk789("a")
	env.addNode(t, pk, "Silo", "repeater", est789Lat, est789Lon)
	row := stationRow("a000000000001150", pk)
	row.installation, row.installationNote = "other", note1150
	env.insert898(t, row)
	pk2 := pk789("b")
	env.addNode(t, pk2, "Attic", "repeater", est789Lat, est789Lon)
	attic := stationRow("a000000000001151", pk2)
	attic.installation = "attic"
	env.insert898(t, attic)

	got := env.station(t, pk)
	if got.Details == nil || got.Details.Installation != "other" || got.Details.InstallationNote != note1150 {
		t.Fatalf("/station details %+v, want other + %q", got.Details, note1150)
	}
	w := env.do("GET", "/api/nodes/"+pk+"/station", "", "")
	if !strings.Contains(w.Body.String(), `"installation":"other","installationNote":"`+note1150+`"`) {
		t.Fatalf("/station JSON %s", w.Body)
	}
	if got := env.station(t, pk2); got.Details == nil || got.Details.Installation != "attic" || got.Details.InstallationNote != "" {
		t.Fatalf("/station attic %+v", got.Details)
	}
	if w := env.do("GET", "/api/nodes/"+pk2+"/station", "", ""); strings.Contains(w.Body.String(), "installationNote") {
		t.Fatalf("no note, but the JSON carries one: %s", w.Body)
	}
	list := decode[AdminAntennaClaimListResponse](t, env.do("GET", "/api/admin/antenna-claims", "", claimAdminKey))
	seen := false
	for _, c := range list.Claims {
		if c.ID == row.id {
			seen = true
			if c.Details == nil || c.Details.InstallationNote != note1150 {
				t.Fatalf("admin row %+v, want the note", c.Details)
			}
		}
	}
	if !seen {
		t.Fatal("admin list lacks the row")
	}
}

func TestInstallations1150_ChangeLogCarriesNote(t *testing.T) {
	e, tok := stationEnv(t, nil, detailsOn(nil))
	hill := pk789("1")
	e.addPlacedNode(hill, "Hilltop", true)
	e.linkFixture(lnkID(1), accAID, hill, account.TierVerified, e.now.Add(-time.Hour))
	ms := e.now.UnixMilli()
	if _, err := e.srv.db.conn.Exec(`INSERT INTO node_antenna_claims (request_id, pubkey, details_op, installation, installation_note,
		code, status, created_at, expires_at, proven_at, details_in_force, via, account_id, link_id)
		VALUES ('a000000000001152', ?, 'set', 'other', ?, '', 'approved', ?, ?, ?, 1, 'link', ?, ?)`,
		hill, note1150, ms, ms, ms, accAID, lnkID(1)); err != nil {
		t.Fatal(err)
	}
	h := e.history(tok, hill)
	if len(h.Entries) != 1 || h.Entries[0].Details == nil || h.Entries[0].Details.Installation != "other" ||
		h.Entries[0].Details.InstallationNote != note1150 {
		t.Fatalf("change log %+v", h.Entries)
	}
}

func TestInstallations1150_ClaimRouteAcceptsEveryValue(t *testing.T) {
	env := newClaim789Env(t, claimAdminKey, detailsOn(func(c *antennaclaim.Config) { c.SubmissionsPerHour = 1000 }), nil)
	pk := pk789("a")
	env.addNode(t, pk, "Roof", "repeater", est789Lat, est789Lon)
	for _, v := range antennaclaim.Installations {
		if w := env.post(pk, `{"details":{"installation":"`+v+`"}}`); w.Code != http.StatusAccepted {
			t.Errorf("installation %s: %d %s", v, w.Code, w.Body)
		}
	}
	if w := env.post(pk, `{"details":{"installation":"other","installationNote":"`+note1150+`"}}`); w.Code != http.StatusAccepted {
		t.Fatalf("other + note: %d %s", w.Code, w.Body)
	}
	cmds := env.queued(t)
	if c := cmds[len(cmds)-1]; c.Details == nil || c.Details.InstallationNote != note1150 || c.NeedsReview {
		t.Fatalf("queued %+v, want the note, not flagged", c.Details)
	}
	for body, want := range map[string]string{
		`{"details":{"installation":"garage"}}`:                           antennaclaim.ErrDetailsInstallation.Error(),
		`{"details":{"installation":"mast","installationNote":"x"}}`:      antennaclaim.ErrDetailsInstallationNote.Error(),
		`{"details":{"installation":"other","installationNote":"a:b"}}`:   antennaclaim.ErrDetailsInstallationNote.Error(),
		`{"details":{"installationNote":"Grain silo"}}`:                   antennaclaim.ErrDetailsInstallationNote.Error(),
	} {
		w := env.post(pk, body)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), strings.ReplaceAll(want, `"`, `\"`)) {
			t.Errorf("%s: %d %s, want 400 %q", body, w.Code, w.Body, want)
		}
	}
}

// The OpenAPI text lists the values from antennaclaim.Installations and
// documents the note on the claim, the owner edit and /station.
func TestOpenAPI1150_InstallationsAndNote(t *testing.T) {
	routes := routeDescriptions()
	list := "installation: " + strings.Join(antennaclaim.Installations, "|")
	post := routes["POST /api/nodes/{pubkey}/antenna-claims"].Description
	for _, want := range []string{list, "installationNote", "allowed only with installation other", "1-32 letters"} {
		if !strings.Contains(post, want) {
			t.Errorf("POST antenna-claims description lacks %q", want)
		}
	}
	if strings.Contains(post, "installation: roof|mast|indoor|portable,") {
		t.Error("POST antenna-claims description still has the old list")
	}
	station := routes["GET /api/nodes/{pubkey}/station"].Description
	for _, want := range []string{"installation (one of " + strings.Join(antennaclaim.Installations, ", ") + ")", "installationNote"} {
		if !strings.Contains(station, want) {
			t.Errorf("GET station description lacks %q", want)
		}
	}
}
