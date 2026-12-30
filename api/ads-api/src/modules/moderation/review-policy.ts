/** Stable existing codes. Historical decision records are never relabelled. */
export const REVIEW_REASONS = Object.freeze([
  {code:'POLICY_VIOLATION',label:'Policy violation'},
  {code:'MISLEADING',label:'Misleading content'},
  {code:'PROHIBITED',label:'Prohibited material'},
  {code:'BROKEN_URL',label:'Destination issue'},
  {code:'LOW_QUALITY',label:'Creative quality or completeness'},
  {code:'TRADEMARK',label:'Trademark or identity concern'},
  {code:'BUDGET_OR_TARGETING_ISSUE',label:'Budget or targeting issue'},
]);
export function reviewOptions(){return {reasons:REVIEW_REASONS,noteMaxLength:2000,customExplanationAllowed:true};}
export function knownReviewReason(code:string){return REVIEW_REASONS.some(reason=>reason.code===code);}

/** What the advertiser reads. A code such as LOW_QUALITY is never shown to them. */
const ADVERTISER_TEXT: Record<string, string> = {
  POLICY_VIOLATION: 'It breaks one of our ad policies.',
  MISLEADING: 'The content could mislead people.',
  PROHIBITED: 'It promotes something we do not allow.',
  BROKEN_URL: 'There is a problem with the link people open.',
  LOW_QUALITY: 'The ad is incomplete or its quality is too low.',
  TRADEMARK: 'It may use a brand or identity without permission.',
  BUDGET_OR_TARGETING_ISSUE: 'There is a problem with the budget or targeting.',
};
export function advertiserReason(code?: string | null, note?: string | null): string {
  return [code ? ADVERTISER_TEXT[code] : '', note?.trim()].filter(Boolean).join(' ');
}
