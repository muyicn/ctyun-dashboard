'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctyun-keeper-auth-'));
process.env.CTYUN_DATA_DIR = tmpDataDir;

const { server, taskScheduler } = require('../server');

let baseUrl = '';

test.before(async () => {
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (taskScheduler && typeof taskScheduler.stop === 'function') {
    taskScheduler.stop();
  }
  if (typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  await new Promise((resolve) => server.close(resolve));
  // Allow the admin restart's 1.5s initAllKeepAlive timer & startup catchup timer to settle cleanly
  await new Promise((resolve) => setTimeout(resolve, 2100));
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
});

async function reqJson(method, urlPath, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test('POST /api/keeper/restart enforces authentication (401) and admin-only RBAC (403/200)', async () => {
  // 1. Unauthenticated caller must receive 401
  const anon = await reqJson('POST', '/api/keeper/restart');
  assert.equal(anon.status, 401);
  assert.match(String(anon.data.error || ''), /未授权/);

  // 2. Invalid bearer token must also receive 401
  const bogus = await reqJson('POST', '/api/keeper/restart', undefined, 'invalid-token-9999');
  assert.equal(bogus.status, 401);

  // 3. Log in as admin and enable self-registration so we can create a real role=user account
  const adminLogin = await reqJson('POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
  assert.equal(adminLogin.status, 200);
  assert.ok(adminLogin.data.token, 'expected admin token');

  // Query-string token must NOT authenticate POST /api/keeper/restart (header-only like sibling admin routes)
  const qsToken = await reqJson('POST', `/api/keeper/restart?token=${encodeURIComponent(adminLogin.data.token)}`);
  assert.equal(qsToken.status, 401);

  const enableReg = await reqJson('PUT', '/api/settings', { allowRegistration: true }, adminLogin.data.token);
  assert.equal(enableReg.status, 200, `enable allowRegistration failed: ${JSON.stringify(enableReg.data)}`);

  const reg = await reqJson('POST', '/api/auth/register', { username: 'bob_user', password: 'BobPassword123' });
  assert.equal(reg.status, 201, `register failed: ${JSON.stringify(reg.data)}`);
  const bobLogin = await reqJson('POST', '/api/auth/login', { username: 'bob_user', password: 'BobPassword123' });
  assert.equal(bobLogin.status, 200);
  assert.ok(bobLogin.data.token, 'expected bob token');

  // 4. Authenticated low-privilege user (role=user) must receive 403
  const bobRestart = await reqJson('POST', '/api/keeper/restart', undefined, bobLogin.data.token);
  assert.equal(bobRestart.status, 403);
  assert.match(String(bobRestart.data.error || ''), /权限不足/);

  // 5. Authenticated admin (role=admin) must succeed with 200
  const adminRestart = await reqJson('POST', '/api/keeper/restart', undefined, adminLogin.data.token);
  assert.equal(adminRestart.status, 200);
  assert.match(String(adminRestart.data.message || ''), /重新初始化/);
});
