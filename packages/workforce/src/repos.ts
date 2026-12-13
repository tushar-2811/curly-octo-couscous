import type { Member, RepoBuild, RepoSecret, RepoSetup, ServiceKind, Tx } from '@aiw/db';
import {
  deleteSecret,
  recordChange,
  storeSecret,
  type ActorContext,
  type SecretBox,
} from '@aiw/platform';
import { WorkforceError } from './errors';
import { requireAdmin } from './guards';
import { getIntegration, normalizeBranch } from './tools';

/**
 * Repositories AI employees work in. After its code host account is connected, an admin picks
 * repositories from the list the account can open (and each one's branch). Each picked
 * repository gets a setup: a check (run by the worker) works out the kind of project, how it
 * installs and checks, and what it still needs; the admin adds the keys it asks for. The
 * organization's code host tool keeps the list of allowed repositories in step.
 */

const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const IMAGE = /^[a-z0-9][a-z0-9._/-]{0,120}(:[\w.-]{1,60})?(@sha256:[a-f0-9]{64})?$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;
const FILE_PATH = /^(?!\/)(?!.*\.\.)(?!\.git\/)[\w.@-][\w.@/-]{0,199}$/;
/** Never set by a key: would change how the container itself runs. */
const RESERVED_ENV = /^(PATH|HOME|CI|HUSKY|GIT_.*|NPM_CONFIG_USERCONFIG|LD_.*|NODE_OPTIONS)$/i;

export interface RepoChoice {
  name: string;
  /** Empty: the repository's main branch. */
  branch?: string | null;
}

/** Changes that need a new check, by setup id. */
export interface SelectResult {
  setups: RepoSetup[];
  /** Setups to check now: new ones and those whose branch changed. */
  toCheck: string[];
  /** Secrets of removed setups, deleted. */
  removed: string[];
}

/**
 * Set the repositories one AI employee works in, from the picker. Other employees keep theirs.
 * A new repository gets a setup (checked with `employeeId`'s account); a repository no
 * employee works in any more loses its setup and keys.
 */
export async function selectRepos(
  trx: Tx,
  ctx: ActorContext,
  actor: Member,
  input: { employeeId: string; repos: RepoChoice[] },
): Promise<SelectResult> {
  requireAdmin(actor);
  const integration = await getIntegration(trx, 'git_host');
  if (!integration) {
    throw new WorkforceError('invalid_value', 'Set up the code host for the organization first');
  }
  if (input.repos.length > 50) {
    throw new WorkforceError('invalid_value', 'Choose at most 50 repositories', 'repos');
  }
  const chosen = new Map<string, string | null>();
  for (const r of input.repos) {
    const name = r.name.trim();
    if (!REPO.test(name)) {
      throw new WorkforceError('invalid_value', `"${name}" is not a repository name`, 'repos');
    }
    chosen.set(name, normalizeBranch(r.branch ?? undefined) ?? null);
  }
  const before = await trx.selectFrom('workforce.repo_setups').selectAll().execute();
  const assigned = await trx
    .selectFrom('workforce.employee_repos')
    .select(['member_id', 'repo'])
    .execute();
  const mine = new Set(assigned.filter((a) => a.member_id === input.employeeId).map((a) => a.repo));
  /** Repositories other employees work in: their setups stay. */
  const others = new Set(
    assigned.filter((a) => a.member_id !== input.employeeId).map((a) => a.repo),
  );
  const toCheck: string[] = [];
  const now = new Date();
  const dropped = [...mine].filter((r) => !chosen.has(r));
  if (dropped.length > 0) {
    await trx
      .deleteFrom('workforce.employee_repos')
      .where('member_id', '=', input.employeeId)
      .where('repo', 'in', dropped)
      .execute();
  }
  if (chosen.size > 0) {
    await trx
      .insertInto('workforce.employee_repos')
      .values(
        [...chosen.keys()].map((repo) => ({
          org_id: ctx.orgId,
          member_id: input.employeeId,
          repo,
        })),
      )
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
  for (const [repo, branch] of chosen) {
    const old = before.find((b) => b.repo === repo);
    // Shared with another employee: its setup (and branch) stays as it is.
    if (old && (others.has(repo) || (old.branch === branch && old.checked_by))) continue;
    const row = await trx
      .insertInto('workforce.repo_setups')
      .values({
        org_id: ctx.orgId,
        integration_id: integration.id,
        repo,
        branch,
        checked_by: input.employeeId,
        status: 'queued',
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'repo']).doUpdateSet({
          branch,
          checked_by: input.employeeId,
          status: 'queued',
          updated_at: now,
        }),
      )
      .returning('id')
      .executeTakeFirstOrThrow();
    toCheck.push(row.id);
  }
  const used = new Set([...others, ...chosen.keys()]);
  const gone = before.filter((b) => !used.has(b.repo));
  const removed: string[] = [];
  for (const g of gone) {
    for (const s of g.secrets) {
      await deleteSecret(trx, s.ref);
      removed.push(s.ref);
    }
    await trx.deleteFrom('workforce.repo_setups').where('id', '=', g.id).execute();
  }
  await trx
    .updateTable('workforce.integrations')
    .set({
      settings: JSON.stringify({ ...integration.settings, repos: [...used].sort() }),
      updated_at: now,
    })
    .where('id', '=', integration.id)
    .execute();
  await recordChange(trx, ctx, {
    action: 'repos.selected',
    resourceType: 'member',
    resourceId: input.employeeId,
    details: {
      repos: [...chosen.entries()].map(([name, branch]) => ({ name, branch })),
      dropped,
      removed: gone.map((g) => g.repo),
    },
  });
  const setups = await listSetups(trx, input.employeeId);
  return { setups, toCheck, removed };
}

