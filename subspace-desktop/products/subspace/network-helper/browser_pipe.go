package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

const (
	chromeFrameLimit     = 1 << 20
	chromeCommandTimeout = 15 * time.Second
)

type chromeMessage struct {
	ID      uint64          `json:"id"`
	Session string          `json:"sessionId"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
	Result  json.RawMessage `json:"result"`
	Error   json.RawMessage `json:"error"`
}

type chromeCommand struct {
	ID      uint64 `json:"id"`
	Session string `json:"sessionId,omitempty"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type chromePipe struct {
	read, write *os.File
	done        chan struct{}
	end         sync.Once
	id          atomic.Uint64
	writes      sync.Mutex
	replies     sync.Mutex
	pending     map[uint64]chan chromeMessage
}

func newChromePipe(read, write *os.File) *chromePipe {
	return &chromePipe{read: read, write: write, done: make(chan struct{}), pending: make(map[uint64]chan chromeMessage)}
}

func (p *chromePipe) close() {
	p.end.Do(func() {
		close(p.done)
		_ = p.read.Close()
		_ = p.write.Close()
	})
}

func (p *chromePipe) listen(event func(chromeMessage)) {
	defer p.close()
	reader := bufio.NewReaderSize(p.read, chromeFrameLimit)
	for {
		frame, err := reader.ReadSlice(0)
		if err != nil {
			return
		}
		var message chromeMessage
		if json.Unmarshal(frame[:len(frame)-1], &message) != nil {
			return
		}
		if message.ID != 0 {
			p.replies.Lock()
			out := p.pending[message.ID]
			delete(p.pending, message.ID)
			p.replies.Unlock()
			if out != nil {
				out <- message
			}
		} else if message.Method != "" {
			event(message)
		}
	}
}

func (p *chromePipe) call(ctx context.Context, session, method string, params, result any) error {
	ctx, cancel := context.WithTimeout(ctx, chromeCommandTimeout)
	defer cancel()
	id := p.id.Add(1)
	out := make(chan chromeMessage, 1)
	p.replies.Lock()
	p.pending[id] = out
	p.replies.Unlock()
	defer p.forget(id)
	if err := p.send(ctx, chromeCommand{id, session, method, params}); err != nil {
		return err
	}
	select {
	case reply := <-out:
		if len(reply.Error) != 0 || (result != nil && json.Unmarshal(reply.Result, result) != nil) {
			return fmt.Errorf("private browser rejected %s", method)
		}
		return nil
	case <-ctx.Done():
		return fmt.Errorf("private browser did not complete %s: %w", method, ctx.Err())
	case <-p.done:
		return errors.New("private browser closed")
	}
}

func (p *chromePipe) forget(id uint64) {
	p.replies.Lock()
	defer p.replies.Unlock()
	delete(p.pending, id)
}

func (p *chromePipe) notify(ctx context.Context, session, method string, params any) {
	ctx, cancel := context.WithTimeout(ctx, chromeCommandTimeout)
	defer cancel()
	_ = p.send(ctx, chromeCommand{p.id.Add(1), session, method, params})
}

func (p *chromePipe) send(ctx context.Context, command chromeCommand) error {
	frame, err := json.Marshal(command)
	if err != nil {
		return errors.New("could not encode private browser command")
	}
	p.writes.Lock()
	defer p.writes.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if deadline, ok := ctx.Deadline(); ok {
		if err := p.write.SetWriteDeadline(deadline); err != nil {
			return errors.New("could not set private browser command deadline")
		}
	}
	if _, err := p.write.Write(append(frame, 0)); err != nil {
		p.close()
		return errors.New("could not send private browser command")
	}
	return nil
}
