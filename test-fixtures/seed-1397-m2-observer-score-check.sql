-- #1397 M2: the "Score data" section on the observer page
-- (test-issue-1397-m2-score-check-e2e.js). Applied to a migrated copy of
-- e2e-fixture.db, whose observer_daily is empty. The ingestor writes these
-- rows in production (cmd/ingestor/observer_daily.go); the server only reads
-- them. Days are relative to now, so the rows fall inside the section's
-- window of the last 7 closed UTC days. Network SF8 (threshold -10 dB).
--
--   observer (rowid)          days  what the rows say                      section
--   Kennedy Repeater (1)        7   threshold -10.1 dB, spread 0.6         fits SF8
--   GY889 Repeater (2)          7   threshold -14.8 dB                     fits SF10 (LR11x0)
--   DUBLIN Observer (3)         7   no observation has a score             no score sent
--   DntnMarina (4)              2   40 observations                        not enough data
--   Nullrouten observer (5)     7   threshold -7.7 dB, spread 2.5          fits no SF clearly
--   N6IJ Repeater (6)           7   every score below 0 dB is 1000         constant (data)
--   lutin-observer-1 (9)        7   meshcore-ha, all low-SNR scores 1000   constant (client and data)
--   Kings Island Control (16)   7   meshcore-ha, no packet below 0 dB      constant (client)
--
-- A day outside the window (8 days ago) is SF10-like for Kennedy: it must
-- not move the verdict.

INSERT INTO observer_daily_days (day, taken_at, backfilled)
  SELECT date('now', '-' || n || ' days'), CAST(strftime('%s','now') AS INTEGER) * 1000, 0
  FROM (SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4
        UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8);

-- days 1..7 for the observers with a full week.
WITH week(n) AS (SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4
                 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7)
INSERT INTO observer_daily (day, observer_id, observations, scored, snr_count, snr_median,
    low_snr_count, low_snr_score_1000, sf, margin_median, threshold_count, threshold_median, threshold_spread)
SELECT date('now', '-' || n || ' days'), lower(o.id), v.obs, v.scored, v.snr, v.snr_median,
       v.low, v.low1000, 8, v.snr_median + 10, v.thr_n, v.thr, v.spread
FROM week
JOIN (
  SELECT 1 AS rid, 300 AS obs, 280 AS scored, 300 AS snr, 2.5 AS snr_median, 90 AS low, 0 AS low1000, 150 AS thr_n, -10.1 AS thr, 0.6 AS spread
  UNION ALL SELECT 2,  250, 240, 250, -1.0, 120, 6, 130, -14.8, 0.9
  UNION ALL SELECT 3,  200,   0, 200, -3.0,   0, 0,   0, NULL, NULL
  UNION ALL SELECT 5,  180, 170, 180,  1.0,  60, 0,  80, -7.7, 2.5
  UNION ALL SELECT 6,  220, 220, 220, -4.0, 140, 140, 0, NULL, NULL
  UNION ALL SELECT 9,  160, 160, 160, -6.5, 110, 110, 0, NULL, NULL
  UNION ALL SELECT 16, 150, 150, 150,  6.0,   0, 0,   0, NULL, NULL
) AS v
JOIN observers o ON o.rowid = v.rid;

-- Kennedy's day 8, outside the window.
INSERT INTO observer_daily (day, observer_id, observations, scored, snr_count, snr_median,
    low_snr_count, low_snr_score_1000, sf, margin_median, threshold_count, threshold_median, threshold_spread)
SELECT date('now', '-8 days'), lower(id), 5000, 5000, 5000, 0, 100, 0, 8, 10, 4000, -15, 0.5
FROM observers WHERE rowid = 1;

-- DntnMarina: two days, 40 observations.
INSERT INTO observer_daily (day, observer_id, observations, scored, snr_count, snr_median,
    low_snr_count, low_snr_score_1000, sf, margin_median, threshold_count, threshold_median, threshold_spread)
SELECT date('now', '-' || n || ' days'), lower(o.id), 20, 20, 20, 1.0, 5, 0, 8, 11, 10, -10, 0.4
FROM (SELECT 1 AS n UNION ALL SELECT 2) JOIN observers o ON o.rowid = 4;
