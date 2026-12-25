import test from 'node:test';
import assert from 'node:assert/strict';

const github = await import('../src/github/client.js').catch((error) => {
  if (error.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw error;
});

const credential = ['synthetic', 'credential', 'value'].join('-');
const account = { id: 10, login: 'alice', html_url: 'https://github.com/alice' };
const repository = {
  id: 20,
  name: 'project',
  full_name: 'alice/project',
  private: true,
  owner: { login: 'alice', id: 10 },
  html_url: 'https://github.com/alice/project',
};
const pullRequest = {
  id: 30,
  number: 12,
  title: 'Review this',
  html_url: 'https://github.com/alice/project/pull/12',
  state: 'open',
  draft: false,
  head: { ref: 'feature/new-work' },
  base: { ref: 'main', repo: { name: 'project', owner: { login: 'alice' } } },
};
const review = {
  id: 101,
  user: { login: 'reviewer' },
  body: 'Please inspect this.',
  html_url: 'https://github.com/alice/project/pull/12#review-101',
  state: 'COMMENTED',
  submitted_at: '2026-01-01T01:00:00Z',
};
const reviewComment = {
  id: 202,
  user: { login: 'reviewer' },
  body: 'A line comment.',
  html_url: 'https://github.com/alice/project/pull/12#discussion-202',
  created_at: '2026-01-02T02:00:00Z',
  updated_at: '2026-01-02T03:00:00Z',
};
const issueComment = {
  id: 303,
  user: { login: 'maintainer' },
  body: 'A conversation comment.',
  html_url: 'https://github.com/alice/project/pull/12#issuecomment-303',
  created_at: '2026-01-03T01:00:00Z',
  updated_at: '2026-01-03T02:00:00Z',
};

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function makeClient(fetchImpl, options = {}) {
  return new github.GitHubClient({ tokenProvider: () => credential, fetchImpl, ...options });
}

async function captureError(action, ErrorType) {
  try {
    await action();
  } catch (error) {
    assert.equal(typeof ErrorType, 'function');
    assert.ok(error instanceof ErrorType, `unexpected error type ${error?.name}`);
    return error;
  }
  assert.fail('expected an error');
}

function assertSafeError(error, sensitive = credential) {
  for (const value of [String(error), error.stack, JSON.stringify(error)]) {
    assert.equal(value.includes(sensitive), false);
  }
}

function standardPr(overrides = {}) {
  return { owner: 'alice', repo: 'project', title: 'Review this', head: 'feature/new-work', base: 'main', ...overrides };
}

function standardFeedback(overrides = {}) {
  return { owner: 'alice', repo: 'project', pullNumber: 12, ...overrides };
}

test('reads the authenticated user with the required GitHub headers', async () => {
  assert.equal(typeof github.GitHubClient, 'function');
  let calls = 0;
  const client = makeClient(async (url, options) => {
    calls += 1;
    assert.equal(url, 'https://api.github.com/user');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, `Bearer ${credential}`);
    assert.equal(options.headers.Accept, 'application/vnd.github+json');
    assert.equal(options.headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.equal(options.redirect, 'manual');
    return json(account);
  });
  assert.equal((await client.getAuthenticatedUser()).login, 'alice');
  assert.equal(calls, 1);
});

test('validates the base URL and permits an HTTPS test host with an injected fetch', async () => {
  const fake = async (url) => {
    assert.equal(url, 'https://example.test/api/v3/user');
    return json(account);
  };
  const client = makeClient(fake, { apiBase: 'https://example.test/api/v3/' });
  assert.equal((await client.getAuthenticatedUser()).login, 'alice');
  for (const apiBase of [
    'http://example.test',
    'https://someone:dummy@example.test',
    'https://example.test/?parameter=value',
    'https://example.test/#fragment',
    'not a URL',
  ]) {
    assert.throws(() => makeClient(fake, { apiBase }));
  }
  assert.throws(() => new github.GitHubClient({ tokenProvider: () => credential, apiBase: 'https://example.test' }));
});

test('gets a new credential for each request without returning it in response data', async () => {
  let count = 0;
  const client = makeClient(async (url, options) => {
    const current = `synth-${count}`;
    assert.equal(options.headers.Authorization, `Bearer ${current}`);
    return json({ ...account, note: `embedded ${current}`, nested: { [current]: current } });
  }, { tokenProvider: async () => `synth-${++count}` });
  for (let n = 1; n <= 2; n += 1) {
    const user = await client.getAuthenticatedUser();
    assert.equal(JSON.stringify(user).includes(`synth-${n}`), false);
  }
  assert.equal(count, 2);
});

test('rejects unsafe credentials and suppresses credential-provider and transport details', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error(`transport ${credential}`); };
  for (const tokenProvider of [() => '', () => `x\n${credential}`, () => 42, () => { throw new Error(credential); }]) {
    const client = makeClient(fetchImpl, { tokenProvider });
    const error = await captureError(() => client.getAuthenticatedUser(), github.GitHubRequestError);
    assertSafeError(error);
  }
  assert.equal(calls, 0);
  const client = makeClient(fetchImpl);
  const error = await captureError(() => client.getAuthenticatedUser(), github.GitHubRequestError);
  assertSafeError(error);
  assert.equal(calls, 1);
});

