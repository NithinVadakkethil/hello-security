'use client';

import { ChevronDown, Clock, Users } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';

export interface ShiftMandatoryPatrolOption {
  id: string;
  sequence?: number;
  requiredTime: string;
  windowBefore: number;
  windowAfter: number;
}

export function formatMandatoryTimeLabel(timeStr?: string | null): string {
  if (!timeStr) return 'N/A';
  const trimmed = String(timeStr).trim();
  const match = trimmed.match(/^(\d{1,2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i);
  if (!match) return trimmed;

  let hours = parseInt(match[1], 10);
  const minutes = match[2] ? parseInt(match[2], 10) : 0;
  const periodParam = match[3]?.toUpperCase();

  if (periodParam === 'PM' && hours < 12) hours += 12;
  if (periodParam === 'AM' && hours === 12) hours = 0;

  if (isNaN(hours) || hours < 0 || hours > 23 || isNaN(minutes) || minutes < 0 || minutes > 59) {
    return trimmed;
  }

  const suffix = hours >= 12 ? 'PM' : 'AM';
  const displayHour = hours % 12 === 0 ? 12 : hours % 12;
  return `${String(displayHour).padStart(2, '0')}:${String(minutes).padStart(2, '0')} ${suffix}`;
}

export function formatMandatoryOptionDescription(opt: ShiftMandatoryPatrolOption): string {
  const before = opt.windowBefore ?? 15;
  const after = opt.windowAfter ?? 15;
  return `${formatMandatoryTimeLabel(opt.requiredTime)} — ${before} min before / ${after} min after`;
}

interface MultiTimingDropdownProps {
  options: ShiftMandatoryPatrolOption[];
  selectedIds: string[];
  onChange: (ids: string[]) => void;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  hasError?: boolean;
}

export function MultiTimingDropdown({
  options,
  selectedIds,
  onChange,
  placeholder = '-- Select Mandatory Patrol Timings --',
  disabled = false,
  ariaLabel = 'Select mandatory patrol timings',
  hasError = false,
}: MultiTimingDropdownProps) {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.stopImmediatePropagation();
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isOpen]);

  const validSelected = selectedIds.filter((id) => options.some((o) => o.id === id));
  const isAllSelected = options.length > 0 && options.every((o) => validSelected.includes(o.id));
  const isSomeSelected = validSelected.length > 0 && !isAllSelected;

  const getButtonLabel = () => {
    if (options.length === 0) return 'No mandatory patrol schedules';
    if (validSelected.length === 0) return placeholder;
    const selectedOpts = options.filter((o) => validSelected.includes(o.id));
    if (selectedOpts.length === 1) {
      return formatMandatoryTimeLabel(selectedOpts[0].requiredTime);
    }
    if (selectedOpts.length === options.length) {
      return `All timings (${selectedOpts.map((o) => formatMandatoryTimeLabel(o.requiredTime)).join(', ')})`;
    }
    return selectedOpts.map((o) => formatMandatoryTimeLabel(o.requiredTime)).join(', ');
  };

  return (
    <div ref={containerRef} style={{ position: 'relative', width: '100%' }}>
      <button
        type="button"
        aria-label={ariaLabel}
        aria-expanded={isOpen}
        disabled={disabled || options.length === 0}
        className="form-input"
        onClick={() => setIsOpen((prev) => !prev)}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          width: '100%',
          textAlign: 'left',
          cursor: disabled || options.length === 0 ? 'not-allowed' : 'pointer',
          opacity: disabled || options.length === 0 ? 0.6 : 1,
          borderColor: hasError
            ? 'var(--danger)'
            : isOpen
            ? 'var(--primary)'
            : undefined,
        }}
      >
        <span
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontSize: '0.83rem',
            color: validSelected.length > 0 ? 'var(--text-color)' : 'var(--text-muted)',
          }}
        >
          {getButtonLabel()}
        </span>
        <ChevronDown
          size={15}
          style={{
            flexShrink: 0,
            opacity: 0.7,
            transition: 'transform 0.2s ease',
            transform: isOpen ? 'rotate(180deg)' : 'rotate(0deg)',
          }}
        />
      </button>

      {isOpen && options.length > 0 && (
        <div
          role="listbox"
          aria-label={`${ariaLabel} options`}
          aria-multiselectable="true"
          style={{
            position: 'absolute',
            top: 'calc(100% + 4px)',
            left: 0,
            right: 0,
            zIndex: 1100,
            maxHeight: '220px',
            overflowY: 'auto',
            border: '1px solid var(--border-color)',
            borderRadius: '6px',
            padding: '6px',
            background: 'var(--bg-secondary, #1e293b)',
            backdropFilter: 'blur(12px)',
            boxShadow: '0 12px 24px -4px rgba(0, 0, 0, 0.5)',
          }}
        >
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '7px 8px',
              cursor: 'pointer',
              borderRadius: '4px',
              fontSize: '0.82rem',
              fontWeight: 600,
              color: 'var(--text-primary)',
              borderBottom: '1px solid var(--border-color)',
              marginBottom: '4px',
              background: isAllSelected ? 'rgba(59, 130, 246, 0.15)' : 'transparent',
            }}
          >
            <input
              type="checkbox"
              checked={isAllSelected}
              ref={(el) => {
                if (el) el.indeterminate = isSomeSelected;
              }}
              onChange={(e) => {
                if (e.target.checked) {
                  onChange(options.map((o) => o.id));
                } else {
                  onChange([]);
                }
              }}
              style={{ cursor: 'pointer' }}
            />
            <span>Select All ({options.length})</span>
          </label>

          {options.map((opt) => {
            const isChecked = validSelected.includes(opt.id);
            const before = opt.windowBefore ?? 15;
            const after = opt.windowAfter ?? 15;
            return (
              <label
                key={opt.id}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '8px',
                  padding: '6px 8px',
                  cursor: 'pointer',
                  borderRadius: '4px',
                  fontSize: '0.82rem',
                  color: 'var(--text-primary)',
                  background: isChecked ? 'rgba(59, 130, 246, 0.15)' : 'transparent',
                }}
              >
                <input
                  type="checkbox"
                  value={opt.id}
                  checked={isChecked}
                  onChange={(e) => {
                    if (e.target.checked) {
                      onChange(Array.from(new Set([...validSelected, opt.id])));
                    } else {
                      onChange(validSelected.filter((id) => id !== opt.id));
                    }
                  }}
                  style={{ cursor: 'pointer', marginTop: '3px' }}
                />
                <div style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.3 }}>
                  <span style={{ fontWeight: 700 }}>
                    {formatMandatoryTimeLabel(opt.requiredTime)}
                  </span>
                  <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                    {before} min before / {after} min after
                  </span>
                </div>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface EmployeeMandatoryPatrolsSectionProps {
  shiftId?: string;
  shiftSchedules: ShiftMandatoryPatrolOption[];
  isLoadingShift?: boolean;
  selectedEmployees: Array<{ id: string; name: string; code?: string }>;
  employeeSelections: Record<string, string[]>;
  onEmployeeSelectionChange: (employeeId: string, configIds: string[]) => void;
  bulkSelectedIds: string[];
  onBulkSelectionChange: (configIds: string[]) => void;
  onApplyBulkToAll: (configIds: string[]) => void;
}

