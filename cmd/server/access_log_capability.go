package main

// #1297 — capability ids in request paths. Some routes carry a capability
// in a path segment: whoever holds the request id of a sign-in, an account
// change, a companion add, a link code, a claim or a channel proposal, or
// the id of a station photo, can act on it while it is valid. Such a route
// is marked where it is registered, by registering capability(handler),
// and the access log walks the router for that mark (capabilityPaths), so
// the router's own table is the one list: a capability route cannot be
// registered without the log knowing it, as long as it carries the mark.
// What carries a capability is decided per route, not by parameter name:
// TestCapabilityRoutesAreMarked checks every route with a path parameter
// against two reviewed lists, capabilityRoutes (must carry the mark) and
// publicParamRoutes (must not, with the reason), so a new {…} route fails
// until someone puts it in one of them.
//
// The log replaces every {variable} segment of a marked route's path with
// REDACTED, in the URI and the Referer alike. It matches the path the way
// mux does, segment by segment, with the static routes registered before
// a marked one taking precedence (POST /api/account/login/challenge is
// that route, not a sign-in id). It matches the path mux routes, not the
// raw one: percent-decoded and cleaned (routedPath), so that
// /api/%61ccount/login/<id> or /api/account/./login/<id> is redacted too.
// The handlers never pay for it: the match runs on the access log's writer
// goroutine, allocates nothing for an ordinary path, and the redacted
// string is the one allocation for a capability line (two when the path
// had to be decoded or cleaned).

import (
	"net/http"
	"net/url"
	"path"
	"strings"

	"github.com/gorilla/mux"
)

// capabilityHandler marks a route whose path carries a capability.
type capabilityHandler struct{ http.Handler }

// capability marks the route it is registered on as one whose path carries
// a capability, so the access log redacts its variable segments.
func capability(h http.Handler) http.Handler { return capabilityHandler{h} }

// capabilityVar stands for a {variable} segment in capabilityPath.segs. No
// literal segment is "{}": mux parses braces as a variable.
const capabilityVar = "{}"

// capabilityPath is a marked route's path template split at '/': a literal
// segment (the last is "" when the template ends in '/'), or capabilityVar
// for a {variable} one.
type capabilityPath struct {
	segs []string
	// prefix is the literal start of the template, up to its first
	// variable segment: most paths fail on it with one comparison.
	prefix string
	// static are the variable-free paths registered before this route that
	// it would also match; mux routes those to their own handlers.
	static []string
}

// capabilityPaths returns the marked routes of router, in registration
// order.
func capabilityPaths(router *mux.Router) []capabilityPath {
	if router == nil {
		return nil
	}
	var static []string
	var out []capabilityPath
	router.Walk(func(route *mux.Route, _ *mux.Router, _ []*mux.Route) error {
		tmpl, err := route.GetPathTemplate()
		if err != nil || !strings.HasPrefix(tmpl, "/") {
			return nil
		}
		if _, marked := route.GetHandler().(capabilityHandler); !marked {
			if !strings.Contains(tmpl, "{") {
				static = append(static, tmpl)
			}
			return nil
		}
		c := capabilityPath{segs: strings.Split(tmpl[1:], "/"), prefix: tmpl}
		if i := strings.IndexByte(tmpl, '{'); i >= 0 {
			c.prefix = tmpl[:i]
		}
		for i, s := range c.segs {
			if strings.Contains(s, "{") {
				c.segs[i] = capabilityVar
			}
		}
		for _, p := range static {
			if c.match(p) {
				c.static = append(c.static, p)
			}
		}
		out = append(out, c)
		return nil
	})
	return out
}

// match reports whether path has the route's segments: each literal one as
// is, each variable one non-empty.
func (c capabilityPath) match(path string) bool {
	if !strings.HasPrefix(path, c.prefix) {
		return false
	}
	for _, seg := range c.segs {
		if len(path) == 0 || path[0] != '/' {
			return false
		}
		path = path[1:]
		n := strings.IndexByte(path, '/')
		if n < 0 {
			n = len(path)
		}
		if seg == capabilityVar && n == 0 || seg != capabilityVar && path[:n] != seg {
			return false
		}
		path = path[n:]
	}
	return path == ""
}

// redactCapabilityPath replaces the variable segments of s's path (s is a
// request URI or a Referer URL) with REDACTED when the path is that of a
// marked route; anything else is returned as is, without allocating.
func redactCapabilityPath(s string, routes []capabilityPath) string {
	start, end := uriPath(s)
	if len(routes) == 0 || start == end {
		return s
	}
	path := routedPath(s[start:end])
	if !strings.HasPrefix(path, "/api/") {
		return s // every capability route is an /api one (the guard test checks)
	}
	for _, c := range routes {
		if !c.match(path) || c.isStatic(path) {
			continue
		}
		var b strings.Builder
		b.Grow(len(s) + len(c.segs)*len(accessLogRedacted))
		b.WriteString(s[:start])
		rest := path
		for _, seg := range c.segs {
			rest = rest[1:]
			n := strings.IndexByte(rest, '/')
			if n < 0 {
				n = len(rest)
			}
			b.WriteByte('/')
			if seg == capabilityVar {
				b.WriteString(accessLogRedacted)
			} else {
				b.WriteString(seg)
			}
			rest = rest[n:]
		}
		b.WriteString(s[end:])
		return b.String()
	}
	return s
}

// routedPath returns the path mux routes when p is a request's path: the
// percent-decoded one (URL.Path; the router does not UseEncodedPath), and
// cleaned as mux's cleanPath does (mux redirects an unclean path to that
// one, and the redirect's line would carry the id; a trailing '/' stays).
// p itself, without allocating, when it needs neither, which is every
// ordinary request; p as is when it does not decode (net/http answers 400
// to such a request).
func routedPath(p string) string {
	if strings.IndexByte(p, '%') >= 0 {
		d, err := url.PathUnescape(p)
		if err != nil {
			return p
		}
		p = d
	}
	if p == "" || p[0] != '/' || isCleanPath(p) {
		return p
	}
	c := path.Clean(p)
	if p[len(p)-1] == '/' && c != "/" {
		c += "/"
	}
	return c
}

// isCleanPath reports whether cleanPath leaves p, a path that starts with
// '/', as is: no empty segment but a trailing one, no "." or "..". One scan
// of p, cheaper than path.Clean on the ordinary path every line has.
func isCleanPath(p string) bool {
	for i := 1; i <= len(p); {
		k := strings.IndexByte(p[i:], '/')
		if k < 0 {
			k = len(p) - i
		}
		seg := p[i : i+k]
		if seg == "." || seg == ".." || seg == "" && i+k < len(p) {
			return false
		}
		i += k + 1
	}
	return true
}

func (c capabilityPath) isStatic(path string) bool {
	for _, p := range c.static {
		if p == path {
			return true
		}
	}
	return false
}

// uriPath returns the bounds of the path in a request URI in origin form
// (/path?q) or in an absolute URL (scheme://host/path?q#f); empty when
// there is none.
func uriPath(s string) (start, end int) {
	if !strings.HasPrefix(s, "/") {
		i := strings.Index(s, "://")
		if i < 0 {
			return 0, 0
		}
		j := strings.IndexAny(s[i+3:], "/?#")
		if j < 0 || s[i+3+j] != '/' {
			return 0, 0
		}
		start = i + 3 + j
	}
	end = len(s)
	if k := strings.IndexAny(s[start:], "?#"); k >= 0 {
		end = start + k
	}
	return start, end
}