test('reports GET 403, 404 and 5xx using safe errors without the response body', async () => {
  for (const status of [403, 404, 500, 503]) {
    const client = makeClient(async () => json({ message: `arbitrary hidden data ${credential}` }, status));
    const error = await captureError(() => client.getAuthenticatedUser(), github.GitHubRequestError);
    assert.equal(error.status, status);
    assertSafeError(error);
    assert.equal(String(error).includes('arbitrary hidden data'), false);
  }
});

test('rejects malformed authenticated-user responses', async () => {
  for (const data of [null, [], {}, { ...account, id: -1 }, { ...account, login: '../evil' }]) {
    const error = await captureError(() => makeClient(async () => json(data)).getAuthenticatedUser(), github.GitHubRequestError);
    assertSafeError(error);
  }
  const invalidJson = makeClient(async () => new Response('{invalid', { status: 200 }));
  await captureError(() => invalidJson.getAuthenticatedUser(), github.GitHubRequestError);
});

test('creates a private repository with verified authenticated ownership', async () => {
  const calls = [];
  const client = makeClient(async (url, options) => {
    calls.push({ url, options });
    return options.method === 'GET' ? json(account) : json(repository, 201);
  });
  const result = await client.createPrivateRepository({ name: 'project', description: 'private work' });
  assert.equal(result.full_name, 'alice/project');
  assert.deepEqual(calls.map(({ url, options }) => [options.method, url]), [
    ['GET', 'https://api.github.com/user'],
    ['POST', 'https://api.github.com/user/repos'],
  ]);
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    name: 'project', description: 'private work', private: true, auto_init: false,
  });
  assert.equal(calls[1].options.redirect, 'manual');
});

test('rejects repository responses that violate privacy or identity after a 2xx', async () => {
  const invalid = [
    { ...repository, private: false },
    { ...repository, name: 'elsewhere' },
    { ...repository, owner: { login: 'mallory' } },
    { ...repository, full_name: 'mallory/project' },
    { ...repository, id: 0 },
  ];
  for (const data of invalid) {
    let posts = 0;
    const client = makeClient(async (url, options) => {
      if (options.method === 'GET') return json(account);
      posts += 1;
      return json(data, 201);
    });
    const error = await captureError(() => client.createPrivateRepository({ name: 'project' }), github.GitHubRequestError);
    assert.equal(error.status, 201);
    assert.equal(posts, 1);
    assertSafeError(error);
  }
});

test('opens an ordinary pull request and verifies the resulting branch and repository identity', async () => {
  const calls = [];
  const client = makeClient(async (url, options) => {
    calls.push({ url, options });
    return json(pullRequest, 201);
  });
  const result = await client.createPullRequest(standardPr({ body: 'Ready for a human review' }));
  assert.equal(result.number, 12);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/alice/project/pulls');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.redirect, 'manual');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    title: 'Review this', head: 'feature/new-work', base: 'main',
    body: 'Ready for a human review', draft: false,
  });
});

