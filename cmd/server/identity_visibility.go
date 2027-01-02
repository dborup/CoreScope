package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

// identityHidden is the shared visibility rule for a pubkey's identity on
// per-node views such as Reach: an identity is hidden when it is
// node-blacklisted, observer-blacklisted, or when any of its known names —
// node name or observer name — starts with a configured hidden-name prefix
// (#1181). pubkey may be any case.
func identityHidden(cfg *Config, pubkey string, names ...string) bool {
	if cfg == nil {
		return false
	}
	if cfg.IsBlacklisted(pubkey) || cfg.IsObserverBlacklisted(pubkey) {
		return true
	}
	for _, name := range names {
		if cfg.IsNameHidden(name) {
			return true
		}
	}
	return false
}

// identityHiddenNow is identityHidden for a list served from a cached pass
// (the digest's busiest list, the Areas lists, #2115): the names the pass
// saw, or a current name from a bulk lookup (hiddenIdentityNames, by
// lower-case key; nil: none hidden). So a rename to a hidden name is
// answered at once, without a new pass.
func identityHiddenNow(cfg *Config, current map[string][]string, pubkey string, names ...string) bool {
	return identityHidden(cfg, pubkey, names...) || identityHidden(cfg, pubkey, current[strings.ToLower(pubkey)]...)
}

// hiddenPrefixesForClient is the /api/config/client hiddenNamePrefixes
// list: the enforced prefixes, never nil, so the JSON is [] rather than null.
func hiddenPrefixesForClient(cfg *Config) []string {
	if p := cfg.EnforcedHiddenNamePrefixes(); p != nil {
		return p
	}
	return []string{}
}

// hiddenNamesSQL builds the lookup for a JSON array (?1) of lower-case
// pubkeys that returns only names starting with one of the n hidden-name
// prefixes bound as ?2..?n+1 — normally no rows at all, so a Reach serve does
// not scan a row per listed identity. The prefix test is inlined per prefix
// (usually one) and compares bytes (substr/length on BLOB), i.e. exactly
// strings.HasPrefix as IsNameHidden applies it; NULL names never match.
//   - nodes and inactive_nodes: keys are lower-case (the ingestor normalises
//     them), so the primary-key index is used per pubkey. inactive_nodes holds
//     nodes aged out of `nodes`, whose adverts can still sit in a Reach window.
//     Its row is never removed when a node returns, so an inactive name only
//     counts while the pubkey has no nodes row with a name — a current name
//     supersedes it; a nameless return (stored as an empty name) does not.
//   - observers: ids arrive raw from the MQTT topic in any case, so they are
//     matched case-insensitively; the cheap prefix test runs first.
func hiddenNamesSQL(n int, withInactive bool) string {
	return hiddenNodeNamesSQL(n, withInactive) + `
	UNION ALL
	SELECT o.id, o.name, '' FROM observers o WHERE ` + hiddenPrefixMatchSQL("o.name", n, 2) + ` AND lower(o.id) IN (SELECT value FROM json_each(?1))`
}

// hiddenNodeNamesSQL is hiddenNamesSQL's node part: the names of the nodes
// rows (and, withInactive, of the inactive_nodes rows) alone.
func hiddenNodeNamesSQL(n int, withInactive bool) string {
	match := func(col string) string { return hiddenPrefixMatchSQL(col, n, 2) }
	// One pass over the keys: the nodes row and, when present, the
	// inactive_nodes row are joined by primary key; the inactive name is only
	// returned while the node has no named row.
	if !withInactive {
		return `SELECT j.value, COALESCE(n.name, ''), '' FROM json_each(?1) j
	LEFT JOIN nodes n ON n.public_key = j.value
	WHERE ` + match("n.name")
	}
	return `SELECT j.value, COALESCE(n.name, ''),
	       CASE WHEN COALESCE(n.name, '') = '' THEN COALESCE(i.name, '') ELSE '' END
	FROM json_each(?1) j
	LEFT JOIN nodes n ON n.public_key = j.value
	LEFT JOIN inactive_nodes i ON i.public_key = j.value
	WHERE ` + match("n.name") + ` OR (COALESCE(n.name, '') = '' AND ` + match("i.name") + `)`
}

