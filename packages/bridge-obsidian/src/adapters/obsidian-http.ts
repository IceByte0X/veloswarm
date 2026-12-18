import * as obsidian from 'obsidian';
import type {
  HttpAdapter,
  HttpRequestOptions,
  HttpResponseData,
} from '@synapse/shared-protocol';

type ObsidianRequestUrlFn = (opts: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  throw?: boolean;
}) => Promise<{
  status: number;
  text: string;
  json: unknown;
  headers?: Record<string, string>;
}>;

export class ObsidianHttpAdapter implements HttpAdapter {
  async request(opts: HttpRequestOptions): Promise<HttpResponseData> {
    const reqUrlFn = (obsidian as unknown as { requestUrl?: ObsidianRequestUrlFn }).requestUrl;
    const timeoutMs =
      typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 0;

    if (typeof reqUrlFn === 'function') {
      const callPromise = reqUrlFn({
        url: opts.url,
        method: opts.method || 'GET',
        headers: opts.headers,
        body: opts.body,
        throw: false,
      });

      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const resp =
          timeoutMs > 0
            ? await Promise.race([
                callPromise,
                new Promise<never>((_resolve, reject) => {
                  timer = setTimeout(() => {
                    reject(new Error(`HTTP request timed out after ${timeoutMs}ms`));
                  }, timeoutMs);
                }),
              ])
            : await callPromise;

        const text = typeof resp.text === 'string' ? resp.text : '';
        let json: unknown = null;
        if (text) {
          try {
            json = JSON.parse(text);
          } catch {
            try {
              json = resp.json;
            } catch {
              json = null;
            }
          }
        }
        return {
          status: resp.status,
          json,
          text,
          headers: resp.headers,
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    const controller = new AbortController();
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
