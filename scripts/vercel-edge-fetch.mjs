import { resolve4 as dnsResolve4 } from 'node:dns/promises';
import https from 'node:https';
import { isIPv4 } from 'node:net';
import { Readable } from 'node:stream';

const VERCEL_PREVIEW_HOST_RE = /^[a-z0-9-]+\.vercel\.app$/i;
const DEFAULT_EDGE_HOSTS = Object.freeze(['cname.vercel-dns.com', 'vercel-dns.com']);
const NETWORK_ERROR_CODES = new Set([
  'ENETUNREACH',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
]);

export function isVercelPreviewHostname(hostname) {
  return typeof hostname === 'string' && VERCEL_PREVIEW_HOST_RE.test(hostname);
}

export async function resolveVercelEdgeIpv4s(resolve4 = dnsResolve4, edgeHosts = DEFAULT_EDGE_HOSTS) {
  const seen = new Set();
  const ips = [];
  for (const host of edgeHosts) {
    try {
      const resolved = await resolve4(host);
      for (const ip of resolved) {
        if (typeof ip === 'string' && isIPv4(ip) && !seen.has(ip)) {
          seen.add(ip);
          ips.push(ip);
        }
      }
    } catch {
      // Try the next Vercel edge hostname.
    }
  }
  return ips;
}

function extractNetworkCode(error) {
  if (!error || typeof error !== 'object') return undefined;
  if ('cause' in error && error.cause && typeof error.cause === 'object') {
    if ('code' in error.cause && typeof error.cause.code === 'string') {
      return error.cause.code;
    }
    if ('errors' in error.cause && Array.isArray(error.cause.errors)) {
      for (const inner of error.cause.errors) {
        if (inner && typeof inner === 'object' && 'code' in inner && typeof inner.code === 'string') {
          if (NETWORK_ERROR_CODES.has(inner.code)) return inner.code;
        }
      }
    }
  }
  if ('code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

function isRetriableNetworkError(error) {
  const code = extractNetworkCode(error);
  return typeof code === 'string' && NETWORK_ERROR_CODES.has(code);
}

function parseTargetUrl(input) {
  if (input instanceof URL) return input;
  if (typeof input === 'string') return new URL(input);
  return new URL(input.url);
}

async function toBuffer(body) {
  if (body === null || body === undefined) return undefined;
  if (typeof body === 'string') return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  const arrayBuffer = await new Response(body).arrayBuffer();
  return Buffer.from(arrayBuffer);
}

function abortReason(signal) {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

export async function httpsFetchViaIpv4(input, init, ipv4) {
  if (!isIPv4(ipv4)) {
    throw new Error('Expected a valid IPv4 address for Vercel edge routing');
  }
  const url = parseTargetUrl(input);
  if (url.protocol !== 'https:') {
    throw new Error('Vercel edge IPv4 routing requires HTTPS');
  }
  const baseRequest = input instanceof Request ? input : undefined;
  const method = (init?.method ?? baseRequest?.method ?? 'GET').toUpperCase();
  const signal = init?.signal ?? baseRequest?.signal;
  if (signal?.aborted) {
    throw abortReason(signal);
  }

  const mergedHeaders = new Headers(baseRequest?.headers);
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => {
      mergedHeaders.set(key, value);
    });
  }

  const rawBody = init && 'body' in init ? init.body : baseRequest?.body;
  const payload = await toBuffer(rawBody);
  const requestHeaders = {};
  mergedHeaders.forEach((value, key) => {
    requestHeaders[key] = value;
  });
  if (!mergedHeaders.has('host')) {
    requestHeaders.host = url.host;
  }
  if (payload !== undefined && !mergedHeaders.has('content-length')) {
    requestHeaders['content-length'] = String(payload.byteLength);
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    let activeRes;
    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(err);
    };

    const req = https.request({
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port ? Number(url.port) : 443,
      path: `${url.pathname}${url.search}`,
      method,
      headers: requestHeaders,
      servername: url.hostname,
      rejectUnauthorized: true,
      family: 4,
      autoSelectFamily: false,
      agent: false,
      lookup(_hostname, lookupOptions, callback) {
        if (typeof lookupOptions === 'function') {
          lookupOptions(null, ipv4, 4);
          return;
        }
        if (lookupOptions && lookupOptions.all) {
          callback(null, [{ address: ipv4, family: 4 }]);
          return;
        }
        callback(null, ipv4, 4);
      },
    });

    const onAbort = () => {
      const reason = abortReason(signal);
      req.destroy(reason instanceof Error ? reason : new Error('Aborted'));
      activeRes?.destroy(reason instanceof Error ? reason : new Error('Aborted'));
      finishReject(reason);
    };
    const cleanupAbort = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('response', (res) => {
      activeRes = res;
      const status = res.statusCode ?? 500;
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) responseHeaders.append(key, item);
        } else if (typeof value === 'string') {
          responseHeaders.append(key, value);
        }
      }
      const hasNullBody = method === 'HEAD' || status === 204 || status === 205 || status === 304;
      res.once('end', cleanupAbort);
      res.once('close', cleanupAbort);
      res.once('error', cleanupAbort);
      if (hasNullBody) {
        res.resume();
        finishResolve(new Response(null, { status, statusText: res.statusMessage ?? '', headers: responseHeaders }));
        return;
      }
      const bodyStream = Readable.toWeb(res);
      finishResolve(new Response(bodyStream, { status, statusText: res.statusMessage ?? '', headers: responseHeaders }));
    });

    req.on('error', (err) => {
      if (signal?.aborted) {
        finishReject(abortReason(signal));
        return;
      }
      finishReject(new TypeError('fetch failed', { cause: err }));
    });

    if (payload !== undefined) {
      req.end(payload);
    } else {
      req.end();
    }
  });
}

export function createVercelEdgeFetch(options = {}) {
  const {
    baseFetch = fetch,
    ipv4Fetch = httpsFetchViaIpv4,
    resolveEdgeIps = resolveVercelEdgeIpv4s,
    edgeIpv4 = process.env.VERCEL_PREVIEW_EDGE_IPV4,
  } = options;

  const trimmedOverride = typeof edgeIpv4 === 'string' ? edgeIpv4.trim() : '';
  if (trimmedOverride && !isIPv4(trimmedOverride)) {
    throw new Error('Invalid VERCEL_PREVIEW_EDGE_IPV4: expected an IPv4 address');
  }
  let cachedEdgeIp = trimmedOverride || undefined;

  return async function vercelEdgeFetch(input, init) {
    const url = parseTargetUrl(input);
    if (url.protocol !== 'https:' || !isVercelPreviewHostname(url.hostname)) {
      return await baseFetch(input, init);
    }

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (cachedEdgeIp) {
      try {
        return await ipv4Fetch(input, init, cachedEdgeIp);
      } catch (err) {
        if (trimmedOverride || !isRetriableNetworkError(err) || signal?.aborted) {
          throw err;
        }
        cachedEdgeIp = undefined;
      }
    }

    let directError;
    try {
      return await baseFetch(input, init);
    } catch (err) {
      if (!isRetriableNetworkError(err) || signal?.aborted) {
        throw err;
      }
      directError = err;
    }

    const edgeIps = await resolveEdgeIps();
    if (edgeIps.length === 0) {
      throw directError;
    }

    let lastError = directError;
    for (const ip of edgeIps) {
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      try {
        const response = await ipv4Fetch(input, init, ip);
        cachedEdgeIp = ip;
        return response;
      } catch (err) {
        if (!isRetriableNetworkError(err) || signal?.aborted) {
          throw err;
        }
        lastError = err;
      }
    }
    throw lastError;
  };
}
