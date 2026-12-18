import { AccountReadOutboxService } from './account-read-outbox.service';

describe('private account read outbox', () => {
  function harness() {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    spyOnProperty(navigator, 'onLine', 'get').and.returnValue(true);
    let saved = { revision: 0, state: [] as { conversationId: string; messageId: string }[] };
    const sync = jasmine.createSpy('syncReadReceipts').and.resolveTo();
    let generation = 1;
    const service: any = Object.assign(Object.create(AccountReadOutboxService.prototype), {
      auth: { session: () => ({ user: { id: 'alice' }, device: { id: 'phone' } }), sessionGeneration: () => generation },
      lock: { isContentLocked: () => false },
      realtime: { syncReadReceipts: sync },
      history: {
        readRatchetState: async () => structuredClone(saved),
        commitRatchetState: async (_user: string, _key: string, revision: number, state: typeof saved.state) => {
          expect(revision).toBe(saved.revision);
          saved = { revision: revision + 1, state: structuredClone(state) };
        },
      },
      serial: Promise.resolve(), mayHavePending: true, running: false, queueVersion: 0,
    });
    return { service, sync, pending: () => saved.state, switchAccount: () => generation++ };
  }

  it('flushes newly queued reads immediately after an in-flight request, without the next timer tick', async () => {
    const { service, sync, pending } = harness();
    let release!: () => void;
    const response = new Promise<void>(resolve => release = resolve);
    let start!: () => void;
    const started = new Promise<void>(resolve => start = resolve);
    sync.and.callFake(async () => { start(); await response; });
    const first = service.publish('chat', ['one']);
    await started;
    await service.publish('chat', ['two', 'two']);
    release();
    await first;
    expect(sync.calls.allArgs()).toEqual([['chat', ['one']], ['chat', ['two']]]);
    expect(pending()).toEqual([]);
  });

  it('keeps a failed chat queued while draining every batch of a healthy conversation', async () => {
    const { service, sync, pending } = harness();
    sync.and.callFake(async (id: string) => { if (id === 'failed') throw Error('unavailable'); });
    await service.publish('failed', ['offline']);
    const ids = Array.from({ length: 201 }, (_, i) => 'm' + i);
    await service.publish('other', ids);
    expect(sync.calls.allArgs().filter(([id]) => id === 'other').flatMap(([, batch]) => batch)).toEqual(ids);
    expect(pending()).toEqual([{ conversationId: 'failed', messageId: 'offline' }]);
    sync.and.resolveTo();
    await service.flush();
    expect(pending()).toEqual([]);
  });

  it('never clears the previous session queue when the account changes during delivery', async () => {
    const { service, sync, pending, switchAccount } = harness();
    sync.and.callFake(async () => { switchAccount(); });
    await service.publish('chat', ['one']);
    expect(pending()).toEqual([{ conversationId: 'chat', messageId: 'one' }]);
  });
});
