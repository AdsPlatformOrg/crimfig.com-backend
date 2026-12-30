/* global require, process, console, module, fetch, AbortSignal, URL */
/**
 * PLAN-0188 operator command. It gives one Railway environment the keys and links that withdrawals need. It never prints a value.
 *
 *   node --env-file=<file with RAILWAY_API_TOKEN> scripts/financial-keys-setup.cjs staging|production [--apply]
 *
 * Without --apply it only lists what would change. Running it again changes nothing that is already set.
 * It creates one key for Auth and one for the withdrawal checks, and adds their public halves to the gateway. Billing's key is left alone.
 * Changes take effect at the next release of each service. It does not turn withdrawals on.
 */
const { createHash, createPublicKey, generateKeyPairSync } = require('node:crypto');

const pem = key => key.export({ type: 'spki', format: 'pem' }).toString();
const publicPem = value => { const key = createPublicKey(value); if (key.asymmetricKeyType !== 'ed25519') throw Error('A saved key has the wrong type'); return pem(key); };
/** The same id that the services work out from the key. */
const keyId = value => `key-${createHash('sha256').update(createPublicKey(value).export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 32)}`;
const newKey = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const list = value => { const parsed = JSON.parse(value || '{}'); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('A public key list on the gateway cannot be read'); return parsed; };

/** Works out the changes from what each service has now. Private keys come first, so a stopped run can be finished by running it again. */
function plan(current, gatewayName) {
  const { auth, ads, billing, gateway } = current, changes = [];
  for (const name of ['FINANCIAL_AUTHORITY_URL', 'FINANCIAL_AUTHORITY_PUBLIC_KEYS']) if (!billing[name]) throw Error(`Billing has no ${name}`);
  for (const name of ['FINANCIAL_AUTHORITY_SIGNING_PRIVATE_KEY', 'FINANCIAL_PROVIDER_ENVIRONMENT']) if (!gateway[name]) throw Error(`The gateway has no ${name}`);
  const add = (service, name, value, note) => changes.push({ service, name, value, note });
  const authKey = auth.FINANCIAL_AUTH_SIGNING_PRIVATE_KEY || newKey(), checksKey = ads.BILLING_FINANCIAL_WORKLOAD_PRIVATE_KEY || newKey();
  if (!auth.FINANCIAL_AUTH_SIGNING_PRIVATE_KEY) add('auth', 'FINANCIAL_AUTH_SIGNING_PRIVATE_KEY', authKey, 'new key');
  if (!ads.BILLING_FINANCIAL_WORKLOAD_PRIVATE_KEY) add('ads', 'BILLING_FINANCIAL_WORKLOAD_PRIVATE_KEY', checksKey, 'new key');
  const used = [authKey, checksKey, billing.BILLING_FINANCIAL_WORKLOAD_PRIVATE_KEY, gateway.FINANCIAL_AUTHORITY_SIGNING_PRIVATE_KEY].filter(Boolean).map(publicPem);
  if (new Set(used).size !== used.length) throw Error('Two services share a key. Each needs its own.');
  const link = (service, name, from) => { if (!current[service][name]) add(service, name, `\${{${from}.${name}}}`, `linked to ${from}`); };
  for (const service of ['auth', 'ads']) for (const name of ['FINANCIAL_AUTHORITY_URL', 'FINANCIAL_AUTHORITY_PUBLIC_KEYS']) link(service, name, 'BILLING-API');
  link('ads', 'FINANCIAL_PROVIDER_ENVIRONMENT', gatewayName);
  for (const name of ['BREVO_API_KEY', 'EMAIL_FROM']) link('ads', name, 'AUTH-API');
  // Only Auth may vouch for a person, so the gateway's own key is taken out of this list if it was put there to fill it.
  const own = publicPem(gateway.FINANCIAL_AUTHORITY_SIGNING_PRIVATE_KEY), before = list(gateway.FINANCIAL_AUTH_PUBLIC_KEYS);
  const people = Object.fromEntries(Object.entries(before).filter(([, value]) => publicPem(value) !== own)); people[keyId(authKey)] = publicPem(authKey);
  if (JSON.stringify(people) !== JSON.stringify(before)) add('gateway', 'FINANCIAL_AUTH_PUBLIC_KEYS', JSON.stringify(people), 'Auth added');
  const services = list(gateway.FINANCIAL_WORKLOAD_PUBLIC_KEYS), id = keyId(checksKey);
  if (!services[id]) add('gateway', 'FINANCIAL_WORKLOAD_PUBLIC_KEYS', JSON.stringify({ ...services, [id]: { publicKey: publicPem(checksKey), role: 'evidence' } }), 'withdrawal checks added');
  // PLAN-0194: the job that registers computers checks Auth's signature itself.
  link('ads', 'FINANCIAL_AUTH_PUBLIC_KEYS', gatewayName);
  const missing = ['FINANCIAL_AUTHORITY_DATABASE_URL', 'FINANCIAL_READ_MODEL_DATABASE_URL'].filter(name => !ads[name]);
  return { changes, missing };
}

