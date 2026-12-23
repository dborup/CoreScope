-- The telemetry bit of the server's schema probe before the readings tables, verbatim
-- from cmd/server/db.go (detectSchema) at that time: 1 when an image
-- from before them reads the readings.
SELECT ((SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'
			AND name IN ('gateway_telemetry_key', 'gateway_telemetry_nodes', 'gateway_telemetry',
				'gateway_telemetry_hidden', 'gateway_telemetry_floods', 'gateway_telemetry_neighbours')) = 6
			AND EXISTS (SELECT 1 FROM pragma_table_info('gateway_telemetry_nodes') WHERE name = 'clock_answer_at'))
