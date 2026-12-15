// Commands against a server other than the hosted one that has no accounts, workspaces or file storage (a local Graph
// Watch Lite: 404 with no code, 404 route_not_supported, or 405): they say so instead of sending the person to sign in.
// The hosted service's answers are unchanged. No network: fetch is stubbed, and the CLI runs against a stub on loopback.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'other-server-'));
for (const k of ['ENFORCER_API_KEY', 'ENFORCER_KEY', 'ENFORCER_BASE_URL', 'GRAPH_API_KEY', 'GRAPH_BASE_URL']) delete process.env[k];
process.env.HOME = home;
process.env.ENFORCER_HOME = join(home, '.enforcer');
process.env.GOVERNOR_HOME = join(home, '.g');
process.env.ENFORCER_REFRESH_INPROCESS = '1';
const HOSTED = 'https://api.instruxi.dev';
const LOCAL = 'http://127.0.0.1:7717';
const SAVED = 'https://self-hosted.example';
const { saveCredentials } = await import('../src/credentials.mjs');
const { listWorkspaces, switchWorkspace, currentWorkspace, NoWorkspaces, forServer } = await import('../bin/enforcer-workspace.mjs');
const { provider } = await import('../bin/files.mjs');
const { noCredentialFor, noWorkspacesLine, notServed } = await import('../src/other-server.mjs');
const { mcpDownFix } = await import('../src/dispatch/server.mjs');

let pass = 0;
const ok = async (l, f) => {
  await f();
  pass++;
  console.log('  ok  ' + l);
};
const jwt = (c) => `h.${Buffer.from(JSON.stringify(c)).toString('base64url')}.s`;
const signIn = (base_url) =>
  saveCredentials({
    enforcer: {
      base_url,
      oauth: {
        access_token: jwt({ tenant_id: 't-acme', tenant: 'Acme' }),
        expires_at: new Date(Date.now() + 3600e3).toISOString(),
        token_endpoint: `${base_url}/token`,
        client_id: 'c1',
      },
    },
  });
const signOut = () => saveCredentials({});
const withEnv = async (vars, fn) => {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
};
const reply = (status, body = null) => ({
  ok: status < 400,
  status,
  json: async () => body || {},
  text: async () => (body ? JSON.stringify(body) : '404 page not found'),
});
/** A fetch that answers every request with `status`, recording the URLs. */
const stub = (status, body) => {
  const seen = [];
  const f = async (url) => {
    seen.push(String(url));
    return reply(status, body);
  };
  return Object.assign(f, { seen });
};
const NOT_SERVED = [
  ['404', 404, null],
  ['404 route_not_supported', 404, { error: 'route_not_supported' }],
  ['405', 405, null],
];

await ok('notServed: 404 and 405 count only on a server other than the hosted one', () => {
  for (const s of [404, 405]) {
    assert.equal(notServed(s, LOCAL), true);
    assert.equal(notServed(s, HOSTED), false);
  }
  for (const s of [200, 401, 403, 500, null, undefined]) assert.equal(notServed(s, LOCAL), false);
});

