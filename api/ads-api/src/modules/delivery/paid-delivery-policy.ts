/** What the Ads service can check by itself. Returns reason codes only, never setting values. */
export function paidDeliveryReadiness(switchedOn:boolean,env:Record<string,string|undefined>=process.env) {
  const blockers:Array<'PAID_ADS_OFF'|'BILLING_NOT_CONFIGURED'|'EVIDENCE_KEY_MISSING'>=[];
  if(!switchedOn)blockers.push('PAID_ADS_OFF');
  if(!env.INTERNAL_ECOSYSTEM_KEY||!env.BILLING_API_URL)blockers.push('BILLING_NOT_CONFIGURED');
  if(Buffer.byteLength(env.ADS_EVIDENCE_HASH_SECRET||'')<32)blockers.push('EVIDENCE_KEY_MISSING');
  return {ready:!blockers.length,reason:blockers[0]??'READY',blockers};
}
export function slotDeliveryDiagnostics(slot:{lifecycleStatus?:string;isActive?:boolean},website:{verificationStatus?:string;verificationExpiresAt?:Date|string|null;policyStatus?:string;isSuspended?:boolean},paidReady:boolean){
 const blockers:string[]=[];const expiry=website.verificationExpiresAt?new Date(website.verificationExpiresAt).getTime():NaN;
 if(website.verificationStatus!=='verified'||!Number.isFinite(expiry))blockers.push('WEBSITE_OWNERSHIP_REQUIRED');
 if(website.isSuspended||website.policyStatus==='suspended')blockers.push('WEBSITE_SUSPENDED');
 if(website.policyStatus!=='approved')blockers.push('WEBSITE_APPROVAL_REQUIRED');
 if(slot.lifecycleStatus!=='active'||slot.isActive!==true)blockers.push('SLOT_NOT_ACTIVE');
 if(!paidReady)blockers.push('PLATFORM_PAID_DELIVERY_UNAVAILABLE');
 return {scope:'pre_auction',status:blockers.length?'blocked':'request_checks_pending',blockers,remainingChecks:['TRAFFIC_RISK','CAMPAIGN_CURRENT_APPROVAL','ESCROW_BUDGET','TARGETING_SCHEDULE_DEVICE','FORMAT_PRESET_AND_AUCTION'],message:'These checks do not serve an ad or guarantee a paid fill. Ownership verification does not replace website suitability approval.'};
}
