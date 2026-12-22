package main

// #1370: the declaration audit separates insufficient evidence from negative
// verdicts. A declared scope is "not observed" only when at least
// scopeAuditMinTransmissions distinct transmissions carried it and at least
// that many credited the repeater; a wildcard contradiction needs that many
// distinct unscoped transmissions. Several observations of one packet are
// one transmission.

import (
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"
)

const (
	evidencePKOther = "e1ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
	evidenceRaw     = "0001020304"
)

func evidenceAudit(t *testing.T, s *Server, window string, now time.Time) map[string]ScopeAuditRow {
	t.Helper()
	resp, err := s.buildScopeAudit(window, now)
	if err != nil {
		t.Fatal(err)
	}
	if resp.MinEvidenceTransmissions != scopeAuditMinTransmissions {
		t.Fatalf("minEvidenceTransmissions=%d", resp.MinEvidenceTransmissions)
	}
	out := make(map[string]ScopeAuditRow, len(resp.Rows))
	for _, r := range resp.Rows {
		out[r.PublicKey] = r
	}
	return out
}

func sameList(got []string, want ...string) bool {
	if len(want) == 0 {
		return len(got) == 0
	}
	return reflect.DeepEqual(got, want)
}

func TestScopeAuditEvidencePolicyIsTwoTransmissions(t *testing.T) {
	if scopeAuditMinTransmissions != 2 {
		t.Fatalf("policy is two distinct transmissions, got %d", scopeAuditMinTransmissions)
	}
}

// A declared scope nobody (or only one packet) carried in the window is
// insufficient evidence, never "not observed"; two packets make it a finding.
func TestScopeAuditQuietScopeIsInsufficientEvidence(t *testing.T) {
	s, node, packet := auditFixture(t)
	now := time.Now().UTC()
	node(scopeContractMultiPK, "busy", "dk,eu", now.Format(time.RFC3339))
	dk, eu := "dk", "eu"
	for id := 1; id <= 3; id++ {
		packet(id, 0, &dk, `["e1"]`, evidenceRaw, now)
	}
	r := evidenceAudit(t, s, "24h", now)[scopeContractMultiPK]
	if !sameList(r.NotObserved) || !sameList(r.InsufficientEvidence, "eu") || r.Status != "consistent" || r.Forwarded != 3 {
		t.Fatalf("quiet eu: %+v", r)
	}

	// One packet carried eu, heard by three observers: still one transmission.
	for i := 0; i < 3; i++ {
		packet(10, 0, &eu, `["ff"]`, evidenceRaw, now)
	}
	r = evidenceAudit(t, s, "24h", now)[scopeContractMultiPK]
	if !sameList(r.NotObserved) || !sameList(r.InsufficientEvidence, "eu") || r.Status != "consistent" {
		t.Fatalf("eu on one transmission: %+v", r)
	}

	packet(11, 0, &eu, `["ff"]`, evidenceRaw, now)
	r = evidenceAudit(t, s, "24h", now)[scopeContractMultiPK]
	if !sameList(r.NotObserved, "eu") || !sameList(r.InsufficientEvidence) || r.Status != "findings" {
		t.Fatalf("eu on two transmissions: %+v", r)
	}
}