test('rejects 2xx pull request responses with mismatched identity or invalid metadata', async () => {
  for (const data of [
    { ...pullRequest, number: 0 },
    { ...pullRequest, head: { ref: 'other' } },
    { ...pullRequest, base: { ref: 'main', repo: { name: 'other', owner: { login: 'alice' } } } },
    { ...pullRequest, state: 'closed' },
    { ...pullRequest, draft: true },
  ]) {
    let posts = 0;
    const client = makeClient(async () => { posts += 1; return json(data, 201); });
    const error = await captureError(() => client.createPullRequest(standardPr()), github.GitHubRequestError);
    assert.equal(error.status, 201);
    assert.equal(posts, 1);
  }
});

test('validates names, refs, titles, pagination bounds and numbers before network access', async () => {
  let calls = 0;
  const client = makeClient(async () => { calls += 1; return json({}); });
  const invalidActions = [
    () => client.createPrivateRepository({ name: '../project' }),
    () => client.createPrivateRepository({ name: 'owner/project' }),
    () => client.createPrivateRepository({ name: 'x%2fy' }),
    () => client.createPrivateRepository({ name: '.' }),
    () => client.createPrivateRepository({ name: 'a'.repeat(101) }),
    () => client.createPrivateRepository({ name: 'project', description: null }),
    () => client.createPullRequest(standardPr({ owner: '../alice' })),
    () => client.createPullRequest(standardPr({ owner: 'alice@evil.test' })),
    () => client.createPullRequest(standardPr({ repo: '%2e%2e' })),
    () => client.createPullRequest(standardPr({ head: '../main' })),
    () => client.createPullRequest(standardPr({ head: 'refs/heads/../main' })),
    () => client.createPullRequest(standardPr({ head: 'malicious\nheader' })),
    () => client.createPullRequest(standardPr({ head: 'feature//child' })),
    () => client.createPullRequest(standardPr({ head: 'feature/.hidden' })),
    () => client.createPullRequest(standardPr({ head: 'main.lock' })),
    () => client.createPullRequest(standardPr({ head: 'other:branch' })),
    () => client.createPullRequest(standardPr({ head: 'main' })),
    () => client.createPullRequest(standardPr({ title: '   ' })),
    () => client.createPullRequest(standardPr({ title: 'title\nInjected: value' })),
    () => client.createPullRequest(standardPr({ title: 'x'.repeat(257) })),
    () => client.createPullRequest(standardPr({ body: null })),
    () => client.listReviewFeedback(standardFeedback({ pullNumber: 0 })),
    () => client.listReviewFeedback(standardFeedback({ pullNumber: 1.5 })),
    () => client.listReviewFeedback(standardFeedback({ pullNumber: Number.MAX_SAFE_INTEGER + 1 })),
    () => client.listReviewFeedback(standardFeedback({ maxPages: 0 })),
    () => client.listReviewFeedback(standardFeedback({ maxPages: 1.5 })),
    () => client.listReviewFeedback(standardFeedback({ maxPages: 101 })),
  ];
  for (const action of invalidActions) await assert.rejects(action);
  assert.equal(calls, 0);
});

test('never retries a POST with an explicit 4xx or an uncertain 5xx response', async () => {
  for (const status of [403, 404, 500, 503]) {
    let posts = 0;
    const client = makeClient(async () => { posts += 1; return json({ detail: `hidden ${credential}` }, status); });
    const Type = status < 500 ? github.GitHubRequestError : github.GitHubMutationUncertainError;
    const error = await captureError(() => client.createPullRequest(standardPr()), Type);
    assert.equal(error.status, status);
    assertSafeError(error);
    assert.equal(String(error).includes('hidden'), false);
    assert.equal(posts, 1);
  }
});

