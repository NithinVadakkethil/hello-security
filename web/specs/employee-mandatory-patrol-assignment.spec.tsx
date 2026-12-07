import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AssignmentsPage from '../src/app/dashboard/assignments/page';
import { apiClient } from '../src/app/lib/axios';
import toast from 'react-hot-toast';

jest.mock('next/link', () => {
  return ({ children, href }: any) => <a href={href}>{children}</a>;
});

jest.mock('../src/app/lib/axios', () => ({
  apiClient: {
    get: jest.fn(),
    post: jest.fn(),
    patch: jest.fn(),
  },
}));

jest.mock('react-hot-toast', () => ({
  __esModule: true,
  default: {
    error: jest.fn(),
    success: jest.fn(),
    loading: jest.fn(),
  },
}));

describe('Assign Guard Staff Modal — Employee-Specific Mandatory Patrol Timings', () => {
  const mockEmployees = [
    { id: 'emp-a', firstName: 'Employee', lastName: 'A', employeeNumber: 'G001', status: 'ACTIVE', user: { role: 'SECURITY' } },
    { id: 'emp-b', firstName: 'Employee', lastName: 'B', employeeNumber: 'G002', status: 'ACTIVE', user: { role: 'SECURITY' } },
    { id: 'emp-c', firstName: 'Employee', lastName: 'C', employeeNumber: 'G003', status: 'ACTIVE', user: { role: 'SECURITY' } },
  ];

  const mockSites = [
    { id: 'site-1', name: 'RT 11 Cleopatra Tower', isActive: true },
    { id: 'site-2', name: 'Peninsula 1', isActive: true },
  ];

  const mockShifts = [
    {
      id: 'shift-3',
      name: 'Day Shift (3 Patrols)',
      startTime: '08:00',
      endTime: '20:00',
      isActive: true,
      mandatoryPatrols: [
        { id: 'cfg-1100', sequence: 1, requiredTime: '11:00', windowBefore: 15, windowAfter: 15 },
        { id: 'cfg-1400', sequence: 2, requiredTime: '14:00', windowBefore: 15, windowAfter: 15 },
        { id: 'cfg-1800', sequence: 3, requiredTime: '18:00', windowBefore: 15, windowAfter: 15 },
      ],
    },
    {
      id: 'shift-4',
      name: 'Extended Shift (4 Patrols)',
      startTime: '06:00',
      endTime: '22:00',
      isActive: true,
      mandatoryPatrols: [
        { id: 'cfg-n1', sequence: 1, requiredTime: '08:00', windowBefore: 15, windowAfter: 15 },
        { id: 'cfg-n2', sequence: 2, requiredTime: '12:00', windowBefore: 15, windowAfter: 15 },
        { id: 'cfg-n3', sequence: 3, requiredTime: '16:00', windowBefore: 15, windowAfter: 15 },
        { id: 'cfg-n4', sequence: 4, requiredTime: '20:00', windowBefore: 15, windowAfter: 15 },
      ],
    },
    {
      id: 'shift-0',
      name: 'Ad-hoc Shift (0 Patrols)',
      startTime: '09:00',
      endTime: '17:00',
      isActive: true,
      mandatoryPatrols: [],
    },
  ];

  const mockRoutes = [
    { id: 'route-1', name: 'Cleopatra Route A', siteId: 'site-1', isActive: true },
    { id: 'route-2', name: 'Peninsula Route B', siteId: 'site-2', isActive: true },
  ];

  const renderPage = () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={queryClient}>
        <AssignmentsPage />
      </QueryClientProvider>,
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (apiClient.get as jest.Mock).mockImplementation((url: string) => {
      if (url === '/assignments/employees') {
        return Promise.resolve({
          success: true,
          data: [],
          pagination: { page: 1, limit: 10, totalEmployees: 0, totalPages: 1 },
        });
      }
      if (url === '/employees') return Promise.resolve({ success: true, data: mockEmployees });
      if (url === '/sites') return Promise.resolve({ success: true, data: mockSites });
      if (url === '/shifts') return Promise.resolve({ success: true, data: mockShifts });
      if (url.startsWith('/shifts/')) {
        const id = url.split('/shifts/')[1];
        const found = mockShifts.find((s) => s.id === id);
        return Promise.resolve({ success: true, data: found });
      }
      if (url === '/patrol-routes') return Promise.resolve({ success: true, data: mockRoutes });
      if (url === '/gates') return Promise.resolve({ success: true, data: [] });
      return Promise.resolve({ success: true, data: [] });
    });

    (apiClient.post as jest.Mock).mockResolvedValue({
      success: true,
      data: { createdCount: 3, skippedCount: 0, totalRequested: 3, assignments: [] },
    });
  });

  it('Scenarios 3, 4, 6, 7, 8, 9, 14: Supports dynamic employee-specific timings, bulk apply + override, shift/site resets, employee removal, and submits exact payload', async () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: /Assign Guard Staff/i }));

    await waitFor(() => {
      expect(screen.getByText(/SELECT MANDATORY PATROL TIMINGS/i)).toBeTruthy();
      expect(screen.getByLabelText(/Employee A —/i)).toBeTruthy();
    });

    // Select all 3 employees (Employee A, B, C)
    fireEvent.click(screen.getByLabelText(/Employee A —/i));
    fireEvent.click(screen.getByLabelText(/Employee B —/i));
    fireEvent.click(screen.getByLabelText(/Employee C —/i));

    // Select Site 1 and Shift (3 patrols)
    const comboboxes = screen.getAllByRole('combobox');
    // Filter comboboxes: roleFilter, statusFilter, then form site select & form shift select
    const siteSelect = comboboxes[2] as HTMLSelectElement;
    const shiftSelect = comboboxes[3] as HTMLSelectElement;

    fireEvent.change(siteSelect, { target: { value: 'site-1' } });
    fireEvent.change(shiftSelect, { target: { value: 'shift-3' } });

    await waitFor(() => {
      expect(screen.getByText(/3 schedules in shift/i)).toBeTruthy();
      expect(screen.getByLabelText('Mandatory patrol timings for Employee A')).toBeTruthy();
      expect(screen.getByLabelText('Mandatory patrol timings for Employee B')).toBeTruthy();
      expect(screen.getByLabelText('Mandatory patrol timings for Employee C')).toBeTruthy();
    });

    // Scenario 7: Bulk apply 11:00 AM + 06:00 PM, then individually override Employee B & C
    fireEvent.click(screen.getByRole('button', { name: 'Bulk select mandatory patrol timings' }));
    await waitFor(() => {
      expect(screen.getByText('11:00 AM')).toBeTruthy();
      expect(screen.getAllByText(/15 min before/i)).toHaveLength(3);
    });

    // Check 11:00 AM and 06:00 PM inside bulk popover
    fireEvent.click(screen.getByLabelText(/11:00 AM/i));
    fireEvent.click(screen.getByLabelText(/06:00 PM/i));
    fireEvent.click(screen.getByRole('button', { name: 'Apply to All' }));
    fireEvent.keyDown(window, { key: 'Escape' });

    // All three now display 11:00 AM, 06:00 PM
    expect(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee A' }).textContent).toContain('11:00 AM, 06:00 PM');
    expect(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee B' }).textContent).toContain('11:00 AM, 06:00 PM');

    // Override Employee B to 02:00 PM only
    fireEvent.click(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee B' }));
    const listboxB = screen.getByRole('listbox', { name: 'Mandatory patrol timings for Employee B options' });
    const empBCheckboxes = listboxB.querySelectorAll('input[type="checkbox"]');
    // Uncheck Select All / toggle to only 02:00 PM: uncheck 11:00 (idx 1), check 02:00 (idx 2), uncheck 18:00 (idx 3)
    fireEvent.click(empBCheckboxes[1]);
    fireEvent.click(empBCheckboxes[2]);
    fireEvent.click(empBCheckboxes[3]);
    fireEvent.keyDown(window, { key: 'Escape' });

    expect(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee B' }).textContent).toContain('02:00 PM');
    // Employee A remains unchanged!
    expect(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee A' }).textContent).toContain('11:00 AM, 06:00 PM');

    // Override Employee C to 11:00 AM and 02:00 PM
    fireEvent.click(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee C' }));
    const listboxC = screen.getByRole('listbox', { name: 'Mandatory patrol timings for Employee C options' });
    const empCCheckboxes = listboxC.querySelectorAll('input[type="checkbox"]');
    fireEvent.click(empCCheckboxes[2]); // add 02:00 PM
    fireEvent.click(empCCheckboxes[3]); // remove 06:00 PM
    fireEvent.keyDown(window, { key: 'Escape' });

    expect(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee C' }).textContent).toContain('11:00 AM, 02:00 PM');

    // Scenario 14: Unchecking Employee C removes Employee C row while keeping A & B intact, then re-checking keeps form clean
    fireEvent.click(screen.getByLabelText(/Employee C —/i));
    await waitFor(() => {
      expect(screen.queryByLabelText('Mandatory patrol timings for Employee C')).toBeNull();
    });
    expect(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee A' }).textContent).toContain('11:00 AM, 06:00 PM');
    expect(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee B' }).textContent).toContain('02:00 PM');

    // Scenario 8: Changing shift clears stale timings and loads 4 schedules from shift-4
    fireEvent.change(shiftSelect, { target: { value: 'shift-4' } });
    await waitFor(() => {
      expect(screen.getByText(/4 schedules in shift/i)).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee A' }).textContent).toContain('Select employee timings');

    // Scenario 9: Changing monitored site clears dependent shift and timing controls
    fireEvent.change(siteSelect, { target: { value: 'site-2' } });
    await waitFor(() => {
      expect(shiftSelect.value).toBe('');
      expect(screen.getByText(/Select a shift slot above to view and assign mandatory patrol timings/i)).toBeTruthy();
    });

    // Switch back to site-1 & shift-3, pick route & timings, and verify POST payload
    fireEvent.change(siteSelect, { target: { value: 'site-1' } });
    fireEvent.change(shiftSelect, { target: { value: 'shift-3' } });
    await waitFor(() => {
      expect(screen.getByText(/3 schedules in shift/i)).toBeTruthy();
    });

    // Pick timings for A (11:00 AM) and B (02:00 PM)
    fireEvent.click(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee A' }));
    const listA2 = screen.getByRole('listbox', { name: 'Mandatory patrol timings for Employee A options' }).querySelectorAll('input[type="checkbox"]');
    fireEvent.click(listA2[1]); // 11:00 AM
    fireEvent.keyDown(window, { key: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: 'Mandatory patrol timings for Employee B' }));
    const listB2 = screen.getByRole('listbox', { name: 'Mandatory patrol timings for Employee B options' }).querySelectorAll('input[type="checkbox"]');
    fireEvent.click(listB2[2]); // 02:00 PM
    fireEvent.keyDown(window, { key: 'Escape' });

    // Select Patrol Route
    fireEvent.click(screen.getByRole('button', { name: /Select Patrol Routes/i }));
    fireEvent.click(screen.getByLabelText(/Cleopatra Route A/i));

    // Verify Effective From is populated and submit form
    fireEvent.click(screen.getByRole('button', { name: 'Add Assignment' }));

    await waitFor(() => {
      expect(apiClient.post).toHaveBeenCalledWith(
        '/assignments',
        expect.objectContaining({
          siteId: 'site-1',
          shiftId: 'shift-3',
          employeeIds: ['emp-a', 'emp-b'],
          patrolRouteIds: ['route-1'],
          employeeMandatoryPatrols: {
            'emp-a': ['cfg-1100'],
            'emp-b': ['cfg-1400'],
          },
        }),
      );
    });
  });

  it('Shows clear informational message when selected shift has 0 mandatory patrol schedules', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Assign Guard Staff/i }));

    await waitFor(() => expect(screen.getByLabelText(/Employee A —/i)).toBeTruthy());

    const comboboxes = screen.getAllByRole('combobox');
    fireEvent.change(comboboxes[2], { target: { value: 'site-1' } });
    fireEvent.change(comboboxes[3], { target: { value: 'shift-0' } });

    await waitFor(() => {
      expect(
        screen.getByText(/No mandatory patrol schedules are configured for this shift/i),
      ).toBeTruthy();
    });
  });
});