// A repeater credited with nothing, or with one packet, carries no verdict:
// its declared scopes are insufficient evidence even when the scopes were
// busy elsewhere, and its status is never consistent or findings.
func TestScopeAuditQuietRepeaterIsInsufficientEvidence(t *testing.T) {
	s, node, packet := auditFixture(t)
	now := time.Now().UTC()
	node(scopeContractMultiPK, "quiet", "dk,eu", now.Format(time.RFC3339))
	node(scopeContractWildPK, "one packet", "dk,eu", now.Format(time.RFC3339))
	dk, eu := "dk", "eu"
	packet(1, 0, &eu, `["ff"]`, evidenceRaw, now)
	packet(2, 0, &eu, `["ff"]`, evidenceRaw, now)
	packet(3, 0, &dk, `["e2"]`, evidenceRaw, now)
	packet(4, 0, &dk, `["ff"]`, evidenceRaw, now)
	rows := evidenceAudit(t, s, "24h", now)
	quiet := rows[scopeContractMultiPK]
	if quiet.Forwarded != 0 || quiet.Status != "no-evidence" || !sameList(quiet.NotObserved) || !sameList(quiet.InsufficientEvidence, "dk", "eu") || !quiet.IncompleteEvidence {
		t.Fatalf("quiet repeater: %+v", quiet)
	}
	one := rows[scopeContractWildPK]
	if one.Forwarded != 1 || one.Status != "insufficient-evidence" || !sameList(one.NotObserved) || !sameList(one.InsufficientEvidence, "eu") || !one.IncompleteEvidence {
		t.Fatalf("one-packet repeater: %+v", one)
	}
}

// One unscoped packet is no contradiction, two different ones are; a packet
// heard by several observers or looping through a path counts once.
func TestScopeAuditWildcardContradictionNeedsTwoTransmissions(t *testing.T) {
	s, node, packet := auditFixture(t)
	now := time.Now().UTC()
	node(scopeContractMultiPK, "scoped only", "dk", now.Format(time.RFC3339))
	dk := "dk"
	packet(1, 0, &dk, `["e1"]`, evidenceRaw, now)
	packet(2, 0, &dk, `["e1"]`, evidenceRaw, now)
	for i := 0; i < 4; i++ {
		packet(3, 1, nil, `["e1","e1"]`, "01", now)
	}
	resp, err := s.buildScopeAudit("24h", now)
	if err != nil {
		t.Fatal(err)
	}
	r := resp.Rows[0]
	if r.UnscopedObserved != 1 || r.WildcardContradiction || r.Status != "consistent" || resp.Summary.WildcardContradiction != 0 {
		t.Fatalf("one unscoped transmission, four observations: %+v", resp)
	}

	packet(4, 1, nil, `["e1"]`, "01", now)
	resp, err = s.buildScopeAudit("24h", now)
	if err != nil {
		t.Fatal(err)
	}
	r = resp.Rows[0]
	if r.UnscopedObserved != 2 || !r.WildcardContradiction || r.Status != "findings" || resp.Summary.WildcardContradiction != 1 {
		t.Fatalf("two unscoped transmissions: %+v", resp)
	}
}

// A declared '*' is never contradicted, however much unscoped traffic.
func TestScopeAuditWildcardDeclaredIsNeverContradicted(t *testing.T) {
	s, node, packet := auditFixture(t)
	now := time.Now().UTC()
	node(scopeContractMultiPK, "wild", "dk,*", now.Format(time.RFC3339))
	for id := 1; id <= 3; id++ {
		packet(id, 1, nil, `["e1"]`, "01", now)
	}
	r := evidenceAudit(t, s, "24h", now)[scopeContractMultiPK]
	if r.UnscopedObserved != 3 || r.WildcardContradiction {
		t.Fatalf("declared *: %+v", r)
	}
}

// Only transmissions heard inside the window count: a short window that holds
// one of two packets has insufficient evidence, the longer one a verdict.
func TestScopeAuditPartialWindowEvidence(t *testing.T) {
	s, node, packet := auditFixture(t)
	now := time.Now().UTC()
	node(scopeContractMultiPK, "relay", "dk,eu", now.Format(time.RFC3339))
	dk, eu := "dk", "eu"
	packet(1, 0, &dk, `["e1"]`, evidenceRaw, now)
	packet(2, 0, &dk, `["e1"]`, evidenceRaw, now.Add(-3*time.Hour))
	packet(3, 1, nil, `["e1"]`, "01", now)
	packet(4, 1, nil, `["e1"]`, "01", now.Add(-3*time.Hour))
	packet(5, 0, &eu, `["ff"]`, evidenceRaw, now)
	packet(6, 0, &eu, `["ff"]`, evidenceRaw, now.Add(-3*time.Hour))

	short := evidenceAudit(t, s, "1h", now)[scopeContractMultiPK]
	if short.Forwarded != 2 || short.UnscopedObserved != 1 || short.WildcardContradiction || !sameList(short.NotObserved) || !sameList(short.InsufficientEvidence, "eu") || short.Status != "consistent" {
		t.Fatalf("1h: %+v", short)
	}
	long := evidenceAudit(t, s, "24h", now)[scopeContractMultiPK]
	if long.Forwarded != 4 || long.UnscopedObserved != 2 || !long.WildcardContradiction || !sameList(long.NotObserved, "eu") || !sameList(long.InsufficientEvidence) || long.Status != "findings" {
		t.Fatalf("24h: %+v", long)
	}
}