test('treats transport failures, unreadable 2xx bodies and timeouts after POST as uncertain', async () => {
  const fetches = [
    async () => { throw new Error(`transport ${credential}`); },
    async () => new Response('{invalid', { status: 201 }),
    async () => new Promise(() => {}),
  ];
  for (const fetchImpl of fetches) {
    let posts = 0;
    const client = makeClient((...args) => { posts += 1; return fetchImpl(...args); }, { timeoutMs: 15 });
    const error = await captureError(() => client.createPullRequest(standardPr()), github.GitHubMutationUncertainError);
    assertSafeError(error);
    assert.equal(posts, 1);
  }
});

test('aborts and times out a GET even if an injected fetch does not settle', async () => {
  let signal;
  const client = makeClient(async (url, options) => { signal = options.signal; return new Promise(() => {}); }, { timeoutMs: 15 });
  const error = await captureError(() => client.getAuthenticatedUser(), github.GitHubRequestError);
  assertSafeError(error);
  assert.equal(signal.aborted, true);
});

test('combines all feedback categories and follows next-page links for each category', async () => {
  const paths = [];
  const client = makeClient(async (url) => {
    const parsed = new URL(url);
    paths.push(parsed.pathname + parsed.search);
    if (parsed.pathname.endsWith('/reviews') && parsed.searchParams.get('page') === '2') {
      return json([{ ...review, id: 102, body: credential }]);
    }
    if (parsed.pathname.endsWith('/reviews')) {
      return json([review], 200, { link: '<https://api.github.com/repos/alice/project/pulls/12/reviews?per_page=100&page=2>; rel="next"' });
    }
    if (parsed.pathname.includes('/issues/')) return json([issueComment]);
    return json([reviewComment]);
  });
  const result = await client.listReviewFeedback(standardFeedback());
  assert.equal(paths.length, 4);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.items.map(({ type, id }) => [type, id]), [
    ['review', 101], ['review', 102], ['review_comment', 202], ['issue_comment', 303],
  ]);
  assert.deepEqual(result.items[0], {
    type: 'review', id: 101, author: 'reviewer', body: 'Please inspect this.',
    url: review.html_url, createdAt: review.submitted_at, updatedAt: null, submittedAt: review.submitted_at,
  });
  assert.equal(result.items[2].author, 'reviewer');
  assert.equal(result.items[2].createdAt, reviewComment.created_at);
  assert.equal(result.items[3].url, issueComment.html_url);
  assert.equal(JSON.stringify(result).includes(credential), false);
});

test('limits pages per feedback category and reports truncation', async () => {
  let calls = 0;
  const client = makeClient(async (url) => {
    calls += 1;
    const parsed = new URL(url);
    parsed.searchParams.set('page', '2');
    return json([], 200, { link: `<${parsed.href}>; rel="next"` });
  });
  const result = await client.listReviewFeedback(standardFeedback({ maxPages: 1 }));
  assert.equal(calls, 3);
  assert.deepEqual(result, { items: [], truncated: true });
});

test('rejects hostile pagination links without fetching the link target', async () => {
  const targets = [
    'https://evil.test/steal?page=2',
    'https://api.github.com.evil.test/steal?page=2',
    'http://api.github.com/repos/alice/project/pulls/12/reviews?page=2',
    'https://name:dummy@api.github.com/repos/alice/project/pulls/12/reviews?page=2',
    'https://api.github.com/repos/alice/project/pulls/12/comments?page=2',
    `https://api.github.com/repos/alice/project/pulls/12/reviews?state=${credential}`,
  ];
  for (const target of targets) {
    let calls = 0;
    const client = makeClient(async () => {
      calls += 1;
      return json([], 200, { link: `<${target}>; rel="next"` });
    });
    const error = await captureError(() => client.listReviewFeedback(standardFeedback()), github.GitHubRequestError);
    assertSafeError(error);
    assert.equal(calls, 1);
  }
});

