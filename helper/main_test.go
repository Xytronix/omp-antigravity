package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// readClientHello reads the TLS records holding one ClientHello and returns the handshake message.
func readClientHello(t *testing.T, r io.Reader) []byte {
	t.Helper()
	var msg []byte
	for {
		var header [5]byte
		if _, err := io.ReadFull(r, header[:]); err != nil {
			t.Fatalf("reading a TLS record: %v", err)
		}
		if header[0] != 22 {
			t.Fatalf("record type %d is not a handshake", header[0])
		}
		record := make([]byte, binary.BigEndian.Uint16(header[3:5]))
		if _, err := io.ReadFull(r, record); err != nil {
			t.Fatalf("reading a TLS record: %v", err)
		}
		msg = append(msg, record...)
		if len(msg) >= 4 {
			if size := 4 + (int(msg[1])<<16 | int(msg[2])<<8 | int(msg[3])); len(msg) >= size {
				return msg[:size]
			}
		}
	}
}

// normalizeClientHello zeroes what differs on every connection: the random,
// the session id, the key share public keys and the GREASE ECH cipher suite,
// config id, encapsulated key and payload, which Go picks at random.
func normalizeClientHello(t *testing.T, msg []byte) []byte {
	t.Helper()
	out := bytes.Clone(msg)
	clear(out[6:38])
	p := 38
	clear(out[p+1 : p+1+int(out[p])])
	p += 1 + int(out[p])
	p += 2 + int(binary.BigEndian.Uint16(out[p:]))
	p += 1 + int(out[p])
	end := p + 2 + int(binary.BigEndian.Uint16(out[p:]))
	for p += 2; p < end; {
		kind := binary.BigEndian.Uint16(out[p:])
		size := int(binary.BigEndian.Uint16(out[p+2:]))
		if kind == 51 { // key_share
			shares := out[p+6 : p+4+size]
			for q := 0; q < len(shares); {
				n := int(binary.BigEndian.Uint16(shares[q+2:]))
				clear(shares[q+4 : q+4+n])
				q += 4 + n
			}
		}
		if kind == 0xfe0d { // encrypted_client_hello: outer type, then the random parts
			q := p + 5
			clear(out[q : q+5])
			q += 5
			for range 2 {
				n := int(binary.BigEndian.Uint16(out[q:]))
				clear(out[q+2 : q+2+n])
				q += 2 + n
			}
		}
		p += 4 + size
	}
	return out
}

func loadAgyClientHello(t *testing.T, name string) []byte {
	t.Helper()
	text, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := hex.DecodeString(strings.TrimSpace(string(text)))
	if err != nil {
		t.Fatal(err)
	}
	return readClientHello(t, bytes.NewReader(raw))
}

// TestClientHelloMatchesAgy compares each client's ClientHello with the one
// agy 1.6.1 sent to the same host, byte for byte apart from the per-connection
// random values.
func TestClientHelloMatchesAgy(t *testing.T) {
	cases := []struct {
		client, url, testdata string
	}{
		{"api", "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", "agy-1.6.1-api-clienthello.hex"},
		{"updater", "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json", "agy-1.6.1-updater-clienthello.hex"},
	}
	for _, tc := range cases {
		t.Run(tc.client, func(t *testing.T) {
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer ln.Close()
			hello := make(chan []byte, 1)
			go func() {
				conn, err := ln.Accept()
				if err != nil {
					return
				}
				defer conn.Close()
				hello <- readClientHello(t, conn)
			}()
			transport := newClients()[tc.client].transport.Clone()
			transport.Proxy = nil
			transport.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
				return new(net.Dialer).DialContext(ctx, network, ln.Addr().String())
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, tc.url, nil)
			go transport.RoundTrip(req)
			var got []byte
			select {
			case got = <-hello:
			case <-ctx.Done():
				t.Fatal("no ClientHello")
			}
			want := normalizeClientHello(t, loadAgyClientHello(t, tc.testdata))
			if got := normalizeClientHello(t, got); !bytes.Equal(got, want) {
				t.Fatalf("ClientHello differs from agy's\n got %x\nwant %x", got, want)
			}
		})
	}
}

