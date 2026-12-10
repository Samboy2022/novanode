/**
 * Preview relay page (11 §3.1, S7.2). Bundled into `__nn_relay__.html`.
 *
 * Registers the Runtime Service Worker, tells the host it is ready, and forwards `attach`
 * (the kernel's MessagePort) to the worker. `attach` from any other origin is ignored.
 * A `reload` from the host updates the worker and reloads this page (build-hash mismatch).
 */
import { RELAY_KEEPALIVE_MS, acceptsAttach, hostOriginFromHash } from './relay-core';

const hostOrigin = hostOriginFromHash(location.hash, __NN_ALLOWED_HOST_ORIGINS__);

if (hostOrigin) {
  const parentWindow = window.parent;
  void navigator.serviceWorker.register(`/__runtime_sw__.js?v=${__NN_BUILD__}`, { scope: '/' }).then(async (registration) => {
    await navigator.serviceWorker.ready;
    parentWindow.postMessage({ type: 'relay-ready', build: __NN_BUILD__ }, hostOrigin);

    navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { type?: string; instanceId?: string } | null;
      if (data?.type === 'need-port' && data.instanceId) {
        parentWindow.postMessage({ type: 'need-port', instanceId: data.instanceId }, hostOrigin);
      }
    });

    window.setInterval(() => {
      navigator.serviceWorker.controller?.postMessage({ type: 'keepalive' });
    }, RELAY_KEEPALIVE_MS);

    window.addEventListener('message', (event: MessageEvent) => {
      if (!acceptsAttach(event.origin, __NN_ALLOWED_HOST_ORIGINS__)) return;
      const data = event.data as { type?: string; instanceId?: string; port?: MessagePort } | null;
      if (!data) return;
      if (data.type === 'reload') {
        void registration.update().finally(() => location.reload());
        return;
      }
      if (data.type !== 'attach' || !data.instanceId || !data.port) return;
      const instanceId = data.instanceId;
      const transferred = data.port;
      const deliver = () => {
        const controller = navigator.serviceWorker.controller;
        if (!controller) return false;
        controller.postMessage({ type: 'register-instance', instanceId, hostOrigin, port: transferred }, [transferred]);
        return true;
      };
      // The first `attach` can win the race against `controllerchange` after `skipWaiting`.
      if (!deliver()) navigator.serviceWorker.addEventListener('controllerchange', () => deliver(), { once: true });
    });
  });
}
