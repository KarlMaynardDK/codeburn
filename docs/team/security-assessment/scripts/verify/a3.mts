// Orchestrator re-check of A3: do failed logins from one address block a valid key?
// In-process server on a random port with a temp SQLite dir. Never touches 8787.
const h = await import('../../../../../tests/team-server/helpers.ts')

// Pass `proxy` to run with trust_proxy on, as behind nginx: the limiter then keys on X-Forwarded-For.
const trustProxy = process.argv.includes('proxy')
const t = await h.startServer('sqlite', { trust_proxy: trustProxy })
console.log('trust_proxy:', trustProxy)
try {
  const { key } = await t.store.addViewer('Boss')
  const origin = { origin: `http://${t.host}` }
  const bad: number[] = []
  for (let n = 0; n < 11; n++) bad.push((await h.post(t.base, '/api/team/login', { key: 'cbv_wrong' }, { ...origin, 'x-forwarded-for': '198.51.100.7' })).status)
  console.log('11 wrong keys:', bad.join(' '))
  const good = await h.post(t.base, '/api/team/login', { key }, { ...origin, 'x-forwarded-for': '198.51.100.7' })
  console.log('correct key from the same client:', good.status, good.text)
  const xff = await h.post(t.base, '/api/team/login', { key }, { ...origin, 'x-forwarded-for': '203.0.113.9' })
  console.log('correct key from another client (X-Forwarded-For):', xff.status, xff.text)
} finally {
  await t.cleanup()
}
