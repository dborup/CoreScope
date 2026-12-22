package main

import (
	"database/sql"

	"github.com/meshcore-analyzer/lora"
)

// #1371: every path that reads an observation's signal from SQLite reads it
// as measured, with the rule in internal/lora signal.go. The ingestor stores
// new rows that way; rows written before keep their raw values (the server is
// read-only and rewrites nothing), so a companion's wrapped RSSI byte, a 0/0
// pair or a TX report with a signal can still be in the table.
//
// A row whose SNR is 0 and whose RSSI is missing stays a 0 dB reading: an old
// row cannot tell a measured 0 dB from an empty one without the RSSI.

// snrMeasured reports whether an observation's stored SNR is a reading,
// without allocating.
func snrMeasured(snr, rssi sql.NullFloat64, direction string) bool {
	return snr.Valid && !lora.IsTXReport(direction) && lora.SNRMeasured(snr.Float64, rssi.Float64, rssi.Valid)
}

// obsSNR returns an observation's SNR as measured, nil when it is no reading.
func obsSNR(snr, rssi sql.NullFloat64, direction string) *float64 {
	if !snrMeasured(snr, rssi, direction) {
		return nil
	}
	v := snr.Float64
	return &v
}

// obsRSSI returns an observation's RSSI in dBm, nil when it is no reading.
func obsRSSI(rssi sql.NullFloat64, direction string) *float64 {
	if !rssi.Valid || lora.IsTXReport(direction) {
		return nil
	}
	v, ok := lora.MeasuredRSSI(rssi.Float64)
	if !ok {
		return nil
	}
	return &v
}

// measuredSNR is obsSNR as a NullFloat64, for code that passes the scanned
// value on.
func measuredSNR(snr, rssi sql.NullFloat64, direction string) sql.NullFloat64 {
	if p := obsSNR(snr, rssi, direction); p != nil {
		return sql.NullFloat64{Float64: *p, Valid: true}
	}
	return sql.NullFloat64{}
}

// measuredRSSI is obsRSSI as a NullFloat64.
func measuredRSSI(rssi sql.NullFloat64, direction string) sql.NullFloat64 {
	if p := obsRSSI(rssi, direction); p != nil {
		return sql.NullFloat64{Float64: *p, Valid: true}
	}
	return sql.NullFloat64{}
}

// measuredSNRSQL and measuredRSSISQL are obsSNR and obsRSSI as SQL
// expressions for aggregates over observations aliased p ("o." or ""):
// TestSignalSQLMatchesGo1371 holds them to the Go rule.
func measuredSNRSQL(p string) string {
	return "(CASE WHEN lower(" + p + "direction) = 'tx' OR (" + p + "snr = 0 AND " + p + "rssi = 0) THEN NULL ELSE " + p + "snr END)"
}

func measuredRSSISQL(p string) string {
	return "(CASE WHEN lower(" + p + "direction) = 'tx' OR " + p + "rssi = 0 THEN NULL" +
		" WHEN " + p + "rssi >= 1 AND " + p + "rssi <= 127 AND " + p + "rssi = CAST(" + p + "rssi AS INTEGER) THEN " + p + "rssi - 256" +
		" ELSE " + p + "rssi END)"
}