test('rejects looping pagination and malformed feedback collections or entries', async () => {
  const looping = makeClient(async (url) => json([], 200, { link: `<${url}>; rel="next"` }));
  await captureError(() => looping.listReviewFeedback(standardFeedback()), github.GitHubRequestError);
  for (const data of [
    {}, null, [null], [{ ...review, id: -1 }], [{ ...review, user: {} }],
    [{ ...review, body: { command: 'malicious' } }], [{ ...review, html_url: 'javascript:alert(1)' }],
  ]) {
    const client = makeClient(async () => json(data));
    await captureError(() => client.listReviewFeedback(standardFeedback()), github.GitHubRequestError);
  }
});

test('allows deleted authors and pending reviews without inventing feedback timestamps', async () => {
  const client = makeClient(async (url) => url.includes('/reviews')
    ? json([{ ...review, user: null, body: null, submitted_at: null }])
    : json([]));
  const result = await client.listReviewFeedback(standardFeedback());
  assert.equal(result.items[0].author, null);
  assert.equal(result.items[0].body, null);
  assert.equal(result.items[0].createdAt, null);
  assert.equal(result.items[0].submittedAt, null);
});

test('preserves bot authors and reviews that have no submission time yet', async () => {
  const pending = { ...review, user: { login: 'review-helper[bot]' }, state: 'PENDING' };
  delete pending.submitted_at;
  const client = makeClient(async (url) => url.includes('/reviews') ? json([pending]) : json([]));
  const result = await client.listReviewFeedback(standardFeedback());
  assert.equal(result.items[0].author, 'review-helper[bot]');
  assert.equal(result.items[0].submittedAt, null);
});

test('does not send a credential accidentally supplied in a write body or URL', async () => {
  let posts = 0;
  let calls = 0;
  const client = makeClient(async (url, options) => {
    calls += 1;
    if (options.method === 'POST') posts += 1;
    return options.method === 'GET' ? json(account) : json(pullRequest, 201);
  });
  await captureError(() => client.createPullRequest(standardPr({ body: `sensitive ${credential}` })), github.GitHubRequestError);
  await captureError(() => client.createPrivateRepository({ name: 'project', description: credential }), github.GitHubRequestError);
  await captureError(() => client.listReviewFeedback(standardFeedback({ owner: credential })), github.GitHubRequestError);
  assert.equal(posts, 0);
  assert.equal(calls, 1);
});

test('redacts encoded credential variants in returned JSON', async () => {
  const sensitive = ['synthetic', '+', '/', 'credential'].join('');
  const encoded = encodeURIComponent(sensitive);
  const client = makeClient(async () => json({
    ...account,
    note: sensitive,
    encodedUpper: encoded,
    encodedLower: encoded.replace(/%[0-9A-F]{2}/g, (part) => part.toLowerCase()),
  }), { tokenProvider: () => sensitive });
  const result = JSON.stringify(await client.getAuthenticatedUser());
  assert.equal(result.includes(sensitive), false);
  assert.equal(result.toLowerCase().includes(encoded.toLowerCase()), false);
});

test('suppresses transport response accessor exceptions for GET and POST', async () => {
  const maliciousResponse = { get status() { throw new Error(credential); } };
  const client = makeClient(async () => maliciousResponse);
  const readError = await captureError(() => client.getAuthenticatedUser(), github.GitHubRequestError);
  assertSafeError(readError);
  const writeError = await captureError(() => client.createPullRequest(standardPr()), github.GitHubMutationUncertainError);
  assertSafeError(writeError);
});

test('times out an unavailable credential provider before issuing any request', async () => {
  let calls = 0;
  const client = makeClient(async () => { calls += 1; return json(account); }, {
    tokenProvider: () => new Promise(() => {}), timeoutMs: 15,
  });
  const error = await captureError(() => client.getAuthenticatedUser(), github.GitHubRequestError);
  assertSafeError(error);
  assert.equal(calls, 0);
});

test('does not retry an uncertain private repository write', async () => {
  let reads = 0;
  let posts = 0;
  const client = makeClient(async (url, options) => {
    if (options.method === 'GET') { reads += 1; return json(account); }
    posts += 1;
    throw new Error(credential);
  });
  const error = await captureError(() => client.createPrivateRepository({ name: 'project' }), github.GitHubMutationUncertainError);
  assertSafeError(error);
  assert.equal(reads, 1);
  assert.equal(posts, 1);
});