// currentNodeNamesSQL is the lookup for rules that read a node's stored
// name only (nodeListHidden, and the relay lists of the DAGI pass, #2115):
// the nodes rows, no inactive or observer name.
func currentNodeNamesSQL(n int, _ bool) string { return hiddenNodeNamesSQL(n, false) }

// hiddenNamesPrefixFirstSQL is the same rule for a large set of candidates.
// Reading names in a scan before testing membership avoids two indexed
// lookups for each quiet candidate. Unary + keeps the membership condition
// from driving an index lookup without changing the text key. The key set
// bounds returned rows; the caller's context bounds the scans' lifetime.
func hiddenNamesPrefixFirstSQL(n int, withInactive bool) string {
	match := func(col string) string { return hiddenPrefixMatchSQL(col, n, 2) }
	q := `WITH keys(key) AS (SELECT value FROM json_each(?1))
	SELECT n.public_key, n.name, '' FROM nodes n
	WHERE ` + match("n.name") + ` AND +n.public_key IN (SELECT key FROM keys)`
	if withInactive {
		q += `
	UNION ALL
	SELECT i.public_key, '', i.name FROM inactive_nodes i
	WHERE ` + match("i.name") + ` AND +i.public_key IN (SELECT key FROM keys)
	AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.public_key = i.public_key AND COALESCE(n.name, '') != '')`
	}
	return q + `
	UNION ALL
	SELECT o.id, o.name, '' FROM observers o WHERE ` + match("o.name") + ` AND lower(o.id) IN (SELECT key FROM keys)`
}

// hiddenPrefixMatchSQL is the byte-wise prefix test of col against the n
// hidden-name prefixes bound as ?first..?first+n-1: exactly strings.HasPrefix
// as IsNameHidden applies it; a NULL name never matches.
func hiddenPrefixMatchSQL(col string, n, first int) string {
	terms := make([]string, n)
	for i := range terms {
		terms[i] = fmt.Sprintf("substr(CAST(%s AS BLOB), 1, length(CAST(?%d AS BLOB))) = CAST(?%d AS BLOB)", col, first+i, first+i)
	}
	return "(" + strings.Join(terms, " OR ") + ")"
}

// hiddenNameKeysSQL is hiddenNamesSQL without a key list (#1023): every key
// whose current node, inactive-node or observer name starts with one of the
// n prefixes bound as ?1..?n, by one scan of those tables (a few thousand
// rows). The inactive name counts only while the key has no named nodes
// row, as in hiddenNamesSQL. Keys come back in stored case.
func hiddenNameKeysSQL(n int, withInactive bool) string {
	match := func(col string) string { return hiddenPrefixMatchSQL(col, n, 1) }
	q := `SELECT n.public_key FROM nodes n WHERE ` + match("n.name")
	if withInactive {
		q += `
	UNION ALL
	SELECT i.public_key FROM inactive_nodes i LEFT JOIN nodes n ON n.public_key = i.public_key
	WHERE COALESCE(n.name, '') = '' AND ` + match("i.name")
	}
	return q + `
	UNION ALL
	SELECT o.id FROM observers o WHERE ` + match("o.name")
}

// hiddenIdentityNames returns, keyed by lowercase pubkey, the current names of
// the given pubkeys that start with a hidden-name prefix: node, inactive-node
// (see above) and observer names, read live from the DB in one bulk query (no
// per-pubkey lookups). A rename into a hidden prefix therefore takes effect
// on the next request, cached response or not. Returns (nil, nil) when no
// hidden-name prefix is configured: names cannot hide anything then.
func (s *Server) hiddenIdentityNames(ctx context.Context, pubkeys []string) (map[string][]string, error) {
	if len(pubkeys) == 0 {
		return nil, nil
	}
	return s.lookupHiddenIdentityNames(ctx, pubkeys)
}