for (const [name, status, body] of NOT_SERVED) {
  await ok(`workspace on a local server signed in to it answering ${name}: list, current and switch say it has no workspaces`, async () => {
    signIn(LOCAL);
    const f = stub(status, body);
    for (const run of [() => listWorkspaces({ fetchImpl: f }), () => currentWorkspace({ fetchImpl: f }), () => switchWorkspace('Beta', { fetchImpl: f })]) {
      await assert.rejects(run, (e) => e instanceof NoWorkspaces && e.base === LOCAL && /has no workspaces: it serves one person's graphs/.test(e.message));
    }
    assert.ok(f.seen.every((u) => u.startsWith(LOCAL)));
    assert.ok(!f.seen.some((u) => u.endsWith('/auth/tenant/switch')), 'no switch is attempted');
  });
}

await ok('workspace with only a key for a local server: asks it, and a 404 says no workspaces (not "Run /enforcer:login")', async () => {
  signOut();
  await withEnv({ ENFORCER_BASE_URL: LOCAL, ENFORCER_API_KEY: 'local-key' }, async () => {
    const f = stub(404);
    await assert.rejects(
      () => listWorkspaces({ fetchImpl: f }),
      (e) => e instanceof NoWorkspaces && e.home === null,
    );
    await assert.rejects(() => currentWorkspace({ fetchImpl: f }), NoWorkspaces);
  });
});

await ok('workspace with no credential for a local server that will not answer: names the server and its key, not a browser sign-in alone', async () => {
  signOut();
  await withEnv({ ENFORCER_BASE_URL: LOCAL }, async () => {
    await assert.rejects(
      () => listWorkspaces({ fetchImpl: stub(401) }),
      (e) => !(e instanceof NoWorkspaces) && e.message.includes(LOCAL) && /ENFORCER_API_KEY/.test(e.message),
    );
  });
});

await ok('the shell names a local server, the saved sign-in is for another: the local server answers, the saved one is never asked', async () => {
  signIn(SAVED);
  await withEnv({ ENFORCER_BASE_URL: LOCAL, ENFORCER_API_KEY: 'local-key' }, async () => {
    const f = stub(404);
    for (const run of [() => listWorkspaces({ fetchImpl: f }), () => currentWorkspace({ fetchImpl: f }), () => switchWorkspace('Beta', { fetchImpl: f })]) {
      await assert.rejects(run, (e) => e instanceof NoWorkspaces && e.base === LOCAL && e.home === SAVED);
    }
    assert.ok(f.seen.length && f.seen.every((u) => u.startsWith(LOCAL)), `only ${LOCAL} is asked: ${f.seen}`);
  });
  const line = noWorkspacesLine(LOCAL, { home: SAVED, verb: 'switch' });
  assert.match(line, /no workspace to switch to/);
  assert.match(line, new RegExp(`saved sign-in is for ${SAVED.replace(/\./g, '\\.')}: run this again with ENFORCER_BASE_URL unset`));
});

await ok('the shell names a server that does not say (401): the saved sign-in is listed, and the output says which server it is for', async () => {
  signIn(SAVED);
  await withEnv({ ENFORCER_BASE_URL: LOCAL }, async () => {
    const f = async (url) => {
      const u = String(url);
      if (u.startsWith(LOCAL)) return reply(401);
      if (u.endsWith('/auth/me')) return reply(200, { data: { account_id: 'a1', tenant: { id: 't-acme', name: 'Acme' } } });
      return reply(200, { data: [{ tenant_id: 't-acme', tenant: { id: 't-acme', name: 'Acme' }, role: { slug: 'admin' } }] });
    };
    const rows = await listWorkspaces({ fetchImpl: f });
    assert.deepEqual(
      rows.map((r) => [r.name, r.current]),
      [['Acme', true]],
    );
    assert.equal(rows.server, SAVED);
    assert.equal(rows.shell, LOCAL);
    assert.match(
      forServer(rows),
      new RegExp(`^Saved sign-in at ${SAVED.replace(/\./g, '\\.')} \\(this shell's ENFORCER_BASE_URL names http://127\\.0\\.0\\.1:7717`),
    );
    const w = await currentWorkspace({ fetchImpl: f });
    assert.equal(w.tenant, 'Acme');
    assert.ok(forServer(w));
  });
});

await ok('hosted: a 404 from /auth/me is still "Enforcer refused /auth/me ... Run /enforcer:login", and nothing extra is asked', async () => {
  signIn(HOSTED);
  const f = stub(404);
  await assert.rejects(
    () => listWorkspaces({ fetchImpl: f }),
    (e) => !(e instanceof NoWorkspaces) && e.message === 'Enforcer refused /auth/me (HTTP 404). Run /enforcer:login.',
  );
  assert.deepEqual(f.seen, [`${HOSTED}/api/v1/enforcer/auth/me`]);
  assert.equal(forServer(await currentWorkspace({ fetchImpl: f })), null, 'current still answers from the token');
});

await ok('hosted: an API key is still "not signed in with a browser sign-in", with no request', async () => {
  signOut();
  await withEnv({ ENFORCER_API_KEY: 'hosted-key' }, async () => {
    const f = stub(404);
    await assert.rejects(
      () => listWorkspaces({ fetchImpl: f }),
      /^Error: not signed in with a browser sign-in \(an API key is bound to its own workspace\)\. Run \/enforcer:login\.$/,
    );
    assert.deepEqual(f.seen, []);
  });
});

await ok('a local server that does have workspace routes is listed as before', async () => {
  signIn(LOCAL);
  const f = async (url) =>
    String(url).endsWith('/auth/me')
      ? reply(200, { data: { account_id: 'a1', tenant: { id: 't-acme', name: 'Acme' } } })
      : reply(200, { data: [{ tenant_id: 't-acme', tenant: { id: 't-acme', name: 'Acme' }, role: { slug: 'admin' } }] });
  const rows = await listWorkspaces({ fetchImpl: f });
  assert.equal(rows.length, 1);
  assert.equal(rows.shell, null);
});

for (const [name, status, body] of NOT_SERVED) {
  await ok(`files on a local server answering ${name}: it has no file storage`, async () => {
    signOut();
    await withEnv({ ENFORCER_BASE_URL: LOCAL, ENFORCER_API_KEY: 'local-key' }, async () => {
      await assert.rejects(
        () => provider({ fetchImpl: stub(status, body), base: LOCAL }),
        new RegExp(`^Error: ${LOCAL.replace(/\./g, '\\.')} has no file storage`),
      );
    });
  });
}

await ok('files on the hosted service: a 404 is reported as before', async () => {
  signOut();
  await withEnv({ ENFORCER_API_KEY: 'hosted-key' }, async () => {
    await assert.rejects(() => provider({ fetchImpl: stub(404), base: HOSTED }), /^Error: GET \/provider → 404: /);
  });
});

await ok('files with no credential: hosted says sign in, a local server names its key', async () => {
  signOut();
  await assert.rejects(() => provider({ fetchImpl: stub(200), base: HOSTED }), /^Error: not signed in to Enforcer\. Run \/enforcer:login first\.$/);
  await withEnv({ ENFORCER_BASE_URL: LOCAL }, async () => {
    await assert.rejects(() => provider({ fetchImpl: stub(200), base: LOCAL }), /^Error: no key for http:\/\/127\.0\.0\.1:7717: set ENFORCER_API_KEY/);
  });
});

await ok('noCredentialFor: hosted line unchanged; elsewhere the key, and the saved sign-in it will not use', () => {
  signIn(HOSTED);
  assert.equal(noCredentialFor(HOSTED, 'sign in: /enforcer:login'), 'sign in: /enforcer:login');
  assert.equal(
    noCredentialFor(`${LOCAL}/api/v1/graph`, 'x'),
    `no key for ${LOCAL} (the saved sign-in is for ${HOSTED} and is only sent there): set ENFORCER_API_KEY to a key of that server`,
  );
});

await ok('dispatcher: MCP-down advice is sign in on the hosted service, the key elsewhere', () => {
  assert.equal(mcpDownFix(HOSTED), 'run /enforcer:login');
  assert.equal(mcpDownFix(undefined), 'run /enforcer:login');
  assert.match(mcpDownFix(LOCAL), /ENFORCER_API_KEY is a key of http:\/\/127\.0\.0\.1:7717 .*127\.0\.0\.1:7717\/mcp/);
});

// The command itself, against a stub on loopback that serves no workspace routes: list and current exit 0, switch 1.
const BIN = fileURLToPath(new URL('../bin/enforcer-workspace.mjs', import.meta.url));
const GOV_LOGIN = fileURLToPath(new URL('../lib/governor/bin/login.mjs', import.meta.url));
for (const [name, status, body] of NOT_SERVED) {
  const srv = http.createServer((req, res) => {
    res.writeHead(status, { 'content-type': body ? 'application/json' : 'text/plain' });
    res.end(body ? JSON.stringify(body) : '404 page not found\n');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const cli = (file, args, extra = {}) =>
    new Promise((resolve) => {
      const env = { ...process.env, ENFORCER_BASE_URL: base, ENFORCER_API_KEY: 'local-key', ...extra };
      const p = spawn(process.execPath, [file, ...args], { env });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('close', (code) => resolve({ code, out }));
    });
  signIn(SAVED);
  await ok(`/enforcer:workspace against a server answering ${name}: list 0, current 0, switch 1, one plain line each`, async () => {
    for (const [args, code, re] of [
      [['list'], 0, /has no workspaces: it serves one person's graphs, so there is nothing to list or switch\./],
      [['current'], 0, /has no workspaces/],
      [['switch', 'Beta'], 1, /so there is no workspace to switch to\./],
    ]) {
      const r = await cli(BIN, args);
      assert.equal(r.code, code, `${args[0]}: ${r.out}`);
      assert.match(r.out, re);
      assert.ok(r.out.includes(base) && r.out.includes(`saved sign-in is for ${SAVED}`), r.out);
      assert.doesNotMatch(r.out, /enforcer:login/);
    }
  });
  await ok(`governor login status against a server answering ${name}: the key is used, not "did not accept it"`, async () => {
    const r = await cli(GOV_LOGIN, ['status']);
    assert.match(r.out, /does not say who it belongs to \(no \/auth\/me\), so the key was not checked/);
    assert.doesNotMatch(r.out, /did not accept/);
  });
  srv.close();
}

rmSync(home, { recursive: true, force: true });
console.log(`${pass} passed`);
