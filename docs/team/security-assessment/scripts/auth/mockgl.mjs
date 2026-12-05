import { createServer } from 'node:http'
let user = null
createServer((req, res) => {
  const ch = []; req.on('data', c => ch.push(c)); req.on('end', () => {
    const b = Buffer.concat(ch).toString()
    if (req.url === '/_set') { user = JSON.parse(b); res.end('ok'); return }
    if (req.url === '/oauth/token') { res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify({access_token:'at_1'})) }
    if (req.url === '/oauth/userinfo') { res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify(user)) }
    res.writeHead(404); res.end()
  })
}).listen(18790, '127.0.0.1')