// A stale declaration keeps its verdicts but never reads as a plain finding:
// the evidence stays incomplete.
func TestScopeAuditStaleDeclarationStaysIncomplete(t *testing.T) {
	s, node, packet := auditFixture(t)
	now := time.Now().UTC()
	node(scopeContractMultiPK, "stale", "dk,eu", now.Add(-9*24*time.Hour).Format(time.RFC3339))
	dk, eu := "dk", "eu"
	packet(1, 0, &dk, `["e1"]`, evidenceRaw, now)
	packet(2, 1, nil, `["e1"]`, "01", now)
	packet(3, 1, nil, `["e1"]`, "01", now)
	packet(4, 0, &eu, `["ff"]`, evidenceRaw, now)
	packet(5, 0, &eu, `["ff"]`, evidenceRaw, now)
	resp, err := s.buildScopeAudit("24h", now)
	if err != nil {
		t.Fatal(err)
	}
	r := resp.Rows[0]
	if !r.StaleDeclaration || !r.IncompleteEvidence || r.Status != "incomplete" || !sameList(r.NotObserved, "eu") || !r.WildcardContradiction {
		t.Fatalf("stale: %+v", r)
	}
	if resp.Summary.StaleDeclarations != 1 || resp.Summary.Incomplete != 1 {
		t.Fatalf("summary: %+v", resp.Summary)
	}
}

// A short hop prefix shared by two nodes credits nobody: two unscoped packets
// through it are no contradiction for either, and the collision caveat stays.
// The packets still show that somebody carried the scope.
func TestScopeAuditShortPrefixAmbiguityIsNoEvidence(t *testing.T) {
	s, node, packet := auditFixture(t)
	now := time.Now().UTC()
	node(scopeContractMultiPK, "declared e1", "dk", now.Format(time.RFC3339))
	node(scopeContractEmptyPK, "declared e3", "eu", now.Format(time.RFC3339))
	if _, err := s.db.conn.Exec(`INSERT INTO nodes(public_key,name,role) VALUES(?,'other e1','repeater')`, evidencePKOther); err != nil {
		t.Fatal(err)
	}
	dk, eu := "dk", "eu"
	packet(1, 1, nil, `["e1"]`, "01", now)
	packet(2, 1, nil, `["e1"]`, "01", now)
	packet(3, 0, &eu, `["e1"]`, evidenceRaw, now)
	packet(4, 0, &eu, `["e1"]`, evidenceRaw, now)
	packet(5, 0, &dk, `["e3"]`, evidenceRaw, now)
	packet(6, 0, &dk, `["e3"]`, evidenceRaw, now)
	resp, err := s.buildScopeAudit("24h", now)
	if err != nil {
		t.Fatal(err)
	}
	rows := map[string]ScopeAuditRow{}
	for _, r := range resp.Rows {
		rows[r.PublicKey] = r
	}
	amb := rows[scopeContractMultiPK]
	if amb.Forwarded != 0 || amb.UnscopedObserved != 0 || amb.WildcardContradiction || amb.AmbiguousHops != 4 || !amb.IncompleteEvidence || amb.Status != "no-evidence" || !sameList(amb.InsufficientEvidence, "dk") {
		t.Fatalf("ambiguous e1: %+v", amb)
	}
	e3 := rows[scopeContractEmptyPK]
	if e3.Forwarded != 2 || !sameList(e3.NotObserved, "eu") || e3.Status != "findings" {
		t.Fatalf("e3, eu carried through an ambiguous prefix: %+v", e3)
	}
	if resp.AmbiguousHops != 4 || resp.Summary.WildcardContradiction != 0 {
		t.Fatalf("response: %+v", resp)
	}
}

