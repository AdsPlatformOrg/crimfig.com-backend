import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { map } from 'rxjs';
import { ADS_ROLES_KEY } from './ads-staff-grants';

const PRIVATE_KEYS = new Set(['trustScore', 'trust_score', 'trafficRiskStatus', 'traffic_risk_status']);

export function withoutPrivateRisk(value: any): any {
  if (Array.isArray(value)) return value.map(withoutPrivateRisk);
  if (!value || typeof value !== 'object') return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !PRIVATE_KEYS.has(key)).map(([key, item]) => [key, withoutPrivateRisk(item)]));
}

/** PLAN-0190: fraud findings are for staff. Every route without a staff role drops them from its response. */
@Injectable()
export class PrivateRiskInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}
  intercept(context: ExecutionContext, next: CallHandler) {
    const roles = this.reflector.getAllAndOverride<string[]>(ADS_ROLES_KEY, [context.getHandler(), context.getClass()]);
    return roles?.length ? next.handle() : next.handle().pipe(map(withoutPrivateRisk));
  }
}
