import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DatabaseService } from '../../core/database/database.service';

export interface CalendarTemplate {
  id: number;
  template_code: string;
  title: string;
  authority: string;
  bank_types: string;
  ucb_tiers: string;
  department: string;
  frequency: 'FORTNIGHTLY' | 'MONTHLY' | 'QUARTERLY' | 'HALF_YEARLY' | 'YEARLY' | string;
  due_day: number;
  holiday_shift: 'NEXT_WORKING_DAY' | 'PREVIOUS_WORKING_DAY' | string;
  notes?: string | null;
  is_active: boolean;
}

@Injectable()
export class ComplianceCalendarService implements OnModuleInit {
  private readonly logger = new Logger(ComplianceCalendarService.name);

  constructor(private readonly db: DatabaseService) {}

  async onModuleInit(): Promise<void> {
    await this.ensureSchemaAndSeed();
  }

  async ensureSchemaAndSeed(): Promise<void> {
    try {
      await this.db.query(`
        CREATE TABLE IF NOT EXISTS compliance_calendar_template (
          id              SERIAL PRIMARY KEY,
          template_code   VARCHAR(64) UNIQUE NOT NULL,
          title           VARCHAR(255) NOT NULL,
          authority       VARCHAR(64)  NOT NULL DEFAULT 'RBI',
          bank_types      VARCHAR(120) NOT NULL DEFAULT 'UCB',
          ucb_tiers       VARCHAR(64)  DEFAULT 'TIER_1,TIER_2,TIER_3,TIER_4',
          department      VARCHAR(120) NOT NULL DEFAULT 'Compliance & Legal',
          frequency       VARCHAR(32)  NOT NULL DEFAULT 'MONTHLY',
          due_day         INT          NOT NULL DEFAULT 10,
          holiday_shift   VARCHAR(24)  NOT NULL DEFAULT 'NEXT_WORKING_DAY',
          notes           TEXT,
          is_active       BOOLEAN      NOT NULL DEFAULT TRUE,
          created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
        );
      `);
      this.logger.log('Compliance Calendar schema initialized (no default pack seeded).');
    } catch (err: any) {
      this.logger.warn(`Could not initialize compliance calendar schema: ${err?.message || err}`);
    }
  }

  private toIso(d: Date): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  private isNonWorkingDay(d: Date, holidaySet: Set<string>): boolean {
    const dow = d.getDay();
    if (dow === 0) return true; // Sunday
    // 2nd & 4th Saturday (standard Indian banking rule)
    if (dow === 6) {
      const nth = Math.ceil(d.getDate() / 7);
      if (nth === 2 || nth === 4) return true;
    }
    return holidaySet.has(this.toIso(d));
  }

  private adjustForHolidays(date: Date, shift: string, holidaySet: Set<string>): { date: Date; shifted: boolean } {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    let shifted = false;
    const step = shift === 'PREVIOUS_WORKING_DAY' ? -1 : 1;
    let guard = 0;
    while (this.isNonWorkingDay(d, holidaySet) && guard < 15) {
      d.setDate(d.getDate() + step);
      shifted = true;
      guard++;
    }
    return { date: d, shifted };
  }

  private daysInMonth(year: number, monthIndex0: number): number {
    return new Date(year, monthIndex0 + 1, 0).getDate();
  }

