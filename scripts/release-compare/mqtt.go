package main

// A minimal MQTT 3.1.1 broker and publisher, enough for the ingestor's paho
// client: CONNECT, SUBSCRIBE (+ and # wildcards), QoS 0 PUBLISH, PINGREQ,
// UNSUBSCRIBE and DISCONNECT. Forwarding is synchronous, so a slow
// subscriber pushes back through TCP to the publisher and no message is
// dropped by the broker; this is what lets "pub -rate 0" measure the
// ingestor's own throughput.

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	pktConnect     = 1
	pktConnack     = 2
	pktPublish     = 3
	pktPuback      = 4
	pktSubscribe   = 8
	pktSuback      = 9
	pktUnsubscribe = 10
	pktUnsuback    = 11
	pktPingreq     = 12
	pktPingresp    = 13
	pktDisconnect  = 14
)

func readPacket(r *bufio.Reader) (byte, []byte, error) {
	h, err := r.ReadByte()
	if err != nil {
		return 0, nil, err
	}
	n, mult := 0, 1
	for i := 0; ; i++ {
		b, err := r.ReadByte()
		if err != nil {
			return 0, nil, err
		}
		n += int(b&0x7f) * mult
		if b&0x80 == 0 {
			break
		}
		if i == 3 {
			return 0, nil, errors.New("bad remaining length")
		}
		mult *= 128
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(r, body); err != nil {
		return 0, nil, err
	}
	return h, body, nil
}

func appendPacket(dst []byte, header byte, body []byte) []byte {
	dst = append(dst, header)
	n := len(body)
	for {
		b := byte(n % 128)
		n /= 128
		if n > 0 {
			b |= 0x80
		}
		dst = append(dst, b)
		if n == 0 {
			break
		}
	}
	return append(dst, body...)
}

func appendString(dst []byte, s string) []byte {
	dst = binary.BigEndian.AppendUint16(dst, uint16(len(s)))
	return append(dst, s...)
}

func readString(b []byte) (string, []byte, error) {
	if len(b) < 2 {
		return "", nil, errors.New("short string")
	}
	n := int(binary.BigEndian.Uint16(b))
	if len(b) < 2+n {
		return "", nil, errors.New("short string")
	}
	return string(b[2 : 2+n]), b[2+n:], nil
}

func publishPacket(topic string, payload []byte) []byte {
	body := appendString(make([]byte, 0, 2+len(topic)+len(payload)), topic)
	body = append(body, payload...)
	return appendPacket(nil, pktPublish<<4, body)
}

// topicMatch implements MQTT filter matching for + and #.
func topicMatch(filter, topic string) bool {
	f := strings.Split(filter, "/")
	t := strings.Split(topic, "/")
	for i, p := range f {
		if p == "#" {
			return true
		}
		if i >= len(t) {
			return false
		}
		if p != "+" && p != t[i] {
			return false
		}
	}
	return len(f) == len(t)
}

type client struct {
	conn    net.Conn
	mu      sync.Mutex
	w       *bufio.Writer
	filters []string
}

func (c *client) write(b []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, err := c.w.Write(b); err != nil {
		return err
	}
	return c.w.Flush()
}

type broker struct {
	mu        sync.RWMutex
	clients   map[*client]bool
	forwarded uint64
}

func (b *broker) subscribers(topic string) []*client {
	b.mu.RLock()
	defer b.mu.RUnlock()
	var out []*client
	for c := range b.clients {
		for _, f := range c.filters {
			if topicMatch(f, topic) {
				out = append(out, c)
				break
			}
		}
	}
	return out
}

func (b *broker) serve(conn net.Conn) {
	c := &client{conn: conn, w: bufio.NewWriterSize(conn, 64<<10)}
	defer func() {
		b.mu.Lock()
		delete(b.clients, c)
		b.mu.Unlock()
		conn.Close()
	}()
	r := bufio.NewReaderSize(conn, 64<<10)
	for {
		h, body, err := readPacket(r)
		if err != nil {
			return
		}
		switch h >> 4 {
		case pktConnect:
			c.write([]byte{pktConnack << 4, 2, 0, 0})
			b.mu.Lock()
			b.clients[c] = true
			b.mu.Unlock()
		case pktSubscribe:
			if len(body) < 2 {
				return
			}
			pid, rest := body[:2], body[2:]
			var granted []byte
			var filters []string
			for len(rest) > 0 {
				f, r2, err := readString(rest)
				if err != nil || len(r2) < 1 {
					return
				}
				filters = append(filters, f)
				granted = append(granted, 0)
				rest = r2[1:]
			}
			b.mu.Lock()
			c.filters = append(c.filters, filters...)
			b.mu.Unlock()
			c.write(appendPacket(nil, pktSuback<<4, append(append([]byte{}, pid...), granted...)))
		case pktUnsubscribe:
			if len(body) >= 2 {
				c.write(appendPacket(nil, pktUnsuback<<4, body[:2]))
			}
		case pktPublish:
			qos := (h >> 1) & 3
			topic, rest, err := readString(body)
			if err != nil {
				return
			}
			if qos > 0 {
				if len(rest) < 2 {
					return
				}
				c.write(appendPacket(nil, pktPuback<<4, rest[:2]))
				rest = rest[2:]
			}
			out := publishPacket(topic, rest)
			for _, s := range b.subscribers(topic) {
				if s != c {
					s.write(out)
				}
			}
		case pktPingreq:
			c.write([]byte{pktPingresp << 4, 0})
		case pktDisconnect:
			return
		}
	}
}

func cmdBroker(args []string) error {
	fs := flag.NewFlagSet("broker", flag.ExitOnError)
	addr := fs.String("addr", "127.0.0.1:18883", "listen address")
	fs.Parse(args)
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		return err
	}
	log.Printf("broker: listening on %s", ln.Addr())
	b := &broker{clients: map[*client]bool{}}
	for {
		conn, err := ln.Accept()
		if err != nil {
			return err
		}
		go b.serve(conn)
	}
}

