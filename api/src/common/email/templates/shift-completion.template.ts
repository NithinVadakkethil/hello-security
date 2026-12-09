import { isSystemSyncRemark } from '../../utils/observation-metadata.util';

export interface ShiftMandatoryPatrolEmailItem {
  sequence: number;
  requiredTime: string;
  windowLabel: string;
  status: 'COMPLETED' | 'MISSED' | 'INCOMPLETE';
  completedAt?: string | null;
  patrolCode?: string | null;
}

export interface ShiftPatrolSessionEmailItem {
  patrolCode: string;
  routeName: string;
  startedAt: string;
  completedAt: string;
  durationFormatted: string;
  scannedCount: number;
  totalCount: number;
  missedCount: number;
  compliancePct: number;
  status: string;
  observationsCount: number;
  reportDownloadUrl?: string;
  webAppReportsUrl?: string;
}

export interface ShiftIssueEmailItem {
  source: 'INCIDENT' | 'SNAG' | 'OBSERVATION';
  title: string;
  description?: string;
  severity?: string;
  reportedAt?: string;
  routeName?: string;
  checkpointName?: string;
}

export interface ShiftCompletionEmailData {
  officerName: string;
  employeeId: string;
  officerRole: string;
  siteName: string;
  shiftName: string;
  shiftDateFormatted: string;
  shiftStartAtFormatted: string;
  shiftCompletedAtFormatted: string;
  shiftDurationFormatted: string;
  reportScheduledForFormatted: string;
  timeZone: string;
  mandatorySummary: {
    scheduled: number;
    completed: number;
    missed: number;
    incomplete: number;
    compliancePct: number;
    items: ShiftMandatoryPatrolEmailItem[];
  };
  patrolsSummary: {
    assignedRoutes: string[];
    assignedRoutesCount: number;
    completedPatrolsCount: number;
    incompletePatrolsCount: number;
    totalCheckpoints: number;
    scannedCheckpoints: number;
    missedCheckpoints: number;
    compliancePct: number;
    overallStatus: string;
    sessions: ShiftPatrolSessionEmailItem[];
  };
  issues: ShiftIssueEmailItem[];
  webAppReportsUrl?: string;
}

