'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';

import { exportToCsv } from '../../../lib/export';
import { formatEmiratesId } from '@/lib/emirates-id';
import {
  formatPatrolDate,
  formatPatrolDuration,
  formatPatrolTime,
} from '@/lib/date-formatter';
import { formatEmployeeRole } from '@/lib/role-order';
import { apiClient } from '../../lib/axios';
import { ApiResponse } from '../../types/api';

import PeriodicReportGenerator from './components/PeriodicReportGenerator';
import AdvancedFilterPanel, {
  FilterState,
} from './components/AdvancedFilterPanel';
import AnalyticsCards, { AnalyticsData } from './components/AnalyticsCards';
import DetailedReportModal from './components/DetailedReportModal';
import CompletedPatrolSessionsTable, {
  CompletedPatrolRow,
} from '@/app/central/reports/components/CompletedPatrolSessionsTable';
import MissedCheckpointsModal from '@/app/central/reports/components/MissedCheckpointsModal';

const INITIAL_FILTERS: FilterState = {
  datePreset: 'ALL',
  startDate: '',
  endDate: '',
  employeeId: '',
  siteId: '',
  gateId: '',
  status: 'ALL',
  search: '',
};

type PatrolCompletionFilter = 'ALL' | 'COMPLETED' | 'INCOMPLETE';

function mapInspectionRecordToPatrolRow(row: any): CompletedPatrolRow {
  const isManagerSession = !row.assignment && Boolean(row.managerUserId);
  const emp = row.assignment?.employee || row.managerUser?.employee;

  const isDirectAssignment =
    row.assignment?.assignmentType === 'DIRECT_CHECKPOINTS' ||
    (!row.assignment?.patrolRoute &&
      (row.assignment?.assignmentGates?.length || 0) > 0);

  const fallbackExpectedGateIds: string[] = isManagerSession
    ? Array.from(
        new Set(
          (row.checkpoints || [])
            .map((cp: any) => cp.gateId || cp.gate?.id)
            .filter(Boolean),
        ),
      )
    : isDirectAssignment
      ? (row.assignment?.assignmentGates || [])
          .map((ag: any) => ag.gateId || ag.gate?.id)
          .filter(Boolean)
      : (row.assignment?.patrolRoute?.routeGates || [])
          .map((rg: any) => rg.gateId || rg.gate?.id)
          .filter(Boolean);

  const expectedSet = new Set(fallbackExpectedGateIds);
  const scannedIds = (row.checkpoints || [])
    .map((cp: any) => cp.gateId || cp.gate?.id)
    .filter(Boolean);
  const fallbackScanned = isManagerSession
    ? row.checkpoints?.length
      ? expectedSet.size
      : 0
    : new Set(scannedIds.filter((id: string) => expectedSet.has(id))).size;

  const totalCheckpoints =
    row.totalCheckpoints !== undefined ? row.totalCheckpoints : expectedSet.size;
  const scannedCheckpoints =
    row.scannedCheckpoints !== undefined ? row.scannedCheckpoints : fallbackScanned;
  const missedCheckpoints =
    row.missedCheckpoints !== undefined
      ? row.missedCheckpoints
      : Math.max(0, totalCheckpoints - scannedCheckpoints);

  const compliancePct =
    row.compliancePct !== undefined
      ? row.compliancePct
      : totalCheckpoints > 0
        ? Math.round((scannedCheckpoints / totalCheckpoints) * 100)
        : 0;

  return {
    id: row.id,
    patrolCode: row.patrolCode || row.id,
    status: row.status,
    checkpointCompletionStatus: row.checkpointCompletionStatus,
    startedAt: row.startedAt,
    endedAt: row.endedAt || null,
    dateFormatted: row.dateFormatted || formatPatrolDate(row.startedAt),
    startTimeFormatted: row.startTimeFormatted || formatPatrolTime(row.startedAt),
    endTimeFormatted:
      row.endTimeFormatted || (row.endedAt ? formatPatrolTime(row.endedAt) : '—'),
    siteName: row.siteName || row.assignment?.site?.name || 'N/A',
    routeName:
      row.routeName ||
      (isManagerSession
        ? 'Manager Inspection'
        : row.assignment?.patrolRoute?.name || 'Direct Checkpoints'),
    shiftName: row.shiftName || row.assignment?.shift?.name || 'N/A',
    durationSeconds:
      row.durationSeconds !== undefined
        ? row.durationSeconds
        : row.totalDuration || 0,
    durationFormatted: row.durationFormatted || formatPatrolDuration(row),
    scannedCheckpoints,
    totalCheckpoints,
    missedCheckpoints,
    compliancePct,
    remarks: row.remarks || null,
    employeeId: row.employeeId ?? emp?.id ?? null,
    employeeName:
      row.employeeName ||
      (emp
        ? `${emp.firstName || ''} ${emp.lastName || ''}`.trim()
        : row.managerUser?.email || '—'),
    employeeCode:
      row.employeeCode ||
      emp?.employeeNumber ||
      (isManagerSession ? 'MGR' : '—'),
    employeeRole:
      row.employeeRole ||
      formatEmployeeRole(emp?.role || row.managerUser?.role),
    emiratesId: row.emiratesId ?? formatEmiratesId(emp?.emiratesId),
  };
}

function ReportsPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialSearch = searchParams?.get('search') || searchParams?.get('patrolCode') || '';
  const deepLinkSessionId =
    searchParams?.get('patrolSessionId') ||
    searchParams?.get('reportId') ||
    searchParams?.get('id') ||
    (initialSearch.toUpperCase().startsWith('PATROL-SESSION-') || initialSearch.toUpperCase().startsWith('PTS-')
      ? initialSearch
      : '');

  const [filters, setFilters] = useState<FilterState>(() => ({
    ...INITIAL_FILTERS,
    search: initialSearch,
  }));
  const [completionStatusFilter, setCompletionStatusFilter] =
    useState<PatrolCompletionFilter>('ALL');
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState<number | 'all'>(10);
  const [sortBy, setSortBy] = useState('startedAt');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');

  const [selectedReport, setSelectedReport] = useState<any | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [selectedMissedPatrolId, setSelectedMissedPatrolId] = useState<string | null>(null);
  const [selectedMissedPatrolCode, setSelectedMissedPatrolCode] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);

  // Auto-fetch exact patrol report by patrolSessionId for deep linking
  const { data: deepLinkReportRes, isError: isDeepLinkError } = useQuery<ApiResponse<any>>({
    queryKey: ['report-deep-link', deepLinkSessionId],
    queryFn: () => apiClient.get(`/reports/inspections/${deepLinkSessionId}`),
    enabled: !!deepLinkSessionId,
  });

  useEffect(() => {
    if (deepLinkReportRes?.data) {
      setSelectedReport(deepLinkReportRes.data);
      setIsModalOpen(true);
    }
  }, [deepLinkReportRes]);

  useEffect(() => {
    if (isDeepLinkError && deepLinkSessionId) {
      toast.error('Patrol report not found or access denied.');
    }
  }, [isDeepLinkError, deepLinkSessionId]);

  const handleCloseModal = () => {
    setIsModalOpen(false);
    setSelectedReport(null);

    if (deepLinkSessionId && searchParams) {
      const params = new URLSearchParams(searchParams.toString());
      params.delete('patrolSessionId');
      params.delete('reportId');
      params.delete('id');
      const remaining = params.toString();
      router.replace(remaining ? `/dashboard/reports?${remaining}` : '/dashboard/reports');
    }
  };

  // Fetch employees for dropdown
  const { data: employeesRes } = useQuery<ApiResponse<any[]>>({
    queryKey: ['employees'],
    queryFn: () => apiClient.get('/employees'),
  });
  const employees = employeesRes?.data || [];

  // Fetch sites for dropdown
  const { data: sitesRes } = useQuery<ApiResponse<any[]>>({
    queryKey: ['sites'],
    queryFn: () => apiClient.get('/sites'),
  });
  const sites = sitesRes?.data || [];

  // Fetch gates/checkpoints based on selected site
  const { data: gatesRes } = useQuery<ApiResponse<any[]>>({
    queryKey: ['gates', filters.siteId],
    queryFn: () =>
      apiClient.get(
        `/gates${filters.siteId ? `?siteId=${filters.siteId}` : ''}`,
      ),
  });
  const checkpoints = gatesRes?.data || [];

  // Query params helper
  const queryParams = new URLSearchParams({
    ...(filters.datePreset !== 'ALL' && { datePreset: filters.datePreset }),
    ...(filters.startDate && { startDate: filters.startDate }),
    ...(filters.endDate && { endDate: filters.endDate }),
    ...(filters.employeeId && { employeeId: filters.employeeId }),
    ...(filters.siteId && { siteId: filters.siteId }),
    ...(filters.gateId && { gateId: filters.gateId }),
    ...(filters.status !== 'ALL' && { status: filters.status }),
    ...(completionStatusFilter !== 'ALL' && {
      completionStatus: completionStatusFilter,
    }),
    ...(filters.search && { search: filters.search }),
    page: page.toString(),
    limit: limit === 'all' ? 'all' : limit.toString(),
    sortBy,
    sortOrder,
  });

  // Query Analytics Metrics
  const { data: analyticsRes, isLoading: isAnalyticsLoading } = useQuery<
    ApiResponse<AnalyticsData>
  >({
    queryKey: ['reports-analytics', queryParams.toString()],
    queryFn: () =>
      apiClient.get(`/reports/analytics?${queryParams.toString()}`),
  });
  const analyticsData = analyticsRes?.data;

  // Query Patrol Session Logs
  const {
    data: inspectionsRes,
    isLoading: isInspectionsLoading,
    isError: isInspectionsError,
    error: inspectionsError,
  } = useQuery<ApiResponse<any[]>>({
    queryKey: ['reports-inspections', queryParams.toString()],
    queryFn: () =>
      apiClient.get(`/reports/inspections?${queryParams.toString()}`),
  });

  const inspectionRows = inspectionsRes?.data || [];
  const patrolRows: CompletedPatrolRow[] = useMemo(
    () => inspectionRows.map(mapInspectionRecordToPatrolRow),
    [inspectionRows],
  );
  const pagination = (inspectionsRes as any)?.pagination || {
    page: 1,
    limit: 10,
    total: 0,
    totalPages: 1,
  };

  const handleFilterChange = (updated: Partial<FilterState>) => {
    setFilters((prev) => ({ ...prev, ...updated }));
    setPage(1);
  };

  const handleResetFilters = () => {
    setFilters(INITIAL_FILTERS);
    setCompletionStatusFilter('ALL');
    setPage(1);
  };

  const handleCompletionStatusChange = (newStatus: PatrolCompletionFilter) => {
    setCompletionStatusFilter(newStatus);
    setPage(1);
  };

  const handlePageSizeChange = (newSize: number | 'all') => {
    setLimit(newSize);
    setPage(1);
  };

  const handleSort = (field: string) => {
    if (sortBy === field) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(field);
      setSortOrder('desc');
    }
    setPage(1);
  };

  const handleExportCsv = async () => {
    try {
      setIsExporting(true);
      const csvStr = await apiClient.get<string>(
        `/reports/export/csv?${queryParams.toString()}`,
      );
      if (typeof csvStr === 'string' && csvStr) {
        const blob = new Blob([csvStr], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `inspection_report_${Date.now()}.csv`;
        a.click();
      } else {
        const exportRows = patrolRows.map((r) => ({
          'Patrol Code': r.patrolCode,
          Employee: r.employeeName || '—',
          'Employee ID': r.employeeCode || '—',
          Role: r.employeeRole || '—',
          Date: r.dateFormatted,
          'Route / Target': r.routeName,
          Shift: r.shiftName,
          'Start Time': r.startTimeFormatted,
          'End Time': r.endTimeFormatted,
          Duration: r.durationFormatted,
          Total: r.totalCheckpoints,
          Scanned: r.scannedCheckpoints,
          Missed: r.missedCheckpoints ?? 0,
          Status: r.checkpointCompletionStatus || r.status,
        }));
        exportToCsv(`patrol_report_${Date.now()}.csv`, exportRows);
      }
      toast.success('CSV Export downloaded successfully.');
    } catch (err: any) {
      toast.error('Failed to export CSV.');
    } finally {
      setIsExporting(false);
    }
  };

  const handlePrint = () => {
    window.print();
  };

  // Opens DetailedReportModal — shared for clicking Patrol Code or clicking Report button
  const handleViewReport = async (patrolId: string) => {
    const initialRow = inspectionRows.find((r) => r.id === patrolId) || null;
    if (initialRow) {
      setSelectedReport(initialRow);
      setIsModalOpen(true);
    }
    try {
      const res: any = await apiClient.get(`/reports/inspections/${patrolId}`);
      const fullSession = res?.data || res;
      if (fullSession) {
        setSelectedReport(fullSession);
        setIsModalOpen(true);
      }
    } catch (err: any) {
      if (!initialRow) {
        toast.error(
          err?.response?.data?.message || 'Failed to load patrol report details.',
        );
      } else {
        console.warn('[ReportsPage] Failed to fetch full session details:', err);
      }
    }
  };

  const handleDownloadSinglePdf = async (patrolId: string, patrolCode: string) => {
    try {
      toast.loading('Generating PDF...', { id: 'client-single-pdf-toast' });
      const response: any = await apiClient.get(
        `/reports/inspections/${patrolId}/pdf`,
        { responseType: 'blob' },
      );
      const blob = response?.data || response;
      const url = window.URL.createObjectURL(
        new Blob([blob], { type: 'application/pdf' }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `Patrol_Report_${patrolCode || patrolId}.pdf`);
      document.body.appendChild(link);
      link.click();
      link.remove();
      toast.success('Report downloaded successfully', {
        id: 'client-single-pdf-toast',
      });
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Failed to download PDF', {
        id: 'client-single-pdf-toast',
      });
    }
  };

  const handleOpenMissedModal = (patrolId: string, patrolCode: string) => {
    setSelectedMissedPatrolId(patrolId);
    setSelectedMissedPatrolCode(patrolCode);
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '24px',
        paddingBottom: '40px',
      }}
    >
      {/* Periodic Summary Report Generator */}
      <PeriodicReportGenerator sites={sites} employees={employees} />

      {/* Advanced Filter Section */}
      <AdvancedFilterPanel
        filters={filters}
        onFilterChange={handleFilterChange}
        onReset={handleResetFilters}
        onExportCsv={handleExportCsv}
        onPrint={handlePrint}
        employees={employees}
        sites={sites}
        checkpoints={checkpoints}
        isExporting={isExporting}
      />

      {/* Patrol Sessions Table Section (matching Community Manager table structure & interactions) */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div
          className="glass-card"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '12px',
            padding: '14px 18px',
            borderRadius: '10px',
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border-color, #e2e8f0)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h3
              style={{
                margin: 0,
                fontSize: '1rem',
                fontWeight: 700,
                color: 'var(--text-primary)',
              }}
            >
              Patrol Records
            </h3>
            <span
              style={{
                fontSize: '0.8rem',
                fontWeight: 700,
                padding: '3px 10px',
                borderRadius: '10px',
                backgroundColor: '#f1f5f9',
                color: 'var(--text-secondary, #475569)',
                border: '1px solid #cbd5e1',
              }}
            >
              {pagination.total} Patrol Records Found
            </span>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '16px',
              flexWrap: 'wrap',
            }}
          >
            {/* Patrol Status Filter */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <label
                htmlFor="client-patrol-status-filter"
                style={{
                  fontSize: '0.85rem',
                  fontWeight: 600,
                  color: 'var(--text-secondary, #64748b)',
                }}
              >
                Patrol Status:
              </label>
              <select
                id="client-patrol-status-filter"
                aria-label="Filter Patrol Sessions by Completion Status"
                value={completionStatusFilter}
                onChange={(e) =>
                  handleCompletionStatusChange(e.target.value as PatrolCompletionFilter)
                }
                className="form-input"
                style={{
                  fontSize: '0.85rem',
                  fontWeight: 600,
                  padding: '6px 12px',
                  borderRadius: '8px',
                  backgroundColor: 'var(--bg-input, #ffffff)',
                  border: '1px solid var(--border-color, #cbd5e1)',
                  cursor: 'pointer',
                  color:
                    completionStatusFilter === 'COMPLETED'
                      ? '#16a34a'
                      : completionStatusFilter === 'INCOMPLETE'
                        ? '#d97706'
                        : 'var(--text-primary)',
                }}
              >
                <option value="ALL">All Patrols</option>
                <option value="COMPLETED">Completed</option>
                <option value="INCOMPLETE">Incomplete</option>
              </select>
            </div>

            {/* Rows per page selector */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <label
                htmlFor="client-patrol-rows-per-page"
                style={{
                  fontSize: '0.85rem',
                  color: 'var(--text-secondary, #64748b)',
                  fontWeight: 600,
                }}
              >
                Rows per page:
              </label>
              <select
                id="client-patrol-rows-per-page"
                aria-label="Table rows per page"
                value={limit}
                onChange={(e) =>
                  handlePageSizeChange(
                    e.target.value === 'all' ? 'all' : Number(e.target.value),
                  )
                }
                className="form-input"
                style={{
                  fontSize: '0.85rem',
                  padding: '6px 10px',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  border: '1px solid var(--border-color, #cbd5e1)',
                }}
              >
                <option value={10}>10</option>
                <option value={20}>20</option>
                <option value={50}>50</option>
                <option value="all">All</option>
              </select>
            </div>
          </div>
        </div>

        {isInspectionsError && (
          <div
            className="glass-card"
            style={{
              padding: '14px 18px',
              borderRadius: '10px',
              backgroundColor: 'rgba(220, 38, 38, 0.08)',
              border: '1px solid rgba(220, 38, 38, 0.25)',
              color: '#dc2626',
              fontSize: '0.88rem',
              fontWeight: 600,
            }}
          >
            {(inspectionsError as any)?.response?.data?.message ||
              'Failed to load patrol records. Please try again.'}
          </div>
        )}

        <CompletedPatrolSessionsTable
          patrols={patrolRows}
          showEmployeeColumn={true}
          showSiteColumn={false}
          showComplianceColumn={false}
          checkpointColumnsMode="split"
          endTimeLabel="End Time"
          actionsLabel="Actions"
          isLoading={isInspectionsLoading}
          clientId=""
          onViewReport={handleViewReport}
          onDownloadPdf={handleDownloadSinglePdf}
          onOpenMissedModal={handleOpenMissedModal}
          page={pagination.page || page}
          pageSize={pagination.limit || limit}
          totalPages={pagination.totalPages || 1}
          totalCount={pagination.total || 0}
          onPageChange={setPage}
          onPageSizeChange={handlePageSizeChange}
          sortBy={sortBy}
          sortOrder={sortOrder}
          onSort={handleSort}
          emptyMessage="No patrol records match the selected filters."
        />
      </div>

      {/* Analytics Summary Cards */}
      <AnalyticsCards data={analyticsData} isLoading={isAnalyticsLoading} />

      {/* Detailed Audit Modal (shared with Community Manager) */}
      <DetailedReportModal
        isOpen={isModalOpen}
        onClose={handleCloseModal}
        report={selectedReport}
      />

      {/* Missed Checkpoints Modal (shared with Community Manager) */}
      <MissedCheckpointsModal
        isOpen={Boolean(selectedMissedPatrolId)}
        onClose={() => {
          setSelectedMissedPatrolId(null);
          setSelectedMissedPatrolCode(null);
        }}
        patrolId={selectedMissedPatrolId}
        patrolCode={selectedMissedPatrolCode}
        clientId={null}
        endpointBase="reports"
      />
    </div>
  );
}

export default function ReportsPage() {
  return (
    <Suspense fallback={<div style={{ padding: '24px', color: '#64748b' }}>Loading Reports &amp; Analytics...</div>}>
      <ReportsPageContent />
    </Suspense>
  );
}