export function EmployeeMandatoryPatrolsSection({
  shiftId,
  shiftSchedules,
  isLoadingShift = false,
  selectedEmployees,
  employeeSelections,
  onEmployeeSelectionChange,
  bulkSelectedIds,
  onBulkSelectionChange,
  onApplyBulkToAll,
}: EmployeeMandatoryPatrolsSectionProps) {
  return (
    <div
      style={{
        border: '1px solid var(--border-color)',
        borderRadius: '8px',
        padding: '12px 14px',
        background: 'rgba(15, 23, 42, 0.25)',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          marginBottom: '8px',
        }}
      >
        <label
          className="form-label"
          style={{
            margin: 0,
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            fontWeight: 700,
            fontSize: '0.82rem',
            letterSpacing: '0.04em',
            textTransform: 'uppercase',
          }}
        >
          <Clock size={14} color="var(--primary)" />
          <span>SELECT MANDATORY PATROL TIMINGS</span>
        </label>

        {shiftId && shiftSchedules.length > 0 && (
          <span
            style={{
              fontSize: '0.72rem',
              fontWeight: 700,
              padding: '2px 8px',
              borderRadius: '10px',
              background: 'rgba(59, 130, 246, 0.15)',
              color: 'var(--primary)',
            }}
          >
            {shiftSchedules.length} schedule{shiftSchedules.length === 1 ? '' : 's'} in shift
          </span>
        )}
      </div>

      {!shiftId ? (
        <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-muted)' }}>
          Select a shift slot above to view and assign mandatory patrol timings.
        </p>
      ) : isLoadingShift ? (
        <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-muted)' }}>
          Loading mandatory patrol schedules for selected shift...
        </p>
      ) : shiftSchedules.length === 0 ? (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: '6px',
            background: 'rgba(100, 116, 139, 0.12)',
            border: '1px solid var(--border-color)',
            fontSize: '0.8rem',
            color: 'var(--text-secondary)',
          }}
        >
          No mandatory patrol schedules are configured for this shift. You can proceed with creating the assignment without mandatory patrol timings.
        </div>
      ) : selectedEmployees.length === 0 ? (
        <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-muted)' }}>
          Select one or more guard staff members above to assign individual mandatory patrol timings.
        </p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {/* Optional Bulk Selection Control */}
          <div
            style={{
              padding: '10px',
              borderRadius: '6px',
              background: 'var(--surface-color)',
              border: '1px solid var(--border-color)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                marginBottom: '6px',
                fontSize: '0.78rem',
                fontWeight: 600,
                color: 'var(--text-secondary)',
              }}
            >
              <Users size={13} />
              <span>Apply to all selected employees (optional)</span>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <div style={{ flex: 1 }}>
                <MultiTimingDropdown
                  options={shiftSchedules}
                  selectedIds={bulkSelectedIds}
                  onChange={onBulkSelectionChange}
                  placeholder="-- Bulk choose timings --"
                  ariaLabel="Bulk select mandatory patrol timings"
                />
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={bulkSelectedIds.length === 0}
                onClick={() => onApplyBulkToAll(bulkSelectedIds)}
                style={{
                  padding: '8px 12px',
                  fontSize: '0.8rem',
                  whiteSpace: 'nowrap',
                  opacity: bulkSelectedIds.length === 0 ? 0.5 : 1,
                }}
              >
                Apply to All
              </button>
            </div>
          </div>

          {/* Employee-Specific Schedule Rows */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              maxHeight: '260px',
              overflowY: 'visible',
            }}
          >
            {selectedEmployees.map((emp) => {
              const selectedForEmp = employeeSelections[emp.id] || [];
              const missingSelection = selectedForEmp.length === 0;
              return (
                <div
                  key={emp.id}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'minmax(150px, 1fr) minmax(220px, 1.4fr)',
                    gap: '10px',
                    alignItems: 'center',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    background: 'var(--surface-color)',
                    border: `1px solid ${missingSelection ? 'rgba(245, 158, 11, 0.45)' : 'var(--border-color)'}`,
                  }}
                >
                  <div>
                    <div style={{ fontSize: '0.83rem', fontWeight: 600, color: 'var(--text-color)' }}>
                      {emp.name}
                    </div>
                    {emp.code && (
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontFamily: 'monospace' }}>
                        {emp.code}
                      </div>
                    )}
                    {missingSelection && (
                      <div style={{ fontSize: '0.71rem', color: '#f59e0b', marginTop: '2px' }}>
                        Select at least 1 timing
                      </div>
                    )}
                  </div>

                  <MultiTimingDropdown
                    options={shiftSchedules}
                    selectedIds={selectedForEmp}
                    onChange={(ids) => onEmployeeSelectionChange(emp.id, ids)}
                    placeholder="-- Select employee timings --"
                    ariaLabel={`Mandatory patrol timings for ${emp.name}`}
                    hasError={missingSelection}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
