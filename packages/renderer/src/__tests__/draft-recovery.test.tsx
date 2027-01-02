import type { BunnyBridge } from '@tiny-bunny/shared-contract';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { useComposerAndCards } from '../features/chat/useComposerAndCards';
import { createLatestRequestGuard } from '../hooks/useLatestRequest';
import { type ConversationKey, createAppStores } from '../stores';
import { createConversationStore } from '../stores/conversation-store';

const key = 'miniapp:notes';
const file = {
  id: 'file',
  name: 'one.txt',
  kind: 'file',
  mimeType: 'text/plain',
  sizeBytes: 1,
} as const;
const folder = { id: 'folder', name: 'notes', kind: 'folder' } as const;

type Submit = ReturnType<typeof useComposerAndCards>['send'];
function Harness({
  args,
  capture,
}: {
  args: Parameters<typeof useComposerAndCards>[0];
  capture: (submit: Submit) => void;
}) {
  capture(useComposerAndCards(args).send);
  return null;
}

describe('draft recovery', () => {
  it('reports only the latest save result per conversation without disturbing input', async () => {
    let finish = () => {};
    const save = vi
      .fn<NonNullable<BunnyBridge['drafts']>['save']>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve('failed');
          }),
      )
      .mockResolvedValueOnce('limit')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue('saved');
    const stores = createAppStores({ save, load: vi.fn() });
    const store = stores.conversation;
    store.setDraft('bunny', 'old');
    store.setDraft('bunny', 'new');
    store.setDraft(key, 'other');
    await vi.waitFor(() =>
      expect(store.getConversation(key).draftSaveWarning).toContain('磁盘'),
    );
    expect(store.getConversation('bunny').draftSaveWarning).toContain('上限');
    store.setDraft('bunny', 'ok');
    await vi.waitFor(() =>
      expect(store.getConversation('bunny').draftSaveWarning).toBeUndefined(),
    );
    finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getConversation('bunny').draftSaveWarning).toBeUndefined();
    expect(store.getConversation('bunny').draft).toBe('ok');
    expect(save).toHaveBeenCalledTimes(4);
    stores.dispose();
  });
  it('persists only text and restores interrupted, failed and newer edits independently', () => {
    const save = vi
      .fn<NonNullable<BunnyBridge['drafts']>['save']>()
      .mockResolvedValue('saved');
    const bridge = { save, load: vi.fn() };
    const stores = createAppStores(bridge);
    const store = stores.conversation;
    store.setDraft('bunny', '  hello\n');
    store.addAttachments('bunny', [file]);
    store.addFolders('bunny', [folder]);
    store.beginSend('bunny', 'pending');
    const interrupted = save.mock.calls.at(-1)?.[0];
    expect(interrupted?.sends).toEqual([
      { requestId: 'pending', draft: '  hello\n' },
    ]);
    expect(JSON.stringify(interrupted)).not.toContain('folder');
    store.restoreDetailDrafts({ notes: 'original' });
    store.beginSend(key, 'failed');
    store.setDraft(key, 'newer');
    store.finishSend(key, 'failed', false);
    const failed = save.mock.calls.at(-1)?.[0];
    if (!interrupted || !failed) throw new Error('Missing snapshots');
    stores.dispose();
    save.mockClear();
    const reopened = createAppStores(bridge, [interrupted, failed]);
    const restored = reopened.conversation;
    expect(save).not.toHaveBeenCalled();
    expect(restored.getConversation('bunny')).toMatchObject({
      draft: '  hello\n',
      attachments: [],
      folders: [],
      sends: [],
    });
    expect(restored.getConversation(key)).toMatchObject({
      draft: 'newer',
      sends: [{ status: 'failed', draft: 'original' }],
    });
    restored.resolveFailedDraft(key, 'failed', true);
    restored.beginSend(key, 'ack');
    restored.finishSend(key, 'ack', true);
    const admitted = save.mock.calls.at(-1)?.[0];
    if (!admitted) throw new Error('Missing acknowledgement');
    const again = createAppStores(bridge, [admitted]);
    again.conversation.restoreDetailDrafts({ notes: 'original' });
    expect(again.conversation.getConversation(key).draft).toBe('');
    restored.reset();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'bunny', draft: '', sends: [] }),
    );
    reopened.dispose();
    again.dispose();
  });

  it('keeps edits and attachments separate after a late rejection in another conversation', async () => {
    const stores = createAppStores();
    const store = stores.conversation;
    let active: ConversationKey = key;
    let reject!: (error: Error) => void;
    const pending = new Promise<never>((_, fail) => {
      reject = fail;
    });
    const send = vi.fn(() => pending);
    let submit!: Submit;
    renderToStaticMarkup(
      <Harness
        capture={(callback) => {
          submit = callback;
        }}
        args={{
          liveBridge: { realtime: { send } } as unknown as BunnyBridge,
          stores,
          activePlugins: [],
          navigationGuard: createLatestRequestGuard(),
          getCurrentConversationMeta: () => ({
            key: active,
            conversationId: active,
            segmentId: 'one',
            busy: false,
            messages: [],
            plugins: [],
          }),
          notify: vi.fn(),
        }}
      />,
    );
    store.setDraft(key, '  original\n');
    store.addAttachments(key, [file]);
    store.addFolders(key, [folder]);
    const sending = submit();
    expect(send).toHaveBeenCalledWith(
      key,
      expect.objectContaining({ text: 'original' }),
    );
    expect(store.getConversation(key).draft).toBe('');
    store.revokeFolderAcrossAll(folder.id);
    store.setDraft(key, 'edit');
    const newer = { ...file, id: 'new' };
    store.addAttachments(key, [newer]);
    active = 'bunny';
    store.setDraft(active, 'other');
    reject(new Error('offline'));
    await sending;
    expect(store.getConversation(active).draft).toBe('other');
    const edited = store.getConversation(key);
    expect(edited.draft).toBe('edit');
    expect(edited.attachments).toEqual([newer]);
    const failed = edited.sends?.[0];
    expect(failed).toMatchObject({
      status: 'failed',
      draft: '  original\n',
      attachments: [file],
      folders: [],
    });
    if (!failed) throw new Error('Expected failed send');
    store.resolveFailedDraft(key, failed.requestId, true);
    expect(store.getConversation(key)).toMatchObject({
      draft: '  original\n\nedit',
      attachments: [file, newer],
      folders: [],
      sends: [],
    });
    stores.dispose();
  });

  it('guards repeated detail restore across admission while accepting fresh text', () => {
    const store = createConversationStore();
    store.restoreDetailDrafts({ notes: 'initial' });
    store.setDraft(key, 'edited');
    store.beginSend(key, 'first');
    store.restoreDraftIfEmpty(key, 'initial');
    expect(store.getConversation(key).draft).toBe('');
    store.finishSend(key, 'first', true);
    store.restoreDetailDrafts({ notes: 'initial' });
    expect(store.getConversation(key).draft).toBe('');
    store.restoreDetailDrafts({ notes: 'later' });
    expect(store.getConversation(key).draft).toBe('later');
  });

  it('recognizes live appends replayed after a locally edited draft was sent', () => {
    const store = createConversationStore();
    store.appendDraft(key, 'from ');
    store.appendDraft(key, 'app');
    store.setDraft(key, 'edited locally');
    store.beginSend(key, 'first');
    store.finishSend(key, 'first', true);
    store.restoreDetailDrafts({ notes: 'from app' });
    expect(store.getConversation(key).draft).toBe('');
    store.appendDraft(key, 'from app');
    expect(store.getConversation(key).draft).toBe('from app');
  });

  it('restores exact inputs once and ignores stale receipts after reset', () => {
    const store = createConversationStore();
    store.setDraft(key, '  text\n');
    store.addFolders(key, [folder]);
    store.beginSend(key, 'first');
    store.finishSend(key, 'first', false);
    store.finishSend(key, 'first', false);
    expect(store.getConversation(key)).toMatchObject({
      draft: '  text\n',
      folders: [folder],
      sends: [],
    });
    store.beginSend(key, 'second');
    store.reset();
    store.finishSend(key, 'second', false);
    expect(store.getConversation(key).draft).toBe('');
  });

  it('keeps overlapping sends isolated and defers recovery until a successful send leaves an empty composer', () => {
    const store = createConversationStore();
    store.setDraft(key, 'one');
    store.beginSend(key, 'a');
    store.setDraft(key, 'two');
    store.beginSend(key, 'b');
    store.setDraft(key, 'three');
    store.finishSend(key, 'b', false);
    store.resolveFailedDraft(key, 'b', false);
    store.finishSend(key, 'a', true);
    expect(store.getConversation(key).draft).toBe('three');
    store.beginSend(key, 'c');
    store.finishSend(key, 'c', true);
    expect(store.getConversation(key)).toMatchObject({
      draft: 'two',
      sends: [],
    });
  });
});
