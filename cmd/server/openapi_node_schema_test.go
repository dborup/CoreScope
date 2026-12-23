package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fetchSpec hits /api/spec and returns the decoded OpenAPI document.
func fetchSpec(t *testing.T) map[string]interface{} {
	t.Helper()
	_, r := setupTestServer(t)
	req := httptest.NewRequest("GET", "/api/spec", nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("/api/spec: expected 200, got %d", w.Code)
	}
	var spec map[string]interface{}
	if err := json.Unmarshal(w.Body.Bytes(), &spec); err != nil {
		t.Fatalf("invalid spec JSON: %v", err)
	}
	return spec
}

func asMap(t *testing.T, v interface{}, what string) map[string]interface{} {
	t.Helper()
	m, ok := v.(map[string]interface{})
	if !ok {
		t.Fatalf("expected object for %s, got %T", what, v)
	}
	return m
}

// TestOpenAPINodeSchema_Metrics pins issue #672 / E: the per-node usefulness
// metrics are documented in components/schemas.Node with bounded score ranges
// and an A–F grade enum — not just set on the wire.
func TestOpenAPINodeSchema_Metrics(t *testing.T) {
	spec := fetchSpec(t)
	components := asMap(t, spec["components"], "components")
	schemas := asMap(t, components["schemas"], "components.schemas")

	node, ok := schemas["Node"]
	if !ok {
		t.Fatal("components.schemas.Node missing")
	}
	props := asMap(t, asMap(t, node, "Node")["properties"], "Node.properties")

	// Each #672 score axis must be present, numeric, and bounded [0,1].
	for _, field := range []string{"traffic_share_score", "bridge_score", "coverage_score", "redundancy_score", "usefulness_score"} {
		p, ok := props[field]
		if !ok {
			t.Errorf("Node.properties.%s missing", field)
			continue
		}
		pm := asMap(t, p, field)
		if pm["type"] != "number" {
			t.Errorf("%s: want type number, got %v", field, pm["type"])
		}
		if pm["minimum"] != float64(0) || pm["maximum"] != float64(1) {
			t.Errorf("%s: want bounds [0,1], got [%v,%v]", field, pm["minimum"], pm["maximum"])
		}
		if d, _ := pm["description"].(string); !strings.Contains(d, "#672") {
			t.Errorf("%s: description should cite #672, got %q", field, d)
		}
	}

	// usefulness_grade is an A–F enum.
	grade := asMap(t, props["usefulness_grade"], "usefulness_grade")
	enum, ok := grade["enum"].([]interface{})
	if !ok || len(enum) != 5 || enum[0] != "A" || enum[4] != "F" {
		t.Errorf("usefulness_grade enum should be [A,B,C,D,F], got %v", grade["enum"])
	}

	// Relay-activity fields are documented too.
	for _, field := range []string{"relay_active", "relay_count_1h", "relay_count_24h", "unscoped_relay_count_24h", "last_relayed", "est_airtime_pct_24h", "est_airtime_peak_pct"} {
		if _, ok := props[field]; !ok {
			t.Errorf("Node.properties.%s missing", field)
		}
	}
}

// TestOpenAPINodeEndpoints_ReferenceSchemas verifies the node endpoints
// advertise concrete response schemas (not the bare {"type":"object"}
// placeholder) that resolve to the Node schema.
func TestOpenAPINodeEndpoints_ReferenceSchemas(t *testing.T) {
	spec := fetchSpec(t)
	paths := asMap(t, spec["paths"], "paths")

	respRef := func(path string) string {
		p, ok := paths[path]
		if !ok {
			t.Fatalf("path %s missing", path)
		}
		get := asMap(t, asMap(t, p, path)["get"], path+".get")
		resp200 := asMap(t, asMap(t, get["responses"], path+".responses")["200"], path+".200")
		appjson := asMap(t, asMap(t, resp200["content"], path+".content")["application/json"], path+".application/json")
		schema := asMap(t, appjson["schema"], path+".schema")
		ref, _ := schema["$ref"].(string)
		return ref
	}

	cases := map[string]string{
		"/api/nodes":                    "NodeListResponse",
		"/api/nodes/{pubkey}":           "NodeDetailResponse",
		"/api/nodes/{pubkey}/neighbors": "NodeNeighborsResponse",
		"/api/nodes/{pubkey}/reach":     "NodeReachResponse",
	}
	for path, want := range cases {
		ref := respRef(path)
		if !strings.HasSuffix(ref, "/"+want) {
			t.Errorf("%s: 200 schema should $ref %s, got %q", path, want, ref)
		}
	}

	schemas := asMap(t, asMap(t, spec["components"], "components")["schemas"], "schemas")
	reach := asMap(t, schemas["NodeReachResponse"], "NodeReachResponse")
	props := asMap(t, reach["properties"], "NodeReachResponse.properties")
	window := asMap(t, props["window"], "window")
	fields := asMap(t, window["properties"], "window.properties")
	truncated := asMap(t, fields["truncated"], "truncated")
	desc, _ := truncated["description"].(string)
	if truncated["type"] != "boolean" || !strings.Contains(desc, "newest") || !strings.Contains(desc, "V2") {
		t.Errorf("window.truncated missing the V3 ordering guarantee or V2 caveat: %v", truncated)
	}
	newest := asMap(t, fields["newest_first"], "newest_first")
	if newest["type"] != "boolean" || !strings.Contains(newest["description"].(string), "V2") {
		t.Errorf("window.newest_first must document the optional V3 marker: %v", newest)
	}

	// The list wrapper's items must resolve to the Node schema.
	list := asMap(t, schemas["NodeListResponse"], "NodeListResponse")
	nodes := asMap(t, asMap(t, list["properties"], "props")["nodes"], "nodes")
	items := asMap(t, nodes["items"], "items")
	if ref, _ := items["$ref"].(string); !strings.HasSuffix(ref, "/Node") {
		t.Errorf("NodeListResponse.nodes.items should $ref Node, got %q", ref)
	}
}