async function main([environment, flag], token) {
  if (!['staging', 'production'].includes(environment) || (flag && flag !== '--apply')) throw Error('Say staging or production, then --apply to save');
  if (!token) throw Error('RAILWAY_API_TOKEN is missing');
  const api = async (query, variables) => {
    const response = await fetch('https://backboard.railway.com/graphql/v2', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(20000) });
    const body = await response.json(); if (body.errors) throw Error('Railway refused a request'); return body.data;
  };
  const projects = (await api('{projects{edges{node{id environments{edges{node{id name}}} services{edges{node{id name}}}}}}}')).projects.edges.map(e => e.node);
  const gatewayName = environment === 'staging' ? 'FINANCIAL-GATEWAY' : 'FINANCIAL-GATEWAY-LIVE';
  const names = { auth: 'AUTH-API', ads: 'ADS-API', billing: 'BILLING-API', gateway: gatewayName };
  const project = projects.filter(p => Object.values(names).every(name => p.services.edges.some(s => s.node.name === name)));
  if (project.length !== 1) throw Error('The Railway project could not be identified');
  const environmentId = project[0].environments.edges.find(e => e.node.name === environment)?.node.id, projectId = project[0].id;
  if (!environmentId) throw Error('The Railway environment was not found');
  const ids = Object.fromEntries(Object.entries(names).map(([key, name]) => [key, project[0].services.edges.find(s => s.node.name === name).node.id]));
  const current = {};
  for (const [key, serviceId] of Object.entries(ids)) current[key] = (await api('query($p:String!,$e:String!,$s:String!){variables(projectId:$p,environmentId:$e,serviceId:$s)}', { p: projectId, e: environmentId, s: serviceId })).variables;
  const { changes, missing } = plan(current, gatewayName);
  // An older gateway refuses to start when it meets the checks' role, and live deposits need it. 404 means the older version is running.
  const probe = await fetch(new URL('/internal/v1/provider/observe', current.billing.FINANCIAL_AUTHORITY_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10000) });
  const ready = probe.status === 403;
  for (const change of changes) console.log(`${flag ? 'Saving' : 'Would save'}: ${names[change.service]} ${change.name} (${change.note})`);
  if (!changes.length) console.log('Nothing to change: every key and link is already there.');
  if (missing.length) console.log(`Still needed on ADS-API, set separately: ${missing.join(', ')}`);
  if (!ready) { console.log(`The ${environment} gateway is not on the new version yet. Release it first.`); if (flag) throw Error('Nothing was saved'); return; }
  if (!flag) { console.log('Nothing was saved. Add --apply to save.'); return; }
  for (const change of changes) await api('mutation($i:VariableUpsertInput!){variableUpsert(input:$i)}', { i: { projectId, environmentId, serviceId: ids[change.service], name: change.name, value: change.value, skipDeploys: true } });
  console.log('Saved. It takes effect at the next release of each service. Withdrawals are unchanged.');
}
module.exports = { plan, keyId };
if (require.main === module) main(process.argv.slice(2), process.env.RAILWAY_API_TOKEN).catch(error => { console.error(`Stopped: ${error.message}`); process.exitCode = 1; });
