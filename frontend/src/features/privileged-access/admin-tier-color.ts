/** The tag colour of an admin tier, as the Access tab shows it: TIER_0 red, TIER_1 orange, else blue. */
export function adminTierColor(tier: string | undefined): string {
  return tier === 'TIER_0' ? 'red' : tier === 'TIER_1' ? 'orange' : 'blue';
}