function escapeHtml(value: unknown): string {
  const str = String(value ?? '');
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildShiftCompletionEmailHtml(data: ShiftCompletionEmailData): string {
  const mandatoryRowsHtml =
    data.mandatorySummary.items.length > 0
      ? data.mandatorySummary.items
          .map((item) => {
            const badgeBg =
              item.status === 'COMPLETED'
                ? '#dcfce7'
                : item.status === 'MISSED'
                  ? '#fee2e2'
                  : '#fef3c7';
            const badgeColor =
              item.status === 'COMPLETED'
                ? '#15803d'
                : item.status === 'MISSED'
                  ? '#b91c1c'
                  : '#b45309';

            return `
            <tr>
              <td style="padding: 9px 10px; border-bottom: 1px solid #e2e8f0; font-weight: 700; color: #0f172a;">#${item.sequence}</td>
              <td style="padding: 9px 10px; border-bottom: 1px solid #e2e8f0; font-weight: 600; color: #0f172a;">${escapeHtml(item.requiredTime)}</td>
              <td style="padding: 9px 10px; border-bottom: 1px solid #e2e8f0; color: #475569;">${escapeHtml(item.windowLabel)}</td>
              <td style="padding: 9px 10px; border-bottom: 1px solid #e2e8f0;">
                <span style="display: inline-block; padding: 2px 8px; border-radius: 12px; font-size: 11px; font-weight: 700; background: ${badgeBg}; color: ${badgeColor};">
                  ${escapeHtml(item.status)}
                </span>
              </td>
              <td style="padding: 9px 10px; border-bottom: 1px solid #e2e8f0; color: #334155;">
                ${item.completedAt ? escapeHtml(item.completedAt) : '—'}
                ${item.patrolCode ? `<div style="font-size: 11px; color: #2563eb; font-family: monospace;">${escapeHtml(item.patrolCode)}</div>` : ''}
              </td>
            </tr>`;
          })
          .join('')
      : `<tr><td colspan="5" style="padding: 14px; text-align: center; color: #64748b; font-style: italic;">No mandatory patrol schedules assigned for this employee shift.</td></tr>`;

  const assignedRoutesHtml =
    data.patrolsSummary.assignedRoutes.length > 0
      ? data.patrolsSummary.assignedRoutes
          .map(
            (r) =>
              `<span style="display: inline-block; background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; font-size: 12px; font-weight: 600; padding: 3px 9px; border-radius: 999px; margin: 2px 4px 2px 0;">${escapeHtml(r)}</span>`,
          )
          .join('')
      : `<span style="color: #64748b; font-size: 13px; font-style: italic;">No routes or direct checkpoints assigned</span>`;

  const sessionsHtml =
    data.patrolsSummary.sessions.length > 0
      ? data.patrolsSummary.sessions
          .map((sess, idx) => {
            const isComp = sess.status === 'COMPLETED';
            const statusBg = isComp ? '#dcfce7' : '#fef3c7';
            const statusColor = isComp ? '#15803d' : '#b45309';

            return `
            <div style="background: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 14px; margin-bottom: 12px;">
              <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #f1f5f9; padding-bottom: 8px; margin-bottom: 10px;">
                <span style="font-size: 14px; font-weight: 700; color: #0f172a;">${idx + 1}. ${escapeHtml(sess.routeName)}</span>
                <span style="font-size: 12px; font-weight: 700; background: #e0f2fe; color: #0369a1; padding: 2px 8px; border-radius: 4px; font-family: monospace;">${escapeHtml(sess.patrolCode)}</span>
              </div>

              <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 10px;">
                <tr>
                  <td style="color: #64748b; padding: 3px 0;">Status:</td>
                  <td style="text-align: right;">
                    <span style="padding: 2px 8px; border-radius: 10px; font-size: 11px; font-weight: 700; background: ${statusBg}; color: ${statusColor};">${escapeHtml(sess.status)}</span>
                  </td>
                </tr>
                <tr>
                  <td style="color: #64748b; padding: 3px 0;">Timing:</td>
                  <td style="color: #0f172a; text-align: right;">${escapeHtml(sess.startedAt)} — ${escapeHtml(sess.completedAt)} (${escapeHtml(sess.durationFormatted)})</td>
                </tr>
                <tr>
                  <td style="color: #64748b; padding: 3px 0;">Checkpoints (Total / Scanned / Missed):</td>
                  <td style="color: #0f172a; font-weight: 600; text-align: right;">${sess.totalCount} / <span style="color: #16a34a;">${sess.scannedCount}</span> / <span style="color: ${sess.missedCount > 0 ? '#dc2626' : '#64748b'};">${sess.missedCount}</span></td>
                </tr>
                <tr>
                  <td style="color: #64748b; padding: 3px 0;">Compliance:</td>
                  <td style="color: ${sess.compliancePct >= 100 ? '#16a34a' : '#d97706'}; font-weight: 700; text-align: right;">${sess.compliancePct}%</td>
                </tr>
                <tr>
                  <td style="color: #64748b; padding: 3px 0;">Issues / Observations:</td>
                  <td style="color: ${sess.observationsCount > 0 ? '#e11d48' : '#0f172a'}; font-weight: 600; text-align: right;">${sess.observationsCount}</td>
                </tr>
              </table>

              <div style="background: #f8fafc; border-radius: 6px; padding: 8px 12px; display: flex; justify-content: space-between; align-items: center;">
                ${
                  sess.reportDownloadUrl
                    ? `<a href="${escapeHtml(sess.reportDownloadUrl)}" target="_blank" style="color: #2563eb; font-size: 12px; font-weight: 700; text-decoration: none;">Download Report (PDF)</a>`
                    : '<span></span>'
                }
                ${
                  sess.webAppReportsUrl
                    ? `<a href="${escapeHtml(sess.webAppReportsUrl)}" target="_blank" style="color: #475569; font-size: 12px; font-weight: 600; text-decoration: underline;">View Patrol Report →</a>`
                    : '<span></span>'
                }
              </div>
            </div>`;
          })
          .join('')
      : `<div style="color: #64748b; font-style: italic; font-size: 13px; background: #f8fafc; padding: 14px; border-radius: 8px; border: 1px solid #e2e8f0; text-align: center;">No patrol sessions were recorded during this shift.</div>`;

  const cleanIssues = (data.issues || []).filter(
    (issue) => !isSystemSyncRemark(issue.description) && !isSystemSyncRemark(issue.title),
  );

  const issuesHtml =
    cleanIssues.length > 0
      ? cleanIssues
          .map(
            (issue) => `
          <div style="padding: 10px 12px; background: #fff1f2; border: 1px solid #fecdd3; border-radius: 6px; margin-bottom: 8px;">
            <div style="font-size: 11px; font-weight: 700; color: #9f1239; text-transform: uppercase;">
              ${escapeHtml(issue.source)}${issue.severity ? ` · ${escapeHtml(issue.severity)}` : ''}${issue.routeName ? ` · ${escapeHtml(issue.routeName)}` : ''}
            </div>
            <div style="font-weight: 600; color: #be123c; font-size: 14px; margin-top: 2px;">${escapeHtml(issue.title)}</div>
            ${issue.description ? `<div style="color: #475569; font-size: 13px; margin-top: 4px;">${escapeHtml(issue.description)}</div>` : ''}
            ${issue.reportedAt ? `<div style="color: #64748b; font-size: 11px; margin-top: 4px;">Reported: ${escapeHtml(issue.reportedAt)}</div>` : ''}
          </div>`,
          )
          .join('')
      : `<div style="color: #64748b; font-style: italic; font-size: 13px; background: #f8fafc; padding: 12px; border-radius: 6px; border: 1px solid #e2e8f0; text-align: center;">No issues, observations, or snags recorded during this shift.</div>`;

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Consolidated Shift Report — ${escapeHtml(data.officerName)} — ${escapeHtml(data.siteName)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; margin: 0; padding: 20px; color: #1e293b;">
  <div style="max-width: 640px; margin: 0 auto; background: #ffffff; border: 1px solid #cbd5e1; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05);">

    <!-- Header -->
    <div style="background: #0f172a; padding: 24px; text-align: center;">
      <h1 style="color: #38bdf8; margin: 0 0 6px 0; font-size: 24px; font-weight: 700; letter-spacing: 0.5px;">Hello Orbit</h1>
      <div style="color: #f8fafc; font-size: 15px; font-weight: 700; letter-spacing: 0.5px;">CONSOLIDATED EMPLOYEE SHIFT REPORT</div>
      <div style="color: #94a3b8; font-size: 12px; margin-top: 4px;">Generated 1 hour after shift completion (${escapeHtml(data.timeZone)})</div>
    </div>

    <div style="padding: 24px;">
      <!-- Shift Attendance Summary -->
      <h3 style="font-size: 13px; color: #475569; margin: 0 0 10px 0; text-transform: uppercase; letter-spacing: 0.5px;">Shift Completion Summary</h3>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 22px; background: #f8fafc; border-radius: 8px; overflow: hidden; border: 1px solid #e2e8f0;">
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Employee</td>
          <td style="padding: 9px 14px; font-size: 14px; color: #0f172a; font-weight: 700; border-bottom: 1px solid #e2e8f0;">${escapeHtml(data.officerName)} (${escapeHtml(data.employeeId)})</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Role</td>
          <td style="padding: 9px 14px; font-size: 14px; color: #0f172a; border-bottom: 1px solid #e2e8f0;">${escapeHtml(data.officerRole)}</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Monitored Site</td>
          <td style="padding: 9px 14px; font-size: 14px; color: #0f172a; font-weight: 600; border-bottom: 1px solid #e2e8f0;">${escapeHtml(data.siteName)}</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Shift</td>
          <td style="padding: 9px 14px; font-size: 14px; color: #0f172a; border-bottom: 1px solid #e2e8f0;">${escapeHtml(data.shiftName)}</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Shift Date</td>
          <td style="padding: 9px 14px; font-size: 14px; color: #0f172a; border-bottom: 1px solid #e2e8f0;">${escapeHtml(data.shiftDateFormatted)}</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Shift Start Time</td>
          <td style="padding: 9px 14px; font-size: 14px; color: #0f172a; border-bottom: 1px solid #e2e8f0;">${escapeHtml(data.shiftStartAtFormatted)}</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Shift Completion Time</td>
          <td style="padding: 9px 14px; font-size: 14px; color: #0f172a; font-weight: 600; border-bottom: 1px solid #e2e8f0;">${escapeHtml(data.shiftCompletedAtFormatted)}</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Total Shift Duration</td>
          <td style="padding: 9px 14px; font-size: 14px; color: #1e40af; font-weight: 700; border-bottom: 1px solid #e2e8f0;">${escapeHtml(data.shiftDurationFormatted)}</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600;">Report Trigger Time</td>
          <td style="padding: 9px 14px; font-size: 13px; color: #475569;">${escapeHtml(data.reportScheduledForFormatted)} (${escapeHtml(data.timeZone)})</td>
        </tr>
      </table>

      <!-- Patrol & Checkpoint Summary KPIs -->
      <h3 style="font-size: 13px; color: #475569; margin: 0 0 10px 0; text-transform: uppercase; letter-spacing: 0.5px;">Patrol &amp; Compliance Overview</h3>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 16px; background: #f8fafc; border-radius: 8px; overflow: hidden; border: 1px solid #e2e8f0;">
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Patrol Completion Status</td>
          <td style="padding: 9px 14px; font-size: 14px; color: ${data.patrolsSummary.overallStatus === 'COMPLETED' ? '#16a34a' : '#d97706'}; font-weight: 700; border-bottom: 1px solid #e2e8f0;">${escapeHtml(data.patrolsSummary.overallStatus)}</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Patrol Sessions (Completed / Incomplete)</td>
          <td style="padding: 9px 14px; font-size: 14px; color: #0f172a; font-weight: 600; border-bottom: 1px solid #e2e8f0;">${data.patrolsSummary.completedPatrolsCount} Completed · ${data.patrolsSummary.incompletePatrolsCount} Incomplete</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Checkpoints (Total / Scanned / Missed)</td>
          <td style="padding: 9px 14px; font-size: 14px; color: #0f172a; font-weight: 600; border-bottom: 1px solid #e2e8f0;">${data.patrolsSummary.totalCheckpoints} / ${data.patrolsSummary.scannedCheckpoints} / ${data.patrolsSummary.missedCheckpoints}</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600; border-bottom: 1px solid #e2e8f0;">Checkpoint Compliance</td>
          <td style="padding: 9px 14px; font-size: 14px; color: ${data.patrolsSummary.compliancePct >= 90 ? '#16a34a' : '#d97706'}; font-weight: 700; border-bottom: 1px solid #e2e8f0;">${data.patrolsSummary.compliancePct}%</td>
        </tr>
        <tr>
          <td style="padding: 9px 14px; font-size: 13px; color: #64748b; font-weight: 600;">Mandatory Patrols (Completed / Missed / Scheduled)</td>
          <td style="padding: 9px 14px; font-size: 14px; color: #0f172a; font-weight: 700;">
            <span style="color: #16a34a;">${data.mandatorySummary.completed}</span> / <span style="color: ${data.mandatorySummary.missed > 0 ? '#dc2626' : '#0f172a'};">${data.mandatorySummary.missed}</span> / ${data.mandatorySummary.scheduled} (${data.mandatorySummary.compliancePct}%)
          </td>
        </tr>
      </table>

      <div style="margin-bottom: 22px;">
        <div style="font-size: 12px; font-weight: 700; color: #475569; margin-bottom: 6px; text-transform: uppercase;">Assigned Patrol Routes / Targets (${data.patrolsSummary.assignedRoutesCount})</div>
        <div>${assignedRoutesHtml}</div>
      </div>

      <!-- Effective Mandatory Patrol Schedules -->
      <h3 style="font-size: 13px; color: #475569; margin: 20px 0 10px 0; text-transform: uppercase; letter-spacing: 0.5px;">Assigned Mandatory Patrol Schedules (${data.mandatorySummary.scheduled})</h3>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 22px; font-size: 12px; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden;">
        <thead>
          <tr style="background: #f1f5f9; text-align: left; color: #475569;">
            <th style="padding: 8px 10px; border-bottom: 1px solid #cbd5e1;">Slot</th>
            <th style="padding: 8px 10px; border-bottom: 1px solid #cbd5e1;">Scheduled</th>
            <th style="padding: 8px 10px; border-bottom: 1px solid #cbd5e1;">Window</th>
            <th style="padding: 8px 10px; border-bottom: 1px solid #cbd5e1;">Status</th>
            <th style="padding: 8px 10px; border-bottom: 1px solid #cbd5e1;">Completed At</th>
          </tr>
        </thead>
        <tbody>
          ${mandatoryRowsHtml}
        </tbody>
      </table>

      <!-- Patrol Sessions Breakdown -->
      <h3 style="font-size: 13px; color: #475569; margin: 20px 0 10px 0; text-transform: uppercase; letter-spacing: 0.5px;">Patrol Sessions During Shift (${data.patrolsSummary.sessions.length})</h3>
      ${sessionsHtml}

      <!-- Issues, Incidents, Observations & Snags -->
      <h3 style="font-size: 13px; color: #475569; margin: 20px 0 10px 0; text-transform: uppercase; letter-spacing: 0.5px;">Recorded Issues, Observations &amp; Snags (${cleanIssues.length})</h3>
      ${issuesHtml}

      ${
        data.webAppReportsUrl
          ? `
      <div style="text-align: center; margin-top: 24px;">
        <a href="${escapeHtml(data.webAppReportsUrl)}" target="_blank" style="display: inline-block; background-color: #2563eb; color: #ffffff; font-size: 14px; font-weight: 700; text-decoration: none; padding: 11px 24px; border-radius: 8px;">
          Open Reports &amp; Analytics →
        </a>
      </div>`
          : ''
      }
    </div>

    <!-- Footer -->
    <div style="background: #f1f5f9; padding: 16px; text-align: center; border-top: 1px solid #e2e8f0;">
      <div style="font-size: 13px; color: #64748b; font-weight: 600;">Hello Orbit</div>
      <div style="font-size: 12px; color: #94a3b8; margin-top: 2px;">Powered by Atlabs</div>
    </div>
  </div>
</body>
</html>
  `;
}
