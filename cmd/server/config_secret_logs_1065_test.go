package main

import (
	"bytes"
	"log"
	"os"
	"strings"
	"testing"
)

// Issue #1065, follow-ups from the #1083 review: the server's secrets,
// map.datafordeler.apiKey and map.dhm.token, never reach the client config
// (N1) nor the server log, neither from the leak guard's own lines (N2,
// N4) nor from a config warning that echoes an operator value (P1). Every
// probe uses dummy keys only.

// assertNoSecretIn fails when logged or body holds any of secrets.
func assertNoSecretIn(t *testing.T, logged, body string, secrets ...string) {
	t.Helper()
	for _, s := range secrets {
		if strings.Contains(logged, s) {
			t.Errorf("the log spells the secret %q:\n%s", s, logged)
		}
		if strings.Contains(body, s) {
			t.Errorf("the client config holds the secret %q:\n%s", s, body)
		}
	}
}

// N1: a padded secret in the config is matched trimmed, so its unpadded
// copy pasted anywhere else is not shipped.
func TestServerSecretPaddedInTheConfigIsTrimmed1065(t *testing.T) {
	cases := []struct{ name, secrets, secret string }{
		{"DHM token", `"datafordeler": {"apiKey": "other-key-1065"}, "dhm": {"enabled": true, "token": " ` + dhmTestToken + ` "}`, dhmTestToken},
		{"Datafordeleren key", `"datafordeler": {"apiKey": " ` + dhmTestAPIKey + ` "}`, dhmTestAPIKey},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doc := `{"map": {` + tc.secrets + `, "foo": "` + tc.secret + `", "list": ["a", "x` + tc.secret + `"]},
				"roles": {"r": "` + tc.secret + `"}, "externalUrls": {"wiki": "https://example.org/?k=` + tc.secret + `"}}`
			body, logged, _ := clientConfigOverHTTP(t, doc)
			assertNoSecretIn(t, logged, body, tc.secret)
			if !strings.Contains(logged, "config map.foo holds the") {
				t.Fatalf("no guard line for map.foo:\n%s", logged)
			}
		})
	}
}

// N2: a secret that contains '.' can be spelled by a path's member names,
// none of which holds it alone. The guard logs such a path as a member
// name. The probe is the reviewer's.
func TestServerSecretGuardLogNeverSpellsADottedSecret1065(t *testing.T) {
	const key, token = "daf.KEYSECRET", "tokA-SECRET"
	doc := `{"map": {"datafordeler": {"apiKey": "` + key + `"}, "dhm": {"enabled": true, "token": "` + token + `"},
		"daf": {"KEYSECRET": "` + token + `"}}}`
	body, logged, _ := clientConfigOverHTTP(t, doc)
	assertNoSecretIn(t, logged, body, key, token)
	if !strings.Contains(logged, "config "+secretMember+" holds the map.dhm.token value") {
		t.Fatalf("the place is not logged as a member name:\n%s", logged)
	}
	// A path that spells no secret is still logged as it is.
	doc = `{"map": {"datafordeler": {"apiKey": "` + key + `"}, "dhm": {"enabled": true, "token": "` + token + `"},
		"daf": {"OTHER": "` + token + `"}}}`
	if _, logged, _ = clientConfigOverHTTP(t, doc); !strings.Contains(logged, "config map.daf.OTHER holds the map.dhm.token value") {
		t.Fatalf("a harmless path is no longer logged:\n%s", logged)
	}
}

// N4: a secret pasted into a gated-prefix default is dropped by the guard
// before the default warning could echo it; nothing in the whole log
// spells it.
func TestServerSecretInAGatedDefaultNeverLogged1065(t *testing.T) {
	cases := []struct{ name, doc, secret string }{
		{"server key in darkDefault", `{"map": {` + srvKey + `, "tiles": {"darkDefault": "dataforsyningen-skaermkort-` + dhmTestAPIKey + `"}}}`, dhmTestAPIKey},
		{"DHM token in lightDefault", `{"map": {` + srvToken + `, "tiles": {"lightDefault": "dataforsyningen-skaermkort-graa-` + dhmTestToken + `"}}}`, dhmTestToken},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body, logged, _ := clientConfigOverHTTP(t, tc.doc)
			assertNoSecretIn(t, logged, body, tc.secret)
			if !strings.Contains(logged, " value and was removed from the client config") {
				t.Fatalf("the guard did not report the default:\n%s", logged)
			}
		})
	}
}

// P1: a config warning that echoes an operator value redacts a value that
// holds a server secret, and still echoes any other value as before.
func TestConfigWarningsNeverLogAServerSecret1065(t *testing.T) {
	const (
		redactedKey   = `"(redacted: holds the map.datafordeler.apiKey value)"`
		redactedToken = `"(redacted: holds the map.dhm.token value)"`
	)
	doc := `{"map": {` + srvKey + `, ` + srvToken + `},
		"timestamps": {"defaultMode": "` + dhmTestAPIKey + `", "timezone": "Europe/` + dhmTestToken + `", "formatPreset": " ` + dhmTestAPIKey + ` "},
		"kiosk": {"tiles": ["rate", "` + dhmTestAPIKey + `", "bogus"]},
		"moments": {"display": {"visibleCards": "` + dhmTestToken + `", "dwellSeconds": "slow"}},
		"regionGroups": [{"name": "g-` + dhmTestAPIKey + `", "codes": []}, {"name": "innocent-group", "codes": []}],
		"hashRegions": ["#` + dhmTestToken + `", "#` + dhmTestToken + `"],
		"regionPlacement": {"mode": "` + dhmTestAPIKey + `"}}`
	dir := t.TempDir()
	writeConfigFile(t, dir, "config.json", doc)
	var buf bytes.Buffer
	log.SetOutput(&buf)
	cfg, err := LoadConfig(dir)
	if err == nil {
		// Resolved at startup, after the load (main.go).
		cfg.RegionPlacementSettings()
	}
	log.SetOutput(os.Stderr)
	if err != nil {
		t.Fatal(err)
	}
	logged := buf.String()
	assertNoSecretIn(t, logged, "", dhmTestAPIKey, dhmTestToken)
	for _, want := range []string{
		`timestamps.defaultMode=` + redactedKey + ` is invalid`,
		`timestamps.timezone=` + redactedToken + ` is invalid`,
		`timestamps.formatPreset=` + redactedKey + ` is invalid`,
		`kiosk.tiles: unknown tile(s) [` + redactedKey + ` "bogus"] dropped`,
		`moments.display.visibleCards=` + strings.Trim(redactedToken, `"`) + ` is not a whole number`,
		`moments.display.dwellSeconds="slow" is not a whole number`,
		`dropping group ` + redactedKey + `: it lists no region code`,
		`dropping group "innocent-group": it lists no region code`,
		`duplicate hashRegions entry/entries ignored (first: ` + redactedToken + `)`,
		`regionPlacement.mode ` + redactedKey + ` is not heard or placed`,
	} {
		if !strings.Contains(logged, want) {
			t.Errorf("no warning %s in:\n%s", want, logged)
		}
	}
}
