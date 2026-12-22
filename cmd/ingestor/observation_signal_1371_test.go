package main

import (
	"database/sql"
	"fmt"
	"testing"
)

// #1371: the ingestor stores an observation's signal as measured
// (internal/lora signal.go): a companion's wrapped RSSI byte as dBm, RSSI 0
// as no reading, the SNR of a 0/0 pair as no reading, and no signal on a TX
// report.

func f64(v float64) *float64 { return &v }

type storedSignal1371 struct{ snr, rssi sql.NullFloat64 }

func readSignal1371(t *testing.T, s *Store, hash string) storedSignal1371 {
	t.Helper()
	var got storedSignal1371
	err := s.db.QueryRow(`SELECT o.snr, o.rssi FROM observations o JOIN transmissions t ON t.id = o.transmission_id WHERE t.hash = ?`, hash).
		Scan(&got.snr, &got.rssi)
	if err != nil {
		t.Fatalf("%s: %v", hash, err)
	}
	return got
}

func nullEq1371(n sql.NullFloat64, want *float64) bool {
	if want == nil {
		return !n.Valid
	}
	return n.Valid && n.Float64 == *want
}

func TestInsertTransmissionNormalizesSignal1371(t *testing.T) {
	s := newTestStore(t)
	tx := "tx"
	rx := "rx"
	cases := []struct {
		name              string
		dir               *string
		snr, rssi         *float64
		wantSNR, wantRSSI *float64
	}{
		{"plain", nil, f64(6.5), f64(-91), f64(6.5), f64(-91)},
		{"wrapped", nil, f64(-14.25), f64(119), f64(-14.25), f64(-137)},
		{"wrapped edge", &rx, f64(-15), f64(127), f64(-15), f64(-129)},
		{"lowest unwrapped", nil, f64(-12), f64(-128), f64(-12), f64(-128)},
		{"0/0", nil, f64(0), f64(0), nil, nil},
		{"RSSI 0, real SNR", nil, f64(-3.5), f64(0), f64(-3.5), nil},
		{"SNR 0, real RSSI", nil, f64(0), f64(-104), f64(0), f64(-104)},
		{"SNR 0, no RSSI", nil, f64(0), nil, f64(0), nil},
		{"RSSI only", nil, nil, f64(122), nil, f64(-134)},
		{"not a byte", nil, f64(1), f64(200), f64(1), f64(200)},
		{"TX report", &tx, f64(9), f64(-40), nil, nil},
		{"none", nil, nil, nil, nil, nil},
	}
	for i, c := range cases {
		hash := fmt.Sprintf("sig1371-%02d", i)
		snrIn, rssiIn := c.snr, c.rssi
		var snrVal, rssiVal float64
		if snrIn != nil {
			snrVal = *snrIn
		}
		if rssiIn != nil {
			rssiVal = *rssiIn
		}
		data := &PacketData{Hash: hash, RawHex: "1100", PayloadType: 5, RouteType: 1, ObserverID: "obs1371",
			Timestamp: "2026-12-20T10:00:00Z", PathJSON: "[]", DecodedJSON: `{}`, Direction: c.dir, SNR: c.snr, RSSI: c.rssi}
		if _, err := s.InsertTransmission(data); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		got := readSignal1371(t, s, hash)
		if !nullEq1371(got.snr, c.wantSNR) || !nullEq1371(got.rssi, c.wantRSSI) {
			t.Errorf("%s: stored snr=%v rssi=%v, want %v %v", c.name, got.snr, got.rssi, ptrStr1371(c.wantSNR), ptrStr1371(c.wantRSSI))
		}
		// The caller's PacketData is not changed.
		if data.SNR != snrIn || data.RSSI != rssiIn || (snrIn != nil && *snrIn != snrVal) || (rssiIn != nil && *rssiIn != rssiVal) {
			t.Errorf("%s: InsertTransmission changed the caller's signal", c.name)
		}
	}
}

