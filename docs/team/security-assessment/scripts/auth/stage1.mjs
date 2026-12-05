import fs from 'node:fs'
import { rq, adminLogin, glSignIn, save, SP, ex, sameOrigin } from './lib.mjs'
const key = fs.readFileSync(SP+'/viewer.txt','utf8').match(/cbv_\S+/)[0]
const tok = f => fs.readFileSync(SP+'/'+f,'utf8').match(/cbe_\S+/)[0]
const id = f => fs.readFileSync(SP+'/'+f,'utf8').match(/p_\w+/)[0]
const st = { key, P1:{id:id('p1.txt'),tok:tok('p1.txt')}, P2:{id:id('p2.txt'),tok:tok('p2.txt')}, TA:{id:id('ta.txt'),tok:tok('ta.txt')} }
const a = await adminLogin(key); st.adminCookie = a.cookie
console.log('admin login', ex(a.r), a.r.headers['set-cookie'])
for (const n of ['P1','P2','TA']) {
  const r = await rq('POST','/v1/enroll',{json:{token:st[n].tok,label:n+'-laptop'}})
  console.log('enroll',n,r.status, r.text.slice(0,80)); st[n].cred = r.j.credential; st[n].dev = r.j.device_id
}
const g = await rq('POST',`/api/team/admin/people/${st.TA.id}/team-admin`,{json:{teams:['alpha']},headers:{...sameOrigin,cookie:st.adminCookie}})
console.log('grant TA', ex(g))
save(st)
