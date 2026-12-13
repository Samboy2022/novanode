import { describe, expect, it } from 'vitest';
import { PortRegistry, type ServerReadyEvent } from '../../../src/network/port-registry';

describe('S7.1 PortRegistry', () => {
  it('assigns listen(0) from 3000 and rejects a second claim with EADDRINUSE', () => {
    const ports = new PortRegistry();
    const ready: number[] = [];
    ports.on('server-ready', (event) => ready.push((event as ServerReadyEvent).port));
    expect(ports.claim(10, 0, 'http')).toBe(3000);
    expect(ports.claim(10, 0, 'http')).toBe(3001);
    expect(() => ports.claim(12, 3000, 'http')).toThrow(/EADDRINUSE/);
    expect(ports.owner(3000)).toBe(10);
    expect(ready).toEqual([3000, 3001]);
  });

  it('releaseAll drops only that process and emits server-close', () => {
    const ports = new PortRegistry();
    const closed: number[] = [];
    ports.on('server-close', (event) => closed.push((event as { port: number }).port));
    ports.claim(10, 4000, 'http');
    ports.claim(11, 4001, 'net');
    ports.releaseAll(10);
    expect(ports.owner(4000)).toBeUndefined();
    expect(ports.owner(4001)).toBe(11);
    expect(closed).toEqual([4000]);
    expect(ports.list().map((row) => row.port)).toEqual([4001]);
  });
});
