import { req, creds, auth, adminGet, dbSize, mem, q } from './lib.mjs'
const c = creds()
const small = (t) => ({ findings: [{ id: 'f-' + t, title: 'Normal finding ' + t, estimatedSavingsUSD: 12.5 }] })
console.log('VIC small', (await req('POST', '/v1/findings', { body: { findings: small('v'), captured_at: new Date().toISOString() }, headers: auth(c.vic) })).status)
console.log('ATT small', (await req('POST', '/v1/findings', { body: { findings: small('a'), captured_at: new Date(Date.now()-864e5).toISOString() }, headers: auth(c.att) })).status)
const t = async () => { const r = await adminGet('/api/team/insights'); return `${r.status} ${r.ms}ms ${r.text.length}B` }
console.log('insights before', await t(), 'db', dbSize(), 'mem', mem())
const dates = ['2099-01-01','2098-06-15','2097-03-03','2096-12-31','2095-07-07','1970-01-01','2000-01-01','2010-05-05','2020-02-02','2025-01-01']
let k = 0
for (const day of dates) {
  const items = []
  let bytes = 0
  while (bytes < 5_000_000) {
    const title = `F${k}-${day}-` + 'x'.repeat(100); k++
    items.push({ id: `id${k}-${day}`, title, estimatedSavingsUSD: 1.5 }); bytes += title.length + 70
  }
  const raw = JSON.stringify({ findings: { findings: items }, captured_at: day + 'T12:00:00Z' })
  // note body.findings must be object: wrap so snapshot doc = {findings:[...]}
  const r = await req('POST', '/v1/findings', { raw, headers: auth(c.att) })
  console.log(day, 'req', (raw.length/1e6).toFixed(2)+'MB', r.status, r.ms+'ms', r.text.slice(0,80), '| db', dbSize(), 'mem', mem())
  console.log('   insights', await t())
}
console.log(q('SELECT person_id, count(*) n, min(day) mn, max(day) mx, sum(length(json)) b FROM findings_history GROUP BY person_id'))
console.log(q('SELECT person_id, captured_at, length(json) b FROM findings'))
const o = await adminGet('/api/team/insights'); const j = o.json
console.log(JSON.stringify(j.findings?.slice(0,3)), j.findings?.length)
const vic = await adminGet('/api/team/insights?person=' + c.vicId); console.log('VIC-only insights', vic.status, vic.ms, JSON.stringify(vic.json.findings))
