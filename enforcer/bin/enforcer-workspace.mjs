#!/usr/bin/env node
// Switch workspace like the portal does.
//
//   enforcer-workspace.mjs list                       workspaces you belong to, current one marked
//   enforcer-workspace.mjs switch <name|code|id>      move this machine's sign-in to that workspace
//   enforcer-workspace.mjs current                    tenant, role, account, expiry
//
// The sign-in JWT is bound to ONE tenant. Switching asks Enforcer for a token
// pair for another tenant the person belongs to (POST /auth/tenant/switch) and
// writes it into ~/.enforcer/credentials.json, keeping scope/resources/client.
import { defaultFetch } from '../lib/api/client.mjs';
import { isMain } from '../src/is-main.mjs';
import { commandArgs } from '../src/args.mjs';
import { BASE_URL_VAR } from '../src/config.mjs';
import { readCredentials, saveCredentials, authHeaders, baseUrl, homeUrl, withCredentialLock } from '../src/credentials.mjs';
import { isHosted, noWorkspacesLine, notServed, sameServer } from '../src/other-server.mjs';

const API = '/api/v1/enforcer';
const out = (s) => process.stdout.write(s + '\n');

/** The claims of a JWT, or {} when it is not one. Not verified: display and matching only. */
export function jwtClaims(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

// The saved sign-in is what these commands list and move, so they talk to the server it was made for, whatever server the
// environment names for this shell (see servers()).
const signInServer = () => homeUrl();

/**
 * The server has no workspace routes (a local app or another server than the hosted one, answering 404 or 405): it
 * serves one person's graphs. `list` and `current` say so and succeed; `switch` says so and fails.
 * `home` is the saved sign-in's server when that is another one, so the line can say where its workspaces are.
 */
export class NoWorkspaces extends Error {
  constructor(base, home = null) {
    super(noWorkspacesLine(base, { home }));
    this.base = base;
    this.home = home;
  }
}

/** The status /auth/me answers on `base` with whatever credential belongs to it (or none); null when unreachable. */
async function meStatus(base, fetchImpl, headers = null) {
  try {
    const h = headers || (await authHeaders({ fetchImpl, to: base }));
    // api-used: reads data
    const r = await fetchImpl(`${base}${API}/auth/me`, { headers: h, signal: AbortSignal.timeout(10_000) });
    return r.status;
  } catch {
    return null;
  }
}

/**
 * Which server these commands are about: `server`, the saved sign-in's. When this shell names another server than that
 * (not the hosted one), that server is asked first, and one with no workspace routes is the answer (NoWorkspaces): the
 * saved sign-in's workspaces are not that server's. Otherwise `shell` names it, so the output can say which server the
 * listing is for. Hosted: unchanged, nothing is asked here.
 */
async function servers(fetchImpl) {
  const server = signInServer();
  const shell = baseUrl();
  if (isHosted(shell) || sameServer(shell, server)) return { server, shell: null };
  if (notServed(await meStatus(shell, fetchImpl), shell)) throw new NoWorkspaces(shell, readCredentials()?.enforcer ? server : null);
  return { server, shell };
}
const roleOf = (r) => (typeof r === 'string' ? r : r?.slug || r?.name || null);

/** Normalise one membership from /auth/me, whatever it calls its fields. */
export function normalizeMembership(m) {
  const t = m?.tenant || {};
  return {
    tenant_id: m?.tenant_id || t.id || m?.id || null,
    name: m?.tenant_name || t.name || m?.name || null,
    code: m?.tenant_code || m?.code || t.code || null,
    role: roleOf(m?.role),
    account_id: m?.account_id || null,
  };
}

/** Every workspace the person belongs to, from the /auth/me document. */
export function membershipsOf(me) {
  const list = me?.memberships || me?.tenants || me?.workspaces || me?.accounts || [];
  const rows = (Array.isArray(list) ? list : []).map(normalizeMembership).filter((m) => m.tenant_id);
  // /auth/me always names the workspace you are in; make sure it is listed.
  const cur = me?.tenant?.id;
  if (cur && !rows.some((m) => m.tenant_id === cur)) {
    rows.push({ tenant_id: cur, name: me.tenant.name || null, code: me.tenant.code || null, role: roleOf(me.role), account_id: me.account_id || null });
  }
  return rows;
}

/** Match `<name|code|tenant_id>` against memberships: exact id/code, then name, case-insensitive. Throws on none or ambiguity. */
export function resolveWorkspace(rows, query, { fuzzy = false } = {}) {
  const q = String(query || '')
    .trim()
    .toLowerCase();
  if (!q) throw new Error('name a workspace: switch <name|code|tenant_id>');
  const hit = (f) => rows.filter((m) => f(m));
  let found = hit((m) => m.tenant_id?.toLowerCase() === q || m.code?.toLowerCase() === q);
  if (!found.length) found = hit((m) => m.name?.toLowerCase() === q);
  const partial = hit((m) => m.name?.toLowerCase().includes(q));
  if (!found.length && fuzzy) found = partial;
  if (found.length > 1)
    throw new Error(`"${query}" matches ${found.length} workspaces (${found.map((m) => m.name || m.tenant_id).join(', ')}); use the code or id`);
  if (!found.length && partial.length) {
    throw new Error(
      `"${query}" is not an exact workspace code, id or name; partial matches: ${partial.map((m) => m.name || m.tenant_id).join(', ')}. Use the exact one, or pass --fuzzy to accept a unique partial match.`,
    );
  }
  if (!found.length) {
    throw new Error(
      `you are not a member of "${query}". Switching only moves between workspaces you belong to; for a new one, sign in with its code (/enforcer:login <WORKSPACE-CODE>) or accept an invite.`,
    );
  }
  return found[0];
}

async function getMe(base, fetchImpl) {
  const headers = await authHeaders({ fetchImpl, to: base });
  if (!headers.Authorization) {
    // Another server than the hosted one may have no workspaces at all: ask it before sending anyone to sign in.
    if (!isHosted(base)) {
      if (notServed(await meStatus(base, fetchImpl, headers), base)) throw new NoWorkspaces(base);
      if (!headers['X-API-Key'])
        throw new Error(
          `not signed in to ${base}, so it cannot say whether it has workspaces. If it is a local app, set ENFORCER_API_KEY to its key and ask again; if it has workspaces, sign in to it with /enforcer:login.`,
        );
    }
    throw new Error('not signed in with a browser sign-in (an API key is bound to its own workspace). Run /enforcer:login.');
  }
  // api-used: reads data
  const r = await fetchImpl(`${base}${API}/auth/me`, { headers, signal: AbortSignal.timeout(10_000) });
  if (notServed(r.status, base)) throw new NoWorkspaces(base);
  if (!r.ok) throw new Error(`Enforcer refused /auth/me (HTTP ${r.status}). Run /enforcer:login.`);
  const j = await r.json();
  return { me: j?.data || j, headers };
}

/** Every membership of the signed-in person, from GET /auth/tenants: one item
 * per workspace, {id, tenant_id, tenant: {id, name, ...}, role: {slug, ...}, kind}.
 * /auth/me names only the workspace the token is IN — it has no memberships
 * field at all (live, 2026-10-05), so reading it here listed one workspace and
 * `switch <other>` answered "you are not a member" for every real membership. */
async function getTenants(base, headers, fetchImpl) {
  // api-used: reads data
  const r = await fetchImpl(`${base}${API}/auth/tenants`, { headers, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) return []; // listWorkspaces falls back to the /auth/me view
  const j = await r.json();
  const list = j?.data?.tenants || j?.data?.items || j?.data || j;
  return (Array.isArray(list) ? list : []).map(normalizeMembership).filter((m) => m.tenant_id);
}

/** Workspaces for `list`, each with `current` set from the stored JWT's tenant_id; the array's `server` and `shell` say whose (servers()). */
export async function listWorkspaces({ fetchImpl = defaultFetch } = {}) {
  const { server: base, shell } = await servers(fetchImpl);
  const { me, headers } = await getMe(base, fetchImpl);
  const cur = jwtClaims(readCredentials()?.enforcer?.oauth?.access_token).tenant_id || me?.tenant?.id;
  let rows = [];
  try {
    rows = await getTenants(base, headers, fetchImpl);
  } catch {
    /* unreachable /auth/tenants: use /auth/me */
  }
  // Older servers (or a token with no /auth/tenants) still get the /auth/me view.
  const merged = rows.length ? rows : membershipsOf(me);
  if (cur && !merged.some((m) => m.tenant_id === cur)) merged.push(...membershipsOf(me).filter((m) => m.tenant_id === cur));
  return Object.assign(
    merged.map((m) => ({ ...m, current: m.tenant_id === cur })),
    { server: base, shell },
  );
}

/** Switch to a workspace and adopt the token pair it returns. Returns the new membership. */
export async function switchWorkspace(query, { fetchImpl = defaultFetch, now = Date.now, fuzzy = false } = {}) {
  const rows = await listWorkspaces({ fetchImpl });
  const target = { ...resolveWorkspace(rows, query, { fuzzy }), server: rows.server, shell: rows.shell };
  const base = rows.server;
  if (target.current) return { ...target, unchanged: true };
  const headers = await authHeaders({ fetchImpl, to: base });
  const r = await fetchImpl(`${base}${API}/auth/tenant/switch`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenant_id: target.tenant_id }),
    signal: AbortSignal.timeout(10_000),
  });
  if (r.status === 403) {
    const body = await r.json().catch(() => ({}));
    const why = body?.error?.message || body?.message || (typeof body?.error === 'string' ? body.error : '') || 'no reason given';
    throw new Error(
      `Enforcer refused the switch (HTTP 403): ${why}. ` +
        'If the sign-in lacks the enforcer:workspace.write scope, sign in again with it: /enforcer:login --for work',
    );
  }
  if (notServed(r.status, base)) throw new NoWorkspaces(base);
  if (!r.ok) throw new Error(`Enforcer refused the switch (HTTP ${r.status}).`);
  const j = await r.json();
  const t = j?.data?.tokens || j?.data || j;
  const access = t.access_token;
  if (!access) throw new Error('Enforcer answered the switch without a token.');
  // Under the refresh lock, re-read: authHeaders may have refreshed (and rotated) the pair in between,
  // and a refresh still in flight must not write the source workspace's pair back over this one.
  await withCredentialLock(() => {
    const fresh = readCredentials();
    const { last_refresh_error: _drop, ...o } = fresh.enforcer.oauth;
    const rtSecs = Number(t.refresh_token_expires_in || t.refresh_expires_in);
    saveCredentials({
      ...fresh,
      enforcer: {
        ...fresh.enforcer,
        oauth: {
          ...o,
          access_token: access,
          refresh_token: t.refresh_token || o.refresh_token,
          expires_at: new Date(now() + (Number(t.expires_in) || 900) * 1000).toISOString(),
          scope: t.scope || o.scope,
          // The switch opens a NEW refresh family; its lifetime is its own, not the source's.
          ...(t.refresh_token && rtSecs > 0 ? { refresh_expires_at: new Date(now() + rtSecs * 1000).toISOString() } : {}),
        },
      },
    });
  });
  return target;
}

