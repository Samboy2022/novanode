/**
 * Preview URLs (11 §4, FR-12.1).
 *
 * Path mode: `https://preview.example/{__virtual__}/{instanceId}/{port}/{path}`.
 * Subdomain mode: `https://{instanceId}-{port}.preview.example/{path}`.
 */
/** What {@link previewUrl} needs to know about this tab. */
export interface PreviewTarget {
  previewOrigin: string;
  instanceId: string;
  mode?: 'path' | 'subdomain';
}

/** `Runtime.previewUrl(port, path)` once a runtime is bound to a preview origin. */
export function previewUrl(target: PreviewTarget, port: number, path = '/'): string {
  const suffix = path.startsWith('/') ? path : `/${path}`;
  const origin = target.previewOrigin.replace(/\/$/, '');
  if (target.mode === 'subdomain') {
    const url = new URL(origin);
    url.hostname = `${target.instanceId}-${port}.${url.hostname}`;
    url.pathname = suffix;
    return url.toString();
  }
  const tail = suffix === '/' ? '' : suffix.slice(1);
  return `${origin}/__virtual__/${encodeURIComponent(target.instanceId)}/${port}/${tail}`;
}
