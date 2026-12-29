import {sql} from 'drizzle-orm';
import {createHash,createHmac,timingSafeEqual} from 'crypto';
export const AD_AUTHORITY_VERSION='opportunity-v1';
export const EVENT_WINDOW_MS=15*60*1000;
export const INGEST_TOLERANCE_MS=60*1000;
export const NANO_CENT=10000000n;
export function stableAdValue(v:any):any {if(v instanceof Date)return v.toISOString();if(typeof v==='bigint')return v.toString();if(Array.isArray(v))return v.map(stableAdValue);if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().filter(k=>v[k]!==undefined).map(k=>[k,stableAdValue(v[k])]));return v;}
export const adDigest=(v:unknown)=>createHash('sha256').update(JSON.stringify(stableAdValue(v))).digest('hex');
/** Old verification keys remain addressable by ID during rotation; never guess a different key. */
export function evidenceKey(keyId:string,env=process.env):string {
  if(!/^[A-Za-z0-9_-]{1,40}$/.test(keyId))throw new Error('Invalid evidence key ID');
  let ring:Record<string,string>={};
  if(env.ADS_EVIDENCE_VERIFICATION_KEYS){try{ring=JSON.parse(env.ADS_EVIDENCE_VERIFICATION_KEYS);}catch{throw new Error('Invalid evidence verification keyring');}}
  const current=env.ADS_EVIDENCE_HASH_KEY_ID||'evidence-v1';
  const key=keyId===current?env.ADS_EVIDENCE_HASH_SECRET:ring[keyId];
  if(typeof key!=='string'||Buffer.byteLength(key)<32)throw new Error('A dedicated evidence signing key is required');return key;
}
export function evidenceSignature(v:unknown,env=process.env){const keyId=(v as any)?.keyId||env.ADS_EVIDENCE_HASH_KEY_ID||'evidence-v1';return createHmac('sha256',evidenceKey(keyId,env)).update(JSON.stringify(stableAdValue(v))).digest('hex');}
export function validEvidenceSignature(value:unknown,signature:string,env=process.env){try{const expected=evidenceSignature(value,env);return /^[a-f0-9]{64}$/.test(signature)&&timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(signature,'hex'));}catch{return false;}}
/** The auction rules Ads and Billing share. Change the version whenever a rule changes. */
export const AUCTION_RULES=Object.freeze({
  version:'auction-v1',pricing:'second_price',bidderGrouping:'advertiser',floors:'bid_and_clearing',
  eventWindowMs:EVENT_WINDOW_MS,ingestionToleranceMs:INGEST_TOLERANCE_MS,fractionalClosure:'write_off_subcent',pctrBasisPoints:150,
} as const);
/** The admin switch for paid ads. Missing, locked or unreadable means off. */
export async function paidAdsSwitchedOn(db:any):Promise<boolean> {
  try{
    const result=await db.execute(sql`SELECT enabled, is_locked_off FROM program_feature_switches WHERE key='paid_ads' LIMIT 1`);
    const row=(result.rows??result)[0];return row?.enabled===true&&row.is_locked_off!==true;
  }catch{return false;}
}