// The generated operation must expose the same retry metadata as
// TestNodeReach_SaturatedColdRequestReturns429AndRecovers exercises on the wire.
func TestOpenAPINodeReachErrors1418(t *testing.T) {
	spec := fetchSpec(t)
	responses := jsonObjectAt(spec, "paths", "/api/nodes/{pubkey}/reach", "get", "responses")
	for _, code := range []string{"400", "404", "500"} {
		schema := jsonObjectAt(responses, code, "content", "application/json", "schema")
		if schema["$ref"] != "#/components/schemas/ApiError" {
			t.Errorf("Reach %s missing standard error response: %v", code, schema)
		}
	}
	retry := jsonObjectAt(responses, "429", "headers", "Retry-After", "schema")
	if retry["type"] != "integer" {
		t.Errorf("missing Retry-After seconds: %v", retry)
	}
	schema := jsonObjectAt(responses, "429", "content", "application/json", "schema")
	if schema["$ref"] != "#/components/schemas/NodeReachBusy" {
		t.Errorf("Reach 429 missing dedicated response: %v", schema)
	}
	props := jsonObjectAt(spec, "components", "schemas", "NodeReachBusy", "properties")
	if jsonObjectAt(props, "error")["type"] != "string" || jsonObjectAt(props, "retryAfter")["type"] != "integer" {
		t.Errorf("wrong Reach 429 fields: %v", props)
	}
	if jsonObjectAt(spec, "components", "schemas", "ApiError", "properties")["retryAfter"] != nil {
		t.Error("Reach retry metadata must not change unrelated errors")
	}
}

// TestOpenAPISchema_FullCoverage pins the #1769-review fixes: the schemas must
// document every field the handlers actually emit — recentAdverts on node
// detail and counts_by_mode on neighbor entries — and the Node schema must
// allow the additional undocumented fields it carries.
func TestOpenAPISchema_FullCoverage(t *testing.T) {
	spec := fetchSpec(t)
	schemas := asMap(t, asMap(t, spec["components"], "components")["schemas"], "schemas")

	// node detail also returns recentAdverts (array of NodeAdvert).
	detail := asMap(t, schemas["NodeDetailResponse"], "NodeDetailResponse")
	dprops := asMap(t, detail["properties"], "NodeDetailResponse.properties")
	ra, ok := dprops["recentAdverts"]
	if !ok {
		t.Fatal("NodeDetailResponse.recentAdverts missing (handler emits it)")
	}
	raItems := asMap(t, asMap(t, ra, "recentAdverts")["items"], "recentAdverts.items")
	if ref, _ := raItems["$ref"].(string); !strings.HasSuffix(ref, "/NodeAdvert") {
		t.Errorf("recentAdverts.items should $ref NodeAdvert, got %q", ref)
	}
	if _, ok := schemas["NodeAdvert"]; !ok {
		t.Error("components.schemas.NodeAdvert missing")
	}

	// neighbor entries also carry counts_by_mode (#1638).
	ne := asMap(t, schemas["NeighborEntry"], "NeighborEntry")
	nprops := asMap(t, ne["properties"], "NeighborEntry.properties")
	cbm, ok := nprops["counts_by_mode"]
	if !ok {
		t.Fatal("NeighborEntry.counts_by_mode missing (struct has CountsByMode)")
	}
	if asMap(t, cbm, "counts_by_mode")["type"] != "object" {
		t.Error("counts_by_mode should be type object with integer additionalProperties")
	}

	// Node tolerates the fields it emits but does not spell out.
	node := asMap(t, schemas["Node"], "Node")
	if node["additionalProperties"] != true {
		t.Errorf("Node should set additionalProperties:true, got %v", node["additionalProperties"])
	}
}

