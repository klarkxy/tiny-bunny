import type { CoreEvent, ShellState } from '@tiny-bunny/shared-contract';
import { mockShell } from '@tiny-bunny/shared-contract/mock-data';
import { describe, expect, it } from 'vitest';
import {
  applyCoreEvent,
  applyCoreEvents,
  createCoreEventBatcher,
} from '../streaming-events';

function createFrameController() {
  let nextId = 1;
  const pending = new Map<number, () => void>();
  const canceled: number[] = [];

  return {
    scheduleFrame(cb: () => void): number {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    },
    cancelFrame(id: number): void {
      canceled.push(id);
      pending.delete(id);
    },
    flushFrame(): number {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const cb of callbacks) cb();
      return callbacks.length;
    },
    get pendingCount(): number {
      return pending.size;
    },
    canceled,
  };
}

function makeBaseShell(): ShellState {
  return {
    ...mockShell,
    bunny: {
      ...mockShell.bunny,
      segmentId: 'seg-1',
      messages: [],
    },
    details: {},
  };
}

describe('createCoreEventBatcher', () => {
  it('coalesces consecutive message.delta events with the same (source, segmentId, messageId) into one frame flush', () => {
    const frames = createFrameController();
    const appliedBatches: (readonly CoreEvent[])[] = [];
    let state = makeBaseShell();

    const batcher = createCoreEventBatcher({
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
      onApply(events) {
        appliedBatches.push(events);
        state = applyCoreEvents(state, events);
      },
    });

    batcher.push({
      type: 'message.delta',
      cursor: '1',
      at: '2026-01-01T00:00:01Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'Hello',
    });
    batcher.push({
      type: 'message.delta',
      cursor: '2',
      at: '2026-01-01T00:00:02Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: ', ',
    });
    batcher.push({
      type: 'message.delta',
      cursor: '3',
      at: '2026-01-01T00:00:03Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'world!',
    });

    // Nothing applied before the animation frame ticks, and only one rAF is scheduled.
    expect(appliedBatches).toHaveLength(0);
    expect(frames.pendingCount).toBe(1);
    expect(batcher.pendingCount).toBe(1);

    frames.flushFrame();

    expect(appliedBatches).toHaveLength(1);
    expect(appliedBatches[0]).toHaveLength(1);
    expect(appliedBatches[0]?.[0]).toMatchObject({
      type: 'message.delta',
      messageId: 'a-1',
      text: 'Hello, world!',
      cursor: '3',
    });
    expect(state.bunny.messages).toHaveLength(1);
    expect(state.bunny.messages[0]).toMatchObject({
      id: 'a-1',
      kind: 'assistant',
      phase: 'streaming',
      text: 'Hello, world!',
    });
  });

  it('preserves ordering when deltas target different (source, segmentId, messageId)', () => {
    const frames = createFrameController();
    const appliedBatches: (readonly CoreEvent[])[] = [];
    let state = makeBaseShell();

    const batcher = createCoreEventBatcher({
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
      onApply(events) {
        appliedBatches.push(events);
        state = applyCoreEvents(state, events);
      },
    });

    batcher.push({
      type: 'message.delta',
      cursor: '1',
      at: '2026-01-01T00:00:01Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'Part 1 ',
    });
    batcher.push({
      type: 'message.delta',
      cursor: '2',
      at: '2026-01-01T00:00:02Z',
      source: { kind: 'miniapp', appId: 'notes' },
      segmentId: 'notes-1',
      messageId: 'm-1',
      text: 'Note A',
    });
    batcher.push({
      type: 'message.delta',
      cursor: '3',
      at: '2026-01-01T00:00:03Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'Part 2',
    });

    expect(batcher.pendingCount).toBe(3);
    frames.flushFrame();

    expect(appliedBatches).toHaveLength(1);
    expect(appliedBatches[0]).toHaveLength(3);
    expect(state.bunny.messages[0]).toMatchObject({
      id: 'a-1',
      text: 'Part 1 Part 2',
    });
    expect(state.details['notes']?.messages[0]).toMatchObject({
      id: 'm-1',
      text: 'Note A',
    });
  });

  it('flushes buffered deltas synchronously before message.upsert without losing or reordering text', () => {
    const frames = createFrameController();
    const appliedOrder: string[] = [];
    let state = makeBaseShell();

    const batcher = createCoreEventBatcher({
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
      onApply(events) {
        for (const e of events) appliedOrder.push(e.type);
        state = applyCoreEvents(state, events);
      },
    });

    batcher.push({
      type: 'message.delta',
      cursor: '1',
      at: '2026-01-01T00:00:01Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'Draft ',
    });
    batcher.push({
      type: 'message.delta',
      cursor: '2',
      at: '2026-01-01T00:00:02Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'text',
    });

    expect(frames.pendingCount).toBe(1);

    // Final upsert arrives before the animation frame fires.
    batcher.push({
      type: 'message.upsert',
      cursor: '3',
      at: '2026-01-01T00:00:03Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      message: {
        id: 'a-1',
        kind: 'assistant',
        phase: 'final',
        text: 'Finalized text',
        artifacts: [],
        at: '2026-01-01T00:00:03Z',
      },
    });

    expect(appliedOrder).toEqual(['message.delta', 'message.upsert']);
    expect(frames.pendingCount).toBe(0);
    expect(frames.canceled).toHaveLength(1);
    expect(state.bunny.messages).toHaveLength(1);
    expect(state.bunny.messages[0]).toMatchObject({
      id: 'a-1',
      phase: 'final',
      text: 'Finalized text',
    });
  });

  it('flushes buffered deltas before segment.changed and ignores stale deltas for prior segments', () => {
    const frames = createFrameController();
    const appliedOrder: string[] = [];
    let state = makeBaseShell();

    const batcher = createCoreEventBatcher({
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
      onApply(events) {
        for (const e of events) appliedOrder.push(e.type);
        state = applyCoreEvents(state, events);
      },
    });

    batcher.push({
      type: 'message.delta',
      cursor: '1',
      at: '2026-01-01T00:00:01Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'Old segment token',
    });

    batcher.push({
      type: 'segment.changed',
      cursor: '2',
      at: '2026-01-01T00:00:02Z',
      source: { kind: 'bunny' },
      previousSegmentId: 'seg-1',
      segmentId: 'seg-2',
      reason: 'manual',
    });

    expect(appliedOrder).toEqual(['message.delta', 'segment.changed']);
    expect(state.bunny.segmentId).toBe('seg-2');
    expect(state.bunny.messages).toEqual([]);

    // Stale delta for seg-1 arrives after segment.changed -> must be ignored.
    const nextState = applyCoreEvent(state, {
      type: 'message.delta',
      cursor: '3',
      at: '2026-01-01T00:00:03Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'Stale token',
    });
    expect(nextState).toBe(state);
    expect(nextState.bunny.messages).toEqual([]);
  });

  it('flushes buffered deltas synchronously before other non-delta CoreEvents', () => {
    const frames = createFrameController();
    const appliedTypes: string[] = [];

    const batcher = createCoreEventBatcher({
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
      onApply(events) {
        for (const e of events) appliedTypes.push(e.type);
      },
    });

    batcher.push({
      type: 'message.delta',
      cursor: '1',
      at: '2026-01-01T00:00:01Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'hello',
    });
    batcher.push({
      type: 'status.changed',
      cursor: '2',
      at: '2026-01-01T00:00:02Z',
      source: { kind: 'bunny' },
      status: { state: 'idle', label: '我在' },
    });

    expect(appliedTypes).toEqual(['message.delta', 'status.changed']);
    expect(frames.pendingCount).toBe(0);
  });

  it('cancels pending animation frame and clears queue on dispose()', () => {
    const frames = createFrameController();
    let applied = 0;

    const batcher = createCoreEventBatcher({
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
      onApply() {
        applied += 1;
      },
    });

    batcher.push({
      type: 'message.delta',
      cursor: '1',
      at: '2026-01-01T00:00:01Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'pending',
    });

    expect(frames.pendingCount).toBe(1);
    expect(batcher.pendingCount).toBe(1);

    batcher.dispose();

    expect(frames.pendingCount).toBe(0);
    expect(frames.canceled).toHaveLength(1);
    expect(batcher.pendingCount).toBe(0);
    frames.flushFrame();
    expect(applied).toBe(0);
  });

  it('discards pending deltas and cancels pending frame on clear() while remaining usable', () => {
    const frames = createFrameController();
    let state = makeBaseShell();
    const appliedBatches: (readonly CoreEvent[])[] = [];

    const batcher = createCoreEventBatcher({
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
      onApply(events) {
        appliedBatches.push(events);
        state = applyCoreEvents(state, events);
      },
    });

    batcher.push({
      type: 'message.delta',
      cursor: '1',
      at: '2026-01-01T00:00:01Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'Already in snapshot',
    });

    expect(frames.pendingCount).toBe(1);
    expect(batcher.pendingCount).toBe(1);

    // Snapshot overwrite clears pending pre-snapshot deltas.
    batcher.clear();
    expect(frames.pendingCount).toBe(0);
    expect(frames.canceled).toHaveLength(1);
    expect(batcher.pendingCount).toBe(0);
    frames.flushFrame();
    expect(appliedBatches).toHaveLength(0);

    // Subsequent deltas still batch and flush normally.
    batcher.push({
      type: 'message.delta',
      cursor: '2',
      at: '2026-01-01T00:00:02Z',
      source: { kind: 'bunny' },
      segmentId: 'seg-1',
      messageId: 'a-1',
      text: 'Fresh after snapshot',
    });
    frames.flushFrame();

    expect(appliedBatches).toHaveLength(1);
    expect(state.bunny.messages).toHaveLength(1);
    expect(state.bunny.messages[0]).toMatchObject({
      id: 'a-1',
      text: 'Fresh after snapshot',
    });
  });
});
