package main

import (
	"math/rand"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Gaps in seconds between the 112 filter-4 discovery requests that one real
// fixed station's own observer heard in one day: a request every 300 s, many
// of them missed, a few seconds of jitter, three long silences.
const realStationGaps = "11700 2700 8399 300 300 300 300 300 600 303 597 300 300 1500 300 1200 300 600 600 300 600 600 900 1200 300 300 300 600 300 300 300 300 600 300 300 300 600 5700 2100 300 600 1200 300 600 300 300 300 1200 300 300 300 300 300 300 600 1500 300 600 600 600 900 300 1200 600 300 300 300 600 600 1500 300 1800 1500 900 300 300 900 600 600 599 301 299 600 600 300 300 1500 900 300 300 300 300 300 300 300 1200 600 300 300 300 300 300 300 300 300 300 300 300 300 301 599"

var fixedTestBase = time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)

func realStationTimes(t *testing.T) []time.Time {
	t.Helper()
	fields := strings.Fields(realStationGaps)
	out := []time.Time{fixedTestBase}
	at := fixedTestBase
	for _, f := range fields {
		s, err := strconv.Atoi(f)
		if err != nil {
			t.Fatal(err)
		}
		at = at.Add(time.Duration(s) * time.Second)
		out = append(out, at)
	}
	if len(out) != 112 {
		t.Fatalf("%d requests, want 112", len(out))
	}
	return out
}

// carTimes is a wardriving app asking every period for the given time,
// each request shifted by up to ±jitter (the phone's timer and the radio's
// wait for a free channel) and heard by the observer with probability heard.
func carTimes(rng *rand.Rand, start time.Time, period, jitter, length time.Duration, heard float64) []time.Time {
	var out []time.Time
	for at := time.Duration(0); at <= length; at += period {
		if rng.Float64() >= heard {
			continue
		}
		j := time.Duration((rng.Float64()*2 - 1) * float64(jitter))
		out = append(out, start.Add(at+j))
	}
	return out
}

func countTrue(in []bool) int {
	n := 0
	for _, v := range in {
		if v {
			n++
		}
	}
	return n
}

// The station the rule is made for: at least 95 % of its requests marked,
// and the interval found is its 300 s.
func TestFixedStationRealSeries(t *testing.T) {
	times := realStationTimes(t)
	in, interval := steadyRunMembers(times)
	if n := countTrue(in); n*100 < 95*len(times) {
		t.Errorf("marked %d of %d, want at least 95 %%", n, len(times))
	}
	if interval < 295*time.Second || interval > 305*time.Second {
		t.Errorf("interval = %v, want about 300 s", interval)
	}
}

// A car driving past the station's observer for an hour, with the same
// filter, must not hide the station, and must not be marked as a steady run
// of its own (that would mark most of its 50-80 requests). A car request
// that lands on the station's beat (within the tolerance) in one of its
// slots cannot be told apart by timing, so those may be marked: at most one
// per station slot of that hour.
func TestFixedStationRealSeriesWithCar(t *testing.T) {
	station := realStationTimes(t)
	for _, period := range []time.Duration{30 * time.Second, 37 * time.Second} {
		for seed := int64(1); seed <= 20; seed++ {
			rng := rand.New(rand.NewSource(seed))
			start := fixedTestBase.Add(12*time.Hour + time.Duration(rng.Int63n(int64(300*time.Second))))
			car := carTimes(rng, start, period, 5*time.Second, time.Hour, 0.6)
			all := append(append([]time.Time{}, station...), car...)
			sort.Slice(all, func(i, j int) bool { return all[i].Before(all[j]) })
			in, _ := steadyRunMembers(all)
			carSet := map[time.Time]bool{}
			for _, c := range car {
				carSet[c] = true
			}
			st, cr := 0, 0
			for i, ok := range in {
				if !ok {
					continue
				}
				if !carSet[all[i]] {
					st++
					continue
				}
				cr++
			}
			if st*100 < 95*len(station) {
				t.Errorf("period %v seed %d: station %d of %d marked, want at least 95 %%", period, seed, st, len(station))
			}
			if cr > 13 {
				t.Errorf("period %v seed %d: car %d of %d marked, want at most one per station slot (13)", period, seed, cr, len(car))
			}
		}
	}
}

// A run that starts with a missed request (a first gap of two intervals)
// is still one steady run.
func TestFixedStationStartsWithMissedRequest(t *testing.T) {
	times := []time.Time{fixedTestBase, fixedTestBase.Add(600 * time.Second)}
	for i := 1; i <= 48; i++ {
		times = append(times, fixedTestBase.Add(time.Duration(600+300*i)*time.Second))
	}
	in, _ := steadyRunMembers(times)
	if n := countTrue(in); n != len(times) {
		t.Errorf("marked %d of %d, want all", n, len(times))
	}
}

// One request from another source between two of the station's requests
// is skipped, it does not end the run.
func TestFixedStationOffBeatRequestSkipped(t *testing.T) {
	var times []time.Time
	for i := 0; i <= 48; i++ {
		times = append(times, fixedTestBase.Add(time.Duration(300*i)*time.Second))
		if i%6 == 3 {
			times = append(times, fixedTestBase.Add(time.Duration(300*i+97)*time.Second))
		}
	}
	st, cr := 0, 0
	in, _ := steadyRunMembers(times)
	for i, ok := range in {
		off := (times[i].Sub(fixedTestBase)/time.Second)%300 != 0
		if ok && off {
			cr++
		} else if ok {
			st++
		}
	}
	if st != 49 || cr != 0 {
		t.Errorf("station %d of 49 marked, off-beat %d marked; want 49 and 0", st, cr)
	}
}

