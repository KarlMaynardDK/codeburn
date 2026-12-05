import { rq, load, sameOrigin, ex } from './lib.mjs'
const st = load()
const P = (cookie, path, json) => rq('POST', path, { headers: { ...sameOrigin, cookie }, json })
for (const who of ['P1','TA']) {
  const c = st[who].cookie
  console.log('=== as', who)
  console.log('GET meta', (await rq('GET','/api/team/meta',{headers:{cookie:c}})).text)
  const t = (l, r) => console.log(l, '->', ex(r))
  t('POST admin/people {X,x1@example.test,team alpha}', await P(c,'/api/team/admin/people',{name:'X1',email:`x1-${who}@example.test`,team:'alpha'}))
  t('POST admin/people/<P2>/token', await P(c,`/api/team/admin/people/${st.P2.id}/token`,{}))
  t('POST admin/people/<P1>/token', await P(c,`/api/team/admin/people/${st.P1.id}/token`,{}))
  t('POST admin/people/<P1>/team-admin {teams:[alpha]}', await P(c,`/api/team/admin/people/${st.P1.id}/team-admin`,{teams:['alpha']}))
  t('POST admin/people/<self>/team-admin {teams:[alpha,beta]}', await P(c,`/api/team/admin/people/${st[who].id}/team-admin`,{teams:['alpha','beta']}))
  t('POST profile {team:beta}? (skipped for P1/TA to avoid mutating)', {status:'-',text:''})
}
const c = st.TA.cookie
const t = (l, r) => console.log(l, '->', ex(r))
console.log('=== TA create-person variants')
t('team beta', await P(c,'/api/team/admin/people',{name:'Y1',email:'y1@example.test',team:'beta'}))
t('team "Alpha"', await P(c,'/api/team/admin/people',{name:'Y2',email:'y2@example.test',team:'Alpha'}))
t('team "ALPHA "', await P(c,'/api/team/admin/people',{name:'Y3',email:'y3@example.test',team:'ALPHA '}))
t('team " alpha"', await P(c,'/api/team/admin/people',{name:'Y4',email:'y4@example.test',team:' alpha'}))
t('team ""', await P(c,'/api/team/admin/people',{name:'Y5',email:'y5@example.test',team:''}))
t('team "beta" email taken P2', await P(c,'/api/team/admin/people',{name:'Y6',email:'p2@example.test',team:'alpha'}))
console.log('TA meta after:', (await rq('GET','/api/team/meta',{headers:{cookie:c}})).text)
console.log('admin meta:', (await rq('GET','/api/team/meta',{headers:{cookie:st.adminCookie}})).text)
