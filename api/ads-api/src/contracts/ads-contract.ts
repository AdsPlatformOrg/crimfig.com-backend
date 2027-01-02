import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PARAMTYPES_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { ApiBody, ApiOperation, ApiProperty, ApiQuery, ApiResponse, ApiSecurity, ApiExtraModels } from '@nestjs/swagger';
import { getMetadataStorage } from 'class-validator';
import { IS_PUBLIC_KEY } from '../../../../shared/src/decorators';

// Response schemas are deliberately explicit. Paths/methods and request DTO fields come from
// the real controller/validation metadata, never a parallel hardcoded URL inventory.
type Schema = Record<string, any>;
const str = (): Schema => ({ type: 'string' });
const num = (): Schema => ({ type: 'number' });
const bool = (): Schema => ({ type: 'boolean' });
const enumeration = (...values: string[]): Schema => ({ type: 'string', enum: values });
const array = (items: Schema): Schema => ({ type: 'array', items });
const nullable = (schema: Schema): Schema => ({ ...schema, nullable: true });
const object = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
  type: 'object', properties, required, additionalProperties: true,
});
const readinessGate = object({
  gateCode: str(), status: enumeration('eligible','blocked','action_required','pending','unknown','stale','unavailable','observed'),
  explanation: str(), owner: str(), source: str(), action: str(), observedAt: nullable(str()), freshness: str(),
}, ['gateCode','status','explanation','owner','source','observedAt','freshness']);
const readinessReport = object({
  version: num(), scope: enumeration('campaign','website','slot'), entityId: str(), evaluatedAt: str(), gates: array(readinessGate),
});
const categoryRequest = object({ change: nullable(object({ id: str(), campaignId: str(), fromCategory: nullable(str()), toCategory: str(),
  status: enumeration('pending', 'pending_manager_approval', 'rejected'), reason: nullable(str()), advertiserNote: nullable(str()), createdAt: str() })) });
const optionalObject = (properties: Record<string, Schema>): Schema => object(properties, []);
const json = (): Schema => ({ type: 'object', additionalProperties: true });
export const scheduleSchema: Schema = { oneOf: [
  object({ version: { type: 'integer', enum: [1] }, mode: enumeration('inherit') }),
  object({ version: { type: 'integer', enum: [1] }, mode: enumeration('round_the_clock', 'custom'),
    timezone: enumeration('Africa/Lagos'), ranges: array(object({ startMinute: { type: 'integer', minimum: 0, maximum: 1439 }, endMinute: { type: 'integer', minimum: 0, maximum: 1439 } })) }),
] };
const format = enumeration('banner', 'card', 'video', 'interstitial');
const status = enumeration('draft', 'active', 'paused', 'completed', 'cancelled', 'under_review', 'pending_manager_approval', 'rejected', 'suspended', 'trash');
const moderationStatus = enumeration('draft', 'pending_primary_review', 'pending_manager_approval', 'approved', 'rejected');
const jsonArrayField = (items: Schema): Schema => ({ anyOf: [str(), array(items)], nullable: true });
const imageSpecs = optionalObject({ width: nullable(num()), height: nullable(num()), bytes: num(), mimeType: str(), sha256: nullable(str()),
  preparation: nullable(json()), renditions: array(json()) });
const creative = object({ id: str(), campaignId: str(), adStackId: nullable(str()), adType: enumeration('text', 'image', 'video'),
  headline: nullable(str()), bodyText: nullable(str()), ctaText: nullable(str()), destinationUrl: str(),
  adFormat: format, mediaFormat: nullable(enumeration('image', 'gif', 'video')), imageUrl: nullable(str()), videoUrl: nullable(str()),
  posterUrl: nullable(str()), mediaAssetId: nullable(str()),sizePolicy:enumeration('legacy','dynamic','single','selected'),allowedPresetIds:nullable(str()), reviewStatus: enumeration('pending', 'pending_manager_approval', 'approved', 'rejected'),
  rejectionReason: nullable(str()), politicalAnswer: nullable(bool()), politicalLabel: nullable(enumeration('political', 'not_political')), replacesCreativeId: nullable(str()), imageSpecs: nullable(imageSpecs), status: str() }, ['id', 'campaignId', 'destinationUrl']);