// A wardriving car is not a fixed station: every 30 or 37 s with ±5 s of
// timing jitter, for 1 to 6 hours, 60 % of its requests heard by one
// observer. Timing is all the rule has: a car that asks as steadily as a
// station (±3 s or less) and stays in one observer's range for 3 hours or
// more is marked, because it has then hardly moved.
func TestFixedStationCarNotMarked(t *testing.T) {
	for _, period := range []time.Duration{30 * time.Second, 37 * time.Second} {
		for _, hours := range []int{1, 3, 6} {
			for seed := int64(1); seed <= 20; seed++ {
				rng := rand.New(rand.NewSource(seed*100 + int64(hours)))
				car := carTimes(rng, fixedTestBase, period, 5*time.Second, time.Duration(hours)*time.Hour, 0.6)
				in, _ := steadyRunMembers(car)
				if n := countTrue(in); n > 0 {
					t.Errorf("car every %v for %d h, seed %d: %d of %d marked, want 0", period, hours, seed, n, len(car))
				}
			}
		}
	}
}

// Purely random series of 50 to 100 requests over a day are (almost) never
// a fixed station.
func TestFixedStationRandomSeries(t *testing.T) {
	const series = 1000
	rng := rand.New(rand.NewSource(1643))
	hit := 0
	for s := 0; s < series; s++ {
		n := 50 + rng.Intn(51)
		times := make([]time.Time, n)
		for i := range times {
			times[i] = fixedTestBase.Add(time.Duration(rng.Int63n(int64(24 * time.Hour))))
		}
		sort.Slice(times, func(i, j int) bool { return times[i].Before(times[j]) })
		in, _ := steadyRunMembers(times)
		if countTrue(in) > 0 {
			hit++
		}
	}
	if hit*200 > series {
		t.Errorf("%d of %d random series had a steady run, want at most 0.5 %%", hit, series)
	}
	t.Logf("%d of %d random series had a steady run", hit, series)
}

// The rule stays fast for a busy observer: 5,000 requests (a station every
// 60 s plus a car) in well under the budget.
func TestFixedStationTime5000(t *testing.T) {
	times := fiveThousandRequests()
	start := time.Now()
	in, _ := steadyRunMembers(times)
	took := time.Since(start)
	n := countTrue(in)
	t.Logf("5000 requests: %v, %d marked", took, n)
	if n < 2800 {
		t.Errorf("%d marked, want most of the station's 3500", n)
	}
	if took > 200*time.Millisecond {
		t.Errorf("steadyRunMembers took %v for 5000 requests, want under 200 ms", took)
	}
}

func fiveThousandRequests() []time.Time {
	rng := rand.New(rand.NewSource(5000))
	var times []time.Time
	for i := 0; len(times) < 3500; i++ {
		times = append(times, fixedTestBase.Add(time.Duration(60*i)*time.Second+time.Duration(rng.Intn(3))*time.Second))
	}
	for len(times) < 5000 {
		times = append(times, fixedTestBase.Add(time.Duration(rng.Int63n(int64(3500*time.Minute)))))
	}
	sort.Slice(times, func(i, j int) bool { return times[i].Before(times[j]) })
	return times
}

func BenchmarkSteadyRunMembers5000(b *testing.B) {
	times := fiveThousandRequests()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		steadyRunMembers(times)
	}
}

// A car heard by the station's observer with the same filter, asking every
// 30 s for 2 hours after the station's 4 hours, gives far more gaps that
// agree with each other (30 s) than the station does (300 s), so 30 s is
// the first interval tried. The station must still be found, so more than
// one interval has to be tried (fixedStationCandidates), and the car, too
// short to be steady, stays unmarked (#1643 review N4).
func TestFixedStationCarOutnumbersStation(t *testing.T) {
	var station []time.Time
	for i := 0; i < 49; i++ { // every 300 s (±4 s) for 4 h
		jitter := time.Duration(i%3-1) * 4 * time.Second
		station = append(station, fixedTestBase.Add(time.Duration(i)*300*time.Second+jitter))
	}
	rng := rand.New(rand.NewSource(7))
	car := carTimes(rng, fixedTestBase.Add(6*time.Hour), 30*time.Second, 2*time.Second, 2*time.Hour, 0.9)
	all := append(append([]time.Time{}, station...), car...)
	sort.Slice(all, func(i, j int) bool { return all[i].Before(all[j]) })

	if c := intervalCandidates(all); len(c) == 0 || c[0] > 40*time.Second {
		t.Fatalf("intervalCandidates = %v, want the car's 30 s first (the case this test is for)", c)
	}
	in, interval := steadyRunMembers(all)
	carSet := map[time.Time]bool{}
	for _, c := range car {
		carSet[c] = true
	}
	st, cr := 0, 0
	for i, ok := range in {
		if ok && carSet[all[i]] {
			cr++
		} else if ok {
			st++
		}
	}
	if st != len(station) {
		t.Errorf("station %d of %d marked, want all", st, len(station))
	}
	if cr != 0 {
		t.Errorf("car %d of %d marked, want none", cr, len(car))
	}
	if interval < 295*time.Second || interval > 305*time.Second {
		t.Errorf("interval = %v, want about 300 s", interval)
	}
}
