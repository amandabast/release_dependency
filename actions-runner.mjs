import { pathToFileURL } from 'node:url'
import { analyze } from './analyze.mjs'

export async function run({ env = process.env, analyzeFn = analyze, fetchFn = fetch } = {}) {
  // Keep the destination in repository secrets, never caller-controlled inputs.
  const url = new URL(env.N8N_CALLBACK_URL)
  if (url.protocol !== 'https:' || url.username || url.password || !env.N8N_CALLBACK_TOKEN) {
    throw new Error('Configure an HTTPS callback URL and callback token in repository secrets.')
  }
  let inputs
  let result
  try {
    inputs = JSON.parse(env.ANALYSIS_INPUTS)
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw new Error()
  } catch {
    result = { status: 'invalid_input', message: 'Expected JSON workflow inputs.' }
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
  if (Buffer.byteLength(body) > 16 * 1024 * 1024) throw new Error('Result exceeds n8n webhook payload limit.')
  const response = await fetchFn(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json', 'x-analysis-token': env.N8N_CALLBACK_TOKEN },
    body
  })
  if (!response.ok) throw new Error(`n8n callback failed with HTTP ${response.status}.`)
  await response.body?.cancel()
  return result.status === 'error' ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await run()
    console.log('Analysis result delivered to n8n.')
  } catch {
    // Avoid logging Jira evidence, secret URLs, tokens, or response bodies.
    console.error('Run or callback failed. Check repository configuration and n8n executions before retrying.')
    process.exitCode = 1
  }
}
