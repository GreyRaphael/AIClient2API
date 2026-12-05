package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/http2"
)

func newTestH2ClientConn(t *testing.T, serverURL string) *http2.ClientConn {
	t.Helper()
	parsed, err := url.Parse(serverURL)
	if err != nil {
		t.Fatalf("parse url: %v", err)
	}
	conn, err := tls.Dial("tcp", parsed.Host, &tls.Config{
		InsecureSkipVerify: true,
		NextProtos:         []string{"h2"},
	})
	if err != nil {
		t.Fatalf("tls dial h2 server: %v", err)
	}
	t2 := &http2.Transport{StrictMaxConcurrentStreams: true}
	cc, err := t2.NewClientConn(conn)
	if err != nil {
		conn.Close()
		t.Fatalf("new client conn: %v", err)
	}
	return cc
}

func TestRTCacheEvictionAndCloseAll(t *testing.T) {
	closeAllCachedRTs()
	t.Cleanup(closeAllCachedRTs)

	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	firstRT := getOrCreateRT("http://proxy-0:8080")
	cc0 := newTestH2ClientConn(t, srv.URL)
	firstRT.storeOrReuseH2Conn("example.com:443", cc0)

	for i := 1; i <= maxRTCacheSize+5; i++ {
		getOrCreateRT(fmt.Sprintf("http://proxy-%d:8080", i))
	}

	rtCacheMu.Lock()
	cacheLen := len(rtCache)
	keysLen := len(rtCacheKeys)
	_, firstStillCached := rtCache["http://proxy-0:8080"]
	rtCacheMu.Unlock()

	if cacheLen != maxRTCacheSize || keysLen != maxRTCacheSize {
		t.Fatalf("expected cache cap %d, got cache=%d keys=%d", maxRTCacheSize, cacheLen, keysLen)
	}
	if firstStillCached {
		t.Fatalf("expected oldest rtCache entry to be evicted")
	}

	firstRT.mu.Lock()
	evictedH2Count := len(firstRT.h2Conns)
	firstRT.mu.Unlock()
	if evictedH2Count != 0 {
		t.Fatalf("expected evicted entry H2 connections closed/cleared, got %d", evictedH2Count)
	}

	lastRT := getOrCreateRT(fmt.Sprintf("http://proxy-%d:8080", maxRTCacheSize+5))
	ccLast := newTestH2ClientConn(t, srv.URL)
	lastRT.storeOrReuseH2Conn("example.com:443", ccLast)

	closeAllCachedRTs()
	lastRT.mu.Lock()
	remainingH2 := len(lastRT.h2Conns)
	lastRT.mu.Unlock()
	if remainingH2 != 0 {
		t.Fatalf("expected closeAllCachedRTs to clear H2 conns, got %d", remainingH2)
	}
}

func TestH2ConnConcurrentDedup(t *testing.T) {
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	rt := newUTLSRoundTripper("")
	defer rt.CloseIdleConnections()

	const workers = 8
	chosen := make([]*http2.ClientConn, workers)
	var wg sync.WaitGroup
	start := make(chan struct{})

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			cc := newTestH2ClientConn(t, srv.URL)
			<-start
			chosen[idx] = rt.storeOrReuseH2Conn("example.com:443", cc)
		}(i)
	}
	close(start)
	wg.Wait()

	winner := chosen[0]
	for i := 1; i < workers; i++ {
		if chosen[i] != winner {
			t.Fatalf("expected single shared ClientConn, worker %d got %p != %p", i, chosen[i], winner)
		}
	}

	rt.mu.Lock()
	count := len(rt.h2Conns)
	rt.mu.Unlock()
	if count != 1 {
		t.Fatalf("expected 1 cached ClientConn, got %d", count)
	}
}

func TestDialViaProxyHTTPConnect(t *testing.T) {
	t.Run("accepts HTTP/1.1 200 and sends Proxy-Authorization", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()

		reqSeen := make(chan string, 1)
		go func() {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			defer conn.Close()
			br := bufio.NewReader(conn)
			var raw strings.Builder
			for {
				line, err := br.ReadString('\n')
				if err != nil {
					return
				}
				raw.WriteString(line)
				if line == "\r\n" {
					break
				}
			}
			reqSeen <- raw.String()
			_, _ = io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\nProxy-Agent: test\r\n\r\nPING")
		}()

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		c, err := dialViaProxy(ctx, "tcp", "example.com:443", "http://user:pass@"+ln.Addr().String())
		if err != nil {
			t.Fatalf("expected CONNECT success, got: %v", err)
		}
		defer c.Close()

		rawReq := <-reqSeen
		if !strings.Contains(rawReq, "CONNECT example.com:443 HTTP/1.1\r\n") {
			t.Fatalf("unexpected CONNECT line: %q", rawReq)
		}
		if !strings.Contains(rawReq, "Proxy-Authorization: Basic dXNlcjpwYXNz\r\n") {
			t.Fatalf("missing Basic auth header: %q", rawReq)
		}

		buf := make([]byte, 4)
		if _, err := io.ReadFull(c, buf); err != nil || string(buf) != "PING" {
			t.Fatalf("expected tunnel payload PING after headers, got %q err=%v", string(buf), err)
		}
	})

	t.Run("rejects 407 even when headers contain 200", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()

		go func() {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			defer conn.Close()
			_, _ = io.WriteString(conn, "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 200\r\n\r\n")
		}()

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		c, err := dialViaProxy(ctx, "tcp", "example.com:443", "http://"+ln.Addr().String())
		if err == nil {
			c.Close()
			t.Fatalf("expected 407 with Content-Length: 200 to be rejected")
		}
		if !strings.Contains(err.Error(), "proxy CONNECT rejected") {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	t.Run("rejects status code 2000", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()

		go func() {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			defer conn.Close()
			_, _ = io.WriteString(conn, "HTTP/1.1 2000 Weird\r\n\r\n")
		}()

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		c, err := dialViaProxy(ctx, "tcp", "example.com:443", "http://"+ln.Addr().String())
		if err == nil {
			c.Close()
			t.Fatalf("expected HTTP/1.1 2000 to be rejected")
		}
	})

	t.Run("honors read deadline on stalled proxy", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()

		done := make(chan struct{})
		defer close(done)
		go func() {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			defer conn.Close()
			<-done
		}()

		ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
		defer cancel()
		start := time.Now()
		c, err := dialViaProxy(ctx, "tcp", "example.com:443", "http://"+ln.Addr().String())
		elapsed := time.Since(start)
		if err == nil {
			c.Close()
			t.Fatalf("expected stalled proxy CONNECT to fail")
		}
		if elapsed > time.Second {
			t.Fatalf("CONNECT took too long (%v), deadline not honored", elapsed)
		}
	})
}
