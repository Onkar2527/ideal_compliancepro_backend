import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DatabaseService } from '../../core/database/database.service';
import { BankProfile, evaluateCircularApplicability } from './applicability.util';

@Injectable()
export class BankProfileService implements OnModuleInit {
  private readonly logger = new Logger(BankProfileService.name);

  constructor(private readonly db: DatabaseService) {}

  async onModuleInit(): Promise<void> {
    await this.ensureSchema();
  }

  async ensureSchema(): Promise<void> {
    try {
      await this.db.query(`
        CREATE TABLE IF NOT EXISTS bank_profile (
          id              INT PRIMARY KEY DEFAULT 1,
          bank_name       VARCHAR(255) NOT NULL DEFAULT 'Co-operative Bank',
          bank_type       VARCHAR(32)  NOT NULL DEFAULT 'UCB',
          ucb_tier        VARCHAR(16),
          schedule_status VARCHAR(24)  NOT NULL DEFAULT 'NON_SCHEDULED',
          state_scope     VARCHAR(24)  NOT NULL DEFAULT 'SINGLE_STATE',
          has_forex_ad    BOOLEAN      NOT NULL DEFAULT FALSE,
          updated_by      VARCHAR(120),
          updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
        );
      `);
      await this.db.query(`
        INSERT INTO bank_profile (id, bank_name, bank_type, ucb_tier, schedule_status, state_scope)
        VALUES (1, 'Nasikroad Deolali Vyapari Sahakari Bank Ltd.', 'UCB', 'TIER_2', 'NON_SCHEDULED', 'SINGLE_STATE')
        ON CONFLICT (id) DO NOTHING;
      `);
      await this.db.query(`ALTER TABLE circular ADD COLUMN IF NOT EXISTS applicability_reason TEXT;`);
      await this.db.query(`ALTER TABLE circular ADD COLUMN IF NOT EXISTS applicability_source VARCHAR(16) DEFAULT 'MANUAL';`);
      this.logger.log('Bank Profile & applicability schema verified.');
    } catch (err: any) {
      this.logger.warn(`Could not auto-verify bank_profile schema: ${err?.message || err}`);
    }
  }

  async getProfile(): Promise<BankProfile> {
    const res = await this.db.query(`SELECT * FROM bank_profile WHERE id = 1 LIMIT 1`);
    if (res.rows.length > 0) return res.rows[0];
    return {
      id: 1,
      bank_name: 'Co-operative Bank',
      bank_type: (process.env.BANK_TYPE as any) || 'UCB',
      ucb_tier: (process.env.UCB_TIER as any) || 'TIER_2',
      schedule_status: (process.env.SCHEDULE_STATUS as any) || 'NON_SCHEDULED',
      state_scope: (process.env.STATE_SCOPE as any) || 'SINGLE_STATE',
      has_forex_ad: process.env.HAS_FOREX_AD === 'true',
    };
  }

  async updateProfile(payload: Partial<BankProfile>, updatedBy: string): Promise<BankProfile> {
    const current = await this.getProfile();
    const bankType = String(payload.bank_type || current.bank_type || 'UCB').toUpperCase();
    const ucbTier = bankType === 'UCB' ? (payload.ucb_tier ?? current.ucb_tier ?? 'TIER_2') : null;
    const res = await this.db.query(
      `INSERT INTO bank_profile (id, bank_name, bank_type, ucb_tier, schedule_status, state_scope, has_forex_ad, updated_by, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (id) DO UPDATE SET
         bank_name = EXCLUDED.bank_name,
         bank_type = EXCLUDED.bank_type,
         ucb_tier = EXCLUDED.ucb_tier,
         schedule_status = EXCLUDED.schedule_status,
         state_scope = EXCLUDED.state_scope,
         has_forex_ad = EXCLUDED.has_forex_ad,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()
       RETURNING *`,
      [
        payload.bank_name?.trim() || current.bank_name,
        bankType,
        ucbTier,
        String(payload.schedule_status || current.schedule_status || 'NON_SCHEDULED').toUpperCase(),
        String(payload.state_scope || current.state_scope || 'SINGLE_STATE').toUpperCase(),
        payload.has_forex_ad !== undefined ? Boolean(payload.has_forex_ad) : Boolean(current.has_forex_ad),
        updatedBy || 'Admin',
      ],
    );
    return res.rows[0];
  }

  /**
   * Re-evaluate all circulars against the active Bank Profile.
   * When force=false, respects circulars explicitly toggled manually (applicability_source='MANUAL_LOCK').
   */
  async applyApplicabilityToAll(force = true) {
    const profile = await this.getProfile();
    const circRes = await this.db.query(`
      SELECT c.id, c.title, c.category, c.is_applicable, c.applicability_source, a.name AS authority_name
      FROM circular c
      LEFT JOIN authority a ON a.id = c.authority_id
      ORDER BY c.id ASC
    `);

    let applicableCount = 0;
    let notApplicableCount = 0;
    let updatedCount = 0;

    for (const c of circRes.rows) {
      if (!force && c.applicability_source === 'MANUAL_LOCK') continue;

      const result = evaluateCircularApplicability(profile, {
        category: c.category,
        title: c.title,
        authority_name: c.authority_name,
      });

      if (result.is_applicable) applicableCount++;
      else notApplicableCount++;

      await this.db.query(
        `UPDATE circular
         SET is_applicable = $1,
             applicability_reason = $2,
             applicability_source = 'AUTO'
         WHERE id = $3`,
        [result.is_applicable, result.reason, c.id],
      );
      updatedCount++;
    }

    return {
      profile,
      total: circRes.rows.length,
      updated: updatedCount,
      applicable: applicableCount,
      not_applicable: notApplicableCount,
    };
  }
}
