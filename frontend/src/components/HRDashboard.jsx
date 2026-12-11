import React, { useState } from 'react';
import { UserPlus, Lock, Plus, Building2, Trash2, RotateCcw, Check, Search, X } from 'lucide-react';
import {
  updateRemainingLeaves,
  incrementShortLeave,
  deleteEmployee,
  resetEmployeeLeaves,
  assignEmployeeSupervisor
} from '../api';

const MAX_ANNUAL_LEAVE = 14;
const MAX_CASUAL_LEAVE = 7;
const MONTHLY_SHORT_LEAVE_LIMIT = 2;

export default function HRDashboard({ currentUser, employees, onRefresh, onOpenAddModal, onShowDialog }) {
  const [localRemaining, setLocalRemaining] = useState({});
  const [selectedDeptFilter, setSelectedDeptFilter] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [busyEmpId, setBusyEmpId] = useState(null);
  const [savingField, setSavingField] = useState(null);

  const isHR = currentUser.role === 'HR';
  const isAdminOrHR = ['ADMIN', 'HR'].includes(currentUser.role);
  const canDeleteEmployee = (emp) => currentUser.role === 'ADMIN' || (isHR && emp.role !== 'ADMIN');
  const canAssignSupervisor = (emp) => {
    if (emp.role === 'EMPLOYEE') {
      return isAdminOrHR || (currentUser.role === 'MANAGER' && emp.dept === currentUser.dept);
    }
    if (['SUPERVISOR', 'MANAGER'].includes(emp.role)) {
      return isAdminOrHR;
    }
    return false;
  };
  const getAssignableSupervisors = (emp) => {
    if (emp.role === 'EMPLOYEE') {
      return employees.filter((s) => s.role === 'SUPERVISOR' && s.dept === emp.dept);
    }
    if (['SUPERVISOR', 'MANAGER'].includes(emp.role)) {
      return employees.filter((s) => s.role === 'ADMIN');
    }
    return [];
  };

  const normalizedSearch = searchQuery.trim().toLowerCase();

  const visibleEmployees = employees.filter((emp) => {
    let matchesRoleScope = false;
    if (isAdminOrHR) {
      matchesRoleScope = selectedDeptFilter === 'ALL' || emp.dept === selectedDeptFilter;
    } else if (currentUser.role === 'MANAGER') {
      matchesRoleScope =
        emp.dept === currentUser.dept && ['MANAGER', 'SUPERVISOR', 'EMPLOYEE'].includes(emp.role);
    } else if (currentUser.role === 'SUPERVISOR') {
      matchesRoleScope =
        emp.dept === currentUser.dept &&
        emp.role === 'EMPLOYEE' &&
        Number(emp.supervisorId) === Number(currentUser.id);
    } else {
      matchesRoleScope = emp.id === currentUser.id;
    }

    if (!matchesRoleScope) return false;
    if (!normalizedSearch) return true;

    return (
      (emp.name || '').toLowerCase().includes(normalizedSearch) ||
      (emp.email || '').toLowerCase().includes(normalizedSearch) ||
      String(emp.id).toLowerCase().includes(normalizedSearch) ||
      (emp.dept || '').toLowerCase().includes(normalizedSearch) ||
      (emp.role || '').toLowerCase().includes(normalizedSearch) ||
      (emp.supervisor?.name || '').toLowerCase().includes(normalizedSearch)
    );
  });

  const clearLocalField = (empId, field) => {
    setLocalRemaining((prev) => {
      const next = { ...prev };
      delete next[`${empId}_${field}`];
      return next;
    });
  };

  const clearLocalEmployee = (empId) => {
    setLocalRemaining((prev) => {
      const next = { ...prev };
      delete next[`${empId}_remainingAnnual`];
      delete next[`${empId}_remainingCasual`];
      delete next[`${empId}_shortLeavesTaken`];
      return next;
    });
  };

  const handleInputChange = (empId, field, value) => {
    setLocalRemaining((prev) => ({ ...prev, [`${empId}_${field}`]: value }));
  };

  const isValidReduction = (emp, field) => {
    const raw = localRemaining[`${emp.id}_${field}`];
    if (raw === undefined || raw === '') return false;
    const parsed = parseFloat(raw);
    if (isNaN(parsed)) return false;
    const safeVal = Math.round(parsed * 10) / 10;
    const currentVal = Number(emp[field]);
    const maxCap = field === 'remainingAnnual' ? MAX_ANNUAL_LEAVE : MAX_CASUAL_LEAVE;
    return safeVal < currentVal && safeVal <= maxCap;
  };

  const handleConfirmReduction = async (emp, field) => {
    if (!isHR) return;
    const raw = localRemaining[`${emp.id}_${field}`];
    const parsed = parseFloat(raw);
    if (isNaN(parsed)) {
      clearLocalField(emp.id, field);
      return;
    }

    const safeVal = Math.round(parsed * 10) / 10;
    const currentVal = Number(emp[field]);
    const maxCap = field === 'remainingAnnual' ? MAX_ANNUAL_LEAVE : MAX_CASUAL_LEAVE;
    const label = field === 'remainingAnnual' ? 'Annual Leave' : 'Casual Leave';

    if (safeVal === currentVal) {
      clearLocalField(emp.id, field);
      return;
    }

    if (safeVal > maxCap || safeVal > currentVal) {
      clearLocalField(emp.id, field);
      onShowDialog({
        type: 'error',
        title: 'Deduction Only',
        message:
          safeVal > maxCap
            ? `${label} cannot exceed the maximum of ${maxCap} days.`
            : `${label} is deduct-only and cannot be increased manually. Use Reset to restore balances.`
      });
      return;
    }

    const fieldKey = `${emp.id}_${field}`;
    setSavingField(fieldKey);
    try {
      const res = await updateRemainingLeaves(emp.id, { [field]: safeVal, requesterRole: currentUser.role });
      clearLocalField(emp.id, field);
      if (res.error) {
        onShowDialog({
          type: 'error',
          title: 'Update Error',
          message: res.error
        });
      }
      onRefresh();
    } finally {
      setSavingField(null);
    }
  };

  const handleDeductOnlyKeyDown = (e, emp, field) => {
    if (e.key === 'ArrowUp') {
      e.preventDefault();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      handleConfirmReduction(emp, field);
    } else if (e.key === 'Escape') {
      clearLocalField(emp.id, field);
      e.target.blur();
    }
  };

  const handleBlur = async (emp, field, value) => {
    if (!isHR) return;
    const parsed = parseFloat(value);
    if (isNaN(parsed)) {
      clearLocalField(emp.id, field);
      return;
    }

    const safeVal = Math.round(parsed * 10) / 10;

    if (field === 'remainingAnnual' || field === 'remainingCasual') {
      const currentVal = Number(emp[field]);
      const maxCap = field === 'remainingAnnual' ? MAX_ANNUAL_LEAVE : MAX_CASUAL_LEAVE;
      const label = field === 'remainingAnnual' ? 'Annual Leave' : 'Casual Leave';

      if (safeVal === currentVal) {
        clearLocalField(emp.id, field);
        return;
      }
      if (safeVal > maxCap || safeVal > currentVal) {
        clearLocalField(emp.id, field);
        onShowDialog({
          type: 'error',
          title: 'Deduction Only',
          message:
            safeVal > maxCap
              ? `${label} cannot exceed the maximum of ${maxCap} days.`
              : `${label} is deduct-only and cannot be increased manually. Use Reset to restore balances.`
        });
        return;
      }
      // Keep reduced value in localRemaining until HR clicks Confirm (or presses Enter)
      return;
    }

    if (field === 'shortLeavesTaken') {
      const currentVal = Number(emp.shortLeavesTaken);
      if (safeVal === currentVal) {
        clearLocalField(emp.id, field);
        return;
      }
      if (safeVal < 0 || safeVal > MONTHLY_SHORT_LEAVE_LIMIT) {
        clearLocalField(emp.id, field);
        onShowDialog({
          type: 'error',
          title: 'Invalid Short Leave Count',
          message: `Short leaves taken must be between 0 and ${MONTHLY_SHORT_LEAVE_LIMIT} per month.`
        });
        return;
      }
    }

    const res = await updateRemainingLeaves(emp.id, { [field]: safeVal, requesterRole: currentUser.role });
    clearLocalField(emp.id, field);
    if (res.error) {
      onShowDialog({
        type: 'error',
        title: 'Update Error',
        message: res.error
      });
    }
    onRefresh();
  };

  const handleIncrement = async (empId) => {
    if (!isHR) return;
    const res = await incrementShortLeave(empId, currentUser.role);
    clearLocalField(empId, 'shortLeavesTaken');
    if (res.error) {
      onShowDialog({
        type: 'error',
        title: 'Update Error',
        message: res.error
      });
    }
    onRefresh();
  };

  const handleResetLeaves = async (emp) => {
    if (!isAdminOrHR) return;
    const confirmed = window.confirm(
      `Reset leave balances for ${emp.name} (${emp.id}) back to Annual: ${MAX_ANNUAL_LEAVE} and Casual: ${MAX_CASUAL_LEAVE}?`
    );
    if (!confirmed) return;

    setBusyEmpId(emp.id);
    try {
      const res = await resetEmployeeLeaves(emp.id);
      clearLocalEmployee(emp.id);
      if (res.error) {
        onShowDialog({
          type: 'error',
          title: 'Reset Failed',
          message: res.error
        });
      } else {
        onShowDialog({
          type: 'success',
          title: 'Leave Balances Reset',
          message: `${emp.name}'s Annual Leave (${MAX_ANNUAL_LEAVE}) and Casual Leave (${MAX_CASUAL_LEAVE}) have been reset.`
        });
      }
      onRefresh();
    } catch (err) {
      onShowDialog({
        type: 'error',
        title: 'Reset Error',
        message: 'Failed to reset leave balances.'
      });
    } finally {
      setBusyEmpId(null);
    }
  };

  const handleDeleteEmployee = async (emp) => {
    if (!canDeleteEmployee(emp)) return;
    const confirmed = window.confirm(
      `Are you sure you want to permanently delete ${emp.name} (${emp.id})? This will also remove their leave requests and cannot be undone.`
    );
    if (!confirmed) return;

    setBusyEmpId(emp.id);
    try {
      const res = await deleteEmployee(emp.id);
      if (res.error) {
        onShowDialog({
          type: 'error',
          title: 'Delete Failed',
          message: res.error
        });
      } else {
        onShowDialog({
          type: 'success',
          title: 'Employee Deleted',
          message: `${emp.name} (${emp.id}) has been removed.`
        });
      }
      onRefresh();
    } catch (err) {
      onShowDialog({
        type: 'error',
        title: 'Delete Error',
        message: 'Failed to delete employee record.'
      });
    } finally {
      setBusyEmpId(null);
    }
  };

  const handleAssignSupervisor = async (emp, newSupValue) => {
    if (!canAssignSupervisor(emp)) return;
    setBusyEmpId(emp.id);
    try {
      const nextSupervisorId = newSupValue ? Number(newSupValue) : null;
      const res = await assignEmployeeSupervisor(emp.id, nextSupervisorId);
      if (res.error) {
        onShowDialog({
          type: 'error',
          title: 'Assignment Failed',
          message: res.error
        });
      } else {
        onShowDialog({
          type: 'success',
          title: 'Supervisor Updated',
          message: res.supervisor
            ? `${emp.name} is now assigned under ${res.supervisor.name}.`
            : `${emp.name} is now unassigned${emp.role === 'EMPLOYEE' ? ' (Direct to Manager)' : ''}.`
        });
      }
      onRefresh();
    } catch (err) {
      onShowDialog({
        type: 'error',
        title: 'Assignment Error',
        message: 'Failed to update supervisor assignment.'
      });
    } finally {
      setBusyEmpId(null);
    }
  };

  return (
    <div className="space-y-5 sm:space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl sm:text-2xl font-bold text-slate-900">
            {isAdminOrHR
              ? 'Company-Wide Staff & Leave Records'
              : currentUser.role === 'SUPERVISOR'
              ? 'Assigned Staff & Leave Records'
              : `${currentUser.dept} Department Staff Records`}
          </h2>
          <p className="text-xs sm:text-sm text-slate-500 mt-1">
            {isHR
              ? 'HR Exclusive: You can manually reduce remaining leave counts and increment short leaves.'
              : 'Read-Only View: Only HR is authorized to reduce remaining leave counts.'}
          </p>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 sm:gap-3 w-full sm:w-auto">
          <div className="relative w-full sm:w-56">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search name, email, ID..."
              aria-label="Search staff records"
              className="bg-white border border-slate-300 rounded-lg pl-9 pr-8 py-2 text-sm focus:ring-2 focus:ring-[#1178a4] focus:outline-none w-full"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                title="Clear search"
                aria-label="Clear search"
                className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600 rounded"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {isAdminOrHR && (
            <select
              value={selectedDeptFilter}
              onChange={(e) => setSelectedDeptFilter(e.target.value)}
              className="bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm font-medium focus:ring-2 focus:ring-[#1178a4] focus:outline-none w-full sm:w-auto"
            >
              <option value="ALL">All Departments</option>
              <option value="Audit">Audit</option>
              <option value="Tax">Tax</option>
              <option value="Secretarial">Secretarial</option>
              <option value="HR">HR</option>
              <option value="Accounting">Accounting</option>
            </select>
          )}

          {['HR', 'MANAGER', 'SUPERVISOR', 'ADMIN'].includes(currentUser.role) && (
            <button
              onClick={onOpenAddModal}
              className="flex items-center justify-center gap-2 px-4 py-2 bg-[#1178a4] hover:bg-[#0e6388] text-white text-sm font-semibold rounded-lg shadow-sm transition w-full sm:w-auto whitespace-nowrap"
            >
              <UserPlus className="w-4 h-4 shrink-0" /> Add Staff Credentials
            </button>
          )}
        </div>
      </div>

      {/* Mobile Card List (< md) */}
      <div className="md:hidden space-y-3">
        {visibleEmployees.length === 0 ? (
          <div className="bg-white rounded-xl shadow-sm border border-slate-200 p-8 text-center text-sm text-slate-500">
            {normalizedSearch ? 'No staff records match your search.' : 'No staff records found for this view.'}
          </div>
        ) : (
          visibleEmployees.map((emp) => {
            const annualVal =
              localRemaining[`${emp.id}_remainingAnnual`] !== undefined
                ? localRemaining[`${emp.id}_remainingAnnual`]
                : emp.remainingAnnual;

            const casualVal =
              localRemaining[`${emp.id}_remainingCasual`] !== undefined
                ? localRemaining[`${emp.id}_remainingCasual`]
                : emp.remainingCasual;

            const shortVal =
              localRemaining[`${emp.id}_shortLeavesTaken`] !== undefined
                ? localRemaining[`${emp.id}_shortLeavesTaken`]
                : emp.shortLeavesTaken;

            return (
              <div
                key={emp.id}
                className="bg-white rounded-xl shadow-sm border border-slate-200 p-4 space-y-3.5"
              >
                {/* Top Header: Name, Email/ID & Attendance */}
                <div className="flex items-start justify-between gap-2.5">
                  <div className="min-w-0">
                    <div className="font-bold text-slate-900 text-sm truncate">{emp.name}</div>
                    <div className="text-[11px] text-slate-500 break-all">
                      {emp.email} &bull; {emp.id}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                      <span
                        className={`inline-block px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                          emp.role === 'MANAGER'
                            ? 'bg-emerald-100 text-emerald-800'
                            : emp.role === 'SUPERVISOR'
                            ? 'bg-amber-100 text-amber-800'
                            : emp.role === 'HR'
                            ? 'bg-sky-100 text-[#1178a4]'
                            : emp.role === 'ADMIN'
                            ? 'bg-slate-800 text-white'
                            : 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {emp.role}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                        <Building2 className="w-3 h-3 shrink-0" /> {emp.dept}
                      </span>
                    </div>
                  </div>

                  <div className="shrink-0">
                    {emp.presentToday ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-emerald-100 text-emerald-800 whitespace-nowrap">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                        {emp.presentTime || 'Present'}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium bg-slate-100 text-slate-600 whitespace-nowrap">
                        <span className="w-1.5 h-1.5 rounded-full bg-slate-400"></span>
                        Not Marked
                      </span>
                    )}
                  </div>
                </div>

                {/* Assigned Supervisor (Employee, Supervisor, Manager rows) */}
                {['EMPLOYEE', 'SUPERVISOR', 'MANAGER'].includes(emp.role) && (
                  <div className="flex items-center justify-between gap-2 pt-2.5 border-t border-slate-100 text-xs">
                    <span className="font-semibold text-slate-500 whitespace-nowrap">
                      {emp.role === 'EMPLOYEE' ? 'Supervisor:' : 'Reports To:'}
                    </span>
                    {canAssignSupervisor(emp) ? (
                      <select
                        value={emp.supervisorId ?? ''}
                        disabled={busyEmpId === emp.id}
                        onChange={(e) => handleAssignSupervisor(emp, e.target.value)}
                        aria-label={`Assign supervisor for ${emp.name}`}
                        className="bg-slate-50 border border-slate-300 rounded-lg px-2 py-1 text-xs font-medium focus:ring-2 focus:ring-[#1178a4] focus:outline-none max-w-[190px] disabled:opacity-50"
                      >
                        <option value="">
                          {emp.role === 'EMPLOYEE' ? 'Unassigned (Direct to Manager)' : 'Unassigned (No Admin)'}
                        </option>
                        {getAssignableSupervisors(emp).map((sup) => (
                          <option key={sup.id} value={sup.id}>
                            {emp.role === 'EMPLOYEE' ? sup.name : `${sup.name} (Admin)`}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-sky-50 text-[#1178a4] border border-sky-200 whitespace-nowrap">
                        {emp.supervisor
                          ? emp.role === 'EMPLOYEE'
                            ? emp.supervisor.name
                            : `${emp.supervisor.name} (Admin)`
                          : emp.role === 'EMPLOYEE'
                          ? 'Direct to Manager'
                          : 'Unassigned'}
                      </span>
                    )}
                  </div>
                )}

                {/* 3-Column Leave Quota Grid */}
                <div className="grid grid-cols-3 gap-2 pt-3 border-t border-slate-100">
                  {/* Annual */}
                  <div className="bg-slate-50 rounded-lg p-2.5 border border-slate-200/80 text-center space-y-1.5">
                    <div className="text-[10px] font-bold uppercase text-slate-500">Annual</div>
                    <div className="inline-flex items-center gap-1 text-[10px] font-semibold text-[#1178a4]">
                      <Lock className="w-2.5 h-2.5" /> Allow: {emp.allowedAnnual}
                    </div>
                    {isHR ? (
                      <div className="flex items-center justify-center gap-1">
                        <input
                          type="number"
                          step="0.5"
                          max={Math.min(MAX_ANNUAL_LEAVE, Number(emp.remainingAnnual))}
                          value={annualVal}
                          onChange={(e) => handleInputChange(emp.id, 'remainingAnnual', e.target.value)}
                          onKeyDown={(e) => handleDeductOnlyKeyDown(e, emp, 'remainingAnnual')}
                          onWheel={(e) => e.target.blur()}
                          onBlur={(e) => handleBlur(emp, 'remainingAnnual', e.target.value)}
                          aria-label={`Remaining annual leaves for ${emp.name}`}
                          className={`w-full px-1.5 py-1 text-center font-bold text-sm border rounded-lg focus:ring-2 focus:ring-[#1178a4] focus:outline-none ${
                            Number(annualVal) <= 0
                              ? 'bg-red-50 text-red-600 border-red-300'
                              : 'bg-white border-slate-300'
                          }`}
                        />
                        {isValidReduction(emp, 'remainingAnnual') && (
                          <button
                            type="button"
                            disabled={savingField === `${emp.id}_remainingAnnual`}
                            onClick={() => handleConfirmReduction(emp, 'remainingAnnual')}
                            title="Confirm leave deduction"
                            aria-label={`Confirm annual leave deduction for ${emp.name}`}
                            className="p-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg shadow-sm shrink-0 transition disabled:opacity-50"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    ) : (
                      <div
                        className={`font-bold text-sm py-0.5 rounded ${
                          Number(emp.remainingAnnual) <= 0 ? 'text-red-600 bg-red-50' : 'text-slate-900'
                        }`}
                      >
                        {emp.remainingAnnual} left
                      </div>
                    )}
                  </div>

                  {/* Casual */}
                  <div className="bg-slate-50 rounded-lg p-2.5 border border-slate-200/80 text-center space-y-1.5">
                    <div className="text-[10px] font-bold uppercase text-slate-500">Casual</div>
                    <div className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-700">
                      <Lock className="w-2.5 h-2.5" /> Allow: {emp.allowedCasual}
                    </div>
                    {isHR ? (
                      <div className="flex items-center justify-center gap-1">
                        <input
                          type="number"
                          step="0.5"
                          max={Math.min(MAX_CASUAL_LEAVE, Number(emp.remainingCasual))}
                          value={casualVal}
                          onChange={(e) => handleInputChange(emp.id, 'remainingCasual', e.target.value)}
                          onKeyDown={(e) => handleDeductOnlyKeyDown(e, emp, 'remainingCasual')}
                          onWheel={(e) => e.target.blur()}
                          onBlur={(e) => handleBlur(emp, 'remainingCasual', e.target.value)}
                          aria-label={`Remaining casual leaves for ${emp.name}`}
                          className={`w-full px-1.5 py-1 text-center font-bold text-sm border rounded-lg focus:ring-2 focus:ring-amber-500 focus:outline-none ${
                            Number(casualVal) <= 0
                              ? 'bg-red-50 text-red-600 border-red-300'
                              : 'bg-white border-slate-300'
                          }`}
                        />
                        {isValidReduction(emp, 'remainingCasual') && (
                          <button
                            type="button"
                            disabled={savingField === `${emp.id}_remainingCasual`}
                            onClick={() => handleConfirmReduction(emp, 'remainingCasual')}
                            title="Confirm leave deduction"
                            aria-label={`Confirm casual leave deduction for ${emp.name}`}
                            className="p-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg shadow-sm shrink-0 transition disabled:opacity-50"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    ) : (
                      <div
                        className={`font-bold text-sm py-0.5 rounded ${
                          Number(emp.remainingCasual) <= 0 ? 'text-red-600 bg-red-50' : 'text-slate-900'
                        }`}
                      >
                        {emp.remainingCasual} left
                      </div>
                    )}
                  </div>

                  {/* Short Leaves */}
                  <div className="bg-slate-50 rounded-lg p-2.5 border border-slate-200/80 text-center space-y-1.5">
                    <div className="text-[10px] font-bold uppercase text-slate-500">Short</div>
                    <div className="text-[10px] font-semibold text-slate-400">Limit: 2/mo</div>
                    {isHR ? (
                      <div className="flex items-center justify-center gap-1">
                        <input
                          type="number"
                          step="1"
                          min="0"
                          max={MONTHLY_SHORT_LEAVE_LIMIT}
                          value={shortVal}
                          onChange={(e) => handleInputChange(emp.id, 'shortLeavesTaken', e.target.value)}
                          onBlur={(e) => handleBlur(emp, 'shortLeavesTaken', e.target.value)}
                          aria-label={`Short leaves taken for ${emp.name}`}
                          className="w-11 px-1 py-1 text-center font-bold text-sm border border-sky-200 bg-sky-50 text-[#1178a4] rounded-lg focus:ring-2 focus:ring-[#1178a4] focus:outline-none"
                        />
                        <button
                          type="button"
                          disabled={Number(emp.shortLeavesTaken) >= MONTHLY_SHORT_LEAVE_LIMIT}
                          onClick={() => handleIncrement(emp.id)}
                          title="HR Only: Add +1 Short Leave"
                          className="p-1.5 bg-[#1178a4] hover:bg-[#0e6388] text-white rounded-lg shadow-sm shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <div className="font-bold text-sm text-[#1178a4] py-0.5">
                        {emp.shortLeavesTaken} / 2
                      </div>
                    )}
                  </div>
                </div>

                {isAdminOrHR && (
                  <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
                    <button
                      type="button"
                      disabled={busyEmpId === emp.id}
                      onClick={() => handleResetLeaves(emp)}
                      className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 bg-white hover:bg-slate-50 text-[#1178a4] border border-sky-200 rounded-lg text-xs font-semibold shadow-sm transition disabled:opacity-50"
                    >
                      <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                      <span>Reset</span>
                    </button>
                    {canDeleteEmployee(emp) && (
                      <button
                        type="button"
                        disabled={busyEmpId === emp.id}
                        onClick={() => handleDeleteEmployee(emp)}
                        title="Delete Employee"
                        className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-lg text-xs font-semibold shadow-sm transition disabled:opacity-50"
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        <span>Delete</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Desktop & Tablet Table View (md+) */}
      <div className="hidden md:block bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
        <div className="w-full overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[800px]">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600 uppercase tracking-wider">
                <th className="px-4 sm:px-5 py-3.5 whitespace-nowrap">Staff Member</th>
                <th className="px-4 py-3.5 whitespace-nowrap">Role & Dept</th>
                <th className="px-4 py-3.5 whitespace-nowrap">Assigned Supervisor</th>
                <th className="px-4 py-3.5 text-center whitespace-nowrap">Allowed Annual</th>
                <th className="px-4 py-3.5 text-center whitespace-nowrap">Remaining Annual</th>
                <th className="px-4 py-3.5 text-center whitespace-nowrap">Allowed Casual</th>
                <th className="px-4 py-3.5 text-center whitespace-nowrap">Remaining Casual</th>
                <th className="px-4 sm:px-5 py-3.5 text-center whitespace-nowrap">Short Leaves Taken</th>
                <th className="px-4 sm:px-5 py-3.5 text-center whitespace-nowrap">Today's Attendance</th>
                {isAdminOrHR && (
                  <th className="px-4 sm:px-5 py-3.5 text-center whitespace-nowrap">Actions</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {visibleEmployees.length === 0 ? (
                <tr>
                  <td colSpan={isAdminOrHR ? 10 : 9} className="text-center py-8 text-sm text-slate-500">
                    {normalizedSearch ? 'No staff records match your search.' : 'No staff records found for this view.'}
                  </td>
                </tr>
              ) : (
                visibleEmployees.map((emp) => {
                  const annualVal =
                    localRemaining[`${emp.id}_remainingAnnual`] !== undefined
                      ? localRemaining[`${emp.id}_remainingAnnual`]
                      : emp.remainingAnnual;

                  const casualVal =
                    localRemaining[`${emp.id}_remainingCasual`] !== undefined
                      ? localRemaining[`${emp.id}_remainingCasual`]
                      : emp.remainingCasual;

                  const shortVal =
                    localRemaining[`${emp.id}_shortLeavesTaken`] !== undefined
                      ? localRemaining[`${emp.id}_shortLeavesTaken`]
                      : emp.shortLeavesTaken;

                  return (
                    <tr key={emp.id} className="hover:bg-slate-50 transition">
                      <td className="px-4 sm:px-5 py-4 whitespace-nowrap">
                        <div className="font-semibold text-slate-900">{emp.name}</div>
                        <div className="text-xs text-slate-500">{emp.email} &bull; {emp.id}</div>
                      </td>

                      <td className="px-4 py-4 whitespace-nowrap">
                        <span className={`inline-block px-2 py-0.5 rounded text-[11px] font-bold uppercase ${
                          emp.role === 'MANAGER' ? 'bg-emerald-100 text-emerald-800' :
                          emp.role === 'SUPERVISOR' ? 'bg-amber-100 text-amber-800' :
                          emp.role === 'HR' ? 'bg-sky-100 text-[#1178a4]' :
                          emp.role === 'ADMIN' ? 'bg-slate-800 text-white' :
                          'bg-slate-100 text-slate-700'
                        }`}>
                          {emp.role}
                        </span>
                        <div className="text-xs text-slate-500 mt-1 flex items-center gap-1">
                          <Building2 className="w-3 h-3 shrink-0" /> {emp.dept}
                        </div>
                      </td>

                      {/* Assigned Supervisor */}
                      <td className="px-4 py-4 whitespace-nowrap">
                        {['EMPLOYEE', 'SUPERVISOR', 'MANAGER'].includes(emp.role) ? (
                          canAssignSupervisor(emp) ? (
                            <select
                              value={emp.supervisorId ?? ''}
                              disabled={busyEmpId === emp.id}
                              onChange={(e) => handleAssignSupervisor(emp, e.target.value)}
                              aria-label={`Assign supervisor for ${emp.name}`}
                              className="bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-medium focus:ring-2 focus:ring-[#1178a4] focus:outline-none max-w-[180px] disabled:opacity-50"
                            >
                              <option value="">
                                {emp.role === 'EMPLOYEE' ? 'Unassigned (Direct to Manager)' : 'Unassigned (No Admin)'}
                              </option>
                              {getAssignableSupervisors(emp).map((sup) => (
                                <option key={sup.id} value={sup.id}>
                                  {emp.role === 'EMPLOYEE' ? sup.name : `${sup.name} (Admin)`}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-sky-50 text-[#1178a4] border border-sky-200 whitespace-nowrap">
                              {emp.supervisor
                                ? emp.role === 'EMPLOYEE'
                                  ? emp.supervisor.name
                                  : `${emp.supervisor.name} (Admin)`
                                : emp.role === 'EMPLOYEE'
                                ? 'Direct to Manager'
                                : 'Unassigned'}
                            </span>
                          )
                        ) : (
                          <span className="text-xs text-slate-400">&mdash;</span>
                        )}
                      </td>

                      {/* Allowed Annual (Locked) */}
                      <td className="px-4 py-4 text-center whitespace-nowrap">
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-sky-50 text-[#1178a4] border border-sky-200">
                          <Lock className="w-3 h-3 shrink-0" /> {emp.allowedAnnual}
                        </span>
                      </td>

                      {/* Remaining Annual (Editable ONLY by HR) */}
                      <td className="px-4 py-4 text-center whitespace-nowrap">
                        {isHR ? (
                          <div className="inline-flex items-center justify-center gap-1.5">
                            <input
                              type="number"
                              step="0.5"
                              max={Math.min(MAX_ANNUAL_LEAVE, Number(emp.remainingAnnual))}
                              value={annualVal}
                              onChange={(e) => handleInputChange(emp.id, 'remainingAnnual', e.target.value)}
                              onKeyDown={(e) => handleDeductOnlyKeyDown(e, emp, 'remainingAnnual')}
                              onWheel={(e) => e.target.blur()}
                              onBlur={(e) => handleBlur(emp, 'remainingAnnual', e.target.value)}
                              className={`w-20 px-2.5 py-1 text-center font-bold text-sm border rounded-lg focus:ring-2 focus:ring-[#1178a4] focus:outline-none ${
                                Number(annualVal) <= 0 ? 'bg-red-50 text-red-600 border-red-300' : 'bg-white border-slate-300'
                              }`}
                            />
                            {isValidReduction(emp, 'remainingAnnual') && (
                              <button
                                type="button"
                                disabled={savingField === `${emp.id}_remainingAnnual`}
                                onClick={() => handleConfirmReduction(emp, 'remainingAnnual')}
                                title="Confirm leave deduction"
                                aria-label={`Confirm annual leave deduction for ${emp.name}`}
                                className="p-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg shadow-sm shrink-0 transition disabled:opacity-50"
                              >
                                <Check className="w-4 h-4" />
                              </button>
                            )}
                          </div>
                        ) : (
                          <span className={`font-bold text-sm px-2.5 py-1 rounded-lg ${Number(emp.remainingAnnual) <= 0 ? 'text-red-600 bg-red-50' : 'text-slate-800'}`}>
                            {emp.remainingAnnual}
                          </span>
                        )}
                      </td>

                      {/* Allowed Casual (Locked) */}
                      <td className="px-4 py-4 text-center whitespace-nowrap">
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-700 border border-amber-200">
                          <Lock className="w-3 h-3 shrink-0" /> {emp.allowedCasual}
                        </span>
                      </td>

                      {/* Remaining Casual (Editable ONLY by HR) */}
                      <td className="px-4 py-4 text-center whitespace-nowrap">
                        {isHR ? (
                          <div className="inline-flex items-center justify-center gap-1.5">
                            <input
                              type="number"
                              step="0.5"
                              max={Math.min(MAX_CASUAL_LEAVE, Number(emp.remainingCasual))}
                              value={casualVal}
                              onChange={(e) => handleInputChange(emp.id, 'remainingCasual', e.target.value)}
                              onKeyDown={(e) => handleDeductOnlyKeyDown(e, emp, 'remainingCasual')}
                              onWheel={(e) => e.target.blur()}
                              onBlur={(e) => handleBlur(emp, 'remainingCasual', e.target.value)}
                              className={`w-20 px-2.5 py-1 text-center font-bold text-sm border rounded-lg focus:ring-2 focus:ring-amber-500 focus:outline-none ${
                                Number(casualVal) <= 0 ? 'bg-red-50 text-red-600 border-red-300' : 'bg-white border-slate-300'
                              }`}
                            />
                            {isValidReduction(emp, 'remainingCasual') && (
                              <button
                                type="button"
                                disabled={savingField === `${emp.id}_remainingCasual`}
                                onClick={() => handleConfirmReduction(emp, 'remainingCasual')}
                                title="Confirm leave deduction"
                                aria-label={`Confirm casual leave deduction for ${emp.name}`}
                                className="p-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg shadow-sm shrink-0 transition disabled:opacity-50"
                              >
                                <Check className="w-4 h-4" />
                              </button>
                            )}
                          </div>
                        ) : (
                          <span className={`font-bold text-sm px-2.5 py-1 rounded-lg ${Number(emp.remainingCasual) <= 0 ? 'text-red-600 bg-red-50' : 'text-slate-800'}`}>
                            {emp.remainingCasual}
                          </span>
                        )}
                      </td>

                      {/* Short Leaves Taken (Editable ONLY by HR) */}
                      <td className="px-4 sm:px-5 py-4 text-center whitespace-nowrap">
                        {isHR ? (
                          <div className="inline-flex items-center gap-2">
                            <input
                              type="number"
                              step="1"
                              min="0"
                              max={MONTHLY_SHORT_LEAVE_LIMIT}
                              value={shortVal}
                              onChange={(e) => handleInputChange(emp.id, 'shortLeavesTaken', e.target.value)}
                              onBlur={(e) => handleBlur(emp, 'shortLeavesTaken', e.target.value)}
                              className="w-16 px-2 py-1 text-center font-bold text-sm border border-sky-200 bg-sky-50 text-[#1178a4] rounded-lg focus:ring-2 focus:ring-[#1178a4] focus:outline-none"
                            />
                            <button
                              type="button"
                              disabled={Number(emp.shortLeavesTaken) >= MONTHLY_SHORT_LEAVE_LIMIT}
                              onClick={() => handleIncrement(emp.id)}
                              title="HR Only: Add +1 Short Leave"
                              className="p-1.5 bg-[#1178a4] hover:bg-[#0e6388] text-white rounded-lg shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              <Plus className="w-4 h-4" />
                            </button>
                          </div>
                        ) : (
                          <span className="font-bold text-sm text-[#1178a4] bg-sky-50 px-3 py-1 rounded-lg border border-sky-200">
                            {emp.shortLeavesTaken} / 2
                          </span>
                        )}
                      </td>

                      {/* Attendance */}
                      <td className="px-4 sm:px-5 py-4 text-center whitespace-nowrap">
                        {emp.presentToday ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800">
                            <span className="w-2 h-2 rounded-full bg-emerald-500"></span> Present ({emp.presentTime})
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-slate-100 text-slate-600">
                            <span className="w-2 h-2 rounded-full bg-slate-400"></span> Not Marked
                          </span>
                        )}
                      </td>

                      {/* Actions (Reset & Delete for Admin/HR) */}
                      {isAdminOrHR && (
                        <td className="px-4 sm:px-5 py-4 text-center whitespace-nowrap">
                          <div className="inline-flex items-center justify-center gap-1.5">
                            <button
                              type="button"
                              disabled={busyEmpId === emp.id}
                              onClick={() => handleResetLeaves(emp)}
                              title="Reset Annual (14) & Casual (7) Leaves"
                              className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 bg-white hover:bg-slate-50 text-[#1178a4] border border-sky-200 rounded-lg text-xs font-semibold shadow-sm transition disabled:opacity-50"
                            >
                              <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                              <span>Reset</span>
                            </button>
                            {canDeleteEmployee(emp) && (
                              <button
                                type="button"
                                disabled={busyEmpId === emp.id}
                                onClick={() => handleDeleteEmployee(emp)}
                                title="Delete Employee"
                                className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-lg text-xs font-semibold shadow-sm transition disabled:opacity-50"
                              >
                                <Trash2 className="w-3.5 h-3.5 shrink-0" />
                                <span>Delete</span>
                              </button>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}