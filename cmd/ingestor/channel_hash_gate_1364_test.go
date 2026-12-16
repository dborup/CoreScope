package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"os"
	"strings"
	"testing"
)

func TestChannelModuleAvailableBeforeIngestorDockerDownload1364(t *testing.T) {
	data, err := os.ReadFile("../../Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	_, section, ok := strings.Cut(string(data), "WORKDIR /build/ingestor\n")
	if !ok {
		t.Fatal("missing ingestor builder section")
	}
	beforeDownload, _, ok := strings.Cut(section, "RUN go mod download")
	if !ok {
		t.Fatal("missing ingestor module download")
	}
	if strings.Contains(beforeDownload, "WORKDIR ") || !strings.Contains(beforeDownload, "COPY internal/channel/ ../../internal/channel/") {
		t.Fatal("ingestor's replaced channel module must be copied before its module download, not only in the later decrypt section")
	}
}

// Build a correctly authenticated packet, independently deriving the wire
// hash per firmware BaseChatMesh::addChannel. Changing only that byte must
// not bypass the envelope even though the ciphertext MAC still verifies.
func hashGateEnvelope1364(key string, data bool) []byte {
	inner := []byte{0x34, 0x12, 3, 1, 2, 3}
	if !data {
		inner = append([]byte{0, 0, 0, 0, 0}, []byte("Test: hello")...)
		binary.LittleEndian.PutUint32(inner, 1700000000)
	}
	ct, mac := buildChannelEncrypted(key, inner)
	k, _ := hex.DecodeString(key)
	h := sha256.Sum256(k)
	tail, _ := hex.DecodeString(mac + ct)
	return append([]byte{h[0]}, tail...)
}

func TestChannelHashGate1364(t *testing.T) {
	const key = "2cc3d22840e086105ad73443da2cacb8"
	for _, data := range []bool{false, true} {
		decode := decodeGrpTxt
		if data {
			decode = decodeGrpData
		}
		buf := hashGateEnvelope1364(key, data)
		if got := decode(buf, map[string]string{"public": key}); got.DecryptionStatus != "decrypted" {
			t.Fatalf("data=%v valid envelope: %+v", data, got)
		}
		buf[0] ^= 1
		got := decode(buf, map[string]string{"public": key})
		if got.DecryptionStatus == "decrypted" || got.Channel != "" {
			t.Errorf("data=%v wrong hash with valid MAC accepted: %+v", data, got)
		}
		typ := PayloadGRP_TXT
		if data {
			typ = PayloadGRP_DATA
		}
		frame := append([]byte{byte(RouteFlood | typ<<2), 0}, buf...)
		whole, err := DecodePacket(hex.EncodeToString(frame), map[string]string{"public": key}, false)
		if err != nil {
			t.Fatal(err)
		}
		if whole.Payload.DecryptionStatus == "decrypted" || whole.Payload.Channel != "" {
			t.Fatalf("whole packet bypasses gate: %+v", whole.Payload)
		}
	}
}

func TestChannelHashCollision1364(t *testing.T) {
	const key = "2cc3d22840e086105ad73443da2cacb8"
	k, _ := hex.DecodeString(key)
	target := sha256.Sum256(k)
	var collision string
	for n := 1; n < 100000; n++ {
		b := make([]byte, 16)
		binary.LittleEndian.PutUint64(b, uint64(n))
		h := sha256.Sum256(b)
		if h[0] == target[0] {
			collision = hex.EncodeToString(b)
			break
		}
	}
	if collision == "" {
		t.Fatal("no collision fixture")
	}
	for _, data := range []bool{false, true} {
		decode := decodeGrpTxt
		if data {
			decode = decodeGrpData
		}
		buf := hashGateEnvelope1364(key, data)
		for i := 0; i < 20; i++ {
			got := decode(buf, map[string]string{"valid": key, "collision": collision, "invalid": "zz", "wrong-length": "00"})
			if got.DecryptionStatus != "decrypted" || got.Channel != "valid" {
				t.Fatalf("data=%v colliding candidate blocked correct key: %+v", data, got)
			}
		}
		bad := append([]byte(nil), buf...)
		bad[1] ^= 1
		if got := decode(bad, map[string]string{"valid": key}); got.DecryptionStatus == "decrypted" {
			t.Fatal("matching hash bypassed MAC")
		}
	}
}

func BenchmarkChannelHashGate1364(b *testing.B) {
	for _, count := range []int{1, 32, 256} {
		for _, data := range []bool{false, true} {
			b.Run(fmt.Sprintf("keys=%d/data=%v", count, data), func(b *testing.B) {
				buf := hashGateEnvelope1364("2cc3d22840e086105ad73443da2cacb8", data)
				keys := make(map[string]string, count)
				for i := 0; i < count; i++ {
					k := sha256.Sum256([]byte(fmt.Sprintf("candidate-%d", i)))
					keys[fmt.Sprint(i)] = hex.EncodeToString(k[:16])
				}
				decode := decodeGrpTxt
				if data {
					decode = decodeGrpData
				}
				b.ReportAllocs()
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					decode(buf, keys)
				}
			})
		}
	}
}