const stackSettings = optionalObject({ geoMode: enumeration('inherit', 'global', 'targeted'), locations: array(json()),
  targetDevices: array(str()), targetHours: array(num()), schedule: scheduleSchema });
const stack = object({ id: str(), campaignId: str(), name: str(), position: num(), geoMode: str(),
  targetDevices: nullable(str()), targetHours: nullable(str()), schedule: nullable(scheduleSchema),
  creatives: array(creative), settings: stackSettings, effectiveSettings: stackSettings }, ['id', 'campaignId', 'name']);
const campaignProperties = { id: str(), advertiserId: str(), title: str(), description: nullable(str()), category: nullable(str()),
  contentRevision: {type:'integer'}, currentSubmissionId:nullable(str()),approvedSubmissionId:nullable(str()),approvedRevision:nullable({type:'integer'}),submissionIntentId:nullable(str()),submittedAt:nullable(str()),
  submissionRequestId:nullable(str()),submissionState:nullable(str()),budgetReserved:bool(),
  capabilities:object({canEdit:bool(),canBeginEdit:bool(),canSubmit:bool(),canActivate:bool(),canPause:bool(),canTrash:bool(),blocker:nullable(str())}),
  format, status, moderationStatus, pricingModel: str(), pricingVersion: num(), budgetUsdCents: num(), remainingBudgetUsdCents: num(),
  dailyBudgetUsdCents: nullable(num()), hourlyPacingUsdCents: nullable(num()), costPerClickUsdCents: num(), costPerImpressionUsdCents: num(),
  budgetUsd: num(), dailyBudgetUsd: nullable(num()), spentUsd: num(), remainingBudgetUsd: num(),
  channels: nullable(str()), targetDevices: jsonArrayField(str()), targetCountries: nullable(str()), targetStates: nullable(str()),
  targetHours: jsonArrayField(num()), schedule: nullable(scheduleSchema), frequencyCapPerDay: num(), geoMode: str(),
  geoLocations: array(json()), startsAt: nullable(str()), endsAt: nullable(str()), createdAt: str(), updatedAt: str(),
  defaultStackId: str(), adStacks: array(stack), creatives: array(creative), formats: array(format),
  impressionsCount: num(), clicksCount: num(), hoversCount: num(), touchesCount: num(), rejectionReason: nullable(str()),
  reviewFeedback: array(object({ targetType: enumeration('campaign', 'creative', 'stack'), targetId: str(), reasonCode: nullable(str()), advertiserNote: nullable(str()), decidedAt: str() })),
};
const campaign = object(campaignProperties, ['id', 'title', 'format', 'status', 'moderationStatus', 'budgetUsdCents', 'remainingBudgetUsdCents']);
const asset = object({ assetId: str(), cdnUrl: nullable(str()), storageKey: str(), bytes: num(), mimeType: str(),
  width: nullable(num()), height: nullable(num()), sha256: nullable(str()), preparation: nullable(json()), status: str() }, ['assetId', 'cdnUrl', 'status']);
const storedAsset = object({ id: str(), ownerId: str(), storageKey: str(), cdnUrl: nullable(str()), status: str(), bytes: num(), mimeType: str() }, ['id', 'status']);
const decision = object({ id: str(), targetType: enumeration('campaign', 'creative', 'stack'), targetId: str(), reviewerId: str(), decision: str() });
const reviewResult = object({ campaign, decision, stage: str(), nextStage: str(), live: bool(), isEmergencyOverride: bool() }, ['campaign', 'decision']);
const stackReviewResult = object({ campaign, targetId:str(),targetType:enumeration('stack'),stack, decision, stage: str(), nextStage: str() }, ['stack', 'decision']);
const creativeReviewResult = object({ campaign,targetId:str(),targetType:enumeration('creative'),creative, decision, stage: str(), nextStage: str() }, ['creative', 'decision']);
const reviewReason = object({ reasonCode: str(), advertiserNote: str() }, []);
const reviewedAd = { id: str(), adStackId: nullable(str()), adType: str(), headline: nullable(str()), bodyText: nullable(str()), ctaText: nullable(str()), destinationUrl: str(), imageUrl: nullable(str()), videoUrl: nullable(str()),
  politicalAnswer: nullable(bool()), politicalLabel: nullable(enumeration('political', 'not_political')) };
