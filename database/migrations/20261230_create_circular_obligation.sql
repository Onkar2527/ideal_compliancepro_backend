-- Obligation Library (Option B)
-- Separates regulatory obligations (with exact paragraph/page citations) from operational compliance_task items.

CREATE TABLE IF NOT EXISTS circular_obligation (
  id                  SERIAL PRIMARY KEY,
  circular_id         INT NOT NULL REFERENCES circular(id) ON DELETE CASCADE,
  obligation_code     VARCHAR(100) UNIQUE,
  title               VARCHAR(255),
  obligation_text     TEXT NOT NULL,
  source_paragraph    VARCHAR(120),
  source_page         INT,
  source_excerpt      TEXT,
  citation_verified   BOOLEAN NOT NULL DEFAULT FALSE,
  department_header_id INT REFERENCES task_header(id) ON DELETE SET NULL,
  priority            VARCHAR(32) DEFAULT 'Medium',
  frequency           VARCHAR(64),
  deadline_text       VARCHAR(255),
  applicability_scope TEXT,
  requires_cbs_change BOOLEAN NOT NULL DEFAULT FALSE,
  verification_status VARCHAR(32) NOT NULL DEFAULT 'AI_EXTRACTED', -- AI_EXTRACTED | CO_VERIFIED | NEEDS_CLARIFICATION | SUPERSEDED
  verified_by         VARCHAR(120),
  verified_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_circular_obligation_circular_id ON circular_obligation(circular_id);
CREATE INDEX IF NOT EXISTS idx_circular_obligation_status ON circular_obligation(verification_status);
CREATE INDEX IF NOT EXISTS idx_circular_obligation_verified ON circular_obligation(citation_verified);
CREATE INDEX IF NOT EXISTS idx_circular_obligation_cbs ON circular_obligation(requires_cbs_change);

-- Non-breaking link from operational tasks back to the source regulatory obligation
ALTER TABLE compliance_task
  ADD COLUMN IF NOT EXISTS obligation_id INT REFERENCES circular_obligation(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_compliance_task_obligation_id ON compliance_task(obligation_id);
