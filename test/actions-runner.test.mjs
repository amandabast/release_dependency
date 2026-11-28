import assert from 'node:assert/strict'
import test from 'node:test'
import { run } from '../actions-runner.mjs'

const env = {
  N8N_CALLBACK_URL: 'https://example.test/webhook/release-analysis',
  N8N_CALLBACK_TOKEN: 'test-token',
  ANALYSIS_INPUTS: JSON.stringify({ fleet: 'APP', release: 'next', timeframe: 'two_weeks', request_id: '123' }),
  GITHUB_RUN_ID: '456', GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: 'owner/repo'
}

test('sends analysis with authentication and correlation without passing dispatch metadata to analysis', async () => {
  const code = await run({ env, analyzeFn: async input => {
    assert.deepEqual(input, { fleet: 'APP', release: 'next', timeframe: 'two_weeks' })
    return { status: 'ok', report: 'report' }
  }, fetchFn: async (url, options) => {
    assert.equal(url.href, env.N8N_CALLBACK_URL)
    assert.equal(options.headers['x-analysis-token'], 'test-token')
    assert.equal(options.redirect, 'error')
    const payload = JSON.parse(options.body)
    assert.equal(payload.requestId, '123')
    assert.equal(payload.deliveryId, '456:1')
    assert.equal(payload.result.report, 'report')
    return { ok: true }
  } })
  assert.equal(code, 0)
})

test('delivers an unexpected analysis failure and fails the Actions run', async () => {
  assert.equal(await run({ env, analyzeFn: async () => { throw new Error('private detail') },
    fetchFn: async (_, options) => {
      assert.equal(JSON.parse(options.body).result.status, 'error')
      assert.ok(!options.body.includes('private detail'))
      return { ok: true }
    } }), 1)
})

test('callback failure fails the run without automatic duplicate delivery', async () => {
  let calls = 0
  await assert.rejects(run({ env, analyzeFn: async () => ({ status: 'clarification_required' }),
    fetchFn: async () => { calls++; return { ok: false, status: 401 } } }), /HTTP 401/)
  assert.equal(calls, 1)
})

test('rejects insecure destinations before reading Jira', async () => {
  await assert.rejects(run({ env: { ...env, N8N_CALLBACK_URL: 'http://example.test' },
    analyzeFn: () => assert.fail('must not analyze') }), /HTTPS/)
})