/** Change a setup's branch or commands. Returns it, to be checked again. */
export async function updateSetup(
  trx: Tx,
  ctx: ActorContext,
  actor: Member,
  id: string,
  input: {
    branch?: string | null;
    image?: string;
    install?: string;
    checks?: string[];
    preview?: string;
    previewLogin?: string;
    /** Test services for the checks; null: worked out from the repository again. */
    services?: ServiceKind[] | null;
  },
): Promise<RepoSetup> {
  requireAdmin(actor);
  const setup = await getSetup(trx, id);
  const overrides: RepoBuild = { ...setup.overrides };
  const line = (v: string, field: string) => {
    const c = v.trim();
    if (c.length > 500 || /[\r\n\0]/.test(c)) {
      throw new WorkforceError(
        'invalid_value',
        'Commands must be one line, under 500 characters',
        field,
      );
    }
    return c;
  };
  if (input.image !== undefined) {
    const image = input.image.trim();
    if (image && !IMAGE.test(image)) {
      throw new WorkforceError(
        'invalid_value',
        `"${image}" is not a container image name`,
        'image',
      );
    }
    if (image) overrides.image = image;
    else delete overrides.image;
  }
  if (input.install !== undefined) {
    const install = line(input.install, 'install');
    if (install) overrides.install = install;
    else delete overrides.install;
  }
  if (input.checks !== undefined) {
    const checks = input.checks.map((c) => line(c, 'checks')).filter(Boolean);
    if (checks.length > 6) {
      throw new WorkforceError('invalid_value', 'At most 6 checks', 'checks');
    }
    if (checks.length > 0) overrides.checks = checks;
    else delete overrides.checks;
  }
  if (input.preview !== undefined) {
    const preview = line(input.preview, 'preview');
    if (preview) overrides.preview = preview;
    else delete overrides.preview;
  }
  if (input.previewLogin !== undefined) {
    const path = input.previewLogin.trim();
    if (
      path &&
      (!/^\/[A-Za-z0-9\-._~%!$&'()*+,;=:@/?#]*$/.test(path) ||
        path.length > 200 ||
        path.startsWith('//'))
    ) {
      throw new WorkforceError(
        'invalid_value',
        'Enter the sign-in page as a path in the app, like /login',
        'previewLogin',
      );
    }
    if (path) overrides.previewLogin = path;
    else delete overrides.previewLogin;
  }
  if (input.services !== undefined) {
    if (input.services === null) delete overrides.services;
    else overrides.services = [...new Set(input.services)];
  }
  const branch =
    input.branch === undefined
      ? setup.branch
      : (normalizeBranch(input.branch ?? undefined) ?? null);
  const row = await trx
    .updateTable('workforce.repo_setups')
    .set({
      branch,
      overrides: JSON.stringify(overrides),
      status: 'queued',
      updated_at: new Date(),
    })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await recordChange(trx, ctx, {
    action: 'repo.setup_changed',
    resourceType: 'repo_setup',
    resourceId: id,
    details: { repo: setup.repo, branch, overrides },
  });
  return row;
}

/** Mark a setup to be checked again. */
export async function recheckSetup(trx: Tx, actor: Member, id: string): Promise<RepoSetup> {
  requireAdmin(actor);
  await getSetup(trx, id);
  return trx
    .updateTable('workforce.repo_setups')
    .set({ status: 'queued', updated_at: new Date() })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** The test user for screenshots: these keys only sign in, in the screenshot browser. */
export const PREVIEW_USER_KEYS = ['PREVIEW_USERNAME', 'PREVIEW_PASSWORD'];

/** How a key is used: the test user's keys are always "preview", and only they are. */
function keyUse(name: string, kind: 'env' | 'file', use: RepoSecret['use']): RepoSecret['use'] {
  if (PREVIEW_USER_KEYS.includes(name)) {
    if (kind !== 'env') {
      throw new WorkforceError('invalid_value', `${name} must be a setting, not a file`, 'name');
    }
    return 'preview';
  }
  if (use === 'preview') {
    throw new WorkforceError(
      'invalid_value',
      `Only ${PREVIEW_USER_KEYS.join(' and ')} are used to sign in for screenshots`,
      'use',
    );
  }
  return use;
}

/** Check a key before it is stored: its name, and the value's shape. */
export function normalizeRepoKey(input: { kind: 'env' | 'file'; name: string; value: string }): {
  name: string;
  value: string;
} {
  const name = input.name.trim();
  if (input.kind === 'env') {
    if (!ENV_NAME.test(name) || RESERVED_ENV.test(name)) {
      throw new WorkforceError(
        'invalid_value',
        `"${name}" cannot be used as a setting name`,
        'name',
      );
    }
    if (!input.value || input.value.length > 4000 || /[\r\n\0]/.test(input.value)) {
      throw new WorkforceError(
        'invalid_value',
        'Enter a one-line value under 4000 characters',
        'value',
      );
    }
    return { name, value: input.value };
  }
  if (!FILE_PATH.test(name) || name === '.git' || name.startsWith('node_modules/')) {
    throw new WorkforceError(
      'invalid_value',
      `"${name}" is not a file path in the repository`,
      'name',
    );
  }
  const value = input.value.replace(/\r\n/g, '\n');
  if (!value.trim() || value.length > 64_000 || value.includes('\0')) {
    throw new WorkforceError('invalid_value', 'Paste the file contents (under 64 KB)', 'value');
  }
  if (name.endsWith('.npmrc')) {
    const bad = value
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && !l.startsWith(';') && !/^[^=\s][^=]*=.*$/.test(l));
    if (bad !== undefined) {
      throw new WorkforceError(
        'invalid_value',
        'Each .npmrc line must look like key=value',
        'value',
      );
    }
  }
  return { name, value: value.endsWith('\n') ? value : `${value}\n` };
}

/** Add or replace a key the project needs (stored encrypted). */
export async function setRepoKey(
  trx: Tx,
  ctx: ActorContext,
  actor: Member,
  box: SecretBox,
  id: string,
  input: { kind: 'env' | 'file'; name: string; value: string; use: RepoSecret['use'] },
): Promise<RepoSetup> {
  requireAdmin(actor);
  const setup = await getSetup(trx, id);
  const key = normalizeRepoKey(input);
  const use = keyUse(key.name, input.kind, input.use);
  if (setup.secrets.length >= MAX_KEYS && !setup.secrets.some((s) => s.name === key.name)) {
    throw new WorkforceError('invalid_value', `At most ${MAX_KEYS} keys per repository`, 'name');
  }
  const ref = await storeSecret(trx, box, ctx.orgId, `repo:${input.kind}`, key.value);
  const old = setup.secrets.find((s) => s.name === key.name);
  if (old) await deleteSecret(trx, old.ref);
  const secrets: RepoSecret[] = [
    ...setup.secrets.filter((s) => s.name !== key.name),
    { name: key.name, kind: input.kind, use, ref, updated_at: new Date().toISOString() },
  ];
  const row = await trx
    .updateTable('workforce.repo_setups')
    .set({ secrets: JSON.stringify(secrets), status: 'queued', updated_at: new Date() })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await recordChange(trx, ctx, {
    action: old ? 'repo.key_replaced' : 'repo.key_added',
    resourceType: 'repo_setup',
    resourceId: id,
    details: { repo: setup.repo, key: key.name, kind: input.kind, use },
  });
  return row;
}

export const MAX_KEYS = 100;

export interface ParsedEnv {
  entries: { name: string; value: string }[];
  /** Lines that were not used, with why (never their values). */
  skipped: { line: number; name: string | null; reason: string }[];
}

/**
 * Settings pasted as a .env file: NAME=value lines, with optional "export", quotes and
 * comments. A name given twice keeps its last value, as dotenv does. Values are never echoed
 * back in `skipped`.
 */
export function parseEnvText(text: string): ParsedEnv {
  const found = new Map<string, string>();
  const skipped: ParsedEnv['skipped'] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([^=\s]+)\s*=\s*(.*)$/.exec(line);
    if (!m) {
      skipped.push({ line: i + 1, name: null, reason: 'not NAME=value' });
      continue;
    }
    const name = m[1]!;
    let value = m[2]!;
    const quote = value[0];
    if ((quote === '"' || quote === "'" || quote === '`') && value.length >= 1) {
      // The closing quote: in double quotes, one that is not escaped (\").
      let end = value.indexOf(quote, 1);
      while (quote === '"' && end > 0 && value[end - 1] === '\\')
        end = value.indexOf(quote, end + 1);
      if (end === -1) {
        skipped.push({
          line: i + 1,
          name,
          reason: 'its quote is not closed (values over several lines are not supported)',
        });
        continue;
      }
      value = value.slice(1, end);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"');
    } else {
      // An unquoted value ends at a comment.
      value = value.replace(/\s+#.*$/, '').trim();
    }
    if (!ENV_NAME.test(name) || RESERVED_ENV.test(name)) {
      skipped.push({ line: i + 1, name, reason: 'this name cannot be used' });
      continue;
    }
    if (!value) {
      skipped.push({ line: i + 1, name, reason: 'no value' });
      continue;
    }
    if (value.length > 4000 || /[\n\0]/.test(value)) {
      skipped.push({ line: i + 1, name, reason: 'the value is too long or has line breaks' });
      continue;
    }
    found.delete(name);
    found.set(name, value);
  }
  return { entries: [...found].map(([name, value]) => ({ name, value })), skipped };
}

/** Save many settings at once (pasted from a .env file), each stored encrypted. */
export async function setRepoKeys(
  trx: Tx,
  ctx: ActorContext,
  actor: Member,
  box: SecretBox,
  id: string,
  input: { text: string; use: 'install' | 'all' },
): Promise<{
  setup: RepoSetup;
  saved: string[];
  replaced: string[];
  skipped: ParsedEnv['skipped'];
}> {
  requireAdmin(actor);
  const setup = await getSetup(trx, id);
  const parsed = parseEnvText(input.text);
  if (parsed.entries.length === 0) {
    throw new WorkforceError(
      'invalid_value',
      parsed.skipped.length > 0
        ? `No setting could be used (${parsed.skipped.length} line${parsed.skipped.length === 1 ? '' : 's'} skipped)`
        : 'Paste settings as NAME=value lines',
      'value',
    );
  }
  const names = new Set([
    ...setup.secrets.map((s) => s.name),
    ...parsed.entries.map((e) => e.name),
  ]);
  if (names.size > MAX_KEYS) {
    throw new WorkforceError(
      'invalid_value',
      `That would make ${names.size} keys; the limit is ${MAX_KEYS} per repository`,
      'value',
    );
  }
  const now = new Date().toISOString();
  let secrets = [...setup.secrets];
  const replaced: string[] = [];
  for (const e of parsed.entries) {
    const ref = await storeSecret(trx, box, ctx.orgId, 'repo:env', e.value);
    const old = secrets.find((s) => s.name === e.name);
    if (old) {
      await deleteSecret(trx, old.ref);
      replaced.push(e.name);
    }
    secrets = [
      ...secrets.filter((s) => s.name !== e.name),
      { name: e.name, kind: 'env', use: keyUse(e.name, 'env', input.use), ref, updated_at: now },
    ];
  }
  const row = await trx
    .updateTable('workforce.repo_setups')
    .set({ secrets: JSON.stringify(secrets), status: 'queued', updated_at: new Date() })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  const saved = parsed.entries.map((e) => e.name);
  await recordChange(trx, ctx, {
    action: 'repo.keys_pasted',
    resourceType: 'repo_setup',
    resourceId: id,
    details: {
      repo: setup.repo,
      keys: saved,
      replaced,
      use: input.use,
      skipped: parsed.skipped.length,
    },
  });
  return { setup: row, saved, replaced, skipped: parsed.skipped };
}

export async function removeRepoKey(
  trx: Tx,
  ctx: ActorContext,
  actor: Member,
  id: string,
  name: string,
): Promise<RepoSetup> {
  requireAdmin(actor);
  const setup = await getSetup(trx, id);
  const old = setup.secrets.find((s) => s.name === name);
  if (!old) throw new WorkforceError('not_found', 'No such key');
  await deleteSecret(trx, old.ref);
  const row = await trx
    .updateTable('workforce.repo_setups')
    .set({
      secrets: JSON.stringify(setup.secrets.filter((s) => s.name !== name)),
      status: 'queued',
      updated_at: new Date(),
    })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await recordChange(trx, ctx, {
    action: 'repo.key_removed',
    resourceType: 'repo_setup',
    resourceId: id,
    details: { repo: setup.repo, key: name },
  });
  return row;
}

/** Setups of every repository, or of the ones `employeeId` works in. */
export async function listSetups(trx: Tx, employeeId?: string): Promise<RepoSetup[]> {
  let q = trx.selectFrom('workforce.repo_setups').selectAll().orderBy('repo');
  if (employeeId) {
    q = q.where('repo', 'in', (sub) =>
      sub.selectFrom('workforce.employee_repos').select('repo').where('member_id', '=', employeeId),
    );
  }
  return q.execute();
}

async function getSetup(trx: Tx, id: string): Promise<RepoSetup> {
  const setup = await trx
    .selectFrom('workforce.repo_setups')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  if (!setup) throw new WorkforceError('not_found', 'Repository setup not found');
  return setup;
}
