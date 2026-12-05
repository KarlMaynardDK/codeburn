import { rq, glSignIn, save, load, ex } from './lib.mjs'
const st = load()
const now = Date.now(); const at = Math.floor((now-3600e3)/3600e3)*3600e3
const A=(k,v)=>({key:k,value:{stringValue:v}}), I=(k,v)=>({key:k,value:{intValue:String(v)}}), D=(k,v)=>({key:k,value:{doubleValue:v}})
function span(id, proj){ return { traceId:'a'.repeat(32), spanId:id, name:'ai.usage', startTimeUnixNano:(BigInt(at)*1000000n).toString(), endTimeUnixNano:(BigInt(at+1)*1000000n).toString(),
 attributes:[A('ai.provider','claude'),A('ai.model','claude-sonnet-4'),I('ai.input_tokens',100),I('ai.output_tokens',50),D('ai.cost_usd',0.5),A('ai.speed','standard'),A('ai.project',proj),I('ai.cache_read_tokens',0),I('ai.cache_write_tokens',0),A('ai.category','coding'),
 A('ai.work_unit_id','wu-'+id),A('ai.session_role','root'),A('ai.lineage_evidence','provider'),I('ai.session_duration_ms',90000),I('ai.call_count',3)] } }
for (const [n,proj] of [['P1','proj-alpha'],['P2','SECRET-beta-proj'],['TA','proj-ta']]) {
  const body={resourceSpans:[{resource:{attributes:[A('codeburn.device_id',n),A('codeburn.detail_level','sessions')]},scopeSpans:[{spans:[span('0123456789abcd'+(n==='P1'?'01':n==='P2'?'02':'03'),proj)]}]}]}
  const r = await rq('POST','/v1/traces',{json:body,headers:{authorization:'Bearer '+st[n].cred}}); console.log('ingest',n,ex(r))
}
const m = [['P1','p1@example.test'],['P2','p2@example.test'],['TA','ta@example.test']]
for (const [n,email] of m) {
  const s = await glSignIn({sub:'sub-'+n,name:n+' User',email,email_verified:true,groups:[]})
  console.log('gl signin',n,s.cb.status,s.cb.headers.location,s.cookie.slice(0,24), [].concat(s.cb.headers['set-cookie']).join(' || ').slice(-120))
  st[n].cookie = s.cookie
}
save(st)