func ptrStr1371(p *float64) string {
	if p == nil {
		return "NULL"
	}
	return fmt.Sprint(*p)
}

// The MQTT formats already accepted (SNR/snr, RSSI/rssi, numbers or strings
// with a unit) reach the same rule.
func TestHandleMessageSignalFormats1371(t *testing.T) {
	cases := []struct {
		name, fields      string
		wantSNR, wantRSSI *float64
	}{
		{"upper case numbers", `"SNR":-11.5,"RSSI":121`, f64(-11.5), f64(-135)},
		{"lower case numbers", `"snr":0,"rssi":0`, nil, nil},
		{"strings with units", `"SNR":"0 dB","RSSI":"-99 dBm"`, f64(0), f64(-99)},
		{"string wrapped", `"snr":"-9.75","rssi":"119"`, f64(-9.75), f64(-137)},
	}
	raws := []string{
		"0A00D69FD7A5A7475DB07337749AE61FA53A4788E976",
		"0A00D69FD7A5A7475DB07337749AE61FA53A4788E977",
		"0A00D69FD7A5A7475DB07337749AE61FA53A4788E978",
		"0A00D69FD7A5A7475DB07337749AE61FA53A4788E979",
	}
	for i, c := range cases {
		s := newTestStore(t)
		payload := []byte(`{"raw":"` + raws[i] + `",` + c.fields + `}`)
		handleMessage(s, "test", MQTTSource{Name: "test"}, &mockMessage{topic: "meshcore/SJC/obs1/packets", payload: payload}, nil, nil, &Config{})
		var got storedSignal1371
		if err := s.db.QueryRow(`SELECT snr, rssi FROM observations`).Scan(&got.snr, &got.rssi); err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if !nullEq1371(got.snr, c.wantSNR) || !nullEq1371(got.rssi, c.wantRSSI) {
			t.Errorf("%s: stored snr=%v rssi=%v, want %v %v", c.name, got.snr, got.rssi, ptrStr1371(c.wantSNR), ptrStr1371(c.wantRSSI))
		}
	}
}

// observer_daily reads stored rows, including ones written before ingest
// normalized them: the SNR of a 0/0 pair and of a TX report is no reading,
// an SNR of 0 next to a real RSSI is one. The observation still counts.
func TestObserverDailyLegacySignal1371(t *testing.T) {
	f := newODFixture(t)
	a := f.observer(odKeyA)
	at := "2026-12-14T10:00:00Z"
	add := func(min int, snr, rssi any, dir any) {
		f.seq++
		res := f.exec(`INSERT INTO transmissions (raw_hex, hash, first_seen, route_type, payload_type) VALUES ('00', ?, ?, 1, 5)`,
			fmt.Sprintf("od1371-%03d", f.seq), at)
		txID, _ := res.LastInsertId()
		f.exec(`INSERT INTO observations (transmission_id, observer_idx, direction, snr, rssi, path_json, timestamp) VALUES (?, ?, ?, ?, ?, '[]', ?)`,
			txID, a, dir, snr, rssi, mustTime(at).Unix()+int64(min*60))
	}
	add(0, 0.0, 0.0, nil)     // legacy 0/0: no SNR
	add(1, 0.0, 0.0, nil)     // legacy 0/0: no SNR
	add(2, 8.0, -60.0, "tx")  // TX report: no SNR
	add(3, 0.0, -100.0, nil)  // a measured 0 dB
	add(4, -6.0, 119.0, "rx") // wrapped RSSI, SNR kept
	add(5, -4.0, nil, nil)    // no RSSI, SNR kept
	f.run(ndNow, odSF8)
	r, ok := f.rows()["2026-12-14 "+odKeyA]
	if !ok || r.observations != 6 || r.snrCount != 3 || !near(r.snrMedian, -4, 0) {
		t.Errorf("row %+v (present %v), want 6 observations, 3 SNRs, median -4", r, ok)
	}
}
