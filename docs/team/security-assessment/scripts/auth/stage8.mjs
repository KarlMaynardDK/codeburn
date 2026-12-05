import { rq } from './lib.mjs'
const mk = n => { const pre = '{"token":"cbe_bogus","pad":"', post = '"}'; return pre + 'a'.repeat(n - pre.length - post.length) + post }
for (const [l, n] of [['10 MiB - small (just under limit)', 10*1024*1024 - 64], ['10 MiB exactly', 10*1024*1024], ['11 MiB', 11*1024*1024]]) {
  const body = mk(n); const r = await rq('POST','/v1/enroll',{body,headers:{'content-type':'application/json'}})
  console.log(l, 'bytes', Buffer.byteLength(body), '->', r.status, r.text.slice(0,80), r.ms+'ms')
}