// helperSession runs serve on pipes and exchanges frames with it.
type helperSession struct {
	t   *testing.T
	in  *io.PipeWriter
	out *bufio.Reader
	end chan error
}

func startHelper(t *testing.T, cs clients) *helperSession {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	s := &helperSession{t: t, in: inW, out: bufio.NewReader(outR), end: make(chan error, 1)}
	go func() {
		s.end <- serve(inR, outW, cs)
		outW.Close()
	}()
	kind, _, payload := s.read()
	var ready readyBody
	if kind != frameReady || json.Unmarshal(payload, &ready) != nil || ready.Protocol != protocolVersion {
		t.Fatalf("expected a ready frame, got %d %s", kind, payload)
	}
	t.Cleanup(func() { inW.Close() })
	return s
}

func (s *helperSession) send(kind byte, id uint32, payload []byte) {
	frame := make([]byte, 9+len(payload))
	binary.BigEndian.PutUint32(frame, uint32(5+len(payload)))
	frame[4] = kind
	binary.BigEndian.PutUint32(frame[5:], id)
	copy(frame[9:], payload)
	if _, err := s.in.Write(frame); err != nil {
		s.t.Fatal(err)
	}
}

func (s *helperSession) read() (byte, uint32, []byte) {
	kind, id, payload, err := readFrame(s.out)
	if err != nil {
		s.t.Fatal(err)
	}
	return kind, id, payload
}

func (s *helperSession) request(id uint32, head requestHead, body []byte) {
	encoded, _ := json.Marshal(head)
	s.send(frameRequest, id, encoded)
	if body != nil {
		s.send(frameBody, id, body)
	}
	s.send(frameSend, id, nil)
}

// readResponse collects one response's frames until its end.
func (s *helperSession) readResponse(id uint32) (responseHead, string) {
	var head responseHead
	var body strings.Builder
	for {
		kind, got, payload := s.read()
		if got != id {
			s.t.Fatalf("frame for request %d, expected %d", got, id)
		}
		switch kind {
		case frameHead:
			json.Unmarshal(payload, &head)
		case frameData:
			body.Write(payload)
		case frameEnd:
			return head, body.String()
		case frameError:
			s.t.Fatalf("request failed: %s", payload)
		}
	}
}

// testClients is newClients with the test server's certificate trusted.
func testClients(server *httptest.Server) clients {
	cs := newClients()
	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	api := cs["api"].transport.Clone()
	api.TLSClientConfig.RootCAs = pool
	cs["api"] = newClient(api)
	return cs
}

func TestServeStreamsAndReusesTheConnection(t *testing.T) {
	var conns atomic.Int32
	seen := make(chan string, 2)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		seen <- (r.Proto + " " + r.Method + " " + r.URL.RequestURI() + " " + r.Header.Get("User-Agent") + " " + string(body))
		w.Header().Set("Content-Type", "text/event-stream")
		w.Write([]byte("data: 1\n\n"))
		w.(http.Flusher).Flush()
		w.Write([]byte("data: 2\n\n"))
	}))
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			conns.Add(1)
		}
	}
	server.StartTLS()
	defer server.Close()
	s := startHelper(t, testClients(server))
	for id := uint32(1); id <= 2; id++ {
		s.request(id, requestHead{Method: "POST", URL: server.URL + "/v1internal:streamGenerateContent?alt=sse", Client: "api", Headers: [][2]string{{"content-type", "application/json"}}}, []byte(`{"n":1}`))
		head, body := s.readResponse(id)
		if head.Status != 200 || head.StatusText != "OK" || body != "data: 1\n\ndata: 2\n\n" {
			t.Fatalf("response %d: %+v %q", id, head, body)
		}
	}
	if conns.Load() != 1 {
		t.Fatalf("%d connections for two requests, expected 1", conns.Load())
	}
	if first := <-seen; first != `HTTP/1.1 POST /v1internal:streamGenerateContent?alt=sse Go-http-client/1.1 {"n":1}` {
		t.Fatalf("server saw %q", first)
	}
}

