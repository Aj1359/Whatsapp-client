import { env } from '../config/env.js';

export function scopeToBrand(targetColOrAlias: string = 'org_id', brand: string = env.APP_BRAND): string {
  const safeBrand = brand === 'growthflow' ? 'growthflow' : 'reachflow';
  if (targetColOrAlias === 'o' || targetColOrAlias === 'organizations') {
    return `${targetColOrAlias}.brand = '${safeBrand}'`;
  }
  return `${targetColOrAlias} IN (SELECT id FROM organizations WHERE brand = '${safeBrand}')`;
}
