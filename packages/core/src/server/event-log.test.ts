import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, it } from 'node:test';

import type {
  ConversationId,
  ConversationQueue,
} from '@tiny-bunny/shared-contract';

import { ConversationQueueEventHub } from './event-log.js';
import { HttpError } from './validation.js';

class MockSseResponse extends EventEmitter {
  statusCode = 0;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  writeError: Error | undefined;
  writeAttempts = 0;

  writeHead(statusCode: number, headers: Record<string, string>): this {
    this.statusCode = statusCode;
    this.headers = headers;
    return this;
  }

  flushHeaders(): void {
    // no-op
  }

  write(chunk: string): boolean {
    this.writeAttempts += 1;
    if (this.writeError) {
      throw this.writeError;
    }
    if (this.writableEnded || this.destroyed) {
      throw new Error('Cannot write to closed mock response');
    }
    this.chunks.push(chunk);
    return true;
  }

  end(): this {
    this.writableEnded = true;
    this.emit('close');
    return this;
  }

  asServerResponse(): ServerResponse {
    return this as unknown as ServerResponse;
  }
}

function makeQueue(
  conversationId: ConversationId,
  revision: number,
): ConversationQueue {
  return {
    conversationId,
    revision: `rev-${revision}`,
    messages: [],
  };
}

describe('ConversationQueueEventHub', () => {
  it('does not allocate streams when attachSseClient rejects invalid or ahead cursors', () => {
    const hub = new ConversationQueueEventHub();

    for (let i = 0; i < 50; i += 1) {
      const resInvalid = new MockSseResponse();
      assert.throws(
        () =>
          hub.attachSseClient(
            `miniapp:bad-format-${i}` as ConversationId,
            resInvalid.asServerResponse(),
            'not-a-cursor',
          ),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 400 &&
          err.code === 'INVALID_CURSOR',
      );
      assert.equal(resInvalid.statusCode, 0);

      const resAhead = new MockSseResponse();
      assert.throws(
        () =>
          hub.attachSseClient(
            `miniapp:ahead-${i}` as ConversationId,
            resAhead.asServerResponse(),
            'qev-1',
          ),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 409 &&
          err.code === 'CURSOR_RESYNC_REQUIRED',
      );
      assert.equal(resAhead.statusCode, 0);
    }

    assert.equal(hub.streamCount, 0);
  });

  it('evicts empty streams on client detach while preserving streams with retained events', () => {
    const hub = new ConversationQueueEventHub(2);
    const emptyConv = 'miniapp:empty-stream' as ConversationId;
    const activeConv = 'miniapp:active-stream' as ConversationId;

    const emptyRes = new MockSseResponse();
    const cleanupEmpty = hub.attachSseClient(
      emptyConv,
      emptyRes.asServerResponse(),
      'qev-0',
    );
    assert.equal(hub.streamCount, 1);
    assert.equal(emptyRes.statusCode, 200);
    assert.ok(emptyRes.chunks[0]?.includes(': connected cursor=qev-0'));

    cleanupEmpty();
    assert.equal(hub.streamCount, 0);

    // Multiple clients on an empty stream: evict only when the last client disconnects via socket close.
    const multiA = new MockSseResponse();
    const multiB = new MockSseResponse();
    hub.attachSseClient(emptyConv, multiA.asServerResponse());
    hub.attachSseClient(emptyConv, multiB.asServerResponse());
    assert.equal(hub.streamCount, 1);

    multiA.emit('close');
    assert.equal(hub.streamCount, 1);

    multiB.emit('close');
    assert.equal(hub.streamCount, 0);

    // Synchronous response write failure must not leak a stream entry.
    const brokenRes = new MockSseResponse();
    brokenRes.destroyed = true;
    assert.throws(() =>
      hub.attachSseClient(
        'miniapp:broken-write' as ConversationId,
        brokenRes.asServerResponse(),
      ),
    );
    assert.equal(hub.streamCount, 0);

    // Emit 3 events with retention window of 2 -> retains seq 2 and 3.
    hub.emit(makeQueue(activeConv, 1));
    hub.emit(makeQueue(activeConv, 2));
    hub.emit(makeQueue(activeConv, 3));
    assert.equal(hub.streamCount, 1);
    assert.equal(hub.currentCursor(activeConv), 'qev-3');

    // Attach and disconnect a client; retained events must stay intact for replay.
    const activeRes = new MockSseResponse();
    const cleanupActive = hub.attachSseClient(
      activeConv,
      activeRes.asServerResponse(),
      'qev-1',
    );
    assert.equal(activeRes.chunks.length, 3); // connected + qev-2 + qev-3
    assert.ok(activeRes.chunks[1]?.includes('id: qev-2'));
    assert.ok(activeRes.chunks[2]?.includes('id: qev-3'));
    cleanupActive();
    assert.equal(hub.streamCount, 1);

    // Expired cursor must still throw 410 CURSOR_EXPIRED without corrupting stream state.
    const expiredRes = new MockSseResponse();
    assert.throws(
      () =>
        hub.attachSseClient(activeConv, expiredRes.asServerResponse(), 'qev-0'),
      (err: unknown) =>
        err instanceof HttpError &&
        err.status === 410 &&
        err.code === 'CURSOR_EXPIRED',
    );
    assert.equal(hub.streamCount, 1);
  });

  it('closes all active SSE clients and clears streams in closeAll()', () => {
    const hub = new ConversationQueueEventHub();
    const convA = 'miniapp:close-a' as ConversationId;
    const convB = 'miniapp:close-b' as ConversationId;

    hub.emit(makeQueue(convA, 1));
    const resA = new MockSseResponse();
    const resB = new MockSseResponse();
    hub.attachSseClient(convA, resA.asServerResponse());
    hub.attachSseClient(convB, resB.asServerResponse());

    assert.equal(hub.streamCount, 2);

    hub.closeAll();

    assert.equal(resA.writableEnded, true);
    assert.equal(resB.writableEnded, true);
    assert.equal(hub.streamCount, 0);
    assert.equal(hub.currentCursor(convA), 'qev-0');
  });

  it('evicts empty streams when a heartbeat write throws', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });

    const hub = new ConversationQueueEventHub();
    const convId = 'miniapp:heartbeat-error' as ConversationId;
    const res = new MockSseResponse();

    hub.attachSseClient(convId, res.asServerResponse());
    assert.equal(hub.streamCount, 1);
    const initialWrites = res.writeAttempts;

    res.writeError = new Error('Simulated heartbeat write failure');
    t.mock.timers.tick(15_000);

    assert.equal(res.writeAttempts, initialWrites + 1);
    assert.equal(hub.streamCount, 0);

    // Ensure the heartbeat interval was cleared and no further writes occur.
    t.mock.timers.tick(30_000);
    assert.equal(res.writeAttempts, initialWrites + 1);
  });
});
