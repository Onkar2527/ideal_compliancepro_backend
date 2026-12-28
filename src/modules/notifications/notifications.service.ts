import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../../core/database/database.service';
import { EmailService } from '../../core/email/email.service';
import { OnEvent } from '@nestjs/event-emitter';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private createdByColumnEnsured = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly emailService: EmailService
  ) { }

  private async ensureCreatedByColumn(): Promise<void> {
    if (this.createdByColumnEnsured) return;
    await this.db.query(`ALTER TABLE notification ADD COLUMN IF NOT EXISTS created_by VARCHAR(255);`).catch(() => {});
    this.createdByColumnEnsured = true;
  }

  /**
   * Fetch notifications for a given authenticated user.
   * - ADMIN / CO / CCO  → role-level notifications (branch_id IS NULL)
   * - Branch users      → notifications scoped to their branch_id
   */
  async getNotificationsForUser(userId: string, role: string, branchId: number | null) {
    await this.ensureCreatedByColumn();
    let query: string;
    let args: any[];

    if (role === 'ADMIN') {
      query = `
        SELECT * FROM notification
        WHERE (created_by IS NULL OR created_by != $1)
        ORDER BY created_at DESC
        LIMIT 50
      `;
      args = [userId];
    } else if (['CO', 'CCO'].includes(role)) {
      query = `
        SELECT * FROM notification
        WHERE (branch_id IS NULL OR user_id = $1)
          AND (created_by IS NULL OR created_by != $1)
        ORDER BY created_at DESC
        LIMIT 50
      `;
      args = [userId];
    } else {
      query = `
        SELECT * FROM notification
        WHERE (branch_id = $1 OR branch_id IS NULL OR user_id = $2)
          AND (created_by IS NULL OR created_by != $2)
        ORDER BY created_at DESC
        LIMIT 50
      `;
      args = [branchId, userId];
    }

    const result = await this.db.query(query, args).catch(async () => {
      // Fallback in case created_by column does not exist yet
      if (role === 'ADMIN') {
        return this.db.query(`SELECT * FROM notification ORDER BY created_at DESC LIMIT 50`, []);
      } else if (['CO', 'CCO'].includes(role)) {
        return this.db.query(`SELECT * FROM notification WHERE branch_id IS NULL OR user_id = $1 ORDER BY created_at DESC LIMIT 50`, [userId]);
      } else {
        return this.db.query(`SELECT * FROM notification WHERE branch_id = $1 OR branch_id IS NULL OR user_id = $2 ORDER BY created_at DESC LIMIT 50`, [branchId, userId]);
      }
    });
    return result.rows;
  }

  async createCustomNotification(data: {
    branchId?: number | null;
    userId?: string | null;
    title: string;
    message: string;
    createdBy?: string | null;
  }) {
    let targetUserId: string | null = null;
    if (data.userId) {
      try {
        const uRes = await this.db.query('SELECT id FROM users WHERE id = $1', [String(data.userId)]);
        if (uRes.rows.length > 0) {
          targetUserId = uRes.rows[0].id;
        }
      } catch (err) {
        this.logger.warn(`Could not verify user_id: ${data.userId}`);
      }
    }

    let targetBranchId: number | null = null;
    if (data.branchId) {
      try {
        const bRes = await this.db.query('SELECT id FROM branch_dept WHERE id = $1', [Number(data.branchId)]);
        if (bRes.rows.length > 0) {
          targetBranchId = bRes.rows[0].id;
        }
      } catch (err) {
        this.logger.warn(`Could not verify branch_id: ${data.branchId}`);
      }
    }

    // Ensure created_by column exists
    await this.ensureCreatedByColumn();

    const query = `
      INSERT INTO notification (branch_id, user_id, title, message, created_by)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `;
    const result = await this.db.query(query, [
      targetBranchId,
      targetUserId,
      data.title,
      data.message,
      data.createdBy ? String(data.createdBy) : null
    ]);

    return result.rows[0];
  }

  async markAsRead(id: number) {
    const query = `UPDATE notification SET is_read = true WHERE id = $1 RETURNING *`;
    const result = await this.db.query(query, [id]);
    return result.rows[0];
  }

  async markAllAsReadForUser(userId: string, role: string, branchId: number | null) {
    let query: string;
    let args: any[];

    if (role === 'ADMIN') {
      query = `
        UPDATE notification 
        SET is_read = true 
        WHERE is_read = false
      `;
      args = [];
    } else if (['CO', 'CCO'].includes(role)) {
      query = `
        UPDATE notification 
        SET is_read = true 
        WHERE (branch_id IS NULL OR user_id = $1) AND is_read = false
      `;
      args = [userId];
    } else {
      query = `
        UPDATE notification 
        SET is_read = true 
        WHERE (branch_id = $1 OR branch_id IS NULL OR user_id = $2) AND is_read = false
      `;
      args = [branchId, userId];
    }

    await this.db.query(query, args);
    return { success: true };
  }

  private buildEmailHtml(title: string, message: string, details?: { label: string; value: string }[]): string {
    const rowsHtml = (details || []).map(d => `
      <tr>
        <td width="35%" style="font-weight: 600; color: #4a5568; padding: 8px 10px; border-bottom: 1px solid #edf2f7;">${d.label}:</td>
        <td style="color: #2d3748; padding: 8px 10px; border-bottom: 1px solid #edf2f7;">${d.value}</td>
      </tr>
    `).join('');

    const tableHtml = details && details.length > 0 ? `
      <table border="0" cellpadding="0" cellspacing="0" width="100%" style="border-collapse: collapse; margin: 20px 0; background-color: #f8fafc; border-left: 4px solid #0e52a4; border-radius: 4px;">
        ${rowsHtml}
      </table>
    ` : '';

    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>${title}</title>
      </head>
      <body style="margin: 0; padding: 0; background-color: #f4f6f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #1e293b;">
        <table border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color: #f4f6f9; padding: 30px 10px;">
          <tr>
            <td align="center">
              <table border="0" cellpadding="0" cellspacing="0" width="580" style="max-width: 580px; width: 100%; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.06); border: 1px solid #e2e8f0;">
                
                <!-- Header -->
                <tr>
                  <td style="background: linear-gradient(135deg, #0e52a4 0%, #1e3a8a 100%); padding: 28px 30px; text-align: center;">
                    <h1 style="margin: 0; color: #ffffff; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">Compliance Pro</h1>
                    <p style="margin: 4px 0 0 0; color: #93c5fd; font-size: 12px; font-weight: 600; letter-spacing: 0.8px; text-transform: uppercase;">Compliance Management System</p>
                  </td>
                </tr>

                <!-- Content Area -->
                <tr>
                  <td style="padding: 32px 30px;">
                    <h2 style="margin: 0 0 14px 0; color: #0f172a; font-size: 19px; font-weight: 700;">${title}</h2>
                    <p style="margin: 0 0 16px 0; color: #475569; font-size: 15px; line-height: 1.6;">
                      ${message}
                    </p>

                    ${tableHtml}

                    <p style="margin: 24px 0 0 0; color: #475569; font-size: 14px;">
                      Please log in to the <strong>Compliance Pro</strong> portal to view details and complete the compliance tasks.
                    </p>
                  </td>
                </tr>

                <!-- Footer -->
                <tr>
                  <td style="background-color: #f8fafc; padding: 20px 30px; text-align: center; border-top: 1px solid #e2e8f0;">
                    <p style="margin: 0; font-size: 13px; font-weight: 600; color: #475569;">Compliance Pro Notifications</p>
                    <p style="margin: 4px 0 0 0; font-size: 12px; color: #94a3b8; line-height: 1.4;">
                      This is an automated system notification. Please do not reply directly to this email.
                    </p>
                  </td>
                </tr>

              </table>
            </td>
          </tr>
        </table>
      </body>
      </html>
    `;
  }

  @OnEvent('assignment.updated')
  async handleAssignmentUpdatedEvent(payload: {
    assignmentId: number;
    status: string;
    branchId: number;
    taskSetName: string;
    previousStatus?: string;
    dueDate?: string;
  }) {
    this.logger.log(`Assignment ${payload.assignmentId} updated to ${payload.status} (previous: ${payload.previousStatus})`);

    // 1. When Compliance Starts / New Assignment is created:
    // Send in-app notification & emails to CO, CCO, and Department/Branch Head (NOT to sub-departments)
    if (payload.status === 'NEW_ASSIGNMENT') {
      const title = 'Compliance Assignment Started';
      const message = `New compliance assignment for "${payload.taskSetName}" has been initiated.`;
      const emailSubject = `[Compliance Started] ${payload.taskSetName}`;

      try {
        // Fetch branch info & check if it has a parent department
        const branchRes = await this.db.query(
          `SELECT id, name, parent_id FROM branch_dept WHERE id = $1`,
          [payload.branchId]
        );
        const branchInfo = branchRes.rows[0];
        const branchName = branchInfo?.name || 'Department / Branch';

        // Target Head Branch/Department ID (if sub-department, use parent_id so only head receives it)
        const headBranchId = branchInfo?.parent_id ? branchInfo.parent_id : payload.branchId;

        // In-App Notifications:
        // A) For the Department/Branch Head
        await this.db.query(
          `INSERT INTO notification (branch_id, title, message) VALUES ($1, $2, $3)`,
          [headBranchId, title, message]
        );

        // B) Role-level for CO & CCO
        await this.db.query(
          `INSERT INTO notification (title, message) VALUES ($1, $2)`,
          [title, message]
        );

        // Emails to: CO, CCO, and Department/Branch Head (NOT sub-departments)
        const coCcoUsers = await this.db.query(
          `SELECT email FROM users WHERE role IN ('CO', 'CCO', 'ADMIN') AND email IS NOT NULL AND is_active = true`
        );

        const headUsers = await this.db.query(
          `SELECT email FROM users WHERE branch_id = $1 AND role = 'BRANCH_USER' AND email IS NOT NULL AND is_active = true`,
          [headBranchId]
        );

        const recipientEmails = Array.from(
          new Set([
            ...coCcoUsers.rows.map((r: any) => r.email),
            ...headUsers.rows.map((r: any) => r.email)
          ])
        ).filter(Boolean);

        const emailHtml = this.buildEmailHtml(title, message, [
          { label: 'Task Set', value: payload.taskSetName },
          { label: 'Department / Branch', value: branchName },
          { label: 'Status', value: 'Started / In Progress' }
        ]);

        for (const email of recipientEmails) {
          this.emailService.sendMail(
            email,
            emailSubject,
            message,
            emailHtml
          ).catch(err => this.logger.error(`Failed to send compliance start email to ${email}`, err));
        }
      } catch (error) {
        this.logger.error('Error handling NEW_ASSIGNMENT notification/email', error);
      }
      return;
    }

    let title = '';
    let message = '';
    let emailSubject = '';
    let targetRoles: string[] = [];

    if (payload.status === 'REVIEW_PENDING') {
      title = 'Assignment Submitted for Review';
      message = `Branch submitted assignment for "${payload.taskSetName}". Waiting for CO review.`;
      emailSubject = `[Action Required] Assignment submitted for ${payload.taskSetName}`;
      targetRoles = ['ADMIN', 'CO', 'CCO'];
    } else if (payload.status === 'ESCALATED_TO_CCO') {
      title = 'Assignment Escalated to CCO';
      message = `Assignment for "${payload.taskSetName}" has been escalated to CCO for final review.`;
      emailSubject = `[Escalation] Assignment escalated to CCO - ${payload.taskSetName}`;
      targetRoles = ['ADMIN', 'CCO'];
    } else if (payload.status === 'COMPLETED') {
      title = 'Assignment Approved & Completed';
      message = `Your assignment for "${payload.taskSetName}" was approved and marked as Completed.`;
      emailSubject = `[Approved] ${payload.taskSetName}`;
    } else if (payload.status === 'In_Progress') {
      title = 'Timeline Approved';
      message = `The proposed due dates/timeline for assignment "${payload.taskSetName}" has been approved. You can now start submitting compliance checklist items.`;
      emailSubject = `[Timeline Approved] ${payload.taskSetName}`;
    } else {
      return; // Not a status we notify for
    }

    try {
      if (payload.status === 'REVIEW_PENDING' || payload.status === 'ESCALATED_TO_CCO') {
        // Store as role-level notification (branch_id = NULL so CO/CCO/ADMIN bell picks it up)
        await this.db.query(
          `INSERT INTO notification (title, message) VALUES ($1, $2)`,
          [title, message],
        );

        // Email targeted active users based on the list
        const usersResult = await this.db.query(
          `SELECT email FROM users WHERE role = ANY($1) AND email IS NOT NULL AND is_active = true`,
          [targetRoles],
        );
        for (const row of usersResult.rows) {
          this.emailService.sendMail(
            row.email,
            emailSubject,
            message,
            this.buildEmailHtml(title, message, [{ label: 'Task Set', value: payload.taskSetName }])
          ).catch(err => this.logger.error(`Failed to send email to ${row.email}`, err));
        }
      } else {
        const branchId = payload.branchId || (payload as any).branch_id || null;
        // Resolve parent branch if sub-department
        const branchRes = await this.db.query(`SELECT parent_id FROM branch_dept WHERE id = $1`, [branchId]);
        const headBranchId = branchRes.rows[0]?.parent_id || branchId;

        // COMPLETED / In_Progress: notify the branch head
        await this.db.query(
          `INSERT INTO notification (branch_id, title, message) VALUES ($1, $2, $3)`,
          [headBranchId, title, message],
        );

        // Email active head users of that branch
        const usersResult = await this.db.query(
          `SELECT email FROM users WHERE branch_id = $1 AND role = 'BRANCH_USER' AND email IS NOT NULL AND is_active = true`,
          [headBranchId],
        );
        for (const row of usersResult.rows) {
          this.emailService.sendMail(
            row.email,
            emailSubject,
            message,
            this.buildEmailHtml(title, message, [{ label: 'Task Set', value: payload.taskSetName }])
          ).catch(err => this.logger.error(`Failed to send email to ${row.email}`, err));
        }
      }

      // If CCO approved/completed an escalated assignment, also notify CO and ADMIN
      if (payload.status === 'COMPLETED' && payload.previousStatus === 'ESCALATED_TO_CCO') {
        const coTitle = 'Assignment Approved by CCO';
        const coMessage = `Chief Compliance Officer has approved the escalated assignment "${payload.taskSetName}".`;
        const coEmailSubject = `[Approved] CCO approved escalated assignment: ${payload.taskSetName}`;

        await this.db.query(
          `INSERT INTO notification (title, message) VALUES ($1, $2)`,
          [coTitle, coMessage],
        );

        const coUsersResult = await this.db.query(
          `SELECT email FROM users WHERE role IN ('ADMIN', 'CO') AND email IS NOT NULL AND is_active = true`
        );
        for (const row of coUsersResult.rows) {
          this.emailService.sendMail(
            row.email,
            coEmailSubject,
            coMessage,
            this.buildEmailHtml(coTitle, coMessage, [{ label: 'Task Set', value: payload.taskSetName }])
          ).catch(err => this.logger.error(`Failed to send CCO approval email to CO ${row.email}`, err));
        }
      }
    } catch (error) {
      this.logger.error('Error handling assignment update notification', error);
    }
  }

  // Dedicated handler for task delegation to sub-department
  @OnEvent('task.delegated')
  async handleTaskDelegatedEvent(payload: {
    assignmentId: number;
    assignmentTaskId: number;
    branchId: number;
    subDeptId: number;
    subDeptName: string;
    taskSetName: string;
    taskDescription: string;
  }) {
    this.logger.log(`Task ${payload.assignmentTaskId} delegated to sub-department ${payload.subDeptName}`);

    const title = 'Compliance Task Delegated';
    const message = `Task "${payload.taskDescription}" under "${payload.taskSetName}" has been assigned to sub-department "${payload.subDeptName}".`;
    const emailSubject = `[Task Delegated] ${payload.taskSetName} - ${payload.subDeptName}`;

    try {
      // 1. Resolve main Head branch ID
      const branchRes = await this.db.query(`SELECT parent_id FROM branch_dept WHERE id = $1`, [payload.branchId]);
      const headBranchId = branchRes.rows[0]?.parent_id || payload.branchId;

      // 2. In-App Notifications:
      // Head Branch
      await this.db.query(
        `INSERT INTO notification (branch_id, title, message) VALUES ($1, $2, $3)`,
        [headBranchId, title, message]
      );
      // Role-level for CO & CCO
      await this.db.query(
        `INSERT INTO notification (title, message) VALUES ($1, $2)`,
        [title, message]
      );

      // 3. Emails: to CO, CCO, and Main Department/Branch Head (NOT sub department users)
      const coCcoUsers = await this.db.query(
        `SELECT email FROM users WHERE role IN ('CO', 'CCO', 'ADMIN') AND email IS NOT NULL AND is_active = true`
      );

      const headUsers = await this.db.query(
        `SELECT email FROM users WHERE branch_id = $1 AND role = 'BRANCH_USER' AND email IS NOT NULL AND is_active = true`,
        [headBranchId]
      );

      const recipientEmails = Array.from(
        new Set([
          ...coCcoUsers.rows.map((r: any) => r.email),
          ...headUsers.rows.map((r: any) => r.email)
        ])
      ).filter(Boolean);

      const emailHtml = this.buildEmailHtml(title, message, [
        { label: 'Task Set', value: payload.taskSetName },
        { label: 'Task', value: payload.taskDescription },
        { label: 'Assigned Sub-Department', value: payload.subDeptName }
      ]);

      for (const email of recipientEmails) {
        this.emailService.sendMail(
          email,
          emailSubject,
          message,
          emailHtml
        ).catch(err => this.logger.error(`Failed to send task delegation email to ${email}`, err));
      }
    } catch (error) {
      this.logger.error('Error handling task.delegated notification', error);
    }
  }

  // Dedicated handler for CO/CCO rejections with review remark included
  @OnEvent('assignment.rejected')
  async handleAssignmentRejectedEvent(payload: {
    assignmentId: number;
    branchId: number;
    taskSetName: string;
    reviewRemark: string;
    previousStatus?: string;
  }) {
    this.logger.log(`Assignment ${payload.assignmentId} REJECTED — notifying branch ${payload.branchId} (previous: ${payload.previousStatus})`);

    const remarkPart = payload.reviewRemark
      ? ` Reviewer feedback: "${payload.reviewRemark}"`
      : '';

    const title = '🔴 Re-compliance Required';
    const message = `Your submission for "${payload.taskSetName}" has been returned for re-compliance.${remarkPart} Please login and resubmit the flagged tasks.`;
    const emailSubject = `[Action Required] Re-compliance Needed — ${payload.taskSetName}`;

    try {
      const branchId = payload.branchId || (payload as any).branch_id || null;
      const branchRes = await this.db.query(`SELECT parent_id FROM branch_dept WHERE id = $1`, [branchId]);
      const headBranchId = branchRes.rows[0]?.parent_id || branchId;

      await this.db.query(
        `INSERT INTO notification (branch_id, title, message) VALUES ($1, $2, $3)`,
        [headBranchId, title, message]
      );

      const usersResult = await this.db.query(
        `SELECT email FROM users WHERE branch_id = $1 AND role = 'BRANCH_USER' AND email IS NOT NULL AND is_active = true`,
        [headBranchId]
      );
      for (const row of usersResult.rows) {
        this.emailService.sendMail(
          row.email,
          emailSubject,
          message,
          this.buildEmailHtml(title, message, [
            { label: 'Task Set', value: payload.taskSetName },
            { label: 'Reviewer Feedback', value: payload.reviewRemark || 'Re-compliance requested' }
          ])
        ).catch(err => this.logger.error(`Failed to send rejection email to ${row.email}`, err));
      }

      // If CCO returned an escalated assignment to branch, also notify CO and ADMIN
      if (payload.previousStatus === 'ESCALATED_TO_CCO') {
        const coTitle = 'Escalated Assignment Returned';
        const coMessage = `Chief Compliance Officer returned the escalated assignment "${payload.taskSetName}" to the branch for re-compliance. Remarks: "${payload.reviewRemark || ''}"`;
        const coEmailSubject = `[Returned] CCO returned escalated assignment: ${payload.taskSetName}`;

        await this.db.query(
          `INSERT INTO notification (title, message) VALUES ($1, $2)`,
          [coTitle, coMessage],
        );

        const coUsersResult = await this.db.query(
          `SELECT email FROM users WHERE role IN ('ADMIN', 'CO') AND email IS NOT NULL AND is_active = true`
        );
        for (const row of coUsersResult.rows) {
          this.emailService.sendMail(
            row.email,
            coEmailSubject,
            coMessage,
            this.buildEmailHtml(coTitle, coMessage, [{ label: 'Task Set', value: payload.taskSetName }])
          ).catch(err => this.logger.error(`Failed to send CCO return email to CO ${row.email}`, err));
        }
      }
    } catch (error) {
      this.logger.error('Error handling assignment rejected notification', error);
    }
  }

  @OnEvent('timeline.task_reviewed')
  async handleTimelineTaskReviewedEvent(payload: {
    assignmentId: number;
    assignmentTaskId: number;
    status: 'APPROVED' | 'REJECTED';
    remark: string;
    branchId: number;
    taskSetName: string;
    taskDescription: string;
  }) {
    this.logger.log(`Task timeline for task ${payload.assignmentTaskId} reviewed: ${payload.status}`);

    const statusText = payload.status === 'APPROVED' ? 'Accepted' : 'Rejected';
    const title = `Task Proposed Date ${statusText}`;
    const message = `The proposed due date for task "${payload.taskDescription}" in "${payload.taskSetName}" has been ${statusText.toLowerCase()}.${payload.remark ? ' Remarks: "' + payload.remark + '"' : ''}`;
    const emailSubject = `[Timeline ${statusText}] ${payload.taskSetName} - ${payload.taskDescription}`;

    try {
      const branchId = payload.branchId;
      const branchRes = await this.db.query(`SELECT parent_id FROM branch_dept WHERE id = $1`, [branchId]);
      const headBranchId = branchRes.rows[0]?.parent_id || branchId;

      await this.db.query(
        `INSERT INTO notification (branch_id, title, message) VALUES ($1, $2, $3)`,
        [headBranchId, title, message],
      );

      const usersResult = await this.db.query(
        `SELECT email FROM users WHERE branch_id = $1 AND role = 'BRANCH_USER' AND email IS NOT NULL AND is_active = true`,
        [headBranchId],
      );
      for (const row of usersResult.rows) {
        this.emailService.sendMail(
          row.email,
          emailSubject,
          message,
          this.buildEmailHtml(title, message, [
            { label: 'Task Set', value: payload.taskSetName },
            { label: 'Task', value: payload.taskDescription },
            { label: 'Status', value: statusText }
          ])
        ).catch(err => this.logger.error(`Failed to send email to ${row.email}`, err));
      }
    } catch (error) {
      this.logger.error('Failed to send task timeline review notification', error);
    }
  }

  @OnEvent('assignment.custom_notify')
  async handleCustomNotify(payload: { branchId: number; taskSetName: string; timelineDate: string; message: string; }) {
    this.logger.log(`Custom notify to branch ${payload.branchId} for ${payload.taskSetName} (Due: ${payload.timelineDate})`);
    const title = 'Message from Compliance Officer';
    const msg = `Regarding "${payload.taskSetName}" (Due: ${payload.timelineDate}): ${payload.message}`;
    const emailSubject = `[Notice] Message regarding ${payload.taskSetName}`;

    try {
      const branchRes = await this.db.query(`SELECT parent_id FROM branch_dept WHERE id = $1`, [payload.branchId]);
      const headBranchId = branchRes.rows[0]?.parent_id || payload.branchId;

      await this.db.query(
        `INSERT INTO notification (branch_id, title, message) VALUES ($1, $2, $3)`,
        [headBranchId, title, msg],
      );

      const usersResult = await this.db.query(
        `SELECT email FROM users WHERE branch_id = $1 AND role = 'BRANCH_USER' AND email IS NOT NULL AND is_active = true`,
        [headBranchId],
      );
      for (const row of usersResult.rows) {
        this.emailService.sendMail(
          row.email,
          emailSubject,
          msg,
          this.buildEmailHtml(title, msg, [
            { label: 'Task Set', value: payload.taskSetName },
            { label: 'Due Date', value: payload.timelineDate }
          ])
        ).catch(err => this.logger.error(`Failed to send email to ${row.email}`, err));
      }
    } catch (error) {
      this.logger.error('Failed to send custom notification', error);
    }
  }

  async sendTaskSetReminderEmail(payload: {
    circularTitle: string;
    circularRef?: string;
    taskSetId: number;
    taskSetName: string;
    targetType: 'all' | 'branch' | 'custom';
    branchIds?: number[];
    branchNames?: string[];
    customEmails?: string[];
    subject?: string;
    message?: string;
    pendingTasks: Array<{
      description: string;
      branch_id?: number | null;
      branch_name?: string;
      sub_dept_name?: string | null;
      cycle_label?: string;
      status_label?: string;
    }>;
    sentBy?: string;
  }) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const escapeHtml = (val: any) =>
      String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const buildReminderContent = (
      deptLabel: string | null,
      tasks: Array<{
        description: string;
        branch_name?: string;
        cycle_label?: string;
        status_label?: string;
      }>,
    ) => {
      const count = tasks.length;
      const baseSubject =
        payload.subject && payload.subject.trim()
          ? payload.subject.trim()
          : `[Reminder] ${count} Pending Compliance ${count === 1 ? 'Point' : 'Points'} - ${payload.taskSetName}`;

      // When sending per-department emails for "all", include department name & accurate task count in subject
      const subject =
        deptLabel && payload.targetType === 'all'
          ? `[Reminder] ${deptLabel} - ${count} Pending ${count === 1 ? 'Point' : 'Points'} (${payload.taskSetName})`
          : baseSubject;

      const introNote =
        (payload.message && payload.message.trim()) ||
        (deptLabel
          ? `This is a reminder for ${deptLabel} to complete the remaining pending compliance points for "${payload.taskSetName}".`
          : `This is a reminder to complete the remaining pending compliance points for "${payload.taskSetName}".`);

      const rowsHtml = tasks
        .map(
          (t, idx) => `
          <tr>
            <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;font-weight:600;">${idx + 1}</td>
            <td style="border:1px solid #cbd5e1;padding:6px 8px;">${escapeHtml(t.description)}</td>
            <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;">${escapeHtml(t.branch_name || deptLabel || '-')}</td>
            <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;">${escapeHtml(t.cycle_label || '-')}</td>
            <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;color:#b45309;font-weight:700;">${escapeHtml(t.status_label || 'Pending')}</td>
          </tr>`,
        )
        .join('');

      const html = `
        <div style="font-family:Arial,Helvetica,sans-serif;color:#0f172a;max-width:760px;margin:0 auto;border:1px solid #cbd5e1;border-radius:8px;overflow:hidden;">
          <div style="background:#09233d;color:#ffffff;padding:14px 20px;">
            <div style="font-size:16px;font-weight:800;letter-spacing:0.5px;">COMPLIANCEPRO</div>
            <div style="font-size:12px;color:#cbd5e1;margin-top:2px;">Pending Compliance Reminder${deptLabel ? ` &mdash; ${escapeHtml(deptLabel)}` : ''}</div>
          </div>
          <div style="padding:18px 20px;">
            <p style="margin:0 0 12px;font-size:13px;line-height:1.5;">${escapeHtml(introNote)}</p>
            <table style="width:100%;border-collapse:collapse;margin-bottom:14px;font-size:12px;">
              <tr>
                <td style="width:150px;background:#f8fafc;border:1px solid #cbd5e1;padding:6px 10px;font-weight:700;">Circular Reference</td>
                <td style="border:1px solid #cbd5e1;padding:6px 10px;">${escapeHtml(payload.circularRef || '-')}</td>
              </tr>
              <tr>
                <td style="background:#f8fafc;border:1px solid #cbd5e1;padding:6px 10px;font-weight:700;">Circular Name</td>
                <td style="border:1px solid #cbd5e1;padding:6px 10px;">${escapeHtml(payload.circularTitle || '-')}</td>
              </tr>
              <tr>
                <td style="background:#f8fafc;border:1px solid #cbd5e1;padding:6px 10px;font-weight:700;">Task Set</td>
                <td style="border:1px solid #cbd5e1;padding:6px 10px;font-weight:600;">${escapeHtml(payload.taskSetName)}</td>
              </tr>
              ${
                deptLabel
                  ? `<tr>
                      <td style="background:#f8fafc;border:1px solid #cbd5e1;padding:6px 10px;font-weight:700;">Department / Branch</td>
                      <td style="border:1px solid #cbd5e1;padding:6px 10px;font-weight:600;">${escapeHtml(deptLabel)}</td>
                    </tr>`
                  : ''
              }
              <tr>
                <td style="background:#f8fafc;border:1px solid #cbd5e1;padding:6px 10px;font-weight:700;">Pending Points</td>
                <td style="border:1px solid #cbd5e1;padding:6px 10px;color:#b45309;font-weight:700;">${count}</td>
              </tr>
            </table>
            <table style="width:100%;border-collapse:collapse;font-size:12px;">
              <thead>
                <tr style="background:#f1f5f9;color:#09233d;">
                  <th style="border:1px solid #cbd5e1;padding:7px 8px;width:44px;text-align:center;">#</th>
                  <th style="border:1px solid #cbd5e1;padding:7px 8px;text-align:left;">Pending Task Description</th>
                  <th style="border:1px solid #cbd5e1;padding:7px 8px;width:120px;text-align:center;">Branch / Dept</th>
                  <th style="border:1px solid #cbd5e1;padding:7px 8px;width:130px;text-align:center;">Cycle</th>
                  <th style="border:1px solid #cbd5e1;padding:7px 8px;width:85px;text-align:center;">Status</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
            <p style="margin:16px 0 0;font-size:11px;color:#64748b;">
              This reminder was sent from CompliancePro. Please log in to update your compliance status and submit supporting evidence.
            </p>
          </div>
        </div>
      `;

      const plainText = [
        introNote,
        '',
        `Circular: ${payload.circularRef || '-'} - ${payload.circularTitle || '-'}`,
        `Task Set: ${payload.taskSetName}`,
        deptLabel ? `Department: ${deptLabel}` : '',
        `Pending Points: ${count}`,
        '',
        ...tasks.map(
          (t, idx) =>
            `${idx + 1}. ${t.description} (${t.branch_name || deptLabel || '-'} | ${t.cycle_label || '-'} | ${t.status_label || 'Pending'})`,
        ),
      ]
        .filter((line) => line !== undefined)
        .join('\n');

      return { subject, html, plainText };
    };

    const ccEmails = Array.from(
      new Set(
        (payload.customEmails || [])
          .map((raw) => String(raw || '').trim().toLowerCase())
          .filter((em) => emailRegex.test(em)),
      ),
    );

    let sentCount = 0;
    let failedCount = 0;
    const allRecipients: string[] = [];
    const departmentSummary: string[] = [];

    // CASE 1: Custom Email Only -> send all pending tasks directly to custom emails
    if (payload.targetType === 'custom') {
      if (ccEmails.length === 0) {
        return {
          sentCount: 0,
          failedCount: 0,
          recipients: [],
          message: 'Please enter at least one valid email address.',
        };
      }
      const { subject, html, plainText } = buildReminderContent(null, payload.pendingTasks);
      try {
        await this.emailService.sendMail(ccEmails.join(', '), subject, plainText, html);
        sentCount += ccEmails.length;
        allRecipients.push(...ccEmails);
      } catch (err) {
        failedCount += ccEmails.length;
        this.logger.error(`[TaskSetReminder] Failed to send custom reminder email`, err);
      }
      return {
        sentCount,
        failedCount,
        recipients: allRecipients,
        message:
          failedCount === 0
            ? `Reminder email sent to ${allRecipients.join(', ')}.`
            : `Failed to send reminder email to ${failedCount} recipient(s).`,
      };
    }

    // CASE 2: "all" or "branch" -> group pending tasks BY EXACT branch_id (fallback to branch_name)
    const tasksByDept = new Map<string, { branchId: number | null; deptName: string; tasks: typeof payload.pendingTasks }>();
    for (const t of payload.pendingTasks) {
      const bId = t.branch_id ? Number(t.branch_id) : null;
      const bName = String(t.branch_name || 'Unassigned').trim();
      const groupKey = bId ? `id_${bId}` : `name_${bName.toLowerCase()}`;
      const existing = tasksByDept.get(groupKey) || { branchId: bId, deptName: bName, tasks: [] };
      existing.tasks.push(t);
      tasksByDept.set(groupKey, existing);
    }

    // If branch target specified, filter map to only selected branchIds or branchNames
    if (payload.targetType === 'branch') {
      const allowedIds = new Set((payload.branchIds || []).map(Number).filter(Boolean));
      const allowedNames = new Set((payload.branchNames || []).map((n) => n.trim().toLowerCase()).filter(Boolean));
      for (const [key, grp] of Array.from(tasksByDept.entries())) {
        const matchId = grp.branchId && allowedIds.has(grp.branchId);
        const matchName = allowedNames.has(grp.deptName.toLowerCase());
        if (!matchId && !matchName) {
          tasksByDept.delete(key);
        }
      }
    }

    for (const { branchId, deptName, tasks: deptTasks } of tasksByDept.values()) {
      if (deptTasks.length === 0) continue;

      // Resolve exact branch_dept ID (prefer numeric branchId sent from frontend)
      let deptBranchIds: number[] = [];
      if (branchId) {
        deptBranchIds = [branchId];
      } else {
        const bRes = await this.db.query(
          `SELECT id FROM branch_dept WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))`,
          [deptName],
        );
        deptBranchIds = bRes.rows.map((r: any) => Number(r.id)).filter(Boolean);
      }

      // Lookup active users belonging strictly to this department
      const toSet = new Set<string>();
      if (deptBranchIds.length > 0) {
        const uRes = await this.db.query(
          `SELECT DISTINCT email FROM users
           WHERE branch_id = ANY($1::int[])
             AND email IS NOT NULL
             AND TRIM(email) <> ''
             AND is_active = true`,
          [deptBranchIds],
        );
        uRes.rows.forEach((r: any) => {
          const em = String(r.email || '').trim().toLowerCase();
          if (emailRegex.test(em)) toSet.add(em);
        });
      }

      const toList = Array.from(toSet);
      const ccForDept = ccEmails.filter((em) => !toSet.has(em));

      if (toList.length === 0 && ccEmails.length === 0) {
        departmentSummary.push(`${deptName}: no user email found`);
        continue;
      }

      const finalTo = toList.length > 0 ? toList.join(', ') : ccEmails.join(', ');
      const finalCcList = toList.length > 0 && ccForDept.length > 0 ? ccForDept : [];

      const { subject, html, plainText } = buildReminderContent(deptName, deptTasks);

      this.logger.log(
        `[TaskSetReminder] Sending branchId=${deptBranchIds.join(',')} dept="${deptName}" tasks=${deptTasks.length} to="${finalTo}" cc=${JSON.stringify(finalCcList)}`,
      );

      try {
        await this.emailService.sendMail(
          finalTo,
          subject,
          plainText,
          html,
          finalCcList.length > 0 ? finalCcList : undefined,
        );
        sentCount += 1;
        allRecipients.push(`${deptName} -> ${finalTo}${finalCcList.length > 0 ? ` (CC: ${finalCcList.join(', ')})` : ''}`);
        departmentSummary.push(`${deptName} (${deptTasks.length} ${deptTasks.length === 1 ? 'task' : 'tasks'})`);
      } catch (err) {
        failedCount += 1;
        this.logger.error(`[TaskSetReminder] Failed to send email for dept "${deptName}"`, err);
      }

      // Create in-app notification scoped ONLY to this department with its own pending count
      if (deptBranchIds.length > 0) {
        await this.ensureCreatedByColumn();
        const notifTitle = `Reminder: ${deptTasks.length} Pending Point${deptTasks.length === 1 ? '' : 's'}`;
        const notifMsg = `${payload.taskSetName} has ${deptTasks.length} remaining compliance point(s) for ${deptName}.`;
        for (const bId of deptBranchIds) {
          await this.db
            .query(
              `INSERT INTO notification (branch_id, title, message, created_by) VALUES ($1, $2, $3, $4)`,
              [bId, notifTitle, notifMsg, payload.sentBy || null],
            )
            .catch(() => {});
        }
      }
    }

    return {
      sentCount,
      failedCount,
      recipients: allRecipients,
      message:
        sentCount > 0
          ? `Sent ${sentCount} department-specific email${sentCount === 1 ? '' : 's'}: ${departmentSummary.join(', ')}${ccEmails.length > 0 ? ` (CC: ${ccEmails.join(', ')})` : ''}.`
          : 'No valid recipient email addresses found for the selected department(s).',
    };
  }
}
