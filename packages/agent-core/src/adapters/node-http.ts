import type {
  HttpAdapter,
  HttpRequestOptions,
  HttpResponseData,
} from '@synapse/shared-protocol';

export class NodeHttpAdapter implements HttpAdapter {
  async request(opts: HttpRequestOptions): Promise<HttpResponseData> {
    const controller = new AbortController();
    const timeoutMs =
      typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 0;
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
      const resp = await fetch(opts.url, {
        method: opts.method || 'GET',
        headers: opts.headers,
        body: opts.body,
        signal: controller.signal,
      });

      const text = await resp.text();
      let json: unknown = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }

      const headers: Record<string, string> = {};
      resp.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });

      return {
        status: resp.status,
        json,
        text,
        headers,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

let defaultHttpAdapter: HttpAdapter = new NodeHttpAdapter();

export function setDefaultHttpAdapter(adapter: HttpAdapter): void {
  defaultHttpAdapter = adapter;
}

export function getDefaultHttpAdapter(): HttpAdapter {
  return defaultHttpAdapter;
}

export async function performHttp(opts: HttpRequestOptions): Promise<HttpResponseData> {
  return defaultHttpAdapter.request(opts);
}
