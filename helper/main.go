// Command omp-antigravity-helper sends the extension's HTTPS requests to
// Google with Go's net/http client, configured the way Google's agy CLI
// configures its own clients, so the TLS handshake, ALPN, HTTP version,
// header order, connection reuse and proxy environment handling are Go's.
//
// Requests arrive on stdin and responses leave on stdout as frames: a 4-byte
// big-endian length of the rest of the frame, a 1-byte frame type, a 4-byte
// big-endian request id, then the payload. The helper exits when stdin closes.
package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
)

// protocolVersion changes whenever the frame protocol changes.
const protocolVersion = 1

// Frame types sent by the extension.
const (
	frameRequest byte = 1 // payload: requestHead JSON
	frameBody    byte = 2 // payload: request body bytes
	frameSend    byte = 3 // the request body is complete; send the request
	frameCancel  byte = 4 // abandon the request
)

// Frame types sent by the helper.
const (
	frameHead  byte = 16 // payload: responseHead JSON
	frameData  byte = 17 // payload: response body bytes
	frameEnd   byte = 18 // the response body is complete
	frameError byte = 19 // payload: errorBody JSON
	frameReady byte = 32 // request id 0, payload: readyBody JSON
)

// maxFrameSize bounds one frame; larger bodies arrive as several frames.
const maxFrameSize = 64 << 20

type requestHead struct {
	Method  string      `json:"method"`
	URL     string      `json:"url"`
	Headers [][2]string `json:"headers"`
	// Client names the agy client the request imitates: "api" or "updater".
	Client string `json:"client"`
}

type responseHead struct {
	Status     int         `json:"status"`
	StatusText string      `json:"statusText"`
	Headers    [][2]string `json:"headers"`
	URL        string      `json:"url"`
}

type errorBody struct {
	Message string `json:"message"`
}

type readyBody struct {
	Protocol int `json:"protocol"`
}

// frameWriter serializes frames from concurrent requests onto one stream.
type frameWriter struct {
	mu sync.Mutex
	w  *bufio.Writer
}

func (fw *frameWriter) write(kind byte, id uint32, payload []byte) error {
	fw.mu.Lock()
	defer fw.mu.Unlock()
	var header [9]byte
	binary.BigEndian.PutUint32(header[0:4], uint32(5+len(payload)))
	header[4] = kind
	binary.BigEndian.PutUint32(header[5:9], id)
	if _, err := fw.w.Write(header[:]); err != nil {
		return err
	}
	if _, err := fw.w.Write(payload); err != nil {
		return err
	}
	return fw.w.Flush()
}

func (fw *frameWriter) writeJSON(kind byte, id uint32, value any) error {
	payload, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return fw.write(kind, id, payload)
}

// readFrame reads one frame; io.EOF means the stream ended between frames.
func readFrame(r *bufio.Reader) (kind byte, id uint32, payload []byte, err error) {
	var size [4]byte
	if _, err = io.ReadFull(r, size[:]); err != nil {
		return
	}
	n := binary.BigEndian.Uint32(size[:])
	if n < 5 || n > maxFrameSize {
		return 0, 0, nil, fmt.Errorf("invalid frame length %d", n)
	}
	frame := make([]byte, n)
	if _, err = io.ReadFull(r, frame); err != nil {
		if errors.Is(err, io.EOF) {
			err = io.ErrUnexpectedEOF
		}
		return
	}
	return frame[0], binary.BigEndian.Uint32(frame[1:5]), frame[5:], nil
}

// pending is a request whose body is still arriving or whose response is in flight.
type pending struct {
	head   requestHead
	body   []byte
	cancel context.CancelFunc
	ctx    context.Context
}

func main() {
	if err := serve(os.Stdin, os.Stdout, newClients()); err != nil {
		fmt.Fprintln(os.Stderr, "omp-antigravity-helper:", err)
		os.Exit(1)
	}
}

// serve runs the frame loop until in closes, then abandons in-flight requests.
func serve(in io.Reader, out io.Writer, clients clients) error {
	fw := &frameWriter{w: bufio.NewWriterSize(out, 64<<10)}
	if err := fw.writeJSON(frameReady, 0, readyBody{Protocol: protocolVersion}); err != nil {
		return err
	}
	root, stop := context.WithCancel(context.Background())
	defer stop()
	var mu sync.Mutex
	requests := map[uint32]*pending{}
	finish := func(id uint32) {
		mu.Lock()
		if p := requests[id]; p != nil {
			p.cancel()
			delete(requests, id)
		}
		mu.Unlock()
	}
	r := bufio.NewReaderSize(in, 64<<10)
	for {
		kind, id, payload, err := readFrame(r)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		switch kind {
		case frameRequest:
			var head requestHead
			if err := json.Unmarshal(payload, &head); err != nil {
				fw.writeJSON(frameError, id, errorBody{Message: "invalid request head: " + err.Error()})
				continue
			}
			ctx, cancel := context.WithCancel(root)
			mu.Lock()
			requests[id] = &pending{head: head, ctx: ctx, cancel: cancel}
			mu.Unlock()
		case frameBody:
			mu.Lock()
			if p := requests[id]; p != nil {
				p.body = append(p.body, payload...)
			}
			mu.Unlock()
		case frameSend:
			mu.Lock()
			p := requests[id]
			mu.Unlock()
			if p == nil {
				continue
			}
			go func() {
				defer finish(id)
				roundTrip(p.ctx, clients, p.head, p.body, id, fw)
			}()
		case frameCancel:
			finish(id)
		}
	}
}
