import { isIP } from 'node:net';
import { requestOrigin, trustsForwardingHeaders } from '../shared/deployment.js';
import http from 'node:http';
import https from 'node:https';

const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
function endToEndHeaders(headers) {
  const result = { ...headers };
  const connectionHeaders = String(headers.connection || '').split(',').map(value => value.trim().toLowerCase());
  for (const name of [...hopHeaders, ...connectionHeaders]) delete result[name];
  return result;
}

// Only the adjacent trusted proxy may supply the client's address. Never
// forward the original chain, especially when its left side is user-controlled.
export function forwardingHeaders(req, origin) {
  const address = trustsForwardingHeaders(req) && req.headers['x-forwarded-for']?.split(',').at(-1).trim();
  return {
    'x-forwarded-host': origin.host,
    'x-forwarded-proto': origin.protocol.slice(0, -1),
    'x-forwarded-for': address && isIP(address) ? address : req.socket.remoteAddress,
  };
}

// Stream unchanged bodies and responses: multipart uploads, byte ranges, SSE,
// redirects, and every Set-Cookie header must survive the same-origin proxy.
export function backendProxy(target, rewrite = path => path) {
  const upstream = new URL(target);
  const transport = upstream.protocol === 'https:' ? https : http;
  return (req, res) => {
    // Never let connection-specific tokens remove auth, origin or framing
    // headers that the upstream relies on.
    const connection = String(req.headers.connection || '').toLowerCase().split(',').map(name => name.trim());
    if (connection.some(name => !hopHeaders.includes(name) && Object.hasOwn(req.headers, name))) {
      return res.status(400).json({ error: 'Invalid connection headers' });
    }

    let origin;
    try {
      origin = new URL(requestOrigin(req));
    } catch {
      return res.status(400).json({ error: 'Invalid request origin' });
    }

    const headers = { ...endToEndHeaders(req.headers), ...forwardingHeaders(req, origin), host: origin.host };
    for (const name of ['forwarded', 'x-forwarded-ssl', 'x-original-host', 'x-real-ip', 'x-forwarded-port', 'x-meta-injection']) {
      delete headers[name];
    }
    const request = transport.request({
      protocol: upstream.protocol,
      hostname: upstream.hostname.replace(/^\[|\]$/g, ''),
      port: upstream.port,
      method: req.method,
      path: rewrite(req.originalUrl),
      headers,
    }, response => {
      res.writeHead(response.statusCode, endToEndHeaders(response.headers));
      res.flushHeaders();
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    request.on('error', () => {
      if (!res.headersSent) res.status(502).json({ error: 'Backend unavailable' });
      else res.destroy();
    });
    req.on('error', () => request.destroy());
    req.on('aborted', () => request.destroy());
    res.on('close', () => { if (!res.writableEnded) request.destroy(); });
    req.pipe(request);
  };
}