/** Tenant, role, account and expiry of the stored sign-in. */
export async function currentWorkspace({ fetchImpl = defaultFetch } = {}) {
  const { server, shell } = await servers(fetchImpl);
  const doc = readCredentials();
  const o = doc?.enforcer?.oauth;
  if (!o?.access_token) {
    if (!isHosted(server)) await getMe(server, fetchImpl); // a server with no workspaces says so; else why it cannot be asked
    throw new Error('not signed in with a browser sign-in. Run /enforcer:login.');
  }
  const c = jwtClaims(o.access_token);
  let me = null;
  try {
    me = (await getMe(server, fetchImpl)).me;
  } catch (e) {
    if (e instanceof NoWorkspaces) throw e;
    /* the token's own claims still say where you are */
  }
  return {
    server,
    shell,
    tenant: me?.tenant?.name || c.tenant || null,
    tenant_id: c.tenant_id || me?.tenant?.id || null,
    role: roleOf(me?.role) || c.role || null,
    account_id: me?.account_id || c.account_id || c.sub || null,
    expires_at: o.expires_at || null,
    preset: o.preset || null,
    scopes: o.scope ? String(o.scope).split(/\s+/).filter(Boolean).length : null,
  };
}

export const describe = (w) =>
  `Workspace: ${w.tenant || w.name || w.tenant_id} (${w.tenant_id}) · role ${w.role || '?'} · account ${w.account_id || '?'}${w.preset ? ` · preset ${w.preset}${w.scopes != null ? ` (${w.scopes} scopes)` : ''}` : ''}${w.expires_at ? ` · token expires ${w.expires_at}` : ''}`;

