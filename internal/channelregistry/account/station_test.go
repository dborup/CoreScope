package account

import (
	"strings"
	"testing"
	"time"

	"github.com/meshcore-analyzer/channelregistry/antennaclaim"
)

// #1018 M2d — station data through links: the shared command rules.

func TestStation1018_ValidCommand(t *testing.T) {
	h := 12.5
	gain := 6.0
	for name, e := range map[string]*antennaclaim.Edit{
		"height":        {HeightM: &h},
		"clear height":  {Clear: true},
		"details":       {Details: &antennaclaim.DetailsInput{StationDetails: antennaclaim.StationDetails{AntennaType: "omni", GainDBi: &gain}}},
		"clear details": {ClearDetails: true},
		"both":          {HeightM: &h, ClearDetails: true},
	} {
		c := lnkCmd(OpStationSet)
		c.Station = e
		if err := c.Validate(); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestStation1018_InvalidCommands(t *testing.T) {
	h, bad := 12.5, 100.5
	for name, mod := range map[string]func(*Command){
		"no station":       func(c *Command) { c.Station = nil },
		"no part":          func(c *Command) { c.Station = &antennaclaim.Edit{} },
		"height and clear": func(c *Command) { c.Station = &antennaclaim.Edit{HeightM: &h, Clear: true} },
		"height too high":  func(c *Command) { c.Station = &antennaclaim.Edit{HeightM: &bad} },
		"bad details": func(c *Command) {
			c.Station = &antennaclaim.Edit{Details: &antennaclaim.DetailsInput{StationDetails: antennaclaim.StationDetails{AntennaType: "dish"}}}
		},
		"details and clear": func(c *Command) {
			c.Station = &antennaclaim.Edit{ClearDetails: true, Details: &antennaclaim.DetailsInput{StationDetails: antennaclaim.StationDetails{AntennaType: "omni"}}}
		},
		"no pubkey":   func(c *Command) { c.PubKey = "" },
		"no account":  func(c *Command) { c.AccountID, c.Gen = "", 0 },
		"with a link": func(c *Command) { c.LinkID = lnkLink },
		"with a code": func(c *Command) { c.Code = "3HQ7ZB" },
		"station on a leave": func(c *Command) {
			c.Op = OpLeave
		},
	} {
		c := lnkCmd(OpStationSet)
		mod(&c)
		if c.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// probationHours: unset is the default (off), 0 is off, a value in range
// turns it on, out of range is the default.
func TestStation1018_ProbationLimit(t *testing.T) {
	zero, ten, huge, neg := 0, 10, MaxProbationHours+1, -1
	for _, c := range []struct {
		in   *int
		want time.Duration
	}{
		{nil, 0},
		{&zero, 0},
		{&ten, 10 * time.Hour},
		{&huge, 0},
		{&neg, 0},
	} {
		if got := (&Config{ProbationHours: c.in}).Limits().Probation; got != c.want {
			t.Errorf("probationHours %v: %v, want %v", c.in, got, c.want)
		}
	}
	if DefaultProbationHours != 0 {
		t.Errorf("DefaultProbationHours = %d, want 0 (off)", DefaultProbationHours)
	}
	if got := (*Config)(nil).Limits().Probation; got != 0 {
		t.Errorf("nil config: %v", got)
	}
}

func TestStation1018_ReviewClaimID(t *testing.T) {
	id := strings.Repeat("ab", 16)
	r := ReviewClaimID(id)
	if len(r) != 32 || r == id || ReviewClaimID(id) != r || ReviewClaimID(strings.Repeat("cd", 16)) == r {
		t.Fatalf("review id %q", r)
	}
}
