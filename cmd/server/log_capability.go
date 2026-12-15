package main

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

// capTag is what a log line prints in place of a capability id (#1317): a
// claim, photo, channel proposal or sign-in request id is the key to its
// status route (and, for a claim, to its photo upload), so the id itself
// never reaches the server log. The tag is the first 8 hex characters of
// the id's SHA-256: stable, so the lines of one request still group, and
// far too short to lead back to the id.
func capTag(id string) string {
	sum := sha256.Sum256([]byte(id))
	return "id:" + hex.EncodeToString(sum[:4])
}

// capErr is err's text with every copy of id replaced by capTag(id). Queue
// and photo errors name their files, and the file names hold the id.
func capErr(err error, id string) string {
	if err == nil {
		return "<nil>"
	}
	if id == "" {
		return err.Error()
	}
	return strings.ReplaceAll(err.Error(), id, capTag(id))
}