// publisher is a QoS 0 MQTT client.
type publisher struct {
	conn net.Conn
	w    *bufio.Writer
}

func dialPublisher(addr, clientID string) (*publisher, error) {
	conn, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		return nil, err
	}
	body := appendString(nil, "MQTT")
	body = append(body, 4, 0x02, 0, 60) // level 4, clean session, keepalive 60
	body = appendString(body, clientID)
	if _, err := conn.Write(appendPacket(nil, pktConnect<<4, body)); err != nil {
		conn.Close()
		return nil, err
	}
	h, _, err := readPacket(bufio.NewReader(conn))
	if err != nil || h>>4 != pktConnack {
		conn.Close()
		return nil, fmt.Errorf("no CONNACK: %v", err)
	}
	return &publisher{conn: conn, w: bufio.NewWriterSize(conn, 64<<10)}, nil
}

func (p *publisher) publish(topic string, payload []byte) error {
	_, err := p.w.Write(publishPacket(topic, payload))
	return err
}

func (p *publisher) close() {
	p.w.Flush()
	p.conn.Write([]byte{pktDisconnect << 4, 0})
	p.conn.Close()
}

// restamp replaces the envelope "timestamp" with now, so a stream generated
// earlier can be replayed as live traffic.
func restamp(payload []byte, now time.Time) []byte {
	var m map[string]json.RawMessage
	if json.Unmarshal(payload, &m) != nil {
		return payload
	}
	if _, ok := m["timestamp"]; !ok {
		return payload
	}
	ts, _ := json.Marshal(isoMillis(now))
	m["timestamp"] = ts
	out, err := json.Marshal(m)
	if err != nil {
		return payload
	}
	return out
}

func cmdPub(args []string) error {
	fs := flag.NewFlagSet("pub", flag.ExitOnError)
	addr := fs.String("broker", "127.0.0.1:18883", "broker address")
	in := fs.String("in", "-", "message file from gen")
	rate := fs.Float64("rate", 0, "messages per second; 0 = as fast as the broker accepts")
	skip := fs.Int("skip", 0, "skip the first N messages")
	limit := fs.Int("limit", 0, "publish at most N messages (0 = all)")
	stamp := fs.Bool("restamp", false, "replace each envelope timestamp with the publish time")
	fs.Parse(args)
	var r io.Reader = os.Stdin
	if *in != "-" {
		f, err := os.Open(*in)
		if err != nil {
			return err
		}
		defer f.Close()
		r = f
	}
	p, err := dialPublisher(*addr, fmt.Sprintf("relcmp-pub-%d", os.Getpid()))
	if err != nil {
		return err
	}
	defer p.close()
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	start := time.Now()
	sent := 0
	for i := 0; sc.Scan(); i++ {
		if i < *skip {
			continue
		}
		if *limit > 0 && sent >= *limit {
			break
		}
		var m Message
		if err := json.Unmarshal(sc.Bytes(), &m); err != nil {
			return err
		}
		if *rate > 0 {
			due := start.Add(time.Duration(float64(sent) / *rate * float64(time.Second)))
			if d := time.Until(due); d > 0 {
				p.w.Flush()
				time.Sleep(d)
			}
		}
		payload := []byte(m.Payload)
		if *stamp {
			payload = restamp(payload, time.Now())
		}
		if err := p.publish(m.Topic, payload); err != nil {
			return err
		}
		sent++
	}
	if err := p.w.Flush(); err != nil {
		return err
	}
	el := time.Since(start).Seconds()
	fmt.Fprintf(os.Stderr, "pub: %d messages in %.2fs (%.0f msg/s)\n", sent, el, float64(sent)/el)
	return sc.Err()
}
