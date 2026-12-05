import { rq, load, sameOrigin } from './lib.mjs'
const st = load()
const leak = t => ['SECRET-beta-proj', st.P2.id, 'p2@example.test', '"P2"'].filter(x => t.includes(x))
const reads = (P2, P1) => [
 `/api/team/people/${P2}`, `/api/team/overview?person=${P2}`, `/api/team/overview?team=beta`, `/api/team/people?team=beta`, `/api/team/people?person=${P2}`,
 `/api/team/projects?team=beta`, `/api/team/projects?person=${P2}`, `/api/team/sessions?team=beta`, `/api/team/sessions?person=${P2}`, `/api/team/work?team=beta`, `/api/team/work?person=${P2}`,
 `/api/team/insights?team=beta`, `/api/team/insights?person=${P2}`, `/api/team/outcomes?team=beta`, `/api/team/coaching?team=beta`, `/api/team/models?team=beta`, `/api/team/tools?team=beta`, `/api/team/meta`, `/api/team/people`, `/api/team/overview`, `/api/team/people/${P1}`]
for (const who of ['admin','P1','TA']) {
  const cookie = who==='admin'? st.adminCookie : st[who].cookie
  console.log('=== as', who)
  for (const p of reads(st.P2.id, st.P1.id)) {
    const r = await rq('GET', p, { headers: { cookie } })
    console.log(`GET ${p.replace(st.P2.id,'<P2>').replace(st.P1.id,'<P1>')} -> ${r.status} leak=${JSON.stringify(leak(r.text))} ${r.text.slice(0,130)}`)
  }
}
