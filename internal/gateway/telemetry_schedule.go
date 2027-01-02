package gateway

import "time"

// How often a repeater is asked for its telemetry: the rules the ingestor's
// runner schedules by and the server shows, kept here once.

// TelemetryRunTick is how often the ingestor's telemetry runner looks for
// due work. It sends at most one command per repeater a tick, and the
// observer spacing (Limits.ObserverSpacing) keeps a second one through the
// same observer for a later tick. Fixed, not a setting.
const TelemetryRunTick = 30 * time.Second

// TelemetryNextTurnAt is when a repeater's next turn is due: every
// (Config.TelemetryEvery) after its last turn, lastTry (Unix seconds). 0
// when it was never asked: due at the next tick. The runner sends a due turn
// on the first tick at or after that time, if the budget allows.
func TelemetryNextTurnAt(lastTry int64, every time.Duration) int64 {
	if lastTry == 0 {
		return 0
	}
	return lastTry + int64(every/time.Second)
}

// TelemetryFollowUpAfter is the earliest turn a follow-up asked at at may
// follow: its every after that, less half the turns' interval for the
// ticks' drift (each turn comes up to a tick after its time).
func TelemetryFollowUpAfter(at int64, every, interval time.Duration) int64 {
	return at + int64((every-interval/2)/time.Second)
}

// TelemetryFollowUpNext estimates when a follow-up last asked at at (0:
// never) goes next, as the runner's rule has it: on the tick after an
// answered turn that is not before TelemetryFollowUpAfter, and never twice
// after one turn. lastTry is the last turn (0: none yet), nextTurn the next
// (TelemetryNextTurnAt) and answered whether the last turn got its answer.
// It returns lastTry when the follow-up goes on the next tick, and 0 before
// the first turn. Later turns are taken as answered and every interval
// apart; the follow-ups due after one turn go one a tick, so each may come
// a few ticks later.
func TelemetryFollowUpNext(at, lastTry, nextTurn int64, answered bool, every, interval time.Duration) int64 {
	if lastTry == 0 {
		return 0
	}
	after := TelemetryFollowUpAfter(at, every, interval)
	if at == 0 || (at < lastTry && lastTry >= after) {
		if answered {
			return lastTry
		}
		return nextTurn
	}
	t := nextTurn
	if step := int64(interval / time.Second); t < after && step > 0 {
		t += (after - t + step - 1) / step * step
	}
	return t
}

// LogKindTelemetry is the gateway_log kind of the telemetry runner's own
// commands: they count against telemetry's budget, not an account's.
const LogKindTelemetry = "telemetry"

// SQLTelemetrySpendByObserver counts the telemetry requests that went
// through one observer since a time, as the runner's budget counts them:
// its commands published through the observer and the flooded requests
// it sent there. Args: observer, since, LogKindTelemetry, observer, since
// (the observer key as stored, upper case; since in Unix seconds). Both
// parts read an index on (observer, time).
const SQLTelemetrySpendByObserver = `SELECT
	(SELECT COUNT(*) FROM gateway_log WHERE observer = ? AND published_at >= ? AND kind = ?) +
	(SELECT COUNT(*) FROM gateway_telemetry_floods WHERE observer = ? AND at >= ?)`

// SQLTelemetrySharedSpendByObserver counts the part of
// SQLTelemetrySpendByObserver marked shared: requests for a row whose
// account did not own the observer when they went out, and their answers
// by flood. The same args and indexes; the mark is read on the rows the
// index finds (at most the observer's hour).
const SQLTelemetrySharedSpendByObserver = `SELECT
	(SELECT COUNT(*) FROM gateway_log WHERE observer = ? AND published_at >= ? AND kind = ? AND shared = 1) +
	(SELECT COUNT(*) FROM gateway_telemetry_floods WHERE observer = ? AND at >= ? AND shared = 1)`