func TestCancelEndsTheRequest(t *testing.T) {
	cancelled := make(chan struct{})
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("data: first\n\n"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(cancelled)
	}))
	server.StartTLS()
	defer server.Close()
	s := startHelper(t, testClients(server))
	s.request(1, requestHead{Method: "GET", URL: server.URL, Client: "api"}, nil)
	if kind, _, _ := s.read(); kind != frameHead {
		t.Fatalf("expected the response head, got frame %d", kind)
	}
	if kind, _, payload := s.read(); kind != frameData || string(payload) != "data: first\n\n" {
		t.Fatalf("expected the first event, got frame %d %q", kind, payload)
	}
	s.send(frameCancel, 1, nil)
	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("the server never saw the request end")
	}
}

func TestErrorsAndExitOnClosedInput(t *testing.T) {
	s := startHelper(t, newClients())
	s.request(7, requestHead{Method: "GET", URL: "https://127.0.0.1:1/", Client: "nope"}, nil)
	if kind, id, payload := s.read(); kind != frameError || id != 7 || !strings.Contains(string(payload), `unknown client`) {
		t.Fatalf("expected an error frame, got %d %d %s", kind, id, payload)
	}
	s.in.Close()
	if err := <-s.end; err != nil {
		t.Fatalf("serve returned %v after its input closed", err)
	}
}

func TestTrustsOnlyVerifiedServers(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer server.Close()
	s := startHelper(t, newClients())
	s.request(1, requestHead{Method: "GET", URL: server.URL, Client: "api"}, nil)
	if kind, _, payload := s.read(); kind != frameError || !strings.Contains(string(payload), "certificate") {
		t.Fatalf("expected a certificate error, got %d %s", kind, payload)
	}
}

// TestEachCredentialHasItsOwnConnections sends requests for two accounts and
// one without a token: no connection ever carries a second credential, and
// each credential's later request reuses its own connection.
func TestEachCredentialHasItsOwnConnections(t *testing.T) {
	var mu sync.Mutex
	tokensByConn := map[string]map[string]bool{}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		if tokensByConn[r.RemoteAddr] == nil {
			tokensByConn[r.RemoteAddr] = map[string]bool{}
		}
		tokensByConn[r.RemoteAddr][r.Header.Get("Authorization")] = true
		mu.Unlock()
		w.Write([]byte("ok"))
	}))
	server.StartTLS()
	defer server.Close()
	s := startHelper(t, testClients(server))
	for i, authorization := range []string{"Bearer a", "Bearer b", "Bearer a", "", "Bearer b", ""} {
		head := requestHead{Method: "GET", URL: server.URL, Client: "api"}
		if authorization != "" {
			head.Headers = [][2]string{{"Authorization", authorization}}
		}
		id := uint32(i + 1)
		s.request(id, head, nil)
		if head, body := s.readResponse(id); head.Status != 200 || body != "ok" {
			t.Fatalf("response %d: %+v %q", id, head, body)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(tokensByConn) != 3 {
		t.Fatalf("%d connections, expected one per credential and one shared: %v", len(tokensByConn), tokensByConn)
	}
	for conn, tokens := range tokensByConn {
		if len(tokens) != 1 {
			t.Fatalf("connection %s carried %v", conn, tokens)
		}
	}
}

func TestIdleCredentialPoolsAreDropped(t *testing.T) {
	c := newClients()["api"]
	now := time.Now()
	a, done := c.acquire("Bearer a", now)
	done()
	if again, done := c.acquire("Bearer a", now); again != a {
		t.Fatal("a credential's second request got a new pool")
	} else {
		done()
	}
	_, doneB := c.acquire("Bearer b", now)
	_, doneC := c.acquire("Bearer c", now.Add(c.transport.IdleConnTimeout+time.Minute))
	defer doneB()
	defer doneC()
	if _, kept := c.pools[sha256.Sum256([]byte("Bearer a"))]; kept {
		t.Fatal("an idle pool outlived the idle connection timeout")
	}
	if _, kept := c.pools[sha256.Sum256([]byte("Bearer b"))]; !kept || len(c.pools) != 2 {
		t.Fatalf("expected the busy pool and the new one, got %d pools", len(c.pools))
	}
	if shared, _ := c.acquire("", now); shared != c.shared {
		t.Fatal("a request without a token left the shared pool")
	}
}
