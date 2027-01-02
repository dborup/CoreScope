package main

// Issue #2114 part 2: Analytics › Overview draws four values of the
// topology answer (unique nodes, average and longest hop count, the hop
// distribution) and none of its lists, which are most of its megabytes.
// ?view=summary returns only those, taken from the same cached and filtered
// result as the whole answer, so the numbers are the same; the Topology tab
// still asks for the whole answer when it is opened.

// topologySummary is the Overview's part of /api/analytics/topology. The
// values are the store's own (shared, never modified).
type topologySummary struct {
	UniqueNodes     interface{} `json:"uniqueNodes"`
	AvgHops         interface{} `json:"avgHops"`
	MaxHops         interface{} `json:"maxHops"`
	HopDistribution interface{} `json:"hopDistribution"`
}

// topologySummaryOf picks the summary from a topology answer. O(1).
func topologySummaryOf(data jsonObject) topologySummary {
	return topologySummary{
		UniqueNodes:     data["uniqueNodes"],
		AvgHops:         data["avgHops"],
		MaxHops:         data["maxHops"],
		HopDistribution: data["hopDistribution"],
	}
}
