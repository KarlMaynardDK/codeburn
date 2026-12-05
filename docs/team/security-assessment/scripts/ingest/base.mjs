import { adminGet, dbSize, mem } from './lib.mjs'
console.log('db', dbSize(), 'mem', mem())
for (const p of ['overview','people','models','projects','insights','outcomes','work','tools']) {
  const r = await adminGet('/api/team/'+p); console.log(p, r.status, r.ms+'ms', r.text.length+'B')
}
const o = await adminGet('/api/team/overview'); console.log(o.text.slice(0,500))
const pr = await adminGet('/api/team/projects'); console.log(pr.text.slice(0,500))
