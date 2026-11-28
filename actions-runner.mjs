import { pathToFileURL } from 'node:url'
import { analyze } from './analyze.mjs'

class SafeRunError extends Error {}

export async function run({ env = process.env, analyzeFn = analyze, fetchFn = fetch } = {}) {
  // Trust only the configured n8n origin; allow execution-specific resume paths.
  let url
  try {
    url = new URL(env.N8N_CALLBACK_URL)
  } catch {
    throw new SafeRunError('N8N_CALLBACK_URL is missing or invalid. Set it in Actions Variables.')
  }
  if (url.protocol !== 'https:' || url.username || url.password || !env.N8N_CALLBACK_TOKEN) {
    throw new SafeRunError('Configure an HTTPS N8N_CALLBACK_URL variable and N8N_CALLBACK_TOKEN secret.')
  }
  let inputs
  let result
  try {
    inputs = JSON.parse(env.ANALYSIS_INPUTS)
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw new Error()
  } catch {
    result = { status: 'invalid_input', message: 'Expected JSON workflow inputs.' }
  }
  if (inputs?.callback_url) {
    let candidate
    try { candidate = new URL(inputs.callback_url) } catch {
      throw new SafeRunError('Invalid callback_url.')
    }
    if (candidate.origin !== url.origin || candidate.protocol !== 'https:' || candidate.username || candidate.password || ([...candidate.searchParams.keys()].some(key => key !== 'signature') || candidate.searchParams.getAll('signature').length > 1 || (candidate.searchParams.has('signature') && !/^[a-fA-F0-9]{64}$/.test(candidate.searchParams.get('signature')))) || candidate.hash || !/^\/webhook-waiting\/[A-Za-z0-9_-]+\/?$/.test(candidate.pathname)) {
      throw new SafeRunError('callback_url must be an execution resume URL on the configured n8n origin.')
    }
    url = candidate
  }
  if (!result) {
    try {
      result = await analyzeFn({ fleet: inputs.fleet, release: inputs.release, timeframe: inputs.timeframe })
    } catch {
      result = { status: 'error', message: 'Analysis failed unexpectedly. Check the Jira configuration.' }
    }
  }
  const runId = env.GITHUB_RUN_ID ?? ''
  const runAttempt = env.GITHUB_RUN_ATTEMPT ?? '1'
  const payload = {
    requestId: inputs?.request_id || runId,
    deliveryId: `${runId}:${runAttempt}`,
    runUrl: `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${runId}`,
    result
  }
  const body = JSON.stringify(payload)
  if (Buffer.byteLength(body) > 16 * 1024 * 1024) throw new SafeRunError('Result exceeds n8n webhook payload limit.')
  const status = ['ok', 'error', 'invalid_input', 'clarification_required'].includes(result.status)
    ? result.status : 'unknown'
  console.log('Analysis completed with status: ' + status + '. Sending result to n8n.')
  let response
  try {
    response = await fetchFn(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json', 'x-analysis-token': env.N8N_CALLBACK_TOKEN },
    body
    })
  } catch (error) {
    const detail = error?.name === 'TimeoutError'
      ? 'Request timed out after 30 seconds. Set the n8n Webhook response to Immediately.'
      : 'Connection failed or a redirect was rejected. Check the production webhook URL and network availability.'
    throw new SafeRunError('n8n callback: ' + detail)
  }
  if (!response.ok) {
    const hint = {
      401: 'Check Header Auth: x-analysis-token must match N8N_CALLBACK_TOKEN.',
      403: 'Check webhook authentication and access restrictions.',
      404: 'Publish/activate the receiver workflow and verify its Production URL.',
      405: 'Set the receiver Webhook HTTP method to POST.',
      413: 'The receiver rejected the payload size.'
    }[response.status] ?? 'Check the receiver workflow in n8n.'
    throw new SafeRunError(`n8n callback failed with HTTP ${response.status}. ${hint}`)
  }
  await response.body?.cancel().catch(() => {})
  return result.status === 'error' ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await run()
    console.log('Analysis result delivered to n8n.')
  } catch (error) {
    // Avoid logging Jira evidence, secret URLs, tokens, or response bodies.
    console.error(error instanceof SafeRunError ? error.message
      : 'Run failed unexpectedly. Check repository configuration and n8n executions before retrying.')
    process.exitCode = 1
  }
}
