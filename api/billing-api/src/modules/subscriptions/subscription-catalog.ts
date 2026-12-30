export interface PlanDefinition {
  id: string;
  name: string;
  appSlug: string;
  /** On sale. Set to true only when the app is running and gives buyers every listed feature. */
  available: boolean;
  monthlyUsd: number;
  annualUsd: number;
  features: string[];
}

export const APP_PLANS: Record<string, PlanDefinition[]> = {
  chat: [
    { id: 'chat_pro', name: 'Chat Pro', appSlug: 'chat', available: false, monthlyUsd: 5, annualUsd: 50, features: ['Unlimited storage', 'HD video calls', 'Custom themes'] },
    { id: 'chat_business', name: 'Chat Enterprise', appSlug: 'chat', available: false, monthlyUsd: 15, annualUsd: 150, features: ['Admin compliance', 'Data export', 'Dedicated support'] },
  ],
  stream: [
    { id: 'stream_creator', name: 'Stream Creator', appSlug: 'stream', available: false, monthlyUsd: 12, annualUsd: 120, features: ['1080p60 streaming', 'Custom RTMP', 'VOD archiving'] },
  ],
  reels: [
    { id: 'reels_pro', name: 'Reels Creator+', appSlug: 'reels', available: false, monthlyUsd: 8, annualUsd: 80, features: ['Priority algorithm boost', 'Exclusive badges', 'Creator analytics'] },
  ],
  ads: [
    { id: 'ads_starter', name: 'Advertiser Pro', appSlug: 'ads', available: false, monthlyUsd: 20, annualUsd: 200, features: ['Advanced demographic targeting', 'Conversion API', 'Dedicated account manager'] },
  ],
};

