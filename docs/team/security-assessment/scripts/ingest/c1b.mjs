import { req, creds, auth, adminGet, dbSize, mem, q } from './lib.mjs'
const c = creds()
const long = 'L'.repeat(200000)
const body = { findings: { findings: [
 { id: 'long', title: long, estimatedSavingsUSD: 1 },
 { id: 'html', title: '<script>alert(1)</script><img src=x onerror=alert(1)>', estimatedSavingsUSD: 1e300 },
 { id: 'html2', title: '<script>alert(2)</script>', estimatedSavingsUSD: 1e300 },
 { id: 'ctl', title: 'a\u0000b\u001b[31mred\nnewline', estimatedSavingsUSD: 1 },
]}, captured_at: new Date().toISOString() }
const r = await req('POST', '/v1/findings', { body, headers: auth(c.att) }); console.log(r.status, r.ms)
const o = await adminGet('/api/team/insights'); console.log(o.status, o.ms, o.text.length)
for (const f of o.json.findings.filter(f => !/^F\d/.test(f.title))) console.log(JSON.stringify({ ...f, title: f.title.length > 80 ? f.title.slice(0,40)+`...(len ${f.title.length})` : f.title }))
console.log(o.headers.get('content-type'))