test('reads a repository with verified private ownership and rejects mismatched identity safely', async () => {
  const urls = [];
  const client = makeClient(async (url) => { urls.push(url); return json(repository); });
  const result = await client.getRepository({ owner: 'alice', repo: 'project' });
  assert.equal(result.full_name, 'alice/project');
  assert.equal(result.private, true);
  assert.deepEqual(urls, ['https://api.github.com/repos/alice/project']);
  for (const data of [
    { ...repository, private: 'yes' },
    { ...repository, owner: { login: 'mallory', id: 10 } },
    { ...repository, full_name: 'mallory/project' },
  ]) {
    const bad = makeClient(async () => json(data));
    const error = await captureError(() => bad.getRepository({ owner: 'alice', repo: 'project' }), github.GitHubRequestError);
    assertSafeError(error);
  }
});

test('finds pull requests by head/base for reconciliation and validates each identity', async () => {
  let requested;
  const merged = {
    ...pullRequest,
    merged: false,
    merge_commit_sha: null,
    head: { ref: 'feature/new-work', sha: 'a'.repeat(40) },
    base: { ref: 'main', repo: { name: 'project', owner: { login: 'alice' } } },
  };
  const client = makeClient(async (url) => {
    requested = new URL(url);
    return json([merged]);
  });
  const items = await client.findPullRequests({ owner: 'alice', repo: 'project', head: 'feature/new-work', base: 'main' });
  assert.equal(items.length, 1);
  assert.equal(requested.pathname, '/repos/alice/project/pulls');
  assert.equal(requested.searchParams.get('state'), 'all');
  assert.equal(requested.searchParams.get('head'), 'alice:feature/new-work');
  assert.equal(requested.searchParams.get('base'), 'main');
  for (const data of [
    [{ ...merged, base: { ref: 'main', repo: { name: 'elsewhere', owner: { login: 'alice' } } } }],
    [{ ...merged, merged: 'no' }],
    [{ ...merged, number: 0 }],
    {},
  ]) {
    const bad = makeClient(async () => json(data));
    const error = await captureError(() => bad.findPullRequests({ owner: 'alice', repo: 'project', head: 'feature/new-work', base: 'main' }), github.GitHubRequestError);
    assertSafeError(error);
  }
});

test('reads one pull request with its real merged flag for user merge verification', async () => {
  const merged = {
    ...pullRequest,
    state: 'closed',
    merged: true,
    merge_commit_sha: 'b'.repeat(40),
    head: { ref: 'feature/new-work', sha: 'a'.repeat(40) },
    base: { ref: 'main', repo: { name: 'project', owner: { login: 'alice' } } },
  };
  const client = makeClient(async (url) => {
    assert.equal(url, 'https://api.github.com/repos/alice/project/pulls/12');
    return json(merged);
  });
  const result = await client.getPullRequest({ owner: 'alice', repo: 'project', pullNumber: 12 });
  assert.equal(result.merged, true);
  assert.equal(result.head.sha, 'a'.repeat(40));
  const wrongNumber = makeClient(async () => json(merged));
  await captureError(() => wrongNumber.getPullRequest({ owner: 'alice', repo: 'project', pullNumber: 13 }), github.GitHubRequestError);
  const forbidden = makeClient(async () => json({ message: credential }, 403));
  const error = await captureError(() => forbidden.getPullRequest({ owner: 'alice', repo: 'project', pullNumber: 12 }), github.GitHubRequestError);
  assert.equal(error.status, 403);
  assertSafeError(error);
});

test('exposes no merge, publish, comment-reply or workflow write capability', async () => {
  const client = makeClient(async () => json(account));
  for (const method of [
    'mergePullRequest', 'merge', 'publish', 'createRelease', 'replyToReviewComment',
    'createReviewComment', 'submitReview', 'approvePullRequest', 'deleteRepository', 'updateRepository',
  ]) {
    assert.equal(typeof client[method], 'undefined', `${method} must not exist`);
  }
});