// An observer's own TX report is no evidence (f2f0136a): with one RX and one
// TX unscoped packet there is no contradiction.
func TestScopeAuditTXReportDoesNotCompleteTheMinimum(t *testing.T) {
	s, node, packet := auditFixture(t)
	now := time.Now().UTC()
	node(scopeContractMultiPK, "relay", "dk", now.Format(time.RFC3339))
	dk := "dk"
	packet(1, 0, &dk, `["e1"]`, evidenceRaw, now)
	packet(2, 1, nil, `["e1"]`, "01", now)
	packet(3, 0, &dk, `["e1"]`, evidenceRaw, now)
	if _, err := s.db.conn.Exec(`INSERT INTO transmissions(id,hash,raw_hex,first_seen,route_type) VALUES(4,'4','01',?,1)`, now.Format(time.RFC3339)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.conn.Exec(`INSERT INTO observations(transmission_id,direction,path_json,raw_hex,timestamp) VALUES(4,'TX','["e1"]','01',?)`, now.Unix()); err != nil {
		t.Fatal(err)
	}
	r := evidenceAudit(t, s, "24h", now)[scopeContractMultiPK]
	if r.UnscopedObserved != 1 || r.WildcardContradiction || r.Forwarded != 3 {
		t.Fatalf("TX report counted: %+v", r)
	}
}

// The API carries the neutral state as its own field and count, and the
// minimum, after visibility filtering too.
func TestScopeAuditHTTPInsufficientEvidenceShape(t *testing.T) {
	s, node, packet := auditFixture(t)
	now := time.Now().UTC()
	node(scopeContractMultiPK, "quiet eu", "dk,eu", now.Format(time.RFC3339))
	node(scopeContractWildPK, "hidden", "eu", now.Format(time.RFC3339))
	dk := "dk"
	packet(1, 0, &dk, `["e1"]`, evidenceRaw, now)
	packet(2, 0, &dk, `["e1"]`, evidenceRaw, now)
	get := func() map[string]json.RawMessage {
		w := httptest.NewRecorder()
		s.handleScopeAudit(w, httptest.NewRequest("GET", "/api/scope-audit?window=24h", nil))
		if w.Code != 200 {
			t.Fatal(w.Body.String())
		}
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
			t.Fatal(err)
		}
		return raw
	}
	raw := get()
	if string(raw["minEvidenceTransmissions"]) != "2" {
		t.Fatalf("minEvidenceTransmissions=%s", raw["minEvidenceTransmissions"])
	}
	var resp ScopeAuditResponse
	b, _ := json.Marshal(raw)
	if err := json.Unmarshal(b, &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Summary.InsufficientEvidence != 2 || resp.Summary.NotObserved != 0 {
		t.Fatalf("summary: %+v", resp.Summary)
	}
	var rows []map[string]json.RawMessage
	if err := json.Unmarshal(raw["rows"], &rows); err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		if string(r["insufficientEvidence"]) == "null" || r["insufficientEvidence"] == nil || string(r["notObserved"]) == "null" {
			t.Fatalf("lists must be arrays: %v", r)
		}
	}
	s.cfg.SetNodeBlacklist([]string{scopeContractWildPK})
	b, _ = json.Marshal(get())
	if err := json.Unmarshal(b, &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Summary.InsufficientEvidence != 1 || resp.Summary.Total != 1 {
		t.Fatalf("hidden row counted: %+v", resp.Summary)
	}
}
