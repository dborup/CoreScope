package main

import (
	"errors"
	"strings"
	"testing"

	"github.com/meshcore-analyzer/gateway"
)

// What a downlink publisher's errors say is logged with its source's
// secrets masked (errForLog), as every other MQTT error in the ingestor:
// the publish that failed, and the connection it lost.

// maskSource is a downlink source whose broker URL and password are
// secret.
var maskSource = MQTTSource{Name: gwSource, Broker: "wss://" + credUser + ":" + credPass + "@host/mqtt?token=abc123", Password: "cfg-pass"}

func TestGatewayPublishErrorIsLoggedMasked(t *testing.T) {
	r := newGwRig(t)
	r.runner.secrets = gatewaySecrets([]MQTTSource{{Name: "other", Password: "not-this"}, maskSource})
	r.pub.err = errors.New(`publish to "` + maskSource.Broker + `": cfg-pass refused; token abc123 rejected for ` + credUser)
	buf := captureLog118(t)
	if res := r.send(r.request(packet(t, gateway.PayloadReq, gateway.RouteDirect, 0x4f))); res.Status != gateway.StatusPublishFailed {
		t.Fatalf("%+v", res)
	}
	out := buf.String()
	if !strings.Contains(out, "[gateway] publishing ") || !strings.Contains(out, "rejected for ****") {
		t.Errorf("log %q", out)
	}
	for _, bad := range []string{credUser, credPass, "abc123", "cfg-pass"} {
		if strings.Contains(out, bad) {
			t.Errorf("log leaks %q: %s", bad, out)
		}
	}
}

func TestGatewayPublisherConnectionLostIsLoggedMasked(t *testing.T) {
	opts := gatewayClientOptions(maskSource)
	buf := captureLog118(t)
	opts.OnConnectionLost(nil, errors.New(`read "`+maskSource.Broker+`": cfg-pass reset for `+credUser))
	out := buf.String()
	if !strings.Contains(out, "lost its connection: ") || !strings.Contains(out, "reset for ****") {
		t.Errorf("log %q", out)
	}
	for _, bad := range []string{credUser, credPass, "abc123", "cfg-pass"} {
		if strings.Contains(out, bad) {
			t.Errorf("log leaks %q: %s", bad, out)
		}
	}
}
