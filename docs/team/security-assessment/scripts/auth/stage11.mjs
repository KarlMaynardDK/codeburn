import { rq } from './lib.mjs'
for (const [p,h] of [['/install.sh',{}],['/install.ps1',{}],['/help',{}],['/install.sh',{'x-forwarded-proto':'http'}]]) {
  const r = await rq('GET',p,{host:'evil.example',headers:h})
  const urls = [...new Set((r.text.match(/https?:\/\/[A-Za-z0-9.:-]+/g)||[]))]
  console.log('GET',p,'Host: evil.example',JSON.stringify(h),'->',r.status,'urls embedded:',JSON.stringify(urls),'mentions evil.example:',r.text.includes('evil.example'))
}
