package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// clients maps the client names the extension sends to the clients that
// imitate agy's.
type clients map[string]*client

// client is one of agy's HTTP clients. agy runs one process per signed-in
// account, so its connections never carry two accounts' tokens: requests with
// an Authorization header get a connection pool of their own per credential,
// a clone of transport made on first use; requests without one share
// transport's pool.
type client struct {
	transport *http.Transport
	shared    *http.Client
	mu        sync.Mutex
	pools     map[[sha256.Size]byte]*credentialPool
}

type credentialPool struct {
	client   *http.Client
	active   int
	lastUsed time.Time
}

func newClient(transport *http.Transport) *client {
	return &client{
		transport: transport,
		shared:    &http.Client{Transport: transport},
		pools:     map[[sha256.Size]byte]*credentialPool{},
	}
}

// acquire returns the client for a request carrying authorization and the
// function that marks the request done. Pools left idle longer than the
// transport keeps idle connections are closed and dropped first.
func (c *client) acquire(authorization string, now time.Time) (*http.Client, func()) {
	if authorization == "" {
		return c.shared, func() {}
	}
	key := sha256.Sum256([]byte(authorization))
	c.mu.Lock()
	defer c.mu.Unlock()
	for k, pool := range c.pools {
		if pool.active == 0 && now.Sub(pool.lastUsed) > c.transport.IdleConnTimeout {
			pool.client.Transport.(*http.Transport).CloseIdleConnections()
			delete(c.pools, k)
		}
	}
	pool := c.pools[key]
	if pool == nil {
		pool = &credentialPool{client: &http.Client{Transport: c.transport.Clone()}}
		c.pools[key] = pool
	}
	pool.active++
	return pool.client, func() {
		c.mu.Lock()
		pool.active--
		pool.lastUsed = time.Now()
		c.mu.Unlock()
	}
}

// newClients builds the clients agy uses, as measured on the wire.
func newClients() clients {
	// agy's client for Google's APIs (OAuth token and userinfo, Cloud Code
	// Assist): Go's default transport with HTTP/1.1 as the only ALPN protocol
	// and a larger idle pool. Proxies come from the environment, idle
	// connections close after 90 s, TCP keepalive starts after 30 s.
	api := http.DefaultTransport.(*http.Transport).Clone()
	api.ForceAttemptHTTP2 = false
	api.MaxIdleConnsPerHost = 100
	api.TLSClientConfig = &tls.Config{NextProtos: []string{"http/1.1"}}
	return clients{
		"api": newClient(api),
		// agy's update manifest client: Go's default transport, HTTP/2.
		"updater": newClient(http.DefaultTransport.(*http.Transport)),
	}
}

// roundTrip sends one request and streams its response back as frames.
func roundTrip(ctx context.Context, cs clients, head requestHead, body []byte, id uint32, fw *frameWriter) {
	c := cs[head.Client]
	if c == nil {
		fw.writeJSON(frameError, id, errorBody{Message: "unknown client " + strconv.Quote(head.Client)})
		return
	}
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, head.Method, head.URL, reader)
	if err != nil {
		fw.writeJSON(frameError, id, errorBody{Message: err.Error()})
		return
	}
	for _, h := range head.Headers {
		req.Header.Add(h[0], h[1])
	}
	httpClient, release := c.acquire(req.Header.Get("Authorization"), time.Now())
	defer release()
	resp, err := httpClient.Do(req)
	if err != nil {
		fw.writeJSON(frameError, id, errorBody{Message: err.Error()})
		return
	}
	defer resp.Body.Close()
	headers := make([][2]string, 0, len(resp.Header))
	for name, values := range resp.Header {
		for _, value := range values {
			headers = append(headers, [2]string{name, value})
		}
	}
	sort.SliceStable(headers, func(i, j int) bool { return headers[i][0] < headers[j][0] })
	if err := fw.writeJSON(frameHead, id, responseHead{
		Status:     resp.StatusCode,
		StatusText: strings.TrimSpace(strings.TrimPrefix(resp.Status, strconv.Itoa(resp.StatusCode))),
		Headers:    headers,
		URL:        resp.Request.URL.String(),
	}); err != nil {
		return
	}
	buf := make([]byte, 32<<10)
	for {
		n, err := resp.Body.Read(buf)
		if n > 0 {
			if fw.write(frameData, id, buf[:n]) != nil {
				return
			}
		}
		if err == io.EOF {
			fw.write(frameEnd, id, nil)
			return
		}
		if err != nil {
			fw.writeJSON(frameError, id, errorBody{Message: err.Error()})
			return
		}
	}
}
