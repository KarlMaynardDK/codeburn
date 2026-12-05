import http from 'node:http'
import fs from 'node:fs'
export const SP = './work'
export const PORT = 18787
export function rq(method, path, { headers = {}, body, json, host } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    let data = body
    const h = { host: host ?? `127.0.0.1:${PORT}`, ...headers }
    if (json !== undefined) { data = JSON.stringify(json); if (!Object.keys(h).some(k => k.toLowerCase()==='content-type')) h['content-type'] = 'application/json' }
    if (data !== undefined) h['content-length'] = Buffer.byteLength(data)
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path, headers: h }, res => {
      const ch = []; res.on('data', c => ch.push(c)); res.on('end', () => {
        const text = Buffer.concat(ch).toString()
        resolve({ status: res.statusCode, headers: res.headers, text, ms: Date.now() - t0, j: (() => { try { return JSON.parse(text) } catch { return null } })() })
      })
    })
    r.on('error', reject)
    if (data !== undefined) r.write(data)
    r.end()
  })
}
export const sameOrigin = { origin: `http://127.0.0.1:${PORT}` }
export const cookieOf = res => { const c = [].concat(res.headers['set-cookie'] ?? []).find(x => x.startsWith('cb_team_session=')); return c ? c.split(';')[0] : '' }
export async function adminLogin(key) {
  const r = await rq('POST', '/api/team/login', { json: { key }, headers: sameOrigin })
  return { r, cookie: cookieOf(r) }
}
export async function glSignIn(user) {
  await new Promise((res, rej) => { const q = http.request({ host: '127.0.0.1', port: 18790, method: 'POST', path: '/_set' }, x => { x.resume(); x.on('end', res) }); q.on('error', rej); q.end(JSON.stringify(user)) })
  const s = await rq('GET', '/auth/gitlab/login')
  const oc = s.headers['set-cookie'][0].split(';')[0]
  const state = new URL(s.headers.location).searchParams.get('state')
  const cb = await rq('GET', `/auth/gitlab/callback?code=c1&state=${encodeURIComponent(state)}`, { headers: { cookie: oc } })
  return { cb, cookie: cookieOf(cb) }
}
export const save = (o) => fs.writeFileSync(SP + '/state.json', JSON.stringify(o, null, 1))
export const load = () => JSON.parse(fs.readFileSync(SP + '/state.json', 'utf8'))
export const ex = r => `${r.status} ${r.text.slice(0, 160).replace(/\n/g,' ')}`