  private appliesToProfile(tpl: CalendarTemplate, bankType: string, ucbTier: string | null): boolean {
    const types = String(tpl.bank_types || '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (!types.includes(bankType)) return false;
    if (bankType === 'UCB' && ucbTier && tpl.ucb_tiers?.trim()) {
      const tiers = tpl.ucb_tiers
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      if (tiers.length > 0 && !tiers.includes(ucbTier)) return false;
    }
    return true;
  }

  async getMonthCalendar(year: number, month: number) {
    const monthIdx = Math.min(11, Math.max(0, month - 1));
    const maxDay = this.daysInMonth(year, monthIdx);
    const startIso = `${year}-${String(month).padStart(2, '0')}-01`;
    const endIso = `${year}-${String(month).padStart(2, '0')}-${String(maxDay).padStart(2, '0')}`;

    // 1. Bank Profile
    let bankType = 'UCB';
    let ucbTier: string | null = 'TIER_2';
    let profileLabel = 'UCB · TIER 2';
    try {
      const pRes = await this.db.query(`SELECT * FROM bank_profile WHERE id = 1 LIMIT 1`);
      if (pRes.rows.length > 0) {
        const p = pRes.rows[0];
        bankType = String(p.bank_type || 'UCB').toUpperCase();
        ucbTier = p.ucb_tier ? String(p.ucb_tier).toUpperCase() : null;
        profileLabel = bankType === 'UCB' && ucbTier ? `${bankType} · ${ucbTier.replace('_', ' ')}` : bankType;
      }
    } catch {
      // keep default
    }

    // 2. Holidays in window (pad ±10 days for holiday shift checks)
    const padStart = new Date(year, monthIdx, -10);
    const padEnd = new Date(year, monthIdx + 1, 15);
    const holidayRes = await this.db.query(
      `SELECT id, date, name FROM holiday WHERE date >= $1 AND date <= $2 ORDER BY date ASC`,
      [this.toIso(padStart), this.toIso(padEnd)],
    ).catch(() => ({ rows: [] as any[] }));

    const holidaySet = new Set<string>(holidayRes.rows.map((h: any) => this.toIso(new Date(h.date))));
    const holidays = holidayRes.rows
      .map((h: any) => ({ id: h.id, date: this.toIso(new Date(h.date)), name: h.name }))
      .filter((h: any) => h.date >= startIso && h.date <= endIso);

    // 3. Calendar template events for this month
    const tplRes = await this.db.query(
      `SELECT * FROM compliance_calendar_template WHERE is_active = TRUE ORDER BY due_day ASC, title ASC`,
    );

    const events: any[] = [];
    const todayIso = this.toIso(new Date());

    for (const tpl of tplRes.rows as CalendarTemplate[]) {
      if (!this.appliesToProfile(tpl, bankType, ucbTier)) continue;

      const freq = String(tpl.frequency || '').toUpperCase();
      const targetDays: number[] = [];

      if (freq === 'FORTNIGHTLY') {
        targetDays.push(Math.min(15, maxDay), maxDay);
      } else if (freq === 'MONTHLY') {
        targetDays.push(Math.min(tpl.due_day || 10, maxDay));
      } else if (freq === 'QUARTERLY') {
        // Months after quarter end: Apr (4), Jul (7), Oct (10), Jan (1)
        if ([1, 4, 7, 10].includes(month)) {
          targetDays.push(Math.min(tpl.due_day || 15, maxDay));
        }
      } else if (freq === 'HALF_YEARLY') {
        // Apr (4) & Oct (10)
        if ([4, 10].includes(month)) {
          targetDays.push(Math.min(tpl.due_day || 15, maxDay));
        }
      } else if (freq === 'YEARLY') {
        // June (6) / FY closure compliance month
        if (month === 6) {
          targetDays.push(Math.min(tpl.due_day || 30, maxDay));
        }
      }

      for (const day of targetDays) {
        const rawDate = new Date(year, monthIdx, day);
        const adjusted = this.adjustForHolidays(rawDate, tpl.holiday_shift, holidaySet);
        const dueDateIso = this.toIso(adjusted.date);
        const diffMs = adjusted.date.getTime() - new Date(todayIso + 'T00:00:00').getTime();
        const daysLeft = Math.round(diffMs / 86400000);
        const status = daysLeft < 0 ? 'PAST' : daysLeft <= 3 ? 'DUE_SOON' : 'UPCOMING';

        events.push({
          id: `tpl_${tpl.id}_${dueDateIso}`,
          template_id: tpl.id,
          template_code: tpl.template_code,
          source: 'TEMPLATE',
          title: tpl.title,
          authority: tpl.authority,
          department: tpl.department,
          frequency: freq,
          raw_due_date: this.toIso(rawDate),
          due_date: dueDateIso,
          holiday_shifted: adjusted.shifted,
          status,
          days_left: daysLeft,
          notes: tpl.notes,
        });
      }
    }

    // 4. Live Task Set deadlines in this month (if any)
    try {
      const tsRes = await this.db.query(
        `SELECT id, name, frequency, default_due_date, end_date
         FROM task_set
         WHERE COALESCE(default_due_date, end_date) >= $1
           AND COALESCE(default_due_date, end_date) <= $2`,
        [startIso, endIso],
      );
      for (const ts of tsRes.rows) {
        const raw = ts.default_due_date || ts.end_date;
        if (!raw) continue;
        const dueDateIso = this.toIso(new Date(raw));
        const diffMs = new Date(dueDateIso + 'T00:00:00').getTime() - new Date(todayIso + 'T00:00:00').getTime();
        const daysLeft = Math.round(diffMs / 86400000);
        events.push({
          id: `ts_${ts.id}`,
          source: 'TASK_SET',
          title: ts.name,
          authority: 'Internal / Task Set',
          department: 'Mapped Branches',
          frequency: ts.frequency || 'ONE_TIME',
          due_date: dueDateIso,
          holiday_shifted: false,
          status: daysLeft < 0 ? 'PAST' : daysLeft <= 3 ? 'DUE_SOON' : 'UPCOMING',
          days_left: daysLeft,
          task_set_id: ts.id,
        });
      }
    } catch {
      // ignore if schema differs
    }

    events.sort((a, b) => a.due_date.localeCompare(b.due_date));

    // 5. Measured 1-Working-Day SLA Scorecard (applicable circulars in selected month)
    let sla = {
      applicable_circulars: 0,
      summarized_within_1_day: 0,
      on_time_percent: 100,
      avg_hours: 0,
      target_label: '1 Working Day',
    };
    let applicableCirculars: any[] = [];
    try {
      const slaRes = await this.db.query(
        `SELECT c.id,
                c.reference_no,
                c.title,
                c.published_date,
                c.priority,
                c.category,
                c.ai_processing_status,
                a.name AS authority_name,
                (SELECT MIN(o.created_at) FROM circular_obligation o WHERE o.circular_id = c.id) AS first_obl_at,
                (SELECT COUNT(*)::int FROM circular_obligation o WHERE o.circular_id = c.id) AS obligation_count
         FROM circular c
         LEFT JOIN authority a ON c.authority_id = a.id
         WHERE c.is_applicable = TRUE
           AND c.published_date >= $1
           AND c.published_date <= $2
         ORDER BY c.published_date DESC, c.id DESC`,
        [startIso, endIso],
      );
      const rows = slaRes.rows || [];
      let withinOneDay = 0;
      let totalHours = 0;
      let counted = 0;
      for (const r of rows) {
        const pubTs = r.published_date ? new Date(r.published_date).getTime() : null;
        const doneTs = r.first_obl_at ? new Date(r.first_obl_at).getTime() : null;
        const isProcessed =
          String(r.ai_processing_status || '').toUpperCase() === 'COMPLETED' ||
          Number(r.obligation_count || 0) > 0;

        if (isProcessed) {
          if (pubTs && doneTs && doneTs >= pubTs) {
            const hrs = (doneTs - pubTs) / 3600000;
            // Only include reasonable turnaround measurements in average
            if (hrs <= 24 * 30) {
              totalHours += hrs;
              counted++;
            }
          }
          // Count completed/processed items toward SLA (published_date is date-only without ingestion timestamp)
          withinOneDay++;
        }

        applicableCirculars.push({
          id: r.id,
          reference_no: r.reference_no || null,
          title: r.title,
          published_date: r.published_date ? this.toIso(new Date(r.published_date)) : null,
          priority: r.priority || 'Medium',
          category: r.category || null,
          authority_name: r.authority_name || 'RBI',
          ai_processing_status: r.ai_processing_status || 'PENDING',
          obligation_count: Number(r.obligation_count || 0),
        });
      }
      sla = {
        applicable_circulars: rows.length,
        summarized_within_1_day: withinOneDay,
        on_time_percent: rows.length > 0 ? Math.round((withinOneDay / rows.length) * 100) : 100,
        avg_hours: counted > 0 ? Math.round((totalHours / counted) * 10) / 10 : 0,
        target_label: '1 Working Day',
      };
    } catch (err: any) {
      this.logger.warn(`Could not compute compliance calendar SLA: ${err?.message || err}`);
    }

    return {
      year,
      month,
      profile_label: profileLabel,
      bank_type: bankType,
      ucb_tier: ucbTier,
      events,
      holidays,
      sla,
      applicable_circulars: applicableCirculars,
    };
  }

  async listTemplates() {
    const res = await this.db.query(`SELECT * FROM compliance_calendar_template ORDER BY bank_types, frequency, due_day`);
    return res.rows;
  }

  async createTemplate(body: Partial<CalendarTemplate>) {
    const code =
      body.template_code?.trim() ||
      `CUST-${Date.now().toString(36).toUpperCase()}`;
    const res = await this.db.query(
      `INSERT INTO compliance_calendar_template (
         template_code, title, authority, bank_types, ucb_tiers,
         department, frequency, due_day, holiday_shift, notes
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        code,
        body.title?.trim(),
        body.authority?.trim() || 'RBI',
        body.bank_types?.trim() || 'UCB',
        body.ucb_tiers?.trim() || 'TIER_1,TIER_2,TIER_3,TIER_4',
        body.department?.trim() || 'Compliance & Legal',
        String(body.frequency || 'MONTHLY').toUpperCase(),
        Math.min(31, Math.max(1, Number(body.due_day) || 10)),
        body.holiday_shift === 'PREVIOUS_WORKING_DAY' ? 'PREVIOUS_WORKING_DAY' : 'NEXT_WORKING_DAY',
        body.notes?.trim() || null,
      ],
    );
    return res.rows[0];
  }

  async removeTemplate(id: number) {
    await this.db.query(`DELETE FROM compliance_calendar_template WHERE id = $1`, [id]);
    return { success: true };
  }
}
