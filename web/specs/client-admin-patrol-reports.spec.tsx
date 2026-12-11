import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ReportsPage from '../src/app/dashboard/reports/page';
import { apiClient } from '../src/app/lib/axios';

let mockSearchParams = new URLSearchParams();

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: jest.fn(),
    replace: jest.fn(),
    prefetch: jest.fn(),
  }),
  useSearchParams: () => mockSearchParams,
  usePathname: () => '/dashboard/reports',
}));

jest.mock('../src/app/lib/axios', () => ({
  apiClient: {
    get: jest.fn(),
  },
}));

jest.mock('react-hot-toast', () => ({
  __esModule: true,
  default: {
    error: jest.fn(),
    success: jest.fn(),
    loading: jest.fn(),
    dismiss: jest.fn(),
  },
}));

jest.mock('../src/app/providers/theme-provider', () => ({
  useTheme: () => ({
    theme: 'light',
    toggleTheme: jest.fn(),
  }),
}));

const sampleInspectionSession = {
  id: 'sess-1007',
  patrolCode: 'PATROL-SESSION-001007',
  status: 'COMPLETED',
  checkpointCompletionStatus: 'COMPLETED',
  startedAt: '2026-12-07T19:21:32.000Z',
  endedAt: '2026-12-07T19:22:04.000Z',
  dateFormatted: '7 Dec 2026',
  startTimeFormatted: '11:21:32 PM',
  endTimeFormatted: '11:22:04 PM',
  siteName: 'RT 11 - Cleopatra Tower',
  routeName: 'Technical Check Roof Top',
  shiftName: 'Security - Night',
  durationSeconds: 32,
  durationFormatted: '32 sec',
  totalCheckpoints: 1,
  scannedCheckpoints: 1,
  missedCheckpoints: 0,
  compliancePct: 100,
  employeeId: 'emp-ikram',
  employeeName: 'Ikramul Haque',
  employeeCode: 'EMP-000011',
  employeeRole: 'Security Guard',
  assignment: {
    assignmentType: 'ROUTE',
    employee: {
      id: 'emp-ikram',
      firstName: 'Ikramul',
      lastName: 'Haque',
      employeeNumber: 'EMP-000011',
      role: 'SECURITY',
    },
    site: { id: 'site-1', name: 'RT 11 - Cleopatra Tower' },
    shift: { id: 'shift-1', name: 'Security - Night', startTime: '22:00', endTime: '07:00' },
    patrolRoute: {
      name: 'Technical Check Roof Top',
      routeGates: [
        {
          gateId: 'g-1',
          sequence: 1,
          gate: { id: 'g-1', name: 'Roof Access Door', isActive: true },
        },
      ],
    },
    assignmentGates: [],
  },
  checkpoints: [
    {
      id: 'cp-1',
      gateId: 'g-1',
      scannedAt: '2026-12-07T19:21:50.000Z',
      completedAt: '2026-12-07T19:21:55.000Z',
      status: 'COMPLETED',
      gate: { id: 'g-1', name: 'Roof Access Door', isActive: true },
      subTaskResponses: [],
    },
  ],
  incidents: [],
  snags: [],
};

const sampleIncompleteSession = {
  ...sampleInspectionSession,
  id: 'sess-1008',
  patrolCode: 'PATROL-SESSION-001008',
  checkpointCompletionStatus: 'INCOMPLETE',
  totalCheckpoints: 4,
  scannedCheckpoints: 3,
  missedCheckpoints: 1,
  compliancePct: 75,
};

