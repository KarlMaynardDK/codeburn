import { rq, glSignIn, load, sameOrigin } from './lib.mjs'
const st = load(); const sleep = ms => new Promise(r => setTimeout(r, ms))
const t0 = Date.now(); const el = () => ((Date.now()-t0)/1000).toFixed(1)+'s'
console.log('=== login limiter')
const out = []
for (let i=1;i<=11;i++){ const r = await rq('POST','/api/team/login',{json:{key:'cbv_wrong'+i},headers:sameOrigin}); out.push(r.status) }
console.log('11 wrong keys:', out.join(','), 'at', el())
const good = await rq('POST','/api/team/login',{json:{key:st.key},headers:sameOrigin}); console.log('correct viewer key during lockout:', good.status, good.text, 'at', el())
const sess = await rq('GET','/api/team/meta',{headers:{cookie:st.adminCookie}}); console.log('existing admin session GET meta during lockout:', sess.status)
const p1 = await rq('GET','/api/team/meta',{headers:{cookie:st.P1.cookie}}); console.log('existing P1 session GET meta during lockout:', p1.status)
const gl = await glSignIn({sub:'sub-P1',name:'P1 User',email:'p1@example.test',email_verified:true,groups:[]}); console.log('GitLab SSO callback (valid) during lockout:', gl.cb.status, gl.cb.headers.location, 'cookie set:', !!gl.cookie)
// poll
let ok = null
for (let k=0;k<30;k++){ await sleep(4000); const r = await rq('POST','/api/team/login',{json:{key:st.key},headers:sameOrigin}); if (r.status===200){ ok = el(); break } }
console.log('correct key first accepted again at', ok, '(first wrong attempt was at 0s)')
const gl2 = await glSignIn({sub:'sub-P1',name:'P1 User',email:'p1@example.test',email_verified:true,groups:[]}); console.log('GitLab SSO after recovery:', gl2.cb.status, gl2.cb.headers.location)