const politicalNotice = object({ startsOn: nullable(str()), open: bool() });
const politicalOverview = object({
  websites: array(object({ id: str(), domain: str(), value: enumeration('on', 'off'),
    slots: array(object({ id: str(), name: str(), value: enumeration('on', 'off', 'website'), shows: bool() })) })),
  sponsorAds: array(object({ id: str(), websiteId: str(), title: str(), clientName: str() })), notice: politicalNotice });
const claimRecord=object({id:str(),campaignId:str(),targetType:enumeration('creative','stack','campaign'),targetId:str(),submissionId:str(),contentRevision:num(),stage:enumeration('reviewer','manager'),claimantId:str(),claimedAt:str(),expiresAt:str(),releasedAt:nullable(str())});
const claimRead=object({enabled:bool(),serverTime:str(),policy:object({ttlSeconds:num(),maxLifetimeSeconds:num(),renewal:str()}),claim:nullable(claimRecord)});
const claimWrite=object({...claimRead.properties,outcome:enumeration('acquired','renewed','released','taken_over','held_by_you','held_by_other')});
export const apiErrorSchema = object({ status: enumeration('error'), statusCode: { type: 'integer' },
  code: str(), message: str(), requestId: str(), path: str(), timestamp: str(), fieldErrors: { type: 'object', additionalProperties: array(str()) } }, ['status', 'statusCode', 'code', 'message', 'requestId']);
const success = (data: Schema): Schema => object({ status: enumeration('success'), data });
type AnyConstructor = new (...args: any[]) => any;
const responseModels = new Map<Schema, AnyConstructor>();
function responseModel(data: Schema, name: string, envelope = true): AnyConstructor {
  if (responseModels.has(data)) return responseModels.get(data)!;
  class ContractResponse {}
  Object.defineProperty(ContractResponse, 'name', { value: name });
  const schema = envelope ? success(data) : data;
  for (const [property, definition] of Object.entries(schema.properties) as [string, Schema][]) {
    // Swagger's property-level `required` is a boolean; an object's schema uses an array.
    // Keep the nested schema intact instead of overwriting its required-field array.
    const propertySchema = Array.isArray(definition.required) ? { type: 'object', nullable: definition.nullable, allOf: [definition] } : definition;
    ApiProperty({ ...propertySchema, required: schema.required.includes(property) } as any)(ContractResponse.prototype, property);
  }
  responseModels.set(data, ContractResponse);
  return ContractResponse;
}

