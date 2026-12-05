// Orchestrator re-check of C2: one span with a huge integer vs. the team-wide views.
// In-process server on a random port with a temp SQLite dir (tests/team-server/helpers.ts). Never touches 8787.
const h = await import('../../../../../tests/team-server/helpers.ts')

const t = await h.startServer('sqlite')
try {
  const att = await h.enrollPerson(t, 'Att', 'alpha')
  const vic = await h.enrollPerson(t, 'Vic', 'beta')
  const admin = await h.viewerClient(t)
  const paths = ['overview', 'people', 'models', 'projects', 'insights', 'outcomes']
  const sweep = async (label: string, qs = '') => {
    const out: string[] = []
    for (const p of paths) out.push(`${p}=${(await admin.get(`/api/team/${p}${qs}`)).status}`)
    console.log(label.padEnd(28), out.join(' '))
  }

  await h.send(t, vic.cred, [h.span({ id: 'b'.repeat(16), cost: 1, project: 'vic-app' })])
  await h.send(t, att.cred, [h.span({ id: 'c'.repeat(16), cost: 1 })])
  await sweep('baseline')

  const r = await h.send(t, att.cred, [h.span({ id: 'd'.repeat(16), input: 9e18, cost: 1 })])
  console.log('ingest of 9e18 input tokens:', r.status, r.text)
  await sweep('after, team-wide')
  await sweep('after, ?person=VIC', `?person=${vic.person.id}`)
  await sweep('after, ?person=ATT', `?person=${att.person.id}`)
} finally {
  await t.cleanup()
}
