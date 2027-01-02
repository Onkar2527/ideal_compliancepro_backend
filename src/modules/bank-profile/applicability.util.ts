export type BankType = 'UCB' | 'DCCB' | 'SCB' | 'CREDIT_SOCIETY' | 'NBFC';
export type UcbTier = 'TIER_1' | 'TIER_2' | 'TIER_3' | 'TIER_4' | null;
export type ScheduleStatus = 'SCHEDULED' | 'NON_SCHEDULED';
export type StateScope = 'SINGLE_STATE' | 'MULTI_STATE';

export interface BankProfile {
  id: number;
  bank_name: string;
  bank_type: BankType;
  ucb_tier: UcbTier;
  schedule_status: ScheduleStatus;
  state_scope: StateScope;
  has_forex_ad: boolean;
  updated_by?: string | null;
  updated_at?: string;
}

export interface ApplicabilityResult {
  is_applicable: boolean;
  reason: string;
}

/**
 * Deterministic co-operative bank applicability rule engine.
 * Evaluates a circular's category, title, and authority against the institution's BankProfile.
 */
export function evaluateCircularApplicability(
  profile: BankProfile,
  circular: { category?: string | null; title?: string | null; authority_name?: string | null },
): ApplicabilityResult {
  const cat = String(circular.category || '').toLowerCase();
  const title = String(circular.title || '').toLowerCase();
  const auth = String(circular.authority_name || '').toLowerCase();
  const text = `${cat} ${title}`;

  const bankType = String(profile.bank_type || 'UCB').toUpperCase() as BankType;
  const ucbTier = profile.ucb_tier ? String(profile.ucb_tier).toUpperCase() : null;
  const isScheduled = String(profile.schedule_status || '').toUpperCase() === 'SCHEDULED';
  const isMultiState = String(profile.state_scope || '').toUpperCase() === 'MULTI_STATE';

  // 1. Universal rules (apply to all banks / all regulated entities)
  const isAllRegulated =
    cat.includes('all regulated entities') ||
    cat.includes('all banks') ||
    cat.includes('all payment system') ||
    cat.includes('all system participants') ||
    auth.includes('npci');

  // Explicit entity buckets
  const mentionsUcb =
    cat.includes('urban co-operative') ||
    cat.includes('urban cooperative') ||
    /\bucbs?\b/.test(text) ||
    cat.includes('primary (urban) co-operative');

  const mentionsRcbOrDccb =
    cat.includes('rural co-operative') ||
    cat.includes('rural cooperative') ||
    /\bdccbs?\b/.test(text) ||
    /\bstcbs?\b/.test(text) ||
    auth.includes('nabard');

  const mentionsScb =
    cat.includes('scheduled commercial bank') ||
    cat.includes('commercial bank') ||
    /\bscbs?\b/.test(text);

  const mentionsPaymentsBank = cat.includes('payments bank') || title.includes('(payments banks');
  const mentionsSfb = cat.includes('small finance bank') || title.includes('(small finance banks');
  const mentionsRrb = cat.includes('regional rural bank') || /\brrbs?\b/.test(text);
  const mentionsNbfc = cat.includes('non-banking financial') || /\bnbfcs?\b/.test(text) || cat.includes('housing finance');
  const mentionsAifi = cat.includes('all india financial institution') || cat.includes('all-india financial') || /\baifis?\b/.test(text);
  const mentionsCreditSociety =
    cat.includes('credit societ') ||
    cat.includes('multi-state co-operative societ') ||
    auth.includes('rcs') ||
    auth.includes('crcs');
  const mentionsForexAd =
    cat.includes('authorized dealer') ||
    cat.includes('authorised dealer') ||
    /\bad category[- ]?i\b/.test(text);

  // 2. If addressed universally to All Regulated Entities / All Banks
  if (isAllRegulated && !mentionsAifi) {
    if (bankType === 'CREDIT_SOCIETY' && (cat.includes('all banks') || cat.includes('all regulated entities'))) {
      return {
        is_applicable: false,
        reason: 'Issued for RBI-regulated banks; credit societies follow RCS/CRCS directions unless notified.',
      };
    }
    return {
      is_applicable: true,
      reason: `Applies to ${bankType === 'UCB' ? 'Urban Co-operative Banks' : bankType} (${circular.category || circular.authority_name || 'All Regulated Entities'}).`,
    };
  }

  // 3. Bank-type specific evaluation
  if (bankType === 'UCB') {
    if (mentionsUcb) {
      // Check UCB tier restriction if stated (e.g. "Tier 3 and Tier 4 UCBs", "Tier 1")
      const tierMatches = text.match(/tier[\s-]?([1-4])/g);
      if (tierMatches && tierMatches.length > 0 && ucbTier) {
        const currentTierNum = ucbTier.replace('TIER_', '');
        const allowedTiers = Array.from(new Set(tierMatches.map((m) => m.replace(/[^1-4]/g, ''))));
        if (!allowedTiers.includes(currentTierNum)) {
          return {
            is_applicable: false,
            reason: `UCB Tier ${allowedTiers.join('/')} only — your bank is Tier ${currentTierNum}.`,
          };
        }
      }

      // Check Scheduled-only UCB restriction
      if (/\bscheduled\s+(urban|primary|ucb)/.test(text) && !/\bnon[- ]scheduled\b/.test(text) && !isScheduled) {
        return {
          is_applicable: false,
          reason: 'Applies to Scheduled UCBs only — your bank is Non-Scheduled.',
        };
      }

      // Check Multi-State-only UCB restriction
      if (/\bmulti[- ]state\b/.test(text) && !/\bsingle[- ]state\b/.test(text) && !isMultiState) {
        return {
          is_applicable: false,
          reason: 'Applies to Multi-State UCBs only — your bank is Single-State.',
        };
      }

      return {
        is_applicable: true,
        reason: `Applicable to UCB${ucbTier ? ' (' + ucbTier.replace('_', ' ') + ')' : ''}.`,
      };
    }

    if (mentionsForexAd && profile.has_forex_ad) {
      return { is_applicable: true, reason: 'Applies to AD Category-I / Forex enabled banks.' };
    }

    if (mentionsRcbOrDccb && !mentionsUcb) {
      return { is_applicable: false, reason: 'Applies to Rural Co-operative Banks / DCCBs / NABARD only.' };
    }
    if (mentionsScb) {
      return { is_applicable: false, reason: 'Applies to Scheduled Commercial Banks (SCBs) only.' };
    }
    if (mentionsAifi) {
      return { is_applicable: false, reason: 'Applies to All-India Financial Institutions (AIFIs) only.' };
    }
    if (mentionsPaymentsBank) {
      return { is_applicable: false, reason: 'Applies to Payments Banks only.' };
    }
    if (mentionsSfb) {
      return { is_applicable: false, reason: 'Applies to Small Finance Banks only.' };
    }
    if (mentionsRrb) {
      return { is_applicable: false, reason: 'Applies to Regional Rural Banks (RRBs) only.' };
    }
    if (mentionsNbfc) {
      return { is_applicable: false, reason: 'Applies to NBFCs / HFCs only.' };
    }
    if (mentionsCreditSociety) {
      return { is_applicable: false, reason: 'Applies to Credit Societies (RCS/CRCS) only.' };
    }
    if (mentionsForexAd && !profile.has_forex_ad) {
      return { is_applicable: false, reason: 'Applies to Forex / AD Category-I banks only.' };
    }
  }

  if (bankType === 'DCCB') {
    if (mentionsRcbOrDccb) {
      return { is_applicable: true, reason: 'Applicable to DCCBs / Rural Co-operative Banks.' };
    }
    if (mentionsUcb || mentionsScb || mentionsAifi || mentionsPaymentsBank || mentionsSfb || mentionsRrb || mentionsNbfc) {
      return { is_applicable: false, reason: `Not applicable to DCCB (${circular.category || 'other entity type'}).` };
    }
  }

  if (bankType === 'CREDIT_SOCIETY') {
    if (mentionsCreditSociety) {
      return { is_applicable: true, reason: 'Applicable to Credit Societies (RCS/CRCS).' };
    }
    if (mentionsUcb || mentionsRcbOrDccb || mentionsScb || mentionsAifi || mentionsPaymentsBank || mentionsSfb || mentionsRrb || mentionsNbfc) {
      return { is_applicable: false, reason: `RBI banking-only circular (${circular.category || 'other entity type'}); not applicable to Credit Society.` };
    }
  }

  if (bankType === 'SCB') {
    if (mentionsScb) {
      return { is_applicable: true, reason: 'Applicable to Scheduled Commercial Banks.' };
    }
    if (mentionsUcb || mentionsRcbOrDccb || mentionsAifi || mentionsPaymentsBank || mentionsSfb || mentionsRrb || mentionsNbfc || mentionsCreditSociety) {
      return { is_applicable: false, reason: `Not applicable to Commercial Banks (${circular.category || 'other entity type'}).` };
    }
  }

  if (bankType === 'NBFC') {
    if (mentionsNbfc) {
      return { is_applicable: true, reason: 'Applicable to NBFCs / HFCs.' };
    }
    if (mentionsUcb || mentionsRcbOrDccb || mentionsScb || mentionsAifi || mentionsPaymentsBank || mentionsSfb || mentionsRrb || mentionsCreditSociety) {
      return { is_applicable: false, reason: `Not applicable to NBFCs (${circular.category || 'other entity type'}).` };
    }
  }

  // Fallback: keep applicable so nothing critical is accidentally hidden
  return {
    is_applicable: true,
    reason: 'General / unclassified circular — kept Applicable for CO/CCO verification.',
  };
}
