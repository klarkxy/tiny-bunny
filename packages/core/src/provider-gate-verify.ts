import assert from 'node:assert/strict';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { createProviderGate } from './provider-gate.js';

export async function verifyProviderGate() {
  const calls: string[] = [];
  const endpoint = 'https://one.invalid/v1/chat/completions';
  const gate = createProviderGate(async (input, init) => {
    const id = String(init?.body);
    calls.push(id);
    if (id === 'busy') {
      return new Response('limited', {
        status: 429,
        headers: { 'retry-after': '0.1' },
      });
    }
    if (id === 'offline') {
      return new Response(null, {
        status: 503,
        headers: { 'retry-after': new Date(Date.now() + 60_000).toUTCString() },
      });
    }
    if (id === 'hang') return new Promise<Response>(() => {});
    if (id === 'stream') return new Response(new ReadableStream());
    return new Response(String(input));
  });
  const send = (body: string, signal?: AbortSignal, url = endpoint) =>
    gate.fetchImpl(url, { method: 'POST', body, signal });
  try {
    const active = await Promise.all(
      ['a', 'b', 'c', 'd'].map((id) => send(id)),
    );
    const first = send('first');
    const stop = new AbortController();
    const pending = send('aborted', stop.signal);
    const last = send('last');
    stop.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await send('other', undefined, 'https://two.invalid/v1/messages').then(
      (r) => r.text(),
    );
    await send('upload', undefined, 'https://one.invalid/upload');
    assert.deepEqual(calls, ['a', 'b', 'c', 'd', 'other', 'upload']);
    await active[0].body?.cancel();
    await first;
    assert.equal(calls.at(-1), 'first');
    await active[1].text();
    await last;
    assert.equal(calls.at(-1), 'last');
    await Promise.all(
      [first, last, active[2], active[3]].map(async (r) => (await r).text()),
    );

    calls.length = 0;
    const start = Date.now();
    const busy = await send('busy');
    assert.equal(busy.status, 429);
    assert.equal(await busy.text(), 'limited');
    const waiting = ['1', '2', '3', '4', '5'].map((id) => send(id));
    await waiting[0];
    assert.ok(Date.now() - start >= 100);
    assert.deepEqual(calls, ['busy', '1', '2']);
    await (await waiting[0]).text();
    await (await waiting[1]).text();
    await setImmediate();
    assert.deepEqual(calls, ['busy', '1', '2', '3', '4', '5']);
    await Promise.all(waiting.slice(2).map(async (r) => (await r).text()));

    const cancel = new AbortController();
    const stream = await send('stream', cancel.signal);
    const read = stream.text();
    cancel.abort();
    await assert.rejects(read, { name: 'AbortError' });
    const hung = send('hang');
    await send('offline');
    const blocked = Array.from({ length: 128 }, () => send('blocked'));
    await assert.rejects(send('overflow'), /queue is full/);
    await setTimeout(5);
    gate.close();
    await Promise.all(
      [hung, ...blocked].map((call) =>
        assert.rejects(call, { name: 'AbortError' }),
      ),
    );
    await assert.rejects(send('closed'), { name: 'AbortError' });
    assert.deepEqual(calls.slice(-3), ['stream', 'hang', 'offline']);
  } finally {
    gate.close();
  }
}
