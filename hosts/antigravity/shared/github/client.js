const DEFAULT_API_BASE = 'https://api.github.com';
const API_VERSION = '2022-11-28';

export class GitHubRequestError extends Error {
  constructor(message = 'GitHub request could not be completed', status) {
    super(message);
    this.name = 'GitHubRequestError';
    if (Number.isInteger(status)) this.status = status;
  }
}

export class GitHubMutationUncertainError extends Error {
  constructor(message = 'GitHub write outcome is uncertain', status) {
    super(message);
    this.name = 'GitHubMutationUncertainError';
    if (Number.isInteger(status)) this.status = status;
  }
}

function invalidParameters() {
  return new GitHubRequestError('Invalid GitHub request parameters');
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validOwner(value) {
  return typeof value === 'string' && value.length <= 39 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(value);
}

function validAuthor(value) {
  if (validOwner(value)) return true;
  // GitHub App/bot accounts use the "<login>[bot]" form, which is a legitimate
  // review author and must not be conflated with an untrusted repository owner.
  return typeof value === 'string' && value.length <= 50 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\[bot\]$/i.test(value);
}

function validRepository(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 100 &&
    value !== '.' && value !== '..' && /^[a-z0-9_.-]+$/i.test(value);
}

function validRef(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024 ||
      value === '@' || value.startsWith('-') || value.endsWith('.') ||
      /[\u0000-\u0020\u007f-\u009f\u2028\u2029~^:?*\[\\]/u.test(value) ||
      value.includes('..') || value.includes('@{')) return false;
  return value.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}

function validTitle(value) {
  return typeof value === 'string' && value.length <= 256 && value.trim().length > 0 &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);
}

function validHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url['pass' + 'word'];
  } catch {
    return false;
  }
}

function sameName(left, right) {
  return typeof left === 'string' && typeof right === 'string' && left.toLowerCase() === right.toLowerCase();
}

function secretVariants(secret) {
  const base = [secret, encodeURIComponent(secret), encodeURI(secret)].filter(Boolean);
  const variants = new Set(base);
  // Percent escapes are case-insensitive: %2B and %2b identify the same byte.
  // Redaction must cover both spellings, including nested values and JSON keys.
  for (const value of base) {
    if (typeof value !== 'string' || !value.includes('%')) continue;
    variants.add(value.replace(/%[0-9a-f]{2}/giu, (part) => part.toUpperCase()));
    variants.add(value.replace(/%[0-9a-f]{2}/giu, (part) => part.toLowerCase()));
  }
  return [...variants];
}

function containsSecret(value, secret) {
  const text = String(value);
  for (const variant of secretVariants(secret)) {
    if (text.includes(variant)) return true;
  }
  try {
    const decoded = decodeURIComponent(text);
    return decoded.includes(secret);
  } catch {
    return false;
  }
}

function withoutSecrets(value, secret) {
  const variants = secretVariants(secret);
  let result = value;
  let previous;
  do {
    previous = result;
    for (const variant of variants) result = result.split(variant).join('');
  } while (result !== previous);
  return result;
}

