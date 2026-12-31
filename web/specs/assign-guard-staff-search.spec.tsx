import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AssignmentsPage from '../src/app/dashboard/assignments/page';
import { apiClient } from '../src/app/lib/axios';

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

describe('Assign Guard Staff Modal — Staff & Patrol Route Search', () => {
  const mockEmployees = [
    { id: 'emp-1', firstName: 'Ikramul', lastName: 'Haque', employeeNumber: 'EMP-000011', status: 'ACTIVE', user: { role: 'SECURITY' } },
    { id: 'emp-2', firstName: 'Ravi', lastName: 'Kumar', employeeNumber: 'EMP-000022', status: 'ACTIVE', user: { role: 'TECHNICIAN' } },
    { id: 'emp-3', firstName: 'Arjun', lastName: 'Nair', employeeNumber: 'EMP-000033', status: 'ACTIVE', user: { role: 'SECURITY' } },
    { id: 'emp-4', firstName: 'Sara', lastName: 'Ali', employeeNumber: 'EMP-000044', status: 'ACTIVE', user: { role: 'CLEANER' } },
  ];

  const mockSites = [{ id: 'site-1', name: 'RT 11 Cleopatra Tower', isActive: true }];

  const mockShifts = [
    { id: 'shift-1', name: 'Day Shift', startTime: '08:00', endTime: '20:00', isActive: true, mandatoryPatrols: [] },
  ];

  const mockRoutes = [
    { id: 'route-1', name: 'Roof Top Check', routeCode: 'RT-101', siteId: 'site-1', isActive: true },
    { id: 'route-2', name: 'Basement Parking', routeCode: 'BP-202', siteId: 'site-1', isActive: true },
    { id: 'route-3', name: 'Main Lobby Perimeter', routeCode: 'ML-303', siteId: 'site-1', isActive: true },
  ];

  const renderPage = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={qc}>
        <AssignmentsPage />
      </QueryClientProvider>,
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (apiClient.get as jest.Mock).mockImplementation((url: string) => {
      if (url.startsWith('/assignments/summary')) return Promise.resolve({ data: [], pagination: { totalPages: 1 } });
      if (url === '/employees') return Promise.resolve({ data: mockEmployees });
      if (url === '/sites') return Promise.resolve({ data: mockSites });
      if (url === '/shifts') return Promise.resolve({ data: mockShifts });
      if (url.startsWith('/shifts/')) return Promise.resolve({ data: mockShifts[0] });
      if (url === '/patrol-routes') return Promise.resolve({ data: mockRoutes });
      if (url.startsWith('/gates')) return Promise.resolve({ data: [] });
      return Promise.resolve({ data: [] });
    });
    (apiClient.post as jest.Mock).mockResolvedValue({ data: { createdCount: 2, skippedCount: 0 } });
  });

  it('filters staff by name/ID/role, preserves hidden selections, and scopes Select All to visible results', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Assign Guard Staff/i }));
    await waitFor(() => {
      expect(screen.getByText(/Ikramul Haque/i)).toBeTruthy();
    });

    const staffSearch = screen.getByLabelText('Search security guard staff');

    // Search by employee ID (case-insensitive + extra spaces)
    fireEvent.change(staffSearch, { target: { value: '  emp-000022  ' } });
    expect(screen.getByText(/Ravi Kumar/i)).toBeTruthy();
    expect(screen.queryByText(/Ikramul Haque/i)).toBeNull();
    fireEvent.click(screen.getByLabelText(/Ravi Kumar/i));
    expect(screen.getByText('1 selected')).toBeTruthy();

    // Search by role and use Select All on filtered results (must keep hidden Ravi selected)
    fireEvent.change(staffSearch, { target: { value: 'security' } });
    expect(screen.getByText(/Ikramul Haque/i)).toBeTruthy();
    expect(screen.getByText(/Arjun Nair/i)).toBeTruthy();
    expect(screen.queryByText(/Ravi Kumar/i)).toBeNull();
    expect(screen.getByText('Select All (2)')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Select All (2)'));
    expect(screen.getByText('3 selected')).toBeTruthy();

    // Uncheck Select All while filtered -> removes only visible security guards, keeps hidden Ravi
    fireEvent.click(screen.getByLabelText('Select All (2)'));
    expect(screen.getByText('1 selected')).toBeTruthy();

    // Re-select by name
    fireEvent.change(staffSearch, { target: { value: 'IKRAMUL' } });
    fireEvent.click(screen.getByLabelText(/Ikramul Haque/i));
    expect(screen.getByText('2 selected')).toBeTruthy();

    // Empty state
    fireEvent.change(staffSearch, { target: { value: 'does-not-exist' } });
    expect(screen.getByText('No matching employees found.')).toBeTruthy();

    // Clear search restores full list and preserves selections
    fireEvent.click(screen.getByLabelText('Clear staff search'));
    expect(screen.getByText('Select All (4)')).toBeTruthy();
    expect((screen.getByLabelText(/Ravi Kumar/i) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Ikramul Haque/i) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Arjun Nair/i) as HTMLInputElement).checked).toBe(false);
  });

  it('filters patrol routes by name/code, preserves selections across searches, and submits selected IDs', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Assign Guard Staff/i }));
    await waitFor(() => {
      expect(screen.getByText(/Ikramul Haque/i)).toBeTruthy();
    });

    // Select employee, site, shift
    fireEvent.click(screen.getByLabelText(/Ikramul Haque/i));
    const comboboxes = screen.getAllByRole('combobox');
    const siteSelect = comboboxes[2] as HTMLSelectElement;
    const shiftSelect = comboboxes[3] as HTMLSelectElement;
    fireEvent.change(siteSelect, { target: { value: 'site-1' } });
    fireEvent.change(shiftSelect, { target: { value: 'shift-1' } });

    // Open route dropdown
    fireEvent.click(screen.getByRole('button', { name: /Select Patrol Routes/i }));
    const routeSearch = screen.getByLabelText('Search patrol routes');

    // Search by route name
    fireEvent.change(routeSearch, { target: { value: 'roof' } });
    expect(screen.getByText(/Roof Top Check/i)).toBeTruthy();
    expect(screen.queryByText(/Basement Parking/i)).toBeNull();
    fireEvent.click(screen.getByLabelText(/Roof Top Check/i));

    // Search by route code (Roof Top Check stays selected on trigger button, but is filtered out of dropdown checkboxes)
    fireEvent.change(routeSearch, { target: { value: 'bp-202' } });
    expect(screen.getByLabelText(/Basement Parking/i)).toBeTruthy();
    expect(screen.queryByLabelText(/Roof Top Check/i)).toBeNull();
    fireEvent.click(screen.getByLabelText(/Basement Parking/i));
    expect(screen.getByText('2 routes selected')).toBeTruthy();

    // Empty state
    fireEvent.change(routeSearch, { target: { value: 'zzz-unknown' } });
    expect(screen.getByText('No matching patrol routes found.')).toBeTruthy();

    // Clear search restores all routes and keeps selections
    fireEvent.click(screen.getByLabelText('Clear route search'));
    expect(screen.getByText('Select All (3)')).toBeTruthy();
    expect((screen.getByLabelText(/Roof Top Check/i) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Basement Parking/i) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Main Lobby Perimeter/i) as HTMLInputElement).checked).toBe(false);

    // Submit assignment and verify exact employeeIds and patrolRouteIds
    fireEvent.click(screen.getByRole('button', { name: 'Add Assignment' }));
    await waitFor(() => {
      expect(apiClient.post).toHaveBeenCalledWith(
        '/assignments',
        expect.objectContaining({
          siteId: 'site-1',
          shiftId: 'shift-1',
          employeeIds: ['emp-1'],
          patrolRouteIds: ['route-1', 'route-2'],
        }),
      );
    });
  });
});