const paidAds = object({ ready: bool(), reasons: array(object({ code: str(), message: str() })), rulesVersion: str(), checkedAt: str() });
const publisherSlot = object({ id: str(), websiteId: str(), slotTagId: str(), name: str(), slotType: enumeration('network','consideration','direct','hybrid'), politicalAdsEnabled: nullable(bool()) }, ['id', 'websiteId', 'slotTagId', 'name', 'slotType']);
const responses: Record<string, Record<string, Schema>> = {
  PoliticalAdsController: {
    politicalOverview, changePolitical: politicalOverview, answerSponsorAd: object({ id: str(), political: bool() }),
    recentPoliticalAds: array(object({ id: str(), headline: nullable(str()), imageUrl: nullable(str()), destinationUrl: str(), lastShownAt: str(), reported: bool() })),
    reportPoliticalAd: object({ id: str(), reported: bool() }), closePoliticalNotice: object({ closed: bool() }),
  },
  StaffPoliticalNoticeController: {
    politicalNoticeStatus: object({ waiting: { type: 'integer' }, told: { type: 'integer' }, emailsSent: { type: 'integer' }, startsOn: nullable(str()), earliest: str() }),
    sendPoliticalNotice: object({ told: { type: 'integer' }, startsOn: str() }),
  },
  PublisherInventoryController: {
    createSetupCheck: json(), getSetupCheck: json(), getSlots: array(publisherSlot),
    createSlot: publisherSlot, updateSlot: publisherSlot, managedCreateSlot:publisherSlot,managedUpdateSlot:publisherSlot,managedRetireSlot:publisherSlot,
    getSlotEmbed: object({ sdkSnippet: str(), slotSnippet: str(), htmlSnippet: str(), nextJsSnippet: str() }),
    checkSlotInstallation: json(), getSlotDiagnostics: json(),
  },
  AdsOperationsController: {
    suspendWebsite: json(), reinstateWebsite: json(), adminListWebsites: json(),
    adminGetWebsite: json(), retestOwnership: object({ isVerified: bool(), status: str(), errorMessage: nullable(str()) }), reviewWebsitePolicy: json(), listAuctionDecisions: json(),
    paidAdsStatus: paidAds,
    getAuctionDecision: nullable(optionalObject({
      paidAds,
      pricingBreakdown: nullable(object({
        reservationId: str(), reservationState: str(), reservedNanos: str(), reservationSettledAt: nullable(str()),
        pctrBasisPoints: nullable(str()), winnerScoreMicros: nullable(str()), secondPriceMicros: nullable(str()),
        claimId: nullable(str()), claimPriceNanos: nullable(str()), batchStatus: nullable(str()),
        settledDebitCents: nullable(str()), publisherEarningsCents: nullable(str()), publisherClearanceStatus: nullable(str()),
        bidUsdCents: nullable(num()), billingUnit: nullable(enumeration('eligible click', 'eligible viewable impression')),
        clearingBasis: nullable(enumeration('single_group_reserve', 'runner_up_with_floor')),
      })),
    })), adminGetSlotEmbed: object({
      slotId: str(), slotTagId: str(), domain: str(), ownershipVerified: bool(), retired: bool(), adsPublicUrl: str(),
      htmlSnippet: str(), sdkSnippet: str(), slotSnippet: str(), nextJsSnippet: str(), consentInstructions: str(),
    }), adminCheckSlotInstallation: json(), adminUpdateSlotLifecycle: json(), adminReviewDirectSlot: json(),
  },
  CampaignsController: {
    liveSettings: object(campaignProperties,['id','title','contentRevision']),
    liveStackSettings: stack, liveCreateStack: stack,
    liveArchiveStack: object({ deleted: bool() }),
    liveCreativeAddition: creative, liveCreativeReplacement: creative, liveCreativeStatus: creative, liveCreativeContent: creative,
    campaignPage:object({items:array(campaign),page:{type:'integer'},pageSize:{type:'integer'},total:{type:'integer'},counts:{type:'object',additionalProperties:{type:'integer'}}}),
    staffCampaignPage:object({items:array(object({
      id:str(),title:str(),advertiserId:str(),advertiserEmail:nullable(str()),status:str(),moderationStatus:str(),
      budgetUsd:num(),dailyBudgetUsd:nullable(num()),remainingBudgetUsd:num(),budgetUsdCents:nullable(num()),
      dailyBudgetUsdCents:nullable(num()),remainingBudgetUsdCents:nullable(num()),pricingModel:nullable(str()),
      format:nullable(str()),createdAt:str(),updatedAt:str()
    },['id','title','advertiserId','status','moderationStatus'])),page:{type:'integer'},pageSize:{type:'integer'},total:{type:'integer'}}),
    saveCampaign: object(campaignProperties,['id','title','contentRevision']),
    beginEdit: object(campaignProperties,['id','title','contentRevision']),
    deleteCreative:object({deleted:bool(),creativeId:str(),contentRevision:{type:'integer'}}),
    mutationResult:object({mutation:nullable(json()),submission:nullable(object({id:str(),state:str(),contentRevision:{type:'integer'}}))}),
    getCatalog: array(object({ id: str(), title: str(), description: nullable(str()), category: nullable(str()), format, createdAt: str(), eligibleForPlacement: bool() }, ['id', 'title'])),
    getCreationCapabilities: object({ geoTargetingEnabled: bool(), imagePreparationEnabled: bool(), videoAuthoringEnabled: bool(),
      supportedAdTypes: array(enumeration('text', 'image', 'video')), scheduleVersion: num(), allowedVideoPlacements: array(str()),
      textAds: nullable(object({ headlineMax: num(), bodyMax: num(), buttons: array(str()) })) }, ['geoTargetingEnabled', 'supportedAdTypes']),
    getAdvertiserCampaigns: array(campaign), createCampaign: campaign, findCreationRequest: nullable(campaign),
    deliveryReadiness: readinessReport, staffDeliveryReadiness: readinessReport,
    getCampaignDetails: object(campaignProperties, [...campaign.required, 'adStacks', 'creatives']),
    createStack: stack, updateStack: stack, deleteStack: object({ deleted: bool(), stackId: str() }, []),
    addCreative: creative, replaceCreative: creative, submitForReview: campaign,
    updateStatus: campaign,
  },
  UploadsController: { getSettings: object({ limits: object({ imageMaxBytes: num(), videoMaxBytes: num() }), allowedMimes: object({ images: array(str()), videos: array(str()) }),
      formatCompatibility: json(), storage: json(), processing: json() }),
    uploadDirect: asset, uploadPrepared: asset, readyAsset: asset,
    presign: object({ assetId: str(), storageKey: str(), cdnUrl: str(), uploadUrl: str(), expiresAt: str() }),
    complete: storedAsset, deleteAsset: storedAsset,
  },
  ModerationController: { getClaim:claimRead,acquireClaim:claimWrite,renewClaim:claimWrite,releaseClaim:claimWrite,takeoverClaim:claimWrite,operationsSummary:object({scope:enumeration('all','creative','stack','campaign'),asOf:str(),reviewerCount:num(),managerCount:num(),submissionCount:num(),oldestSubmittedAt:nullable(str()),oldestAgeSeconds:nullable(num()),unknownAgeCount:num(),overdueCount:nullable(num()),targetStatus:enumeration('not_configured')}), getQueue: object({ campaigns: array(object({ id: str(), advertiserId: str(), title: str(), status, moderationStatus,
      pricingModel: str(), budgetUsdCents: num(), createdAt: str(),submissionId:str(),contentRevision:{type:'integer'},
      reviewClock:nullable(object({submittedAt:nullable(str()),stageStartedAt:nullable(str())})),totalCreativesCount: {type:'integer'}, approvedCreativesCount: {type:'integer'} })),
      stacks: array(object({ id: str(), campaignId: str(), name: str(), campaignTitle: str(),reviewClock:nullable(object({submittedAt:nullable(str()),stageStartedAt:nullable(str())})), reviewStatus: str(), submissionId: str(), contentRevision: {type:'integer'} })),
      creatives: array(object({...creative.properties,reviewClock:nullable(object({submittedAt:nullable(str()),stageStartedAt:nullable(str())})),submissionId:str(),contentRevision:{type:'integer'}},[...creative.required,'submissionId','contentRevision'])), totalPending: num(),asOf:str(), countScope:enumeration('loaded_page'), page:num(),pageSize:num(),hasMore:object({campaigns:bool(),stacks:bool(),creatives:bool()}) }, ['campaigns', 'stacks', 'creatives', 'totalPending']),
    itemDetail:object({targetType:enumeration('creative','stack','campaign'),targetId:str(),campaign,
      item:json(),content:nullable(json()),submissionId:nullable(str()),contentRevision:nullable(num()),
      capabilities:object({reviewer:object({allowed:bool(),reason:nullable(str())}),manager:object({allowed:bool(),reason:nullable(str())})}),
      reviewOptions:object({reasons:array(object({code:str(),label:str()})),noteMaxLength:num(),customExplanationAllowed:bool()}),creativeProgress:object({total:nullable(num()),approved:nullable(num())}),children:array(json()),targets:array(json()),history:array(json()),page:num(),hasMoreChildren:bool(),hasMoreHistory:bool()}),
    reviewReceipt:object({requestId:str(),result:object({targetType:str(),targetId:str(),campaign,decision,stage:str(),nextStage:str(),live:bool()})}),
    listSubmissions: object({ items: array(object({ campaignId: str(), title: str(), budgetUsdCents: num(), submissionId: str(), contentRevision: { type: 'integer' }, submittedAt: nullable(str()),
      kind: enumeration('campaign', 'new_ads'), adCount: { type: 'integer' }, stage: enumeration('reviewer', 'manager'), canReview: bool() })), total: { type: 'integer' }, page: { type: 'integer' }, pageSize: { type: 'integer' }, asOf: str() }),
    submissionReview: object({ campaign: object({ id: str(), title: str(), description: nullable(str()), category: nullable(str()), budgetUsdCents: num(), dailyBudgetUsdCents: nullable(num()), pricingModel: str(),
      schedule: nullable(scheduleSchema), targetHours: jsonArrayField(num()), targetDevices: jsonArrayField(str()), geoMode: str(), startsAt: nullable(str()), endsAt: nullable(str()) }),
      submissionId: str(), contentRevision: { type: 'integer' }, submittedAt: nullable(str()), kind: enumeration('campaign', 'new_ads'), stage: enumeration('reviewer', 'manager'), finishes: bool(), canReview: bool(), blocker: nullable(str()),
      adGroups: array(object({ id: str(), name: str(), geoMode: nullable(str()), targetDevices: jsonArrayField(str()), schedule: nullable(scheduleSchema) })),
      ads: array(object({ ...reviewedAd, replaces: nullable(object(reviewedAd)) })), locations: array(object({ adGroupId: nullable(str()), name: str() })), reasons: array(object({ code: str(), label: str() })) }),
    reviewSubmission: object({ campaignId: str(), submissionId: str(), requestId: str(), status: str(), moderationStatus: str(), outcome: enumeration('rejected', 'waiting_for_second_review', 'finished'), approvedAds: { type: 'integer' }, rejectedAds: { type: 'integer' } }),
    submissionDetail:object({campaign:object(campaignProperties,campaign.required),submissionId:str(),contentRevision:{type:'integer'},snapshot:object({campaign:object(campaignProperties,campaign.required),stacks:array(stack),creatives:array(creative),targets:array(json())})}),
    changeAudit:array(object({id:str(),actorId:str(),action:str(),requestId:str(),priorRevision:{type:'integer'},contentRevision:{type:'integer'},previousSubmissionId:nullable(str()),submissionId:nullable(str()),beforeHash:str(),afterHash:str(),changedFields:array(str()),entityIds:array(str()),createdAt:str()})),
    approvedAds: object({ contentRevision: { type: 'integer' }, reasons: array(object({ code: str(), label: str() })), ads: array(object({
      id: str(), headline: nullable(str()), bodyText: nullable(str()), ctaText: nullable(str()), destinationUrl: str(), imageUrl: nullable(str()), status: str(),
      lastWordingChange: nullable(object({ changedAt: str(), headline: nullable(str()), bodyText: nullable(str()), ctaText: nullable(str()) })) })) }),
    stopApprovedAd: object({ creative, decision }),
    politicalAds: object({ items: array(object({ ...reviewedAd, campaignId: str(), campaignTitle: str(), reports: { type: 'integer' } }, ['id', 'campaignId', 'campaignTitle', 'adType', 'headline', 'bodyText', 'ctaText', 'destinationUrl', 'imageUrl', 'videoUrl', 'politicalAnswer', 'politicalLabel', 'reports'])),
      total: { type: 'integer' }, page: { type: 'integer' }, pageSize: { type: 'integer' } }),
    labelPoliticalAd: object({ id: str(), politicalLabel: enumeration('political', 'not_political') }),
    reviewCreative: object({ creative, decision }),
    primaryReviewCreative: creativeReviewResult,
    managerApprovalCreative: creativeReviewResult,
    primaryReviewStack: stackReviewResult,
    managerApprovalStack: stackReviewResult,
    primaryReviewCampaign: reviewResult,
    managerApprovalCampaign: reviewResult,
    reviewCampaign: reviewResult, emergencyOverride: reviewResult,
    suspendPromoter: object({ id: str(), isSuspended: bool() }),
  },
  CategoryChangesController: { categoryChange: categoryRequest, requestCategoryChange: categoryRequest, withdrawCategoryChange: categoryRequest },
  StaffCategoryChangesController: {
    listCategoryChanges: object({ reasons: array(object({ code: str(), label: str() })), items: array(object({ id: str(), campaignId: str(), campaignTitle: str(),
      contentRevision: { type: 'integer' }, currentCategory: nullable(str()), toCategory: str(), status: enumeration('pending', 'pending_manager_approval'), createdAt: str() })) }),
    reviewCategoryChange: object({ id: str(), campaignId: str(), status: enumeration('pending_manager_approval', 'approved', 'rejected'), toCategory: str() }),
  },
  AdvertiserMilestonesController: {
    getAchievements: json(),
    evaluateAchievements: json(),
    claimBonusCredit: json(),
  },
  AdminRewardsControlsController: {
    overview: json(),
    toggleSwitch: json(),
    acknowledgeAlert: json(),
  },
  RewardChangesController: {
    overview: json(),
    preview: json(),
    ask: json(),
    approve: json(),
    close: json(),
    refills: json(),
  },
};

