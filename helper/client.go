package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
)

// clients maps the client names the extension sends to the clients that
// imitate agy's.
type clients map[string]*http.Client

// newClients builds the clients agy 1.5.26 uses, as measured on the wire.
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
		"api": {Transport: api},
		// agy's update manifest client: Go's default transport, HTTP/2.
		"updater": {Transport: http.DefaultTransport},
	}
}

// roundTrip sends one request and streams its response back as frames.
func roundTrip(ctx context.Context, cs clients, head requestHead, body []byte, id uint32, fw *frameWriter) {
	client := cs[head.Client]
	if client == nil {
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
	resp, err := client.Do(req)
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
