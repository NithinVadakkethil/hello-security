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
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 0; background: #f8fafc; border-radius: 8px; overflow: hidden; border: 1px solid #e2e8f0;">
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