function renderWithQueryClient(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

describe('Client Admin Reports Page — Community Manager Patrol Table & Modal Parity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSearchParams = new URLSearchParams();

    (apiClient.get as jest.Mock).mockImplementation((url: string) => {
      if (url.startsWith('/employees')) return Promise.resolve({ data: [] });
      if (url.startsWith('/sites')) return Promise.resolve({ data: [] });
      if (url.startsWith('/shifts')) return Promise.resolve({ data: [] });
      if (url.startsWith('/gates')) return Promise.resolve({ data: [] });
      if (url.startsWith('/reports/analytics')) {
        return Promise.resolve({ data: { totalInspections: 554 } });
      }
      if (url.startsWith('/reports/inspections/sess-1007')) {
        return Promise.resolve({ data: sampleInspectionSession });
      }
      if (url.startsWith('/reports/inspections/sess-1008/missed-checkpoints')) {
        return Promise.resolve({
          data: {
            patrolId: 'sess-1008',
            patrolCode: 'PATROL-SESSION-001008',
            status: 'COMPLETED',
            employeeName: 'Ikramul Haque',
            employeeCode: 'EMP-000011',
            employeeRole: 'Security Guard',
            siteName: 'RT 11 - Cleopatra Tower',
            routeName: 'Technical Check Roof Top',
            shiftName: 'Security - Night',
            totalCheckpoints: 4,
            scannedCheckpoints: 3,
            missedCheckpoints: 1,
            missedGates: [],
          },
        });
      }
      if (url.startsWith('/reports/inspections')) {
        return Promise.resolve({
          data: [sampleInspectionSession, sampleIncompleteSession],
          pagination: {
            page: 1,
            limit: 10,
            total: 554,
            totalPages: 56,
          },
        });
      }
      return Promise.resolve({ data: [] });
    });
  });

  it('renders Community Manager columns in exact order and displays accurate Patrol Records Found count', async () => {
    renderWithQueryClient(<ReportsPage />);

    await waitFor(() => {
      expect(screen.getByText('554 Patrol Records Found')).toBeTruthy();
    });

    const headers = Array.from(document.querySelectorAll('table th')).map((th) =>
      th.textContent?.trim(),
    );

    expect(headers).toEqual([
      'Patrol Code',
      'Employee',
      'Date',
      'Route / Target',
      'Shift',
      'Start Time',
      'End Time',
      'Duration',
      'Total',
      'Scanned',
      'Missed',
      'Status',
      'Actions',
    ]);

    expect(screen.getByText('PATROL-SESSION-001007')).toBeTruthy();
    expect(screen.getAllByText('Ikramul Haque').length).toBeGreaterThan(0);
    expect(screen.getAllByText('7 Dec 2026').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Technical Check Roof Top').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Security - Night').length).toBeGreaterThan(0);
    expect(screen.getAllByText('11:21:32 PM').length).toBeGreaterThan(0);
    expect(screen.getAllByText('11:22:04 PM').length).toBeGreaterThan(0);
    expect(screen.getAllByText('32 sec').length).toBeGreaterThan(0);
  });

  it('opens DetailedReportModal when clicking Patrol Code or Report button', async () => {
    renderWithQueryClient(<ReportsPage />);

    await waitFor(() => {
      expect(screen.getByText('PATROL-SESSION-001007')).toBeTruthy();
    });

    // Click Patrol Code button in column 1
    fireEvent.click(
      screen.getByRole('button', {
        name: /View detailed inspection report for PATROL-SESSION-001007/i,
      }),
    );

    await waitFor(() => {
      expect(
        screen.getByText('Patrol Report: PATROL-SESSION-001007'),
      ).toBeTruthy();
    });

    // Close modal via Esc or close button
    fireEvent.click(screen.getByRole('button', { name: /Close/i }));

    await waitFor(() => {
      expect(
        screen.queryByText('Patrol Report: PATROL-SESSION-001007'),
      ).toBeNull();
    });

    // Click Report button in Actions column
    const reportButtons = screen.getAllByRole('button', { name: /^Report$/i });
    fireEvent.click(reportButtons[0]);

    await waitFor(() => {
      expect(
        screen.getByText('Patrol Report: PATROL-SESSION-001007'),
      ).toBeTruthy();
    });
  });

  it('filters by Patrol Status (Completed / Incomplete / All) and supports Rows per page (10 / 20 / 50 / All)', async () => {
    renderWithQueryClient(<ReportsPage />);

    await waitFor(() => {
      expect(screen.getByText('554 Patrol Records Found')).toBeTruthy();
    });

    const statusSelect = screen.getByLabelText(
      /Filter Patrol Sessions by Completion Status/i,
    ) as HTMLSelectElement;
    fireEvent.change(statusSelect, { target: { value: 'INCOMPLETE' } });

    await waitFor(() => {
      expect(apiClient.get).toHaveBeenCalledWith(
        expect.stringContaining('completionStatus=INCOMPLETE'),
      );
    });

    const rowsPerPageSelect = screen.getByLabelText(
      /Table rows per page/i,
    ) as HTMLSelectElement;
    const optionValues = Array.from(rowsPerPageSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(['10', '20', '50', 'all']);

    fireEvent.change(rowsPerPageSelect, { target: { value: 'all' } });

    await waitFor(() => {
      expect(apiClient.get).toHaveBeenCalledWith(
        expect.stringContaining('limit=all'),
      );
    });
  });

  it('opens MissedCheckpointsModal using Client Admin endpoint when clicking missed count', async () => {
    renderWithQueryClient(<ReportsPage />);

    await waitFor(() => {
      expect(
        screen.getByRole('button', {
          name: /View 1 missed checkpoint\(s\) for PATROL-SESSION-001008/i,
        }),
      ).toBeTruthy();
    });

    fireEvent.click(
      screen.getByRole('button', {
        name: /View 1 missed checkpoint\(s\) for PATROL-SESSION-001008/i,
      }),
    );

    await waitFor(() => {
      expect(apiClient.get).toHaveBeenCalledWith(
        '/reports/inspections/sess-1008/missed-checkpoints',
      );
    });
  });
});
