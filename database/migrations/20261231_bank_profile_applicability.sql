-- Bank Profile & Automatic Circular Applicability (Co-operative Bank Edge)
CREATE TABLE IF NOT EXISTS bank_profile (
  id              INT PRIMARY KEY DEFAULT 1,
  bank_name       VARCHAR(255) NOT NULL DEFAULT 'Co-operative Bank',
  bank_type       VARCHAR(32)  NOT NULL DEFAULT 'UCB', -- UCB | DCCB | SCB | CREDIT_SOCIETY | NBFC
  ucb_tier        VARCHAR(16),                         -- TIER_1 | TIER_2 | TIER_3 | TIER_4 (for UCB)
  schedule_status VARCHAR(24)  NOT NULL DEFAULT 'NON_SCHEDULED', -- SCHEDULED | NON_SCHEDULED
  state_scope     VARCHAR(24)  NOT NULL DEFAULT 'SINGLE_STATE',  -- SINGLE_STATE | MULTI_STATE
  has_forex_ad    BOOLEAN      NOT NULL DEFAULT FALSE,
  updated_by      VARCHAR(120),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

INSERT INTO bank_profile (id, bank_name, bank_type, ucb_tier, schedule_status, state_scope)
VALUES (1, 'Nasikroad Deolali Vyapari Sahakari Bank Ltd.', 'UCB', 'TIER_2', 'NON_SCHEDULED', 'SINGLE_STATE')
ON CONFLICT (id) DO NOTHING;

-- Audit columns on circular for automatic applicability decisions
ALTER TABLE circular
  ADD COLUMN IF NOT EXISTS applicability_reason TEXT,
  ADD COLUMN IF NOT EXISTS applicability_source VARCHAR(16) DEFAULT 'MANUAL'; -- AUTO | MANUAL