/** Derive documentation from actual class-validator fields (including inline controller DTOs). */
export function documentValidatedDto(dto: AnyConstructor) {
  const metas = getMetadataStorage().getTargetValidationMetadatas(dto, '', false, false);
  for (const property of new Set(metas.map(m => m.propertyName))) {
    const rules = metas.filter(m => m.propertyName === property);
    const names = rules.map(m => m.name);
    const reflected = Reflect.getMetadata('design:type', dto.prototype, property);
    let schema: Schema = reflected === Number ? num() : reflected === Boolean ? bool() : reflected === Array ? array(str()) : reflected === Object ? json() : str();
    const isIn = rules.find(m => m.name === 'isIn');
    if (isIn) schema = enumeration(...isIn.constraints[0]);
    if (names.includes('isInt')) schema = { type: 'integer' };
    if (names.includes('isNumber')) schema = num();
    if (names.includes('isBoolean')) schema = bool();
    if (names.includes('isObject')) schema = property === 'schedule' ? scheduleSchema : json();
    if (names.includes('isArray')) {
      const item = rules.find(m => m.each && ['isIn', 'isString', 'isInt'].includes(m.name || ''));
      const items = item?.name === 'isIn' ? enumeration(...item.constraints[0]) : item?.name === 'isInt' ? { type: 'integer' } : str();
      schema = array(items);
    }
    if (dto.name==='SaveCampaignDto' && property==='stacks') schema=array(object({
      id:{type:'string',format:'uuid'},name:str(),geoMode:enumeration('inherit','global','targeted'),locations:array(str()),targetDevices:array(str()),schedule:scheduleSchema,
      ads:array(object({id:{type:'string',format:'uuid'},adType:enumeration('text','image','video'),headline:str(),bodyText:str(),ctaText:str(),destinationUrl:str(),adFormat:format,mediaAssetId:{type:'string',format:'uuid'},sizePolicy:enumeration('legacy','dynamic','single','selected'),allowedPresetIds:array(str())},['adType','destinationUrl']))
    },['name','ads']));
    if (dto.name === 'SubmissionReviewDto' && property === 'rejectedAds') schema = array(object({ id: { type: 'string', format: 'uuid' }, ...reviewReason.properties }, ['id']));
    if (dto.name === 'SubmissionReviewDto' && property === 'rejectCampaign') schema = reviewReason;
    if (dto.name === 'PoliticalChangesDto' && property === 'changes') schema = array(object({ type: enumeration('website', 'slot'), id: { type: 'string', format: 'uuid' }, value: enumeration('on', 'off', 'website'), expected: enumeration('on', 'off', 'website') }));
    for (const [rule, key] of [['min', 'minimum'], ['max', 'maximum'], ['minLength', 'minLength'], ['maxLength', 'maxLength'], ['arrayMaxSize', 'maxItems']] as const) {
      const meta = rules.find(m => m.name === rule);
      if (meta) { if (meta.each && schema.items) schema.items[key] = meta.constraints[0]; else schema[key] = meta.constraints[0]; }
    }
    if (names.includes('isUuid')) schema.format = 'uuid';
    // @IsOptional permits null at runtime. Preserve that, even if a TS '?' omits null.
    const optional = names.includes('isOptional');
    ApiProperty({ ...schema, required: !optional, ...(optional ? { nullable: true } : {}) } as any)(dto.prototype, property);
  }
}

