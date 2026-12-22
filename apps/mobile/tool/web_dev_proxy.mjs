#!/usr/bin/env node
/**
 * Flutter Web 本地调试代理：
 * - 静态托管 apps/mobile/build/web
 * - /im/* 转发到 https://ai.xzrobot.com/im/*（服务端设置 Cookie，代理去掉 Secure 以便本地 http 使用）
 * - /im/ws WebSocket 转发到线上（把 Origin 改写为 https://ai.xzrobot.com 通过服务端 WS 校验）
 * - /sso/* 转发到 https://auth.xzrobot.com/*（Web 端 token 交换与笔记凭证续期走同源，避免 SSO 无 CORS）
 * - /rag/* 转发到 https://ai.xzrobot.com/rag/*（笔记插件调用 RAG 现有接口，携带 Bearer gateway token）
 *
 * 用法：node tool/web_dev_proxy.mjs [port]
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.argv[2] || process.env.PORT || 5273);
const WEB_ROOT = path.resolve(__dirname, '..', 'build', 'web');
const IM_UPSTREAM = 'ai.xzrobot.com';
const SSO_UPSTREAM = 'auth.xzrobot.com';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function rewriteSetCookie(value) {
  const list = Array.isArray(value) ? value : [value];
  return list.map((cookie) =>
    cookie
      .replace(/;\s*Secure/gi, '')
      .replace(/;\s*Domain=[^;]*/gi, '')
  );
}

function proxyHttp(req, res) {
  const isSso = req.url.startsWith('/sso/');
  const upstreamHost = isSso ? SSO_UPSTREAM : IM_UPSTREAM;
  const upstreamPath = isSso ? req.url.slice('/sso'.length) || '/' : req.url;
  const headers = { ...req.headers };
  headers.host = upstreamHost;
  if (isSso) {
    delete headers.origin;
  } else if (headers.origin) {
    headers.origin = 'https://ai.xzrobot.com';
  }
  delete headers.referer;
  delete headers['accept-encoding'];

  const upstreamReq = https.request(
    {
      host: upstreamHost,
      port: 443,
      method: req.method,
      path: upstreamPath,
      headers,
    },
    (upstreamRes) => {
      const outHeaders = { ...upstreamRes.headers };
      if (outHeaders['set-cookie']) {
        outHeaders['set-cookie'] = rewriteSetCookie(outHeaders['set-cookie']);
      }
      if (outHeaders.location) {
        outHeaders.location = String(outHeaders.location).replace(
          'https://ai.xzrobot.com/im/',
          '/im/'
        );
      }
      res.writeHead(upstreamRes.statusCode || 502, outHeaders);
      upstreamRes.pipe(res);
    }
  );
  upstreamReq.on('error', (err) => {
    console.error('[proxy] http error', req.method, req.url, err.message);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: '本地调试代理无法连接上游服务' }));
  });
  req.pipe(upstreamReq);
}

function proxyWs(req, clientSocket, head) {
  const upstream = tls.connect(
    { host: IM_UPSTREAM, port: 443, servername: IM_UPSTREAM },
    () => {
      const headers = { ...req.headers };
      headers.host = IM_UPSTREAM;
      headers.origin = 'https://ai.xzrobot.com';
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [key, value] of Object.entries(headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) lines.push(`${key}: ${item}`);
        } else {
          lines.push(`${key}: ${value}`);
        }
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    }
  );
  const closeBoth = () => {
    upstream.destroy();
    clientSocket.destroy();
  };
  upstream.on('error', (err) => {
    console.error('[proxy] ws upstream error', err.message);
    closeBoth();
  });
  clientSocket.on('error', closeBoth);
  upstream.on('close', closeBoth);
  clientSocket.on('close', closeBoth);
}

function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  const normalized = pathname === '/' ? '/index.html' : pathname;
  let filePath = path.resolve(WEB_ROOT, `.${normalized}`);
  if (!filePath.startsWith(WEB_ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    if (path.extname(normalized) === '') {
      filePath = path.join(WEB_ROOT, 'index.html');
    } else {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
  }
  const ext = path.extname(filePath).toLowerCase();
  const stat = fs.statSync(filePath);
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

if (!fs.existsSync(path.join(WEB_ROOT, 'index.html'))) {
  console.error(`找不到 ${WEB_ROOT}/index.html，请先执行 flutter build web`);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/im/') || req.url === '/im') {
    proxyHttp(req, res);
    return;
  }
  if (req.url.startsWith('/sso/')) {
    proxyHttp(req, res);
    return;
  }
  if (req.url.startsWith('/rag/') || req.url === '/rag') {
    proxyHttp(req, res);
    return;
  }
  serveStatic(req, res);
});

server.on('upgrade', (req, socket, head) => {
  if (req.url && req.url.startsWith('/im/ws')) {
    proxyWs(req, socket, head);
    return;
  }
  socket.destroy();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Flutter web debug proxy: http://127.0.0.1:${PORT}/`);
  console.log(`  static: ${WEB_ROOT}`);
  console.log(`  /im/* -> https://${IM_UPSTREAM}/im/*`);
  console.log(`  /sso/* -> https://${SSO_UPSTREAM}/*`);
  console.log(`  /rag/* -> https://${IM_UPSTREAM}/rag/*`);
});
