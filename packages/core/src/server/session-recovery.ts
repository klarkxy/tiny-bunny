import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function identified(value: unknown): value is Record<string, unknown> {
  return record(value) && typeof value.id === 'string' && !!value.id.trim();
}

function named(value: unknown) {
  return identified(value) && typeof value.name === 'string';
}

function source(value: unknown) {
  return (
    record(value) &&
    (value.kind === 'bunny' ||
      (value.kind === 'miniapp' && typeof value.appId === 'string') ||
      (value.kind === 'worker' && typeof value.taskId === 'string'))
  );
}

function card(value: unknown) {
  if (
    !identified(value) ||
    !source(value.source) ||
    typeof value.action !== 'string' ||
    typeof value.requester !== 'string' ||
    typeof value.target !== 'string'
  )
    return false;
  if (value.kind === 'permission') return true;
  return (
    value.kind === 'question' &&
    Array.isArray(value.questions) &&
    value.questions.every(
      (question) =>
        identified(question) &&
        typeof question.prompt === 'string' &&
        (question.kind === 'text' ||
          (Array.isArray(question.options) &&
            question.options.every(
              (option) =>
                identified(option) && typeof option.label === 'string',
            ))),
    )
  );
}

function composer(value: Record<string, unknown>) {
  return (
    typeof value.text === 'string' &&
    Array.isArray(value.attachments) &&
    value.attachments.every(named) &&
    Array.isArray(value.folders) &&
    value.folders.every(named)
  );
}

function message(value: unknown) {
  if (!identified(value) || typeof value.at !== 'string') return false;
  switch (value.kind) {
    case 'user':
      return (
        composer(value) &&
        (value.attachmentRefs === undefined ||
          (Array.isArray(value.attachmentRefs) &&
            value.attachmentRefs.every(named)))
      );
    case 'assistant':
      return (
        typeof value.text === 'string' &&
        (value.phase === 'streaming' || value.phase === 'final') &&
        Array.isArray(value.artifacts) &&
        value.artifacts.every(
          (item) => identified(item) && typeof item.title === 'string',
        )
      );
    case 'notice':
      return typeof value.text === 'string';
    case 'request':
      return typeof value.requestId === 'string';
    case 'progress':
      return typeof value.taskId === 'string';
    case 'turn-over':
      return typeof value.previousSegmentId === 'string';
    default:
      return false;
  }
}

/** Validate the shell's own projection only. Runtime logs and the history archive are independent. */
export function readSessionState(file: string) {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    );
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError))
      throw error;
  }
  const data = record(decoded) ? decoded : {};
  if (data.schemaVersion !== undefined && data.schemaVersion !== 1) {
    throw new Error(
      '无法读取此版本的会话数据，请使用兼容的 Tiny Bunny 版本打开。',
    );
  }
  let damaged = !record(data.bunny);
  for (const key of [
    'details',
    'sessionMessages',
    'queues',
    'board',
    'requestDedupe',
    'miniAppDrafts',
  ]) {
    if (data[key] !== undefined && !record(data[key])) {
      delete data[key];
      damaged = true;
    }
  }
  function clean(value: unknown, valid: (row: unknown) => boolean) {
    if (!Array.isArray(value)) {
      damaged = true;
      return [];
    }
    const rows = value.filter(valid);
    if (rows.length !== value.length) damaged = true;
    return rows;
  }
  function cleanChat(chat: Record<string, unknown>) {
    chat.messages = clean(chat.messages, message);
    if (
      !record(chat.status) ||
      typeof chat.status.label !== 'string' ||
      typeof chat.status.state !== 'string' ||
      ![
        'idle',
        'working',
        'failed',
        'waiting',
        'stopped',
        'background',
      ].includes(chat.status.state)
    ) {
      chat.status = { state: 'idle', label: '我在' };
      damaged = true;
    }
  }
  if (record(data.bunny)) cleanChat(data.bunny);
  else delete data.bunny;
  if (record(data.details)) {
    for (const [id, detail] of Object.entries(data.details)) {
      if (
        !id ||
        ['__proto__', 'prototype', 'constructor'].includes(id) ||
        !record(detail) ||
        !record(detail.source) ||
        detail.source.kind !== 'miniapp' ||
        detail.source.appId !== id ||
        typeof detail.sessionId !== 'string' ||
        !detail.sessionId ||
        typeof detail.segmentId !== 'string' ||
        !detail.segmentId ||
        !Array.isArray(detail.plugins) ||
        !detail.plugins.every(named)
      ) {
        delete data.details[id];
        damaged = true;
        continue;
      }
      cleanChat(detail);
    }
  } else if (data.details !== undefined) damaged = true;
  if (
    data.mode !== undefined &&
    (!record(data.mode) ||
      (data.mode.kind !== 'bunny' &&
        !(
          data.mode.kind === 'miniapp' &&
          typeof data.mode.appId === 'string' &&
          record(data.details) &&
          Object.hasOwn(data.details, data.mode.appId)
        )))
  ) {
    data.mode = { kind: 'bunny' };
    damaged = true;
  }
  if (record(data.sessionMessages)) {
    for (const [id, items] of Object.entries(data.sessionMessages))
      data.sessionMessages[id] = clean(items, message);
  }
  if (record(data.queues)) {
    for (const [id, queue] of Object.entries(data.queues)) {
      if (!record(queue) || !Number.isSafeInteger(queue.revisionSeq)) {
        delete data.queues[id];
        damaged = true;
        continue;
      }
      queue.messages = clean(
        queue.messages,
        (item) =>
          identified(item) &&
          typeof item.enqueuedAt === 'string' &&
          composer(item),
      );
    }
  }
  if (record(data.board)) {
    if (data.board.tasks !== undefined)
      data.board.tasks = clean(
        data.board.tasks,
        (task) =>
          identified(task) &&
          typeof task.title === 'string' &&
          Array.isArray(task.artifacts) &&
          task.artifacts.every(identified) &&
          (task.childSessions === undefined ||
            (Array.isArray(task.childSessions) &&
              task.childSessions.every(
                (child) => record(child) && typeof child.sessionId === 'string',
              ))),
      );
    if (data.board.library !== undefined)
      data.board.library = clean(
        data.board.library,
        (item) =>
          identified(item) &&
          source(item.source) &&
          typeof item.title === 'string',
      );
    if (data.board.miniapps !== undefined)
      data.board.miniapps = clean(data.board.miniapps, named);
  }
  if (data.cards !== undefined) data.cards = clean(data.cards, card);
  if (data.notices !== undefined)
    data.notices = clean(
      data.notices,
      (item) =>
        identified(item) &&
        typeof item.text === 'string' &&
        record(item.target),
    );
  if (damaged) {
    // A failed backup must abort startup before any replacement write.
    const backup = path.join(
      path.dirname(file),
      `state.corrupt-${randomUUID()}.json`,
    );
    writeFileSync(backup, bytes, { flag: 'wx', mode: 0o600, flush: true });
  }
  return { data, damaged };
}