// lookupHiddenIdentityNames is hiddenIdentityNames without the shortcut for
// an empty key set: with hidden-name prefixes configured it always runs the
// query. Callers whose key set depends on whether a requested identity
// exists (Route Patterns, #410) use it, so the work a request does does not
// tell a hidden identity apart from one that matches nothing.
func (s *Server) lookupHiddenIdentityNames(ctx context.Context, pubkeys []string) (map[string][]string, error) {
	return s.lookupHiddenIdentityNamesWith(ctx, pubkeys, hiddenNamesSQL)
}

func (s *Server) lookupHiddenIdentityNamesWith(ctx context.Context, pubkeys []string, nameQuery func(int, bool) string) (map[string][]string, error) {
	prefixes := s.cfg.EnforcedHiddenNamePrefixes()
	if len(prefixes) == 0 {
		return nil, nil
	}
	if s.db == nil || s.db.conn == nil {
		return nil, fmt.Errorf("identity names: no database")
	}
	seen := make(map[string]bool, len(pubkeys))
	keys := make([]string, 0, len(pubkeys))
	for _, pk := range pubkeys {
		pk = strings.ToLower(pk)
		if pk != "" && !seen[pk] {
			seen[pk] = true
			keys = append(keys, pk)
		}
	}
	keysArg, err := json.Marshal(keys)
	if err != nil {
		return nil, err
	}
	hasInactive, err := s.hasInactiveNodesTable(ctx)
	if err != nil {
		return nil, fmt.Errorf("identity names: %w", err)
	}
	args := make([]interface{}, 0, 1+len(prefixes))
	args = append(args, string(keysArg))
	for _, p := range prefixes {
		args = append(args, p)
	}
	if s.db.identityNamesQueryHook != nil {
		s.db.identityNamesQueryHook(keys)
	}
	rows, err := s.db.conn.QueryContext(ctx, nameQuery(len(prefixes), hasInactive), args...)
	if err != nil {
		return nil, fmt.Errorf("identity names: %w", err)
	}
	defer rows.Close()
	out := make(map[string][]string)
	for rows.Next() {
		var pk, name, inactiveName string
		if err := rows.Scan(&pk, &name, &inactiveName); err != nil {
			return nil, fmt.Errorf("identity names: %w", err)
		}
		pk = strings.ToLower(pk)
		for _, nm := range []string{name, inactiveName} {
			if nm != "" {
				out[pk] = append(out[pk], nm) // callers confirm with IsNameHidden
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("identity names: %w", err)
	}
	return out, nil
}

// hasInactiveNodesTable reports whether inactive_nodes exists. Production
// schemas always have it (dbschema.AssertReady); minimal DBs may not. A
// positive answer is cached — tables are never dropped at runtime — while a
// negative one is re-probed so a table created later is picked up.
func (s *Server) hasInactiveNodesTable(ctx context.Context) (bool, error) {
	if s.reach.inactiveNodesTable.Load() {
		return true, nil
	}
	var n int
	err := s.db.conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'inactive_nodes'`).Scan(&n)
	if err != nil {
		return false, err
	}
	if n > 0 {
		s.reach.inactiveNodesTable.Store(true)
	}
	return n > 0, nil
}

// isIdentityHidden applies identityHidden to one pubkey with its live names.
// A failed name lookup is returned as an error so callers fail closed.
func (s *Server) isIdentityHidden(ctx context.Context, pubkey string) (bool, error) {
	if identityHidden(s.cfg, pubkey) {
		return true, nil
	}
	names, err := s.hiddenIdentityNames(ctx, []string{pubkey})
	if err != nil {
		return false, err
	}
	return identityHidden(s.cfg, pubkey, names[strings.ToLower(pubkey)]...), nil
}