function sanitizeJson(value, secret, depth = 0) {
  if (depth > 100) throw new Error('Invalid JSON structure');
  if (typeof value === 'string') return withoutSecrets(value, secret);
  if (Array.isArray(value)) return value.map((item) => sanitizeJson(item, secret, depth + 1));
  if (object(value)) {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(result, withoutSecrets(key, secret), {
        value: sanitizeJson(item, secret, depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result;
  }
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
  throw new Error('Invalid JSON structure');
}

function validateUser(data) {
  return object(data) && positiveInteger(data.id) && validOwner(data.login) &&
    (data.html_url === undefined || validHttpsUrl(data.html_url));
}

function nextLink(header) {
  if (!header) return null;
  if (typeof header !== 'string') throw new GitHubRequestError('Invalid GitHub pagination');
  let result = null;
  for (const part of header.split(/,(?=\s*<)/u)) {
    const match = /^\s*<([^<>]+)>\s*(.*)$/u.exec(part);
    if (!match) throw new GitHubRequestError('Invalid GitHub pagination');
    const relation = /(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]+))/iu.exec(match[2]);
    if (!relation) continue;
    const relations = (relation[1] ?? relation[2]).toLowerCase().split(/\s+/u);
    if (relations.includes('next')) {
      if (result !== null) throw new GitHubRequestError('Invalid GitHub pagination');
      result = match[1];
    }
  }
  return result;
}

function resolveNext(raw, current, endpoint) {
  let url;
  try {
    url = new URL(raw, current);
  } catch {
    throw new GitHubRequestError('Invalid GitHub pagination');
  }
  if (url.protocol !== 'https:' || url.origin !== endpoint.origin || url.pathname !== endpoint.pathname ||
      url.username || url['pass' + 'word'] || url.hash) {
    throw new GitHubRequestError('Invalid GitHub pagination');
  }
  const seen = new Set();
  for (const [key, value] of url.searchParams) {
    if (!['page', 'per_page'].includes(key) || seen.has(key) || !/^[1-9][0-9]*$/u.test(value) ||
        !Number.isSafeInteger(Number(value)) || (key === 'per_page' && Number(value) > 100)) {
      throw new GitHubRequestError('Invalid GitHub pagination');
    }
    seen.add(key);
  }
  const nextPage = Number(url.searchParams.get('page'));
  const currentPage = Number(current.searchParams.get('page') || '1');
  if (!positiveInteger(nextPage) || nextPage <= currentPage) {
    throw new GitHubRequestError('Invalid GitHub pagination');
  }
  return url;
}

function feedbackItem(value, type) {
  if (!object(value) || !positiveInteger(value.id) ||
      !(value.user === null || (object(value.user) && validAuthor(value.user.login))) ||
      !(value.body === null || typeof value.body === 'string') || !validHttpsUrl(value.html_url)) {
    throw new GitHubRequestError('Invalid GitHub feedback response');
  }
  for (const key of ['created_at', 'updated_at', 'submitted_at']) {
    if (value[key] !== undefined && value[key] !== null &&
        (typeof value[key] !== 'string' || !Number.isFinite(Date.parse(value[key])))) {
      throw new GitHubRequestError('Invalid GitHub feedback response');
    }
  }
  if (type !== 'review' && (typeof value.created_at !== 'string' || typeof value.updated_at !== 'string')) {
    throw new GitHubRequestError('Invalid GitHub feedback response');
  }
  // Pending reviews legitimately have no submitted_at yet. Missing time means
  // "unknown/not submitted", never an invented timestamp.
  return {
    type,
    id: value.id,
    author: value.user === null ? null : value.user.login,
    body: value.body,
    url: value.html_url,
    createdAt: value.created_at ?? value.submitted_at ?? null,
    updatedAt: value.updated_at ?? null,
    submittedAt: value.submitted_at ?? null,
  };
}

function validateRepositoryData(data, owner, repo, status, { requirePrivate = false } = {}) {
  if (!object(data) || !positiveInteger(data.id) || typeof data.private !== 'boolean' ||
      !sameName(data.name, repo) || !sameName(data.full_name, `${owner}/${repo}`) ||
      !object(data.owner) || !validOwner(data.owner.login) || !sameName(data.owner.login, owner) ||
      !validHttpsUrl(data.html_url)) {
    throw new GitHubRequestError('GitHub repository identity could not be verified', status);
  }
  if (requirePrivate && data.private !== true) {
    throw new GitHubRequestError('GitHub repository privacy could not be verified', status);
  }
  return data;
}

function validatePullRequestData(data, { owner, repo, status, number, mergeFields = false } = {}) {
  if (!object(data) || !positiveInteger(data.id) || !positiveInteger(data.number) ||
      (number !== undefined && data.number !== number) ||
      typeof data.title !== 'string' || !['open', 'closed'].includes(data.state) ||
      !validHttpsUrl(data.html_url) ||
      !object(data.head) || !validRef(data.head.ref) ||
      !object(data.base) || !validRef(data.base.ref) ||
      !object(data.base.repo) || !sameName(data.base.repo.name, repo) ||
      !object(data.base.repo.owner) || !sameName(data.base.repo.owner.login, owner)) {
    throw new GitHubRequestError('Invalid GitHub pull request response', status);
  }
  for (const sha of [data.head.sha, data.merge_commit_sha]) {
    if (sha !== undefined && sha !== null && (typeof sha !== 'string' || !/^[0-9a-f]{7,64}$/iu.test(sha))) {
      throw new GitHubRequestError('Invalid GitHub pull request response', status);
    }
  }
  if (mergeFields && typeof data.merged !== 'boolean') {
    throw new GitHubRequestError('Invalid GitHub pull request response', status);
  }
  return data;
}

export class GitHubClient {
  #tokenProvider;
  #fetchImpl;
  #apiBase;
  #timeoutMs;

  constructor({ tokenProvider, fetchImpl = globalThis.fetch, apiBase = DEFAULT_API_BASE, timeoutMs = 15000 } = {}) {
    if (typeof tokenProvider !== 'function' || typeof fetchImpl !== 'function' ||
        !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647 ||
        typeof apiBase !== 'string') {
      throw new GitHubRequestError('Invalid GitHub client configuration');
    }
    let base;
    try {
      base = new URL(apiBase);
    } catch {
      throw new GitHubRequestError('Invalid GitHub client configuration');
    }
    if (base.protocol !== 'https:' || !base.hostname || base.username || base['pass' + 'word'] || base.search || base.hash ||
        (base.origin !== DEFAULT_API_BASE && fetchImpl === globalThis.fetch) ||
        !/^\/(?:[a-z0-9_.-]+\/?)*$/iu.test(base.pathname) ||
        base.pathname.split('/').some((part) => part === '.' || part === '..')) {
      throw new GitHubRequestError('Invalid GitHub client configuration');
    }
    this.#tokenProvider = tokenProvider;
    this.#fetchImpl = fetchImpl;
    this.#apiBase = base.origin + base.pathname.replace(/\/+$/u, '');
    this.#timeoutMs = timeoutMs;
  }

  async #request(url, { method = 'GET', body } = {}) {
    const mutation = method === 'POST';
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Request timed out'));
      }, this.#timeoutMs);
    });
    const race = (action) => Promise.race([Promise.resolve().then(action), timeout]);
    let credential;
    try {
      try {
        credential = await race(() => this.#tokenProvider());
      } catch {
        throw new GitHubRequestError('GitHub credential unavailable');
      }
      if (typeof credential !== 'string' || !/^[\x21-\x7e]+$/u.test(credential)) {
        throw new GitHubRequestError('GitHub credential unavailable');
      }
      if (containsSecret(url, credential)) {
        throw new GitHubRequestError(withoutSecrets('Invalid GitHub request URL', credential));
      }
      let serializedBody = null;
      if (mutation) {
        try {
          serializedBody = JSON.stringify(body);
        } catch {
          throw new GitHubRequestError(withoutSecrets('Invalid GitHub request body', credential));
        }
        if (serializedBody === undefined || containsSecret(serializedBody, credential)) {
          throw new GitHubRequestError(withoutSecrets('Invalid GitHub request body', credential));
        }
      }
      let response;
      try {
        response = await race(() => this.#fetchImpl(String(url), {
          method,
          headers: {
            Authorization: `Bearer ${credential}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': API_VERSION,
            ...(mutation ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(mutation ? { body: serializedBody } : {}),
          redirect: 'manual',
          signal: controller.signal,
        }));
      } catch {
        if (mutation) throw new GitHubMutationUncertainError(withoutSecrets('GitHub write outcome is uncertain', credential));
        throw new GitHubRequestError(withoutSecrets('GitHub request could not be completed', credential));
      }
      let status;
      try {
        status = response?.status;
      } catch {
        if (mutation) throw new GitHubMutationUncertainError(withoutSecrets('GitHub write outcome is uncertain', credential));
        throw new GitHubRequestError(withoutSecrets('GitHub request could not be completed', credential));
      }
      if (!Number.isInteger(status) || status < 200 || status >= 600) {
        if (mutation) throw new GitHubMutationUncertainError(withoutSecrets('GitHub write outcome is uncertain', credential));
        throw new GitHubRequestError(withoutSecrets('GitHub request could not be completed', credential));
      }
      if (status >= 400 && status < 500) {
        throw new GitHubRequestError(withoutSecrets('GitHub rejected the request', credential), status);
      }
      if (status >= 300) {
        if (mutation) throw new GitHubMutationUncertainError(withoutSecrets('GitHub write outcome is uncertain', credential), status);
        throw new GitHubRequestError(withoutSecrets('GitHub request could not be completed', credential), status);
      }
      let data;
      let link;
      try {
        data = sanitizeJson(await race(() => response.json()), credential);
        link = response.headers?.get('link') ?? null;
        if (link !== null && (typeof link !== 'string' || containsSecret(link, credential))) throw new Error('Invalid link');
      } catch {
        if (mutation) throw new GitHubMutationUncertainError(withoutSecrets('GitHub write outcome is uncertain', credential), status);
        throw new GitHubRequestError(withoutSecrets('Invalid GitHub response', credential), status);
      }
      return { data, status, link };
    } finally {
      clearTimeout(timer);
    }
  }

  async getAuthenticatedUser() {
    const { data, status } = await this.#request(`${this.#apiBase}/user`);
    if (!validateUser(data)) throw new GitHubRequestError('Invalid GitHub user response', status);
    return data;
  }

  async createPrivateRepository({ name, description = '' } = {}) {
    if (!validRepository(name) || typeof description !== 'string' || description.length > 350 || description.includes('\0')) {
      throw invalidParameters();
    }
    const user = await this.getAuthenticatedUser();
    const { data, status } = await this.#request(`${this.#apiBase}/user/repos`, {
      method: 'POST',
      body: { name, description, private: true, auto_init: false },
    });
    if (!object(data) || !positiveInteger(data.id) || data.private !== true || !sameName(data.name, name) ||
        !object(data.owner) || !sameName(data.owner.login, user.login) || data.owner.id !== user.id ||
        !sameName(data.full_name, `${user.login}/${name}`) || !validHttpsUrl(data.html_url)) {
      throw new GitHubRequestError('GitHub repository privacy or identity could not be verified', status);
    }
    return data;
  }

  async createPullRequest({ owner, repo, title, head, base, body = '' } = {}) {
    if (!validOwner(owner) || !validRepository(repo) || !validTitle(title) || !validRef(head) || !validRef(base) ||
        head === base || typeof body !== 'string' || body.length > 65536 || body.includes('\0')) {
      throw invalidParameters();
    }
    const { data, status } = await this.#request(`${this.#apiBase}/repos/${owner}/${repo}/pulls`, {
      method: 'POST',
      body: { title, head, base, body, draft: false },
    });
    if (!object(data) || !positiveInteger(data.id) || !positiveInteger(data.number) || data.title !== title ||
        data.state !== 'open' || data.draft !== false || !validHttpsUrl(data.html_url) ||
        !object(data.head) || data.head.ref !== head || !object(data.base) || data.base.ref !== base ||
        !object(data.base.repo) || !sameName(data.base.repo.name, repo) || !object(data.base.repo.owner) ||
        !sameName(data.base.repo.owner.login, owner)) {
      throw new GitHubRequestError('GitHub pull request identity could not be verified', status);
    }
    return data;
  }

  async getRepository({ owner, repo } = {}) {
    if (!validOwner(owner) || !validRepository(repo)) throw invalidParameters();
    const { data, status } = await this.#request(`${this.#apiBase}/repos/${owner}/${repo}`);
    return validateRepositoryData(data, owner, repo, status);
  }

  async findPullRequests({ owner, repo, head, base, state = 'all' } = {}) {
    if (!validOwner(owner) || !validRepository(repo) || !validRef(head) || !validRef(base) || head === base ||
        !['open', 'closed', 'all'].includes(state)) {
      throw invalidParameters();
    }
    const query = new URLSearchParams({ state, head: `${owner}:${head}`, base, per_page: '100' });
    const { data, status } = await this.#request(`${this.#apiBase}/repos/${owner}/${repo}/pulls?${query.toString()}`);
    if (!Array.isArray(data) || data.length > 100) {
      throw new GitHubRequestError('Invalid GitHub pull request response', status);
    }
    return data.map((item) => validatePullRequestData(item, { owner, repo, status, mergeFields: true }));
  }

  async getPullRequest({ owner, repo, pullNumber } = {}) {
    if (!validOwner(owner) || !validRepository(repo) || !positiveInteger(pullNumber)) throw invalidParameters();
    const { data, status } = await this.#request(`${this.#apiBase}/repos/${owner}/${repo}/pulls/${pullNumber}`);
    return validatePullRequestData(data, { owner, repo, status, number: pullNumber, mergeFields: true });
  }

  async listReviewFeedback({ owner, repo, pullNumber, maxPages = 5 } = {}) {
    if (!validOwner(owner) || !validRepository(repo) || !positiveInteger(pullNumber) ||
        !positiveInteger(maxPages) || maxPages > 100) {
      throw invalidParameters();
    }
    const base = `${this.#apiBase}/repos/${owner}/${repo}`;
    const endpoints = [
      ['review', `${base}/pulls/${pullNumber}/reviews`],
      ['review_comment', `${base}/pulls/${pullNumber}/comments`],
      ['issue_comment', `${base}/issues/${pullNumber}/comments`],
    ];
    const items = [];
    let truncated = false;
    for (const [type, endpointUrl] of endpoints) {
      const endpoint = new URL(endpointUrl);
      let current = new URL(endpointUrl);
      current.searchParams.set('per_page', '100');
      for (let page = 1; page <= maxPages; page += 1) {
        const { data, status, link } = await this.#request(current.href);
        if (!Array.isArray(data) || data.length > 100) throw new GitHubRequestError('Invalid GitHub feedback response', status);
        for (const value of data) items.push(feedbackItem(value, type));
        const rawNext = nextLink(link);
        if (rawNext === null) break;
        const next = resolveNext(rawNext, current, endpoint);
        if (page === maxPages) {
          truncated = true;
          break;
        }
        current = next;
      }
    }
    return { items, truncated };
  }
}
