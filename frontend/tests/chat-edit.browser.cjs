// Run with the frontend dev server on port 3000 and Playwright installed
// or set PLAYWRIGHT_PATH to its module directory. No tutor calls are made.
//   node tests/chat-edit.browser.cjs
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');

const origin = 'http://localhost:3000';
const headers = {
  'access-control-allow-origin': origin,
  'access-control-allow-credentials': 'true',
  'access-control-allow-headers': 'Content-Type, Authorization',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
};
const createdAt = '2026-01-01T10:00:00Z';
const lecture = {
  id: '5', courseId: 1, status: 'READY', title: 'Prompt writing', agentName: 'Tutor',
  description: null, youtubeVideoId: 'abc123abc42', archivedAt: null, createdAt,
  updatedAt: createdAt, progressCurrent: 0, progressTotal: 0,
};
const session = { id: 3, title: 'Prompt wording', createdAt, updatedAt: createdAt, firstQuestion: null, messageCount: 2 };
const previous = {
  id: 5, question: 'How did the prompt change?', createdAt, sources: [], answerFeedback: null,
  answer: 'Asking for the top three features led to a more focused response.',
};

async function check(page) {
  let pending;
  let started;
  const waitForRequest = () => new Promise(resolve => { started = resolve; });
  let fallback = false;
  const requests = [];
  const hold = async input => {
    requests.push(input);
    return new Promise(resolve => {
      pending = resolve;
      started();
    });
  };
  await page.context().addCookies([{ name: 'refreshToken', value: 'fixture', url: origin }]);
  await page.addInitScript(() => localStorage.setItem('askaitutor_avatar_visible', 'false'));
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin) return route.continue();
    if (url.origin !== 'http://localhost:5000') return route.abort();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const json = data => route.fulfill({ headers, json: { data } });
    if (url.pathname.endsWith('refresh-token')) return json({ accessToken: 'fixture' });
    if (url.pathname.endsWith('/auth/me')) return json({ role: 'STUDENT', name: 'Student', id: '1', email: 'student@example.test' });
    if (url.pathname.endsWith('/ask-stream')) {
      if (fallback) return route.fulfill({ status: 404, headers });
      const result = await hold(request.postDataJSON());
      return route.fulfill({ headers, contentType: 'text/event-stream',
        body: 'event: final\ndata: ' + JSON.stringify(result) + '\n\n' });
    }
    if (url.pathname === '/graphql') {
      const { variables } = request.postDataJSON();
      if (variables?.input?.question) return json({ askLectureAgent: await hold(variables.input) });
      return json({ lecture, lectures: [lecture], chatSessions: [session], sessionHistory: [previous],
        createChatSession: session, notifications: [] });
    }
    return json({});
  });

  const button = name => page.getByRole('button', { name, exact: true });
  const editor = page.getByRole('textbox', { name: 'Edit question', exact: true });
  const indicator = page.getByText('Generating answer…', { exact: true });
  const draft = 'What changed when the instructor asked for the top three ChatGPT features instead of just asking for features?';
  const checkEdit = async () => {
    await indicator.waitFor();
    assert.equal(await indicator.count(), 1);
    assert.equal(await page.locator('.typing-dot').count(), 0);
    assert.equal(await page.getByText(/^Saving(?:…|\.\.\.)?$/).count(), 0);
    assert.equal(await button('Cancel').isDisabled(), true);
    assert.equal(await editor.isEditable(), false);
    assert.equal(await page.getByText(previous.answer, { exact: true }).count(), 1);
    assert.equal(requests.at(-1).replaceFromTurnId, previous.id);
  };
  await page.goto(origin + '/lecture/5', { waitUntil: 'domcontentloaded' });
  await button('Edit question').click();
  await editor.fill(draft);
  await Promise.all([waitForRequest(), button('Send edit').click()]);
  await checkEdit();
  if (process.env.CHAT_EDIT_SCREENSHOT) {
    const chat = page.locator('[data-msg-id="db-user-5"]').locator('..');
    await chat.screenshot({ path: process.env.CHAT_EDIT_SCREENSHOT });
  }
  pending({ answer: 'I could not find this information in this lecture.', sources: [] });
  await page.getByText('Your original chat is unchanged.', { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), draft);
  assert.equal(await indicator.count(), 0);

  fallback = true;
  await Promise.all([waitForRequest(), button('Send edit').click()]);
  await checkEdit();
  pending({ answer: 'The new wording focused the answer on three features.', sources: [], turnId: 6 });
  await page.getByText('The new wording focused the answer on three features.', { exact: true }).waitFor();
  assert.equal(await editor.count(), 0);
  assert.equal(await indicator.count(), 0);
  assert.equal(await page.getByText(previous.answer, { exact: true }).count(), 0);
  assert.equal(requests.length, 2);

  fallback = false;
  const input = page.getByPlaceholder('Ask about this lecture…');
  await page.locator('button[aria-label="Edit question"]:enabled').waitFor();
  await input.fill('Why does wording matter?');
  await Promise.all([waitForRequest(), input.press('Enter')]);
  await page.locator('.typing-dot').first().waitFor();
  assert.equal(await indicator.count(), 0);
  pending({ answer: 'Wording guides the response.', sources: [], turnId: 7 });
  await page.getByText('Wording guides the response.', { exact: true }).waitFor();
  assert.equal(await page.locator('.typing-dot').count(), 0);
  console.log('PASS edit progress, unchanged history on failure, GraphQL retry and ordinary chat progress');
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 940 } });
    page.setDefaultTimeout(15000);
    await check(page);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