/** Which server a listing is for, when this shell names another one; null when they are the same. */
export const forServer = (x) =>
  x?.shell ? `Saved sign-in at ${x.server} (this shell's ${BASE_URL_VAR} names ${x.shell}, another server, which this sign-in is never sent to):` : null;
const noteServer = (x) => {
  const l = forServer(x);
  if (l) out(l);
};

async function main([cmd = 'current', ...rest]) {
  try {
    await run(cmd, rest);
  } catch (e) {
    if (!(e instanceof NoWorkspaces)) throw e;
    out(noWorkspacesLine(e.base, { home: e.home, verb: cmd }));
    process.exitCode = cmd === 'switch' ? 1 : 0;
  }
}

async function run(cmd, rest) {
  if (cmd === 'list') {
    const rows = await listWorkspaces();
    noteServer(rows);
    if (!rows.length) {
      out('No workspaces found for this sign-in.');
      return;
    }
    for (const m of rows) out(`${m.current ? '*' : ' '} ${m.name || m.tenant_id}${m.code ? ` [${m.code}]` : ''}  ${m.role || '?'}  ${m.tenant_id}`);
    out('* = current workspace');
    return;
  }
  if (cmd === 'switch') {
    const fuzzy = rest.includes('--fuzzy');
    const t = await switchWorkspace(rest.filter((a) => a !== '--fuzzy').join(' '), { fuzzy });
    noteServer(t);
    out(
      t.unchanged
        ? `Already in ${t.name || t.tenant_id}.`
        : `Switched to ${t.name || t.tenant_id}. New Enforcer processes on this machine act in it; the MCP connection in this session still holds the previous workspace until you run /mcp reconnect or restart.`,
    );
    out(describe(await currentWorkspace()));
    return;
  }
  if (cmd === 'current') {
    const w = await currentWorkspace();
    noteServer(w);
    out(describe(w));
    return;
  }
  out('Usage: /enforcer:workspace list | switch <name|code|tenant_id> | current');
  process.exitCode = 2;
}

if (isMain(import.meta.url)) {
  main(commandArgs()).catch((e) => {
    out(`Workspace: ${e.message}`);
    process.exitCode = 1;
  });
}
