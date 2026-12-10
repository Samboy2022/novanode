import { describe, expect, it } from 'vitest';
import { WebSocketBridge } from '../../../src/network/ws-bridge';
import type { KernelToWorker, WorkerToKernel } from '../../../src/shared/protocol';

describe('WebSocketBridge', () => {
  it('routes ws-open to the owning worker and echoes ws-send', async () => {
    const posted: KernelToWorker[] = [];
    const bridge = new WebSocketBridge({
      owner: (port) => (port === 3000 ? 7 : undefined),
      post: (_pid, msg) => posted.push(msg),
    });

    const channel = new MessageChannel();
    const fromPreview: unknown[] = [];
    channel.port2.onmessage = (event) => fromPreview.push(event.data);
    bridge.attach(channel.port1);

    channel.port2.postMessage({
      type: 'ws-open',
      connId: 'c1',
      url: 'https://preview.example/__virtual__/demo/3000/echo',
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(posted[0]).toMatchObject({ type: 'ws-open', connId: 'c1', port: 3000, url: '/echo' });

    channel.port2.postMessage({ type: 'ws-send', connId: 'c1', data: 'ping' });
    await new Promise((r) => setTimeout(r, 0));
    expect(posted[1]).toMatchObject({ type: 'ws-message', connId: 'c1', data: 'ping' });

    bridge.fromWorker({ type: 'ws-send', pid: 7, connId: 'c1', data: 'ping' } as WorkerToKernel);
    await new Promise((r) => setTimeout(r, 0));
    expect(fromPreview.filter((msg) => (msg as { type?: string }).type === 'ws-message')[0]).toMatchObject({
      type: 'ws-message',
      connId: 'c1',
      data: 'ping',
    });
  });
});

