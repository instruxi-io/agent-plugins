// `enforcer herdr install [--dry-run] [--json]`: link this copy of the enforcer package into Herdr
// (`herdr plugin link <the package directory>`, the directory that holds herdr-plugin.toml), then print the two pieces of
// Herdr config worth having: the keys, and the sidebar rows. It never edits the person's Herdr config (plan WP1.3), and it
// runs nothing but Herdr's own `--version` and `plugin link`. Linking is idempotent: Herdr answers the same for a plugin
// already linked from the same directory, and a link from another copy is replaced by this one.
//
// Works outside Herdr (HERDR_ENV unset: the link is global to the person's Herdr, with or without a server running) and
// inside it (a Herdr pane).
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runHerdr } from './herdr.mjs';
import { MANIFEST_FILE, MIN_HERDR_VERSION, PACKAGE_ROOT, PLUGIN_ID, manifestPath, packageVersion } from './manifest.mjs';
import { keysSnippet, sidebarSnippet } from './snippets.mjs';
import { HERDR_INSTALL, findHerdr, herdrError, herdrVersion, versionAtLeast } from './tools.mjs';

const LINK_TIMEOUT_MS = 20000;

export const INSTALL_HELP = `usage: enforcer herdr install [--dry-run] [--json]
  links this copy of the enforcer package into Herdr (herdr plugin link <package directory>), then prints keys and
  sidebar rows to paste into Herdr's config. It never edits that config. --dry-run links nothing and prints the same.
  Run \`enforcer herdr doctor\` after it.
`;

/** What Herdr's link error says, as one line of advice. */
export function linkFix(message, bin) {
  const m = String(message);
  if (/requires Herdr .* or newer/.test(m))
    return 'Update Herdr: `herdr update` (a Homebrew, mise or Nix install is updated through that tool), then run this again.';
  if (/No such file or directory/.test(m)) return `Herdr could not read ${manifestPath()}: check the directory is there, then run this again.`;
  if (/locally linked|already installed|GitHub|github/.test(m))
    return `Another copy of ${PLUGIN_ID} is installed from GitHub: run \`${bin} plugin uninstall ${PLUGIN_ID}\`, then run this again.`;
  return `Run \`${bin} plugin link ${PACKAGE_ROOT}\` yourself to see Herdr's own output.`;
}

/**
 * The file Herdr reads its config from, as far as the environment says: HERDR_CONFIG_PATH, else herdr/config.toml under
 * $XDG_CONFIG_HOME (seen to follow it on Herdr 0.9.5), else ~/.config. `herdr --help` prints the one it resolved.
 */
export function herdrConfigFile(env = process.env) {
  const own = String(env.HERDR_CONFIG_PATH || '').trim();
  if (own) return own;
  const home = String(env.HOME || env.USERPROFILE || '').trim() || homedir();
  return join(String(env.XDG_CONFIG_HOME || '').trim() || join(home, '.config'), 'herdr', 'config.toml');
}

/** The sentences printed after the link, with the snippets. */
export function installText(r, { env = process.env } = {}) {
  const L = [];
  L.push(`Herdr ${r.herdr.version} at ${r.herdr.path}`);
  L.push(
    r.dry_run
      ? `Would link ${r.plugin.id} ${r.plugin.version} from ${r.plugin.root} (--dry-run: nothing was linked)`
      : `Linked ${r.plugin.id} ${r.plugin.version} from ${r.plugin.root}`,
  );
  L.push('Herdr runs the plugin from that directory: run this again after enforcer updates and moves.');
  L.push('');
  L.push('Nothing in your Herdr config was changed. To use the keys and the sidebar rows below, paste what you want into');
  L.push(`${herdrConfigFile(env)} (\`herdr --help\` prints the path your Herdr reads), then run \`herdr server reload-config\``);
  L.push("(or press Herdr's prefix key, then Shift+R).");
  L.push('');
  L.push('# Keys: Alt reaches Herdr only when your terminal sends it as Escape plus the letter; change any key you like.');
  L.push(r.keys.trimEnd());
  L.push('');
  L.push('# Sidebar: Herdr shows $needs only when a row lists it. These are its default rows with $needs added; the plan pane');
  L.push('# reports it ("4 need you") while it runs, and nothing while no plan needs you.');
  L.push(r.sidebar.trimEnd());
  L.push('');
  L.push('Then check it: enforcer herdr doctor');
  return `${L.join('\n')}\n`;
}