/** Attach complete contract metadata to existing handlers; new undocumented handlers fail export. */
export function documentAdsController(controller: AnyConstructor) {
  for (const name of Object.getOwnPropertyNames(controller.prototype)) {
    const handler = controller.prototype[name];
    const method = typeof handler === 'function' ? Reflect.getMetadata(METHOD_METADATA, handler) : undefined;
    if (method === undefined) continue;
    const descriptor = Object.getOwnPropertyDescriptor(controller.prototype, name)!;
    const apply = (decorator: MethodDecorator) => decorator(controller.prototype, name, descriptor);
    apply(ApiOperation({ operationId: `${controller.name.replace('Controller', '')}_${name}` }));
    const isPublic = Reflect.getMetadata(IS_PUBLIC_KEY, handler) === true;
    if (!isPublic) apply(ApiSecurity('bearer'));
    const roles = Reflect.getMetadata('ads:roles', handler) ?? Reflect.getMetadata('ads:roles', controller);
    Reflect.defineMetadata('ads:contract:roles', roles || [], handler);
    const types = Reflect.getMetadata(PARAMTYPES_METADATA, controller.prototype, name) || [];
    const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) || {};
    for (const [key, arg] of Object.entries(args) as [string, { index: number; data?: string }][]) {
      if (key.startsWith('3:') && !arg.data && types[arg.index] && types[arg.index] !== Object) documentValidatedDto(types[arg.index]);
    }
    if (name === 'retestOwnership') apply(ApiBody({ schema: object({ method: enumeration('dns_txt', 'html_meta') }) }));
    if (name === 'updateStatus') apply(ApiBody({ schema: object({ status: enumeration('active', 'paused', 'trash', 'draft') }) }));
    if (['getQueue','getClaim'].includes(name)) apply(ApiQuery({ name: 'stage', required: false, enum: ['reviewer', 'manager'] }));
    if (name === 'operationsSummary') apply(ApiQuery({name:'targetType',required:false,enum:['all','creative','stack','campaign']}));
    if (['getQueue','itemDetail','listSubmissions'].includes(name)) apply(ApiQuery({ name:'page',required:false,type:Number }));
    if (name === 'politicalAds') { apply(ApiQuery({ name: 'show', required: false, enum: ['unchecked', 'political', 'all'] })); apply(ApiQuery({ name: 'page', required: false, type: Number })); }
    if (name === 'changeAudit') apply(ApiQuery({ name: 'offset', required: false, type: Number }));
    if (name === 'uploadDirect' || name === 'uploadPrepared') {
      const prepared = name === 'uploadPrepared';
      apply(ApiBody({ schema: prepared ? object({ files: array({ type: 'string', format: 'binary' }), manifest: str() }) : object({ file: { type: 'string', format: 'binary' } }) }));
      Reflect.defineMetadata('swagger/apiConsumes', ['multipart/form-data'], handler);
    }
    if (['getMedia', 'previewMedia', 'reviewMedia'].includes(name)) {
      for (const code of [200, 206]) apply(ApiResponse({ status: code, description: 'Binary media stream', content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }));
      apply(ApiResponse({ status: 416, description: 'Unsatisfiable byte range' }));
    } else {
      const data = responses[controller.name]?.[name];
      if (!data) throw new Error(`Missing API response contract for ${controller.name}.${name}`);
      const type = responseModel(data, `${controller.name.replace('Controller', '')}_${name}Response`);
      ApiExtraModels(type)(controller);
      apply(ApiResponse({ status: method === RequestMethod.POST ? 201 : 200, type }));
    }
    const errorType = responseModel(apiErrorSchema, 'AdsApiError', false);
    ApiExtraModels(errorType)(controller);
    for (const code of [400, 401, 403, 404, 409, 413, 422, 429, 500, 503]) apply(ApiResponse({ status: code, type: errorType, description: 'Sanitized API error' }));
  }
}
