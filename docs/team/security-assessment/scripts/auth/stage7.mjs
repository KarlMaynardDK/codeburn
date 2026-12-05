import { rq, load, ex } from './lib.mjs'
const st = load(); const t=(l,r)=>console.log(l,'->',r.status,r.text.slice(0,100))
const empty={resourceSpans:[]}
t('victim device cred (attacker) /v1/traces', await rq('POST','/v1/traces',{headers:{authorization:'Bearer '+st.victim.cred},json:empty}))
t('TA device cred /v1/traces', await rq('POST','/v1/traces',{headers:{authorization:'Bearer '+st.TA.cred},json:empty}))
t('TA team_admin session GET meta', await rq('GET','/api/team/meta',{headers:{cookie:st.TA.cookie}}))
t('TA session POST admin/people', await rq('POST','/api/team/admin/people',{headers:{origin:'http://127.0.0.1:18787',cookie:st.TA.cookie},json:{name:'Z',email:'z@example.test',team:'alpha'}}))
t('TA session GET people', await rq('GET','/api/team/people',{headers:{cookie:st.TA.cookie}}))
