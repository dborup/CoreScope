package main

import (
	"bufio"
	"io"
	"net"
	"net/http"
)

// perfResponseWriter records the first final HTTP status without buffering
// response data. Keep the stream, hijack and sendfile paths available to
// handlers, and let ResponseController unwrap to the original writer.
type perfResponseWriter struct {
	http.ResponseWriter
	status int
}

func (w *perfResponseWriter) Status() int {
	if w.status == 0 {
		return http.StatusOK
	}
	return w.status
}

func (w *perfResponseWriter) WriteHeader(code int) {
	w.ResponseWriter.WriteHeader(code)
	// 1xx other than the protocol switch are interim responses.
	if w.status == 0 && (code >= 200 || code == http.StatusSwitchingProtocols) {
		w.status = code
	}
}

func (w *perfResponseWriter) markImplicitOK() {
	if w.status == 0 {
		w.status = http.StatusOK
	}
}

func (w *perfResponseWriter) Write(p []byte) (int, error) {
	w.markImplicitOK()
	return w.ResponseWriter.Write(p)
}

func (w *perfResponseWriter) ReadFrom(src io.Reader) (int64, error) {
	if rf, ok := w.ResponseWriter.(io.ReaderFrom); ok {
		n, err := rf.ReadFrom(src)
		// In particular, net/http's ReadFrom does not commit a status if
		// the reader is empty. Do not lose a later explicit status.
		if n > 0 {
			w.markImplicitOK()
		}
		return n, err
	}
	// Retain Write's status tracking on the fallback path without invoking
	// this ReadFrom recursively (including when gzip wraps the destination).
	return io.Copy(struct{ io.Writer }{w}, src)
}

func (w *perfResponseWriter) Flush() { _ = w.FlushError() }

func (w *perfResponseWriter) FlushError() error {
	err := http.NewResponseController(w.ResponseWriter).Flush()
	if err == nil {
		w.markImplicitOK()
	}
	return err
}

func (w *perfResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil && w.status == 0 {
		w.status = http.StatusSwitchingProtocols
	}
	return conn, rw, err
}

func (w *perfResponseWriter) Push(target string, opts *http.PushOptions) error {
	if p, ok := w.ResponseWriter.(http.Pusher); ok {
		return p.Push(target, opts)
	}
	return http.ErrNotSupported
}

func (w *perfResponseWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
