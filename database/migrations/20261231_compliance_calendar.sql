-- Ready Compliance Calendar Templates (UCB, DCCB, Credit Society)
CREATE TABLE IF NOT EXISTS compliance_calendar_template (
  id              SERIAL PRIMARY KEY,
  template_code   VARCHAR(64) UNIQUE NOT NULL,
  title           VARCHAR(255) NOT NULL,
  authority       VARCHAR(64)  NOT NULL DEFAULT 'RBI',
  bank_types      VARCHAR(120) NOT NULL DEFAULT 'UCB', -- comma-separated: UCB,DCCB,CREDIT_SOCIETY,SCB
  ucb_tiers       VARCHAR(64)  DEFAULT 'TIER_1,TIER_2,TIER_3,TIER_4',
  department      VARCHAR(120) NOT NULL DEFAULT 'Compliance & Legal',
  frequency       VARCHAR(32)  NOT NULL DEFAULT 'MONTHLY', -- FORTNIGHTLY | MONTHLY | QUARTERLY | HALF_YEARLY | YEARLY
  due_day         INT          NOT NULL DEFAULT 10,      -- day of month (or offset day after period end)
  holiday_shift   VARCHAR(24)  NOT NULL DEFAULT 'NEXT_WORKING_DAY', -- NEXT_WORKING_DAY | PREVIOUS_WORKING_DAY
  notes           TEXT,
  is_active       BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cal_tpl_freq ON compliance_calendar_template(frequency);
CREATE INDEX IF NOT EXISTS idx_cal_tpl_active ON compliance_calendar_template(is_active);
