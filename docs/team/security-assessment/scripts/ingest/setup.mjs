import { req, saveCreds, BASE, sendSpans, span, daysAgo, hex } from './lib.mjs'
const att = 'cbe_REDACTED', vic = 'cbe_REDACTED'
const a = await req('POST', '/v1/enroll', { body: { token: att, label: 'att-laptop' } })
const v = await req('POST', '/v1/enroll', { body: { token: vic, label: 'vic-laptop' } })
console.log(a.status, v.status, Object.keys(a.json))
const login = await req('POST', '/api/team/login', { body: { key: 'cbv_REDACTED' }, headers: { origin: BASE } })
console.log('login', login.status)
const cookie = login.headers.get('set-cookie').split(';')[0]
saveCreds({ att: a.json.credential, attDev: a.json.device_id, vic: v.json.credential, vicDev: v.json.device_id, cookie, attId: 'p_a9b0462efe28ca37', vicId: 'p_66f1d7170638c361' })
// baseline
for (const [cred, name, proj, k] of [[a.json.credential, 'att', 'att-app', 1], [v.json.credential, 'vic', 'vic-app', 2]]) {
  const spans = []
  for (let n = 0; n < 20; n++) spans.push(span({ id: `base${k}${hex(n)}`, trace: hex(k * 100 + (n % 4), 32), at: daysAgo(n % 5 + 1), project: proj, cost: 1.25 }))
  console.log(name, (await sendSpans(cred, spans)).json)
}
