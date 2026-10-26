#!/usr/bin/env node
// HTTPS + WSS smoke test for the zero-dependency chat server.
//
// Starts a real server process with the local self-signed certificate
// (tools/tls/server.crt + server.key), then checks:
//   1. plain HTTP 8080 (random port) is still healthy,
//   2. HTTPS with the certificate as CA trusts and answers,
//   3. HTTPS without the CA is rejected (self-signed not in system store),
//   4. a real WSS (TLS WebSocket) Upgrade handshake returns 101 with the
//      correct Sec-WebSocket-Accept, and an invalid token gets 401.
//
// Usage: node server/test/https-smoke.mjs

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.mjs');
const CERT = path.resolve(ROOT, '..', 'tools', 'tls', 'server.crt');
const KEY = path.resolve(ROOT, '..', 'tools', 'tls', 'server.key');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

let passed = 0;
function check(condition, label) {
  if (!condition) {
    console.error(`FAIL: ${label}`);
    process.exit(1);
  }
  passed += 1;
  console.log(`ok ${passed} - ${label}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!fs.existsSync(CERT) || !fs.existsSync(KEY)) {
  console.error(`缺少证书: ${CERT} / ${KEY}（先生成自签证书，见 server/README.md HTTPS 章节）`);
  process.exit(1);
}
const ca = fs.readFileSync(CERT);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-https-smoke-'));
const child = spawn(
  process.execPath,
  [
    SERVER,
    '--host', '127.0.0.1',
    '--port', '0',
    '--https-port', '0',
    '--data', dataDir,
    '--tls-cert', CERT,
    '--tls-key', KEY,
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

let output = '';
child.stdout.on('data', (chunk) => { output += chunk.toString(); });
child.stderr.on('data', (chunk) => { output += chunk.toString(); });

async function waitForPorts(timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const httpMatch = output.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
    const httpsMatch = output.match(/listening on https:\/\/127\.0\.0\.1:(\d+)/);
    if (httpMatch && httpsMatch) {
      return { httpPort: Number(httpMatch[1]), httpsPort: Number(httpsMatch[1]) };
    }
    if (child.exitCode !== null) {
      throw new Error(`server exited early (code ${child.exitCode})\n${output}`);
    }
    await sleep(100);
  }
  throw new Error(`server did not print both listeners in time\n${output}`);
}

function request({ scheme, port, method = 'GET', pathName = '/', body, token, useCa = true }) {
  const module = scheme === 'https' ? https : http;
  const headers = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  if (token) headers.Authorization = `Bearer ${token}`;
  const options = { host: '127.0.0.1', port, method, path: pathName, headers };
  if (scheme === 'https') {
    options.ca = useCa ? ca : undefined;
    // Always verify: test 3 proves the self-signed leaf is not system-trusted.
    options.rejectUnauthorized = true;
  }
  return new Promise((resolve, reject) => {
    const req = module.request(options, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function upgrade({ port, token }) {
  const key = crypto.randomBytes(16).toString('base64');
  const expectedAccept = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port,
      path: `/ws?token=${encodeURIComponent(token)}`,
      ca,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
    });
    req.on('upgrade', (res, socket) => {
      const accept = res.headers['sec-websocket-accept'];
      socket.destroy();
      resolve({ status: res.statusCode, accept, expectedAccept });
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode, accept: null, expectedAccept });
    });
    req.on('error', reject);
    req.end();
  });
}

try {
  const { httpPort, httpsPort } = await waitForPorts();
  console.log(`HTTP :${httpPort}  HTTPS :${httpsPort}`);

  // 1) HTTP still works during the transition.
  const httpInfo = await request({ scheme: 'http', port: httpPort, pathName: '/api/v1/server/info' });
  check(httpInfo.status === 200, 'plain HTTP /server/info returns 200');
  check(JSON.parse(httpInfo.text).version === '1.8.0', 'server version is 1.8.0');

  // 2) HTTPS with the certificate as CA.
  const httpsInfo = await request({ scheme: 'https', port: httpsPort, pathName: '/api/v1/server/info' });
  check(httpsInfo.status === 200, 'HTTPS with bundled CA returns 200');
  check(JSON.parse(httpsInfo.text).name.length > 0, 'HTTPS /server/info carries the server name');

  // 3) Self-signed certificate must be rejected without the CA.
  let rejected = false;
  try {
    await request({ scheme: 'https', port: httpsPort, pathName: '/api/v1/server/info', useCa: false });
  } catch {
    rejected = true;
  }
  check(rejected, 'HTTPS without the CA is rejected');

  // 4) Register over HTTPS, then WSS handshake with the token.
  const nickname = 'tlssmoke_' + crypto.randomBytes(4).toString('hex');
  const registered = await request({
    scheme: 'https',
    port: httpsPort,
    method: 'POST',
    pathName: '/api/v1/auth/register',
    body: JSON.stringify({ nickname, password: 'secret123' }),
  });
  check(registered.status === 200, 'register over HTTPS returns 200');
  const token = JSON.parse(registered.text).token;
  check(typeof token === 'string' && token.length > 0, 'register returns a token');

  const upgraded = await upgrade({ port: httpsPort, token });
  check(upgraded.status === 101, 'WSS Upgrade over TLS returns 101');
  check(
    upgraded.accept === upgraded.expectedAccept,
    'WSS Sec-WebSocket-Accept is correct',
  );

  const badUpgrade = await upgrade({ port: httpsPort, token: 'not-a-valid-token' });
  check(badUpgrade.status === 401, 'WSS with an invalid token returns 401');

  console.log(`\nPASS: ${passed} 项 HTTPS/WSS 断言通过`);
} catch (err) {
  console.error(`\nFAIL: ${err && err.message ? err.message : err}`);
  process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
  await sleep(300);
  if (child.exitCode === null) child.kill('SIGKILL');
  fs.rmSync(dataDir, { recursive: true, force: true });
}
