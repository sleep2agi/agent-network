import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { projectLink } from './prepare-project.mjs';

const pin = JSON.parse(await readFile(new URL('./vercel-project.json', import.meta.url), 'utf8'));
const env = { VERCEL_ORG_ID: pin.orgId, VERCEL_PROJECT_ID: pin.projectId, VERCEL_TOKEN: 'test-only' };
const api = { id: pin.projectId, name: pin.projectName, accountId: pin.orgId,
  framework: 'vitepress', nodeVersion: '24.x', createdAt: 123, env: ['never-save-this'] };
const get = patch => async (url, options) => {
  assert.equal(url.origin, 'https://api.vercel.com');
  assert.equal(url.pathname, '/v9/projects/' + pin.projectId);
  assert.equal(url.searchParams.get('teamId'), pin.orgId);
  assert.equal(options.redirect, 'error');
  return Response.json({ ...api, ...patch });
};
const result = await projectLink(env, get({}));
assert.equal(result.projectName, 'docs-site');
assert.equal(result.settings.framework, 'vitepress');
assert.equal(result.settings.nodeVersion, '24.x');
assert.doesNotMatch(JSON.stringify(result), /test-only|never-save-this/);
for (const key of ['VERCEL_ORG_ID', 'VERCEL_PROJECT_ID']) {
  await assert.rejects(projectLink({ ...env, [key]: 'other' }, get({})), /CI project or team/);
}
for (const key of ['accountId', 'id', 'name']) {
  await assert.rejects(projectLink(env, get({ [key]: 'other' })), /different project or team/);
}
await assert.rejects(projectLink(env, get({ buildCommand: 'unexpected' })), /changed VitePress/);
await assert.rejects(projectLink(env, get({ nodeVersion: 'unexpected' })), /changed VitePress/);
await assert.rejects(projectLink(env, get({ createdAt: {} })), /changed VitePress/);
await assert.rejects(projectLink({ ...env, VERCEL_TOKEN: '' }, get({})), /Missing deployment credential/);
await assert.rejects(projectLink(env, async () => {
  throw new Error('never-log-this');
}), err => err.message.includes('before a response') && !err.message.includes('never-log-this'));
await assert.rejects(projectLink(env, async () => Response.json({
  error: { code: 'invalid_token', message: 'never-log-this' },
}, { status: 403 })), err => err.message.includes('invalid_token') && !err.message.includes('never-log-this'));
for (const status of [401, 403, 404, 429, 500]) {
  await assert.rejects(projectLink(env, async () => new Response('never-log-this', { status })),
    err => err.message.includes(String(status)) && !err.message.includes('never-log-this'));
}
console.log('Verified project identity, restricted settings, error classification and response redaction.');
