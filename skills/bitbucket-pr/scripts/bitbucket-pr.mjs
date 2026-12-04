#!/usr/bin/env node
/**
 * Bitbucket Server / Data Center (8.x REST API 1.0) PR CLI helper.
 * Zero external dependencies; requires Node.js >= 18 (built-in fetch).
 * Credentials are stored encrypted with Windows DPAPI in ~/.bitbucket-pr/config.json.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DEFAULT_BASE_URL = 'http://172.18.11.224:7990';
const CONFIG_DIR = path.join(os.homedir(), '.bitbucket-pr');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        flags[key] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function asString(value, fallback = '') {
  if (typeof value === 'string') return value;
  return fallback;
}

function asBool(value) {
  if (value === true) return true;
  if (typeof value === 'string') {
    return ['1', 'true', 'yes'].includes(value.toLowerCase());
  }
  return false;
}

function asInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number.parseInt(String(value), 10);
  return Number.isFinite(num) ? num : fallback;
}

function readStdinText() {
  return fs.readFileSync(0, 'utf8');
}

function splitCsv(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Windows DPAPI helpers (token never passed in process args)
// ---------------------------------------------------------------------------

function dpapiProtect(plainText) {
  if (process.platform !== 'win32') {
    throw new Error('DPAPI credential encryption is only supported on Windows; set BITBUCKET_TOKEN env var instead.');
  }
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '$plain = [Console]::In.ReadToEnd()',
    '$ss = ConvertTo-SecureString $plain -AsPlainText -Force',
    '[Console]::Out.Write((ConvertFrom-SecureString $ss))',
  ].join('; ');
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { input: plainText, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
  ).trim();
}

function dpapiUnprotect(encryptedHex) {
  if (process.platform !== 'win32') {
    throw new Error('DPAPI credential decryption is only supported on Windows; set BITBUCKET_TOKEN env var instead.');
  }
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    '$enc = [Console]::In.ReadToEnd().Trim()',
    '$ss = ConvertTo-SecureString $enc',
    '$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($ss)',
    'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }',
  ].join('; ');
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { input: encryptedHex, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
  );
}

// ---------------------------------------------------------------------------
// Config management
// ---------------------------------------------------------------------------

function loadConfig() {
  let stored = {};
  if (fs.existsSync(CONFIG_PATH)) {
    stored = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }
  const baseUrl = (
    process.env.BITBUCKET_BASE_URL ||
    stored.baseUrl ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  return {
    baseUrl,
    authType: stored.authType || 'pat',
    username: process.env.BITBUCKET_USERNAME || stored.username || '',
    encryptedToken: stored.encryptedToken || '',
    defaultReviewers: stored.defaultReviewers || {},
    configExists: fs.existsSync(CONFIG_PATH),
  };
}

function saveConfig(config) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const payload = {
    baseUrl: (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    authType: config.authType || 'pat',
    username: config.username || '',
    encryptedToken: config.encryptedToken || '',
    defaultReviewers: config.defaultReviewers || {},
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function resolveAuthHeader(config) {
  const envToken = process.env.BITBUCKET_TOKEN;
  const envPass = process.env.BITBUCKET_PASSWORD;
  if (envToken) {
    return {
      header: `Bearer ${envToken.trim()}`,
      source: 'env:BITBUCKET_TOKEN',
    };
  }
  if (envPass && config.username) {
    const basic = Buffer.from(`${config.username}:${envPass}`, 'utf8').toString('base64');
    return {
      header: `Basic ${basic}`,
      source: 'env:BITBUCKET_PASSWORD',
    };
  }
  if (!config.encryptedToken) {
    return null;
  }
  const secret = dpapiUnprotect(config.encryptedToken).trim();
  if (!secret) return null;
  if (config.authType === 'basic') {
    if (!config.username) {
      throw new Error('Basic auth configured without username.');
    }
    const basic = Buffer.from(`${config.username}:${secret}`, 'utf8').toString('base64');
    return { header: `Basic ${basic}`, source: 'config:dpapi:basic' };
  }
  return { header: `Bearer ${secret}`, source: 'config:dpapi:pat' };
}

// ---------------------------------------------------------------------------
// Bitbucket REST client
// ---------------------------------------------------------------------------

class BitbucketApiError extends Error {
  constructor(message, status, details) {
    super(message);
    this.name = 'BitbucketApiError';
    this.status = status;
    this.details = details;
  }
}

async function bbRequest(config, apiPath, options = {}) {
  const {
    method = 'GET',
    query = null,
    body = undefined,
    requireAuth = true,
  } = options;

  const auth = resolveAuthHeader(config);
  if (requireAuth && !auth) {
    throw new Error(
      `Bitbucket 凭证未配置。请在本地终端运行初始化脚本：\n` +
        `powershell -ExecutionPolicy Bypass -File "C:/Users/OMEN/.gemini/config/skills/bitbucket-pr/scripts/setup-auth.ps1"`
    );
  }

  const url = new URL(`${config.baseUrl}${apiPath}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
  }

  const headers = {
    Accept: 'application/json',
  };
  if (auth) {
    headers.Authorization = auth.header;
  }
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const response = await fetch(url, {
    method,
    headers,
    body: payload,
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (!response.ok) {
    const errors = Array.isArray(data?.errors)
      ? data.errors.map((e) => e.message).filter(Boolean).join('; ')
      : typeof data === 'string'
        ? data.slice(0, 300)
        : response.statusText;
    throw new BitbucketApiError(
      `Bitbucket API ${method} ${apiPath} 失败 (${response.status}): ${errors || response.statusText}`,
      response.status,
      data
    );
  }

  return {
    status: response.status,
    headers: {
      username: response.headers.get('x-ausername') || '',
    },
    data,
  };
}

function repoApiBase(project, repo) {
  return `/rest/api/1.0/projects/${encodeURIComponent(project)}/repos/${encodeURIComponent(repo)}`;
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

function git(cwd, args, allowFail = false) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
  } catch (err) {
    if (allowFail) return null;
    const stderr = (err.stderr || err.message || '').toString().trim();
    throw new Error(`git ${args.join(' ')} 失败: ${stderr}`);
  }
}

function resolveGitRoot(targetPath) {
  const startDir = path.resolve(targetPath || process.cwd());
  const root = git(startDir, ['rev-parse', '--show-toplevel'], true);
  if (!root) {
    throw new Error(`未在路径 ${startDir} 找到 Git 仓库，请传入具体仓库目录。`);
  }
  return path.resolve(root);
}

function parseBitbucketRemoteUrl(rawUrl) {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  let host = '';
  let pathname = '';

  if (/^(ssh|https?):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname;
      pathname = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    // SCP-like syntax: git@host:project/repo.git
    const scp = trimmed.match(/^[^@]+@([^:]+):(.+)$/);
    if (!scp) return null;
    host = scp[1];
    pathname = `/${scp[2]}`;
  }

  const cleanPath = pathname
    .replace(/^\/+/, '')
    .replace(/^scm\//i, '')
    .replace(/\.git$/i, '');
  const parts = cleanPath.split('/').filter(Boolean);
  if (parts.length < 2) return null;

  const project = parts[0];
  const repo = parts[1];
  return {
    host,
    project,
    repo,
    isPersonalFork: project.startsWith('~'),
    url: trimmed,
  };
}

function getGitRemotes(repoRoot) {
  const raw = git(repoRoot, ['remote', '-v'], true) || '';
  const remotes = {};
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
    if (!match) continue;
    const [, name, url, kind] = match;
    if (!remotes[name]) {
      remotes[name] = {
        name,
        fetchUrl: '',
        pushUrl: '',
        parsed: null,
      };
    }
    if (kind === 'fetch') {
      remotes[name].fetchUrl = url;
      remotes[name].parsed = parseBitbucketRemoteUrl(url);
    } else {
      remotes[name].pushUrl = url;
      if (!remotes[name].parsed) {
        remotes[name].parsed = parseBitbucketRemoteUrl(url);
      }
    }
  }
  return remotes;
}

function inspectLocalGit(repoPath) {
  const repoRoot = resolveGitRoot(repoPath);
  const branch = git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const upstreamTracking = git(
    repoRoot,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    true
  );
  const statusShort = git(repoRoot, ['status', '--porcelain'], true) || '';
  const dirtyFiles = statusShort ? statusShort.split(/\r?\n/).filter(Boolean) : [];
  const remotes = getGitRemotes(repoRoot);

  // Determine default source remote (prefer tracking remote, else fork/origin)
  let trackingRemote = '';
  let trackingBranch = '';
  if (upstreamTracking && upstreamTracking.includes('/')) {
    const slash = upstreamTracking.indexOf('/');
    trackingRemote = upstreamTracking.slice(0, slash);
    trackingBranch = upstreamTracking.slice(slash + 1);
  }

  let fromRemoteName = trackingRemote || (remotes.origin ? 'origin' : Object.keys(remotes)[0] || '');
  let toRemoteName = '';
  if (remotes[fromRemoteName]?.parsed?.isPersonalFork) {
    if (remotes.upstream?.parsed) {
      toRemoteName = 'upstream';
    } else {
      const nonFork = Object.values(remotes).find(
        (r) => r.name !== fromRemoteName && r.parsed && !r.parsed.isPersonalFork
      );
      if (nonFork) toRemoteName = nonFork.name;
    }
  } else if (remotes.fork?.parsed && !trackingRemote) {
    // origin is main repo, fork is personal fork; keep same-repo unless branch exists on fork
    toRemoteName = fromRemoteName;
  } else {
    toRemoteName = fromRemoteName;
  }

  let aheadOfTracking = 0;
  let behindTracking = 0;
  if (upstreamTracking) {
    const counts = git(
      repoRoot,
      ['rev-list', '--left-right', '--count', `${upstreamTracking}...HEAD`],
      true
    );
    if (counts) {
      const [behind, ahead] = counts.split(/\s+/).map((n) => Number.parseInt(n, 10) || 0);
      behindTracking = behind;
      aheadOfTracking = ahead;
    }
  }

  return {
    repoRoot,
    branch,
    upstreamTracking: upstreamTracking || null,
    trackingRemote: trackingRemote || null,
    trackingBranch: trackingBranch || null,
    aheadOfTracking,
    behindTracking,
    dirty: dirtyFiles.length > 0,
    dirtyCount: dirtyFiles.length,
    dirtyFiles: dirtyFiles.slice(0, 20),
    remotes,
    suggestedFromRemote: fromRemoteName || null,
    suggestedToRemote: toRemoteName || null,
  };
}

function getLocalCommitSummary(repoRoot, baseRef, headRef = 'HEAD') {
  if (!baseRef) return { commits: [], diffStat: '' };
  const exists = git(repoRoot, ['rev-parse', '--verify', '--quiet', baseRef], true);
  if (!exists) return { commits: [], diffStat: '' };

  const logRaw = git(
    repoRoot,
    ['log', '--no-merges', '--pretty=format:%h%x09%s%x09%an%x09%ad', '--date=short', `${baseRef}..${headRef}`],
    true
  );
  const commits = logRaw
    ? logRaw
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [hash, subject, author, date] = line.split('\t');
          return { hash, subject, author, date };
        })
    : [];
  const diffStat = git(repoRoot, ['diff', '--stat', `${baseRef}...${headRef}`], true) || '';
  return { commits, diffStat };
}

// ---------------------------------------------------------------------------
// Bitbucket metadata resolution
// ---------------------------------------------------------------------------

async function fetchRepoMeta(config, project, repo) {
  const res = await bbRequest(config, repoApiBase(project, repo));
  const data = res.data;
  return {
    id: data.id,
    slug: data.slug,
    name: data.name,
    projectKey: data.project?.key || project,
    projectName: data.project?.name || '',
    defaultBranch: null,
    origin: data.origin
      ? {
          id: data.origin.id,
          slug: data.origin.slug,
          projectKey: data.origin.project?.key || '',
          projectName: data.origin.project?.name || '',
        }
      : null,
    webUrl: data.links?.self?.[0]?.href || `${config.baseUrl}/projects/${encodeURIComponent(project)}/repos/${encodeURIComponent(repo)}/browse`,
  };
}

async function fetchDefaultBranch(config, project, repo) {
  try {
    const res = await bbRequest(config, `${repoApiBase(project, repo)}/default-branch`);
    return res.data?.displayId || null;
  } catch {
    return null;
  }
}

async function fetchDefaultReviewers(config, toRepoMeta, fromRepoMeta, fromBranch, toBranch) {
  try {
    const res = await bbRequest(
      config,
      `/rest/default-reviewers/1.0/projects/${encodeURIComponent(toRepoMeta.projectKey)}/repos/${encodeURIComponent(toRepoMeta.slug)}/reviewers`,
      {
        query: {
          sourceRepoId: fromRepoMeta.id,
          targetRepoId: toRepoMeta.id,
          sourceRefId: `refs/heads/${fromBranch}`,
          targetRefId: `refs/heads/${toBranch}`,
        },
      }
    );
    const list = Array.isArray(res.data) ? res.data : [];
    return list.map((u) => ({
      name: u.name,
      slug: u.slug,
      displayName: u.displayName || u.name,
      emailAddress: u.emailAddress || '',
    }));
  } catch {
    return [];
  }
}

async function resolvePrEndpoints(config, repoPath, flags) {
  let localGit = null;
  const hasExplicitTarget = Boolean(flags['to-project'] && flags['to-repo']);
  const hasExplicitRepo = Boolean(flags.project && flags.repo);
  if (repoPath || (!hasExplicitTarget && !hasExplicitRepo)) {
    try {
      localGit = inspectLocalGit(repoPath);
    } catch (err) {
      if (!hasExplicitTarget && !hasExplicitRepo) throw err;
    }
  }

  // Pick fromRemote / toRemote if specified
  const fromRemoteName = asString(flags['from-remote']) || localGit?.suggestedFromRemote || '';
  const toRemoteName = asString(flags['to-remote']) || localGit?.suggestedToRemote || '';

  const fromParsed = localGit?.remotes?.[fromRemoteName]?.parsed || null;
  const toParsed = localGit?.remotes?.[toRemoteName]?.parsed || null;

  const fromProject = asString(flags['from-project']) || asString(flags.project) || fromParsed?.project || '';
  const fromRepo = asString(flags['from-repo']) || asString(flags.repo) || fromParsed?.repo || '';
  const fromBranch = asString(flags['from-branch']) || localGit?.branch || '';

  let toProject = asString(flags['to-project']) || asString(flags.project) || toParsed?.project || '';
  let toRepo = asString(flags['to-repo']) || asString(flags.repo) || toParsed?.repo || '';
  let toBranch = asString(flags['to-branch']);

  let fromMeta = null;
  let toMeta = null;

  const auth = resolveAuthHeader(config);
  if (auth && fromProject && fromRepo) {
    fromMeta = await fetchRepoMeta(config, fromProject, fromRepo);
    // If no local upstream remote was found and source is a fork, auto-resolve upstream via Bitbucket repo.origin
    if (!toProject && !toRepo && fromMeta.origin) {
      toProject = fromMeta.origin.projectKey;
      toRepo = fromMeta.origin.slug;
    }
  }

  if (!toProject) toProject = fromProject;
  if (!toRepo) toRepo = fromRepo;

  if (auth && toProject && toRepo) {
    if (
      fromMeta &&
      fromMeta.projectKey.toLowerCase() === toProject.toLowerCase() &&
      fromMeta.slug.toLowerCase() === toRepo.toLowerCase()
    ) {
      toMeta = fromMeta;
    } else {
      toMeta = await fetchRepoMeta(config, toProject, toRepo);
    }
    toMeta.defaultBranch = await fetchDefaultBranch(config, toMeta.projectKey, toMeta.slug);
  }

  if (!toBranch) {
    const isCrossRepo =
      fromProject &&
      toProject &&
      (fromProject.toLowerCase() !== toProject.toLowerCase() ||
        fromRepo.toLowerCase() !== toRepo.toLowerCase());
    if (isCrossRepo && fromBranch && fromBranch !== 'HEAD') {
      // Cross-fork PR (e.g. ~wangph/gaia-front:develop -> prod/gaia-front:develop) defaults to matching branch name
      toBranch = fromBranch;
    } else {
      toBranch = toMeta?.defaultBranch || 'develop';
    }
  }

  return {
    localGit,
    from: {
      project: fromMeta?.projectKey || fromProject,
      repo: fromMeta?.slug || fromRepo,
      branch: fromBranch,
      remote: fromRemoteName || null,
      meta: fromMeta,
    },
    to: {
      project: toMeta?.projectKey || toProject,
      repo: toMeta?.slug || toRepo,
      branch: toBranch,
      remote: toRemoteName || null,
      meta: toMeta,
    },
  };
}

function resolveTargetRepoOnly(repoPath, flags) {
  if (flags.project && flags.repo) {
    return {
      project: asString(flags.project),
      repo: asString(flags.repo),
      localGit: null,
    };
  }
  if (flags['to-project'] && flags['to-repo']) {
    return {
      project: asString(flags['to-project']),
      repo: asString(flags['to-repo']),
      localGit: null,
    };
  }
  const localGit = inspectLocalGit(repoPath);
  const remoteName = asString(flags.remote) || localGit.suggestedToRemote || localGit.suggestedFromRemote;
  const parsed = localGit.remotes?.[remoteName]?.parsed;
  if (!parsed) {
    throw new Error('无法从本地 git remote 解析 Bitbucket 项目与仓库，请显式传 --project 与 --repo。');
  }
  return {
    project: parsed.project,
    repo: parsed.repo,
    localGit,
  };
}

function summarizePr(pr) {
  return {
    id: pr.id,
    version: pr.version,
    title: pr.title,
    state: pr.state,
    draft: Boolean(pr.draft),
    open: Boolean(pr.open),
    createdDate: pr.createdDate ? new Date(pr.createdDate).toISOString() : null,
    updatedDate: pr.updatedDate ? new Date(pr.updatedDate).toISOString() : null,
    author: pr.author?.user
      ? {
          name: pr.author.user.name,
          displayName: pr.author.user.displayName,
        }
      : null,
    from: pr.fromRef
      ? {
          project: pr.fromRef.repository?.project?.key,
          repo: pr.fromRef.repository?.slug,
          branch: pr.fromRef.displayId,
          latestCommit: pr.fromRef.latestCommit,
        }
      : null,
    to: pr.toRef
      ? {
          project: pr.toRef.repository?.project?.key,
          repo: pr.toRef.repository?.slug,
          branch: pr.toRef.displayId,
          latestCommit: pr.toRef.latestCommit,
        }
      : null,
    reviewers: (pr.reviewers || []).map((r) => ({
      name: r.user?.name,
      displayName: r.user?.displayName,
      status: r.status,
      approved: Boolean(r.approved),
    })),
    commentCount: pr.properties?.commentCount ?? 0,
    openTaskCount: pr.properties?.openTaskCount ?? 0,
    url: pr.links?.self?.[0]?.href || null,
  };
}

function extractJiraKeys(text) {
  const matches = String(text || '').match(/\b[A-Z][A-Z0-9]+-\d+\b/g) || [];
  return [...new Set(matches)];
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdAuth(positionals, flags) {
  const action = positionals[0] || 'status';
  const config = loadConfig();

  if (action === 'status') {
    const appProps = await bbRequest(config, '/rest/api/1.0/application-properties', {
      requireAuth: false,
    }).catch((err) => ({ error: err.message }));

    const auth = resolveAuthHeader(config);
    let authenticated = false;
    let currentUser = null;
    let authError = null;

    if (auth) {
      try {
        const probe = await bbRequest(config, '/rest/api/1.0/inbox/pull-requests/count', {
          requireAuth: true,
        });
        const username = probe.headers.username || config.username;
        authenticated = true;
        if (username) {
          const userRes = await bbRequest(
            config,
            `/rest/api/1.0/users/${encodeURIComponent(username)}`,
            { requireAuth: true }
          ).catch(() => null);
          currentUser = userRes?.data
            ? {
                name: userRes.data.name,
                slug: userRes.data.slug,
                displayName: userRes.data.displayName,
                emailAddress: userRes.data.emailAddress || '',
              }
            : { name: username, slug: username };
        }
      } catch (err) {
        authError = err.message;
      }
    }

    return {
      ok: authenticated,
      baseUrl: config.baseUrl,
      configPath: CONFIG_PATH,
      configExists: config.configExists,
      authSource: auth?.source || null,
      server: appProps.error
        ? { reachable: false, error: appProps.error }
        : {
            reachable: true,
            displayName: appProps.data?.displayName,
            version: appProps.data?.version,
          },
      authenticated,
      user: currentUser,
      error: authError,
      setupHint: authenticated
        ? null
        : 'powershell -ExecutionPolicy Bypass -File "C:/Users/OMEN/.gemini/config/skills/bitbucket-pr/scripts/setup-auth.ps1"',
    };
  }

  if (action === 'set') {
    const baseUrl = asString(flags['base-url']) || config.baseUrl || DEFAULT_BASE_URL;
    const authType = asString(flags['auth-type']) || 'pat';
    let username = asString(flags.username) || config.username || '';
    let token = '';

    if (asBool(flags['token-stdin'])) {
      token = readStdinText().trim();
    } else if (flags.env) {
      token = (process.env[asString(flags.env)] || '').trim();
    } else {
      throw new Error(
        '出于安全考虑，请使用 --token-stdin 或 --env <VAR>，或直接运行交互脚本 setup-auth.ps1，不要把 Token 写在命令行参数中。'
      );
    }
    if (!token) {
      throw new Error('未读取到有效 Token。');
    }

    const encryptedToken = dpapiProtect(token);
    const nextConfig = {
      ...config,
      baseUrl,
      authType,
      username,
      encryptedToken,
    };

    // Verify before persisting (endpoint strictly requires authentication)
    const probe = await bbRequest(nextConfig, '/rest/api/1.0/inbox/pull-requests/count', {
      requireAuth: true,
    });
    const resolvedUsername = probe.headers.username || username;
    nextConfig.username = resolvedUsername;
    saveConfig(nextConfig);

    return {
      ok: true,
      baseUrl: nextConfig.baseUrl,
      configPath: CONFIG_PATH,
      username: resolvedUsername,
      authType,
      message: 'Bitbucket 凭证已验证并通过 Windows DPAPI 加密保存。',
    };
  }

  throw new Error(`未知 auth 子命令: ${action}（支持 status / set）`);
}

async function cmdInspect(positionals, flags) {
  const config = loadConfig();
  const repoPath = positionals[0];
  const resolved = await resolvePrEndpoints(config, repoPath, flags);
  const { localGit, from, to } = resolved;

  const baseGitRef =
    to.remote && to.branch
      ? `${to.remote}/${to.branch}`
      : from.remote && to.branch
        ? `${from.remote}/${to.branch}`
        : null;
  const localSummary = localGit
    ? getLocalCommitSummary(localGit.repoRoot, baseGitRef, 'HEAD')
    : { commits: [], diffStat: '' };

  let existingOpenPrs = [];
  let defaultReviewers = [];
  const auth = resolveAuthHeader(config);

  if (auth && to.project && to.repo) {
    try {
      const openRes = await bbRequest(
        config,
        `${repoApiBase(to.project, to.repo)}/pull-requests`,
        {
          query: {
            state: 'OPEN',
            at: `refs/heads/${to.branch}`,
            direction: 'INCOMING',
            limit: 50,
          },
        }
      );
      existingOpenPrs = (openRes.data?.values || [])
        .filter((pr) => {
          const sameBranch = pr.fromRef?.displayId === from.branch;
          const sameRepo =
            pr.fromRef?.repository?.slug?.toLowerCase() === from.repo.toLowerCase() &&
            pr.fromRef?.repository?.project?.key?.toLowerCase() === from.project.toLowerCase();
          return sameBranch && sameRepo;
        })
        .map(summarizePr);
    } catch {
      existingOpenPrs = [];
    }

    if (from.meta && to.meta && from.branch && to.branch) {
      defaultReviewers = await fetchDefaultReviewers(
        config,
        to.meta,
        from.meta,
        from.branch,
        to.branch
      );
    }
  }

  const allSubjects = localSummary.commits.map((c) => c.subject).join('\n');
  const suggestedTitle =
    localSummary.commits.length === 1
      ? localSummary.commits[0].subject
      : localSummary.commits.length > 1
        ? `${from.branch}: ${localSummary.commits[0].subject}`
        : `${from.branch} -> ${to.branch}`;

  return {
    ok: true,
    baseUrl: config.baseUrl,
    authenticated: Boolean(auth),
    git: localGit
      ? {
          repoRoot: localGit.repoRoot,
          branch: localGit.branch,
          upstreamTracking: localGit.upstreamTracking,
          aheadOfTracking: localGit.aheadOfTracking,
          behindTracking: localGit.behindTracking,
          dirty: localGit.dirty,
          dirtyCount: localGit.dirtyCount,
          remotes: Object.fromEntries(
            Object.entries(localGit.remotes).map(([k, v]) => [k, v.fetchUrl || v.pushUrl])
          ),
        }
      : null,
    prRoute: {
      from: {
        project: from.project,
        repo: from.repo,
        branch: from.branch,
        remote: from.remote,
      },
      to: {
        project: to.project,
        repo: to.repo,
        branch: to.branch,
        remote: to.remote,
        defaultBranch: to.meta?.defaultBranch || null,
      },
      isCrossRepo:
        from.project.toLowerCase() !== to.project.toLowerCase() ||
        from.repo.toLowerCase() !== to.repo.toLowerCase(),
    },
    commitsSinceTarget: localSummary.commits,
    diffStat: localSummary.diffStat,
    jiraKeys: extractJiraKeys(allSubjects),
    suggestedTitle,
    defaultReviewers,
    existingOpenPrs,
  };
}

async function cmdList(positionals, flags) {
  const config = loadConfig();
  const state = asString(flags.state, 'OPEN').toUpperCase();
  const limit = asInt(flags.limit, 25);

  if (asBool(flags.mine) || flags.role) {
    const role = asString(flags.role, '').toUpperCase() || undefined;
    const res = await bbRequest(config, '/rest/api/1.0/dashboard/pull-requests', {
      query: {
        state: state === 'ALL' ? undefined : state,
        role,
        limit,
      },
    });
    const values = (res.data?.values || []).map(summarizePr);
    return {
      ok: true,
      scope: 'dashboard',
      state,
      role: role || 'ALL',
      count: values.length,
      isLastPage: Boolean(res.data?.isLastPage),
      pullRequests: values,
    };
  }

  const repoPath = positionals[0];
  const { project, repo } = await resolveTargetRepoWithOrigin(config, repoPath, flags);
  const direction = asString(flags.direction, 'INCOMING').toUpperCase();
  const branch = asString(flags.branch);
  const res = await bbRequest(config, `${repoApiBase(project, repo)}/pull-requests`, {
    query: {
      state,
      direction,
      at: branch ? `refs/heads/${branch}` : undefined,
      limit,
    },
  });
  const values = (res.data?.values || []).map(summarizePr);
  return {
    ok: true,
    scope: 'repo',
    project,
    repo,
    state,
    direction,
    count: values.length,
    isLastPage: Boolean(res.data?.isLastPage),
    pullRequests: values,
  };
}

async function resolveTargetRepoWithOrigin(config, repoPath, flags) {
  const target = resolveTargetRepoOnly(repoPath, flags);
  if (!flags.project && !flags['to-project'] && target.project.startsWith('~')) {
    // When only personal fork remote exists, default to upstream parent repo unless --self is set
    if (!asBool(flags.self)) {
      const meta = await fetchRepoMeta(config, target.project, target.repo);
      if (meta.origin) {
        return {
          project: meta.origin.projectKey,
          repo: meta.origin.slug,
          localGit: target.localGit,
        };
      }
    }
  }
  return target;
}

async function cmdView(positionals, flags) {
  const config = loadConfig();
  const prId = positionals[0];
  if (!prId) throw new Error('请指定 PR ID，例如：view 123 [repoPath]');
  const repoPath = positionals[1];
  const { project, repo } = await resolveTargetRepoWithOrigin(config, repoPath, flags);
  const base = `${repoApiBase(project, repo)}/pull-requests/${encodeURIComponent(prId)}`;

  const prRes = await bbRequest(config, base);
  const pr = prRes.data;
  const result = {
    ok: true,
    pullRequest: {
      ...summarizePr(pr),
      description: pr.description || '',
    },
  };

  if (asBool(flags['merge-check']) || asBool(flags.full)) {
    const mergeRes = await bbRequest(config, `${base}/merge`).catch((err) => ({
      error: err.message,
    }));
    result.mergeStatus = mergeRes.error
      ? { error: mergeRes.error }
      : {
          canMerge: Boolean(mergeRes.data?.canMerge),
          conflicted: Boolean(mergeRes.data?.conflicted),
          outcome: mergeRes.data?.outcome,
          vetoes: (mergeRes.data?.vetoes || []).map((v) => ({
            summaryMessage: v.summaryMessage,
            detailedMessage: v.detailedMessage,
          })),
        };
  }

  if (asBool(flags.changes) || asBool(flags.full)) {
    const changesRes = await bbRequest(config, `${base}/changes`, {
      query: { limit: asInt(flags.limit, 100) },
    });
    result.changes = (changesRes.data?.values || []).map((c) => ({
      path: c.path?.toString || '',
      type: c.type,
      nodeType: c.nodeType,
    }));
  }

  if (asBool(flags.comments) || asBool(flags.activities) || asBool(flags.full)) {
    const actRes = await bbRequest(config, `${base}/activities`, {
      query: { limit: asInt(flags.limit, 50) },
    });
    const activities = (actRes.data?.values || []).map((a) => {
      const item = {
        id: a.id,
        action: a.action,
        createdDate: a.createdDate ? new Date(a.createdDate).toISOString() : null,
        user: a.user ? { name: a.user.name, displayName: a.user.displayName } : null,
      };
      if (a.comment) {
        item.comment = {
          id: a.comment.id,
          text: a.comment.text,
          state: a.comment.state,
          severity: a.comment.severity,
          anchorPath: a.commentAnchor?.path || null,
          anchorLine: a.commentAnchor?.line || null,
          replies: (a.comment.comments || []).map((reply) => ({
            id: reply.id,
            author: reply.author?.displayName || reply.author?.name,
            text: reply.text,
          })),
        };
      }
      return item;
    });
    result.activities = asBool(flags.comments) && !asBool(flags.activities) && !asBool(flags.full)
      ? activities.filter((a) => a.comment)
      : activities;
  }

  const latestCommit = pr.fromRef?.latestCommit;
  if (latestCommit && (asBool(flags.builds) || asBool(flags['merge-check']) || asBool(flags.full))) {
    const buildRes = await bbRequest(
      config,
      `/rest/build-status/1.0/commits/${encodeURIComponent(latestCommit)}`
    ).catch(() => null);
    if (buildRes?.data?.values) {
      result.builds = buildRes.data.values.map((b) => ({
        state: b.state,
        key: b.key,
        name: b.name,
        url: b.url,
        description: b.description,
      }));
    }
  }

  return result;
}

async function cmdCreate(positionals, flags) {
  const config = loadConfig();
  const repoPath = positionals[0];
  const resolved = await resolvePrEndpoints(config, repoPath, flags);
  const { localGit, from, to } = resolved;

  if (!from.project || !from.repo || !from.branch) {
    throw new Error('缺少源仓库或源分支信息（from-project / from-repo / from-branch）。');
  }
  if (!to.project || !to.repo || !to.branch) {
    throw new Error('缺少目标仓库或目标分支信息（to-project / to-repo / to-branch）。');
  }
  if (
    from.project.toLowerCase() === to.project.toLowerCase() &&
    from.repo.toLowerCase() === to.repo.toLowerCase() &&
    from.branch === to.branch
  ) {
    throw new Error(
      `源与目标完全相同（${from.project}/${from.repo}:${from.branch}），无法创建 PR。请指定 --to-branch 或 --to-project/--to-repo。`
    );
  }

  // Check duplicate open PR
  const openRes = await bbRequest(
    config,
    `${repoApiBase(to.project, to.repo)}/pull-requests`,
    {
      query: {
        state: 'OPEN',
        at: `refs/heads/${to.branch}`,
        direction: 'INCOMING',
        limit: 50,
      },
    }
  );
  const duplicate = (openRes.data?.values || []).find(
    (pr) =>
      pr.fromRef?.displayId === from.branch &&
      pr.fromRef?.repository?.slug?.toLowerCase() === from.repo.toLowerCase() &&
      pr.fromRef?.repository?.project?.key?.toLowerCase() === from.project.toLowerCase()
  );
  if (duplicate) {
    return {
      ok: true,
      alreadyExists: true,
      message: `已存在相同的 Open PR #${duplicate.id}，未重复创建。`,
      pullRequest: summarizePr(duplicate),
    };
  }

  // Build title & description
  let title = asString(flags.title).trim();
  let description = asString(flags.description);
  if (flags['body-file']) {
    description = fs.readFileSync(path.resolve(asString(flags['body-file'])), 'utf8');
  } else if (asBool(flags['body-stdin'])) {
    description = readStdinText();
  }

  if (!title) {
    const baseGitRef =
      to.remote && to.branch
        ? `${to.remote}/${to.branch}`
        : from.remote && to.branch
          ? `${from.remote}/${to.branch}`
          : null;
    const summary = localGit
      ? getLocalCommitSummary(localGit.repoRoot, baseGitRef, 'HEAD')
      : { commits: [] };
    title =
      summary.commits.length >= 1
        ? summary.commits[0].subject
        : `${from.branch} -> ${to.branch}`;
    if (!description && summary.commits.length > 0) {
      description = summary.commits.map((c) => `- ${c.subject} (\`${c.hash}\`)`).join('\n');
    }
  }

  // Resolve reviewers: explicit + Bitbucket default reviewers (unless --no-default-reviewers)
  const reviewerNames = new Set(splitCsv(flags.reviewers));
  if (!asBool(flags['no-default-reviewers']) && from.meta && to.meta) {
    const defaults = await fetchDefaultReviewers(config, to.meta, from.meta, from.branch, to.branch);
    for (const u of defaults) {
      if (u.name) reviewerNames.add(u.name);
    }
  }
  // Never add self as reviewer
  const selfName = (config.username || '').toLowerCase();
  const reviewers = [...reviewerNames]
    .filter((name) => name.toLowerCase() !== selfName)
    .map((name) => ({ user: { name } }));

  const payload = {
    title,
    description: description || '',
    state: 'OPEN',
    open: true,
    closed: false,
    fromRef: {
      id: `refs/heads/${from.branch}`,
      repository: {
        slug: from.repo,
        project: { key: from.project },
      },
    },
    toRef: {
      id: `refs/heads/${to.branch}`,
      repository: {
        slug: to.repo,
        project: { key: to.project },
      },
    },
    locked: false,
    reviewers,
  };
  if (asBool(flags.draft)) {
    payload.draft = true;
  }

  if (asBool(flags['dry-run'])) {
    return {
      ok: true,
      dryRun: true,
      endpoint: `${config.baseUrl}${repoApiBase(to.project, to.repo)}/pull-requests`,
      payload,
    };
  }

  const created = await bbRequest(
    config,
    `${repoApiBase(to.project, to.repo)}/pull-requests`,
    { method: 'POST', body: payload }
  );
  return {
    ok: true,
    alreadyExists: false,
    pullRequest: summarizePr(created.data),
  };
}

async function cmdUpdate(positionals, flags) {
  const config = loadConfig();
  const prId = positionals[0];
  if (!prId) throw new Error('请指定 PR ID，例如：update 123 [repoPath] --title "..."');
  const repoPath = positionals[1];
  const { project, repo } = await resolveTargetRepoWithOrigin(config, repoPath, flags);
  const base = `${repoApiBase(project, repo)}/pull-requests/${encodeURIComponent(prId)}`;

  const existing = (await bbRequest(config, base)).data;

  let description = existing.description || '';
  if (flags['body-file']) {
    description = fs.readFileSync(path.resolve(asString(flags['body-file'])), 'utf8');
  } else if (asBool(flags['body-stdin'])) {
    description = readStdinText();
  } else if (flags.description !== undefined) {
    description = asString(flags.description);
  }

  const title = flags.title !== undefined ? asString(flags.title) : existing.title;

  let reviewers = (existing.reviewers || []).map((r) => ({
    user: { name: r.user.name },
  }));
  if (flags.reviewers !== undefined) {
    reviewers = splitCsv(flags.reviewers).map((name) => ({ user: { name } }));
  }
  if (flags['add-reviewers'] !== undefined) {
    const existingSet = new Set(reviewers.map((r) => r.user.name.toLowerCase()));
    for (const name of splitCsv(flags['add-reviewers'])) {
      if (!existingSet.has(name.toLowerCase())) {
        reviewers.push({ user: { name } });
        existingSet.add(name.toLowerCase());
      }
    }
  }

  const payload = {
    id: existing.id,
    version: existing.version,
    title,
    description,
    fromRef: existing.fromRef,
    toRef: existing.toRef,
    reviewers,
  };
  if (flags['to-branch']) {
    payload.toRef = {
      ...existing.toRef,
      id: `refs/heads/${asString(flags['to-branch'])}`,
    };
  }

  const updated = await bbRequest(config, base, { method: 'PUT', body: payload });
  return {
    ok: true,
    pullRequest: summarizePr(updated.data),
  };
}

async function cmdComment(positionals, flags) {
  const config = loadConfig();
  const prId = positionals[0];
  if (!prId) throw new Error('请指定 PR ID，例如：comment 123 [repoPath] --text "..."');
  const repoPath = positionals[1];
  const { project, repo } = await resolveTargetRepoWithOrigin(config, repoPath, flags);

  let text = asString(flags.text);
  if (flags['body-file']) {
    text = fs.readFileSync(path.resolve(asString(flags['body-file'])), 'utf8');
  } else if (asBool(flags['body-stdin'])) {
    text = readStdinText();
  }
  if (!text.trim()) throw new Error('评论内容不能为空（使用 --text / --body-file / --body-stdin）。');

  const body = { text };
  if (flags['reply-to']) {
    body.parent = { id: asInt(flags['reply-to'], 0) };
  }

  const res = await bbRequest(
    config,
    `${repoApiBase(project, repo)}/pull-requests/${encodeURIComponent(prId)}/comments`,
    { method: 'POST', body }
  );
  return {
    ok: true,
    comment: {
      id: res.data?.id,
      text: res.data?.text,
      author: res.data?.author?.displayName || res.data?.author?.name,
    },
  };
}

async function cmdReview(positionals, flags) {
  const config = loadConfig();
  const prId = positionals[0];
  if (!prId) throw new Error('请指定 PR ID，例如：review 123 [repoPath] --status APPROVED');
  const repoPath = positionals[1];
  const status = asString(flags.status, 'APPROVED').toUpperCase();
  if (!['APPROVED', 'NEEDS_WORK', 'UNAPPROVED'].includes(status)) {
    throw new Error(`无效评审状态 ${status}，支持 APPROVED / NEEDS_WORK / UNAPPROVED`);
  }

  const { project, repo } = await resolveTargetRepoWithOrigin(config, repoPath, flags);
  let userSlug = asString(flags.user) || config.username;
  if (!userSlug) {
    const probe = await bbRequest(config, '/rest/api/1.0/inbox/pull-requests/count');
    userSlug = probe.headers.username;
  }
  if (!userSlug) throw new Error('无法确定当前用户名，请检查凭证或传 --user。');

  const res = await bbRequest(
    config,
    `${repoApiBase(project, repo)}/pull-requests/${encodeURIComponent(prId)}/participants/${encodeURIComponent(userSlug)}`,
    { method: 'PUT', body: { status } }
  );
  return {
    ok: true,
    prId: Number(prId),
    user: res.data?.user?.name || userSlug,
    status: res.data?.status || status,
    approved: Boolean(res.data?.approved),
  };
}

async function cmdMerge(positionals, flags) {
  const config = loadConfig();
  const prId = positionals[0];
  if (!prId) throw new Error('请指定 PR ID，例如：merge 123 [repoPath]');
  const repoPath = positionals[1];
  const { project, repo } = await resolveTargetRepoWithOrigin(config, repoPath, flags);
  const base = `${repoApiBase(project, repo)}/pull-requests/${encodeURIComponent(prId)}`;

  const existing = (await bbRequest(config, base)).data;
  const check = (await bbRequest(config, `${base}/merge`)).data;
  if (!check?.canMerge) {
    return {
      ok: false,
      canMerge: false,
      conflicted: Boolean(check?.conflicted),
      vetoes: (check?.vetoes || []).map((v) => ({
        summaryMessage: v.summaryMessage,
        detailedMessage: v.detailedMessage,
      })),
      pullRequest: summarizePr(existing),
    };
  }

  const body = { version: existing.version };
  if (flags.message) body.message = asString(flags.message);
  if (flags.strategy) body.strategyId = asString(flags.strategy);

  const merged = await bbRequest(config, `${base}/merge`, {
    method: 'POST',
    query: { version: existing.version },
    body,
  });
  return {
    ok: true,
    merged: true,
    pullRequest: summarizePr(merged.data),
  };
}

async function cmdStateTransition(action, positionals, flags) {
  const config = loadConfig();
  const prId = positionals[0];
  if (!prId) throw new Error(`请指定 PR ID，例如：${action} 123 [repoPath]`);
  const repoPath = positionals[1];
  const { project, repo } = await resolveTargetRepoWithOrigin(config, repoPath, flags);
  const base = `${repoApiBase(project, repo)}/pull-requests/${encodeURIComponent(prId)}`;

  const existing = (await bbRequest(config, base)).data;
  const res = await bbRequest(config, `${base}/${action}`, {
    method: 'POST',
    query: { version: existing.version },
    body: { version: existing.version },
  });
  return {
    ok: true,
    action,
    pullRequest: summarizePr(res.data),
  };
}

async function cmdUsers(positionals, flags) {
  const config = loadConfig();
  const filter = positionals[0] || asString(flags.filter);
  const res = await bbRequest(config, '/rest/api/1.0/users', {
    query: {
      filter: filter || undefined,
      limit: asInt(flags.limit, 15),
    },
  });
  return {
    ok: true,
    users: (res.data?.values || []).map((u) => ({
      name: u.name,
      slug: u.slug,
      displayName: u.displayName,
      emailAddress: u.emailAddress || '',
      active: Boolean(u.active),
    })),
  };
}

async function cmdBranches(positionals, flags) {
  const config = loadConfig();
  const repoPath = positionals[0];
  const { project, repo } = await resolveTargetRepoWithOrigin(config, repoPath, flags);
  const res = await bbRequest(config, `${repoApiBase(project, repo)}/branches`, {
    query: {
      filterText: asString(flags.filter) || undefined,
      limit: asInt(flags.limit, 25),
    },
  });
  return {
    ok: true,
    project,
    repo,
    branches: (res.data?.values || []).map((b) => ({
      name: b.displayId,
      isDefault: Boolean(b.isDefault),
      latestCommit: b.latestCommit,
    })),
  };
}

function printHelp() {
  const usage = `Bitbucket Server PR CLI

用法:
  node bitbucket-pr.mjs <command> [args] [options]

子命令:
  auth status                          检查 Bitbucket 连接与鉴权状态
  auth set --token-stdin               从 stdin 读取 PAT 并用 Windows DPAPI 加密保存
  inspect [repoPath]                   只读预检：解析上下游仓库、分支、提交摘要、默认评审人与已有 Open PR
  list [repoPath] [--mine] [--role AUTHOR|REVIEWER] [--state OPEN|MERGED|DECLINED|ALL]
  view <prId> [repoPath] [--comments] [--changes] [--merge-check] [--builds] [--full]
  create [repoPath] [--title ...] [--description ...] [--body-file ...] [--to-branch ...] [--reviewers u1,u2] [--draft] [--dry-run]
  update <prId> [repoPath] [--title ...] [--description ...] [--reviewers ...] [--add-reviewers ...] [--to-branch ...]
  comment <prId> [repoPath] --text "..." [--reply-to <commentId>]
  review <prId> [repoPath] --status APPROVED|NEEDS_WORK|UNAPPROVED
  merge <prId> [repoPath] [--message ...] [--strategy no-ff|squash|ff]
  decline <prId> [repoPath]
  reopen <prId> [repoPath]
  users [keyword]                      按关键字查询 Bitbucket 用户名（用于 --reviewers）
  branches [repoPath] [--filter ...]   查询目标仓库分支列表
`;
  process.stdout.write(usage);
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0];
  const rest = positionals.slice(1);

  if (!command || command === 'help' || asBool(flags.help)) {
    printHelp();
    return;
  }

  let result;
  switch (command) {
    case 'auth':
      result = await cmdAuth(rest, flags);
      break;
    case 'inspect':
      result = await cmdInspect(rest, flags);
      break;
    case 'list':
      result = await cmdList(rest, flags);
      break;
    case 'view':
      result = await cmdView(rest, flags);
      break;
    case 'create':
      result = await cmdCreate(rest, flags);
      break;
    case 'update':
      result = await cmdUpdate(rest, flags);
      break;
    case 'comment':
      result = await cmdComment(rest, flags);
      break;
    case 'review':
      result = await cmdReview(rest, flags);
      break;
    case 'merge':
      result = await cmdMerge(rest, flags);
      break;
    case 'decline':
      result = await cmdStateTransition('decline', rest, flags);
      break;
    case 'reopen':
      result = await cmdStateTransition('reopen', rest, flags);
      break;
    case 'users':
      result = await cmdUsers(rest, flags);
      break;
    case 'branches':
      result = await cmdBranches(rest, flags);
      break;
    default:
      throw new Error(`未知子命令: ${command}，执行 --help 查看可用命令。`);
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((err) => {
  const output = {
    ok: false,
    error: err.message || String(err),
    status: err.status || undefined,
    details: err.details || undefined,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  process.exit(1);
});
