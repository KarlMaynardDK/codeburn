import { rq, load, sameOrigin } from './lib.mjs'
const st = load(); const sleep = ms => new Promise(r => setTimeout(r, ms))
const mk = await rq('POST','/api/team/admin/people',{headers:{...sameOrigin,cookie:st.adminCookie},json:{name:'EnrollLock',email:'el@example.test',team:'alpha'}})
const tok = mk.j.token; console.log('admin created person, token obtained:', mk.status)
const t0 = Date.now(); const el = () => ((Date.now()-t0)/1000).toFixed(1)+'s'
const out=[]
for (let i=1;i<=21;i++){ const r = await rq('POST','/v1/enroll',{json:{token:'cbe_bad'+i}}); out.push(r.status) }
console.log('21 bad enroll tokens:', out.join(','))
const v = await rq('POST','/v1/enroll',{json:{token:tok,label:'legit'}}); console.log('valid token during lockout:', v.status, v.text, 'at', el())
const tr = await rq('POST','/v1/traces',{headers:{authorization:'Bearer '+st.P2.cred},json:{resourceSpans:[]}}); console.log('existing device cred /v1/traces during enroll lockout:', tr.status)
const lg = await rq('POST','/api/team/login',{json:{key:st.key},headers:sameOrigin}); console.log('viewer login during enroll lockout (separate limiter):', lg.status)
let ok=null
for (let k=0;k<30;k++){ await sleep(4000); const r = await rq('POST','/v1/enroll',{json:{token:tok,label:'legit'}}); if (r.status===200){ ok=el(); break } }
console.log('valid token accepted again at', ok)