// TestOpenAPINodeSchema_ConfiguredScope pins issue #7: configured_scope and
// configured_scope_at must be explicitly documented on the Node schema (not
// merely tolerated via additionalProperties), as nullable strings, with
// descriptions that spell out the null/empty/wildcard/freshness contract a
// consumer needs to interpret the field safely.
func TestOpenAPINodeSchema_ConfiguredScope(t *testing.T) {
	spec := fetchSpec(t)
	components := asMap(t, spec["components"], "components")
	schemas := asMap(t, components["schemas"], "components.schemas")
	node := asMap(t, schemas["Node"], "Node")
	props := asMap(t, node["properties"], "Node.properties")

	scope, ok := props["configured_scope"]
	if !ok {
		t.Fatal("Node.properties.configured_scope missing")
	}
	scopeMap := asMap(t, scope, "configured_scope")
	if scopeMap["type"] != "string" {
		t.Errorf("configured_scope: want type string, got %v", scopeMap["type"])
	}
	if scopeMap["nullable"] != true {
		t.Errorf("configured_scope: want nullable:true, got %v", scopeMap["nullable"])
	}
	scopeDesc, _ := scopeMap["description"].(string)
	for _, want := range []string{"null", "\"\"", "confirmed", "\"*\"", "wildcard", "timeout"} {
		if !strings.Contains(scopeDesc, want) {
			t.Errorf("configured_scope description missing %q: %s", want, scopeDesc)
		}
	}

	at, ok := props["configured_scope_at"]
	if !ok {
		t.Fatal("Node.properties.configured_scope_at missing")
	}
	atMap := asMap(t, at, "configured_scope_at")
	if atMap["type"] != "string" {
		t.Errorf("configured_scope_at: want type string, got %v", atMap["type"])
	}
	if atMap["nullable"] != true {
		t.Errorf("configured_scope_at: want nullable:true, got %v", atMap["nullable"])
	}
	if atMap["format"] != "date-time" {
		t.Errorf("configured_scope_at: want format:date-time, got %v", atMap["format"])
	}
	atDesc, _ := atMap["description"].(string)
	for _, want := range []string{"ACCEPTED", "not a guarantee", "missing or unparseable"} {
		if !strings.Contains(atDesc, want) {
			t.Errorf("configured_scope_at description missing %q: %s", want, atDesc)
		}
	}
}

// TestOpenAPINodeSchema_DefaultScope pins the #7 default_scope follow-up:
// default_scope and default_scope_confirmed_at must be nullable strings
// (default_scope_confirmed_at additionally format:date-time) with
// descriptions spelling out the null/empty/wildcard/provenance contract,
// including the cross-table protection guarantee (confirmed evidence in the
// OTHER retention table still blocks inference into the row being read).
func TestOpenAPINodeSchema_DefaultScope(t *testing.T) {
	spec := fetchSpec(t)
	components := asMap(t, spec["components"], "components")
	schemas := asMap(t, components["schemas"], "components.schemas")
	node := asMap(t, schemas["Node"], "Node")
	props := asMap(t, node["properties"], "Node.properties")

	scope, ok := props["default_scope"]
	if !ok {
		t.Fatal("Node.properties.default_scope missing")
	}
	scopeMap := asMap(t, scope, "default_scope")
	if scopeMap["type"] != "string" {
		t.Errorf("default_scope: want type string, got %v", scopeMap["type"])
	}
	if scopeMap["nullable"] != true {
		t.Errorf("default_scope: want nullable:true, got %v", scopeMap["nullable"])
	}
	scopeDesc, _ := scopeMap["description"].(string)
	for _, want := range []string{"null", "\"\"", "\"*\"", "inferred", "confirmed", "OTHER retention table"} {
		if !strings.Contains(scopeDesc, want) {
			t.Errorf("default_scope description missing %q: %s", want, scopeDesc)
		}
	}

	at, ok := props["default_scope_confirmed_at"]
	if !ok {
		t.Fatal("Node.properties.default_scope_confirmed_at missing")
	}
	atMap2 := asMap(t, at, "default_scope_confirmed_at")
	if atMap2["type"] != "string" {
		t.Errorf("default_scope_confirmed_at: want type string, got %v", atMap2["type"])
	}
	if atMap2["nullable"] != true {
		t.Errorf("default_scope_confirmed_at: want nullable:true, got %v", atMap2["nullable"])
	}
	if atMap2["format"] != "date-time" {
		t.Errorf("default_scope_confirmed_at: want format:date-time, got %v", atMap2["format"])
	}
	atDesc2, _ := atMap2["description"].(string)
	for _, want := range []string{"Non-empty", "null", "cross-table-protected", "historical"} {
		if !strings.Contains(atDesc2, want) {
			t.Errorf("default_scope_confirmed_at description missing %q: %s", want, atDesc2)
		}
	}
}