const fail = (out, json, message, fix, extra = {}) => {
  if (json) out(`${JSON.stringify({ ok: false, error: message, fix, ...extra }, null, 2)}\n`);
  else out(`enforcer herdr install: ${message}\n  fix: ${fix}\n`);
  return 1;
};

/** `enforcer herdr install`. Exit 0 when the plugin is linked (or would be, with --dry-run), 1 when it could not be. */
export async function installMain(argv, { env = process.env, out = (s) => process.stdout.write(s), run = runHerdr, platform = process.platform } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    out(INSTALL_HELP);
    return 0;
  }
  const bad = argv.filter((a) => !['--dry-run', '--json'].includes(a));
  if (bad.length) {
    out(`enforcer herdr install: unexpected ${bad.join(' ')}\n${INSTALL_HELP}`);
    return 2;
  }
  const json = argv.includes('--json');
  const dry = argv.includes('--dry-run');
  if (platform === 'win32')
    return fail(out, json, "the Graph Watch panes run on Linux and macOS only (the viewer's live view needs stty)", 'Use Herdr on Linux or macOS (or WSL).');
  if (!existsSync(manifestPath()))
    return fail(
      out,
      json,
      `this copy of enforcer has no ${MANIFEST_FILE} (${PACKAGE_ROOT})`,
      'Update enforcer (`npm i -g @instruxi-io/enforcer`, or update the Claude Code plugin), then run this again.',
    );

  const found = findHerdr(env);
  if (!found.path)
    return fail(out, json, `Herdr was not found (${found.why})`, `Install Herdr (${HERDR_INSTALL}), or set HERDR_BIN_PATH to its binary, then run this again.`);
  const v = await herdrVersion(found.path, { env, run });
  if (!v.version)
    return fail(
      out,
      json,
      `${found.path} did not say its version (${v.err || v.text || 'no answer'})`,
      `Run \`${found.path} --version\` yourself; if it fails, reinstall Herdr (${HERDR_INSTALL}).`,
    );
  if (!versionAtLeast(v.version, MIN_HERDR_VERSION))
    return fail(
      out,
      json,
      `Herdr ${v.version} is older than the ${MIN_HERDR_VERSION} the plugin needs`,
      'Update Herdr: `herdr update` (a Homebrew, mise or Nix install is updated through that tool), then run this again.',
      { herdr: { path: found.path, version: v.version } },
    );

  const plugin = { id: PLUGIN_ID, version: packageVersion(), root: PACKAGE_ROOT };
  if (!dry) {
    const r = await run(found.path, ['plugin', 'link', PACKAGE_ROOT], { timeoutMs: LINK_TIMEOUT_MS, env });
    if (!r.ok) {
      const why = herdrError(r);
      return fail(out, json, `herdr plugin link failed: ${why}`, linkFix(why, found.path), { herdr: { path: found.path, version: v.version } });
    }
    // Herdr answers with the plugin it linked: what it read from the manifest is what is reported
    try {
      const p = JSON.parse(r.out)?.result?.plugin;
      if (typeof p?.version === 'string') plugin.version = p.version;
      if (typeof p?.plugin_root === 'string') plugin.root = p.plugin_root;
    } catch {}
  }
  const result = { ok: true, dry_run: dry, herdr: { path: found.path, version: v.version }, plugin, keys: keysSnippet(), sidebar: sidebarSnippet() };
  out(json ? `${JSON.stringify(result, null, 2)}\n` : installText(result, { env }));
  return 0;
}
