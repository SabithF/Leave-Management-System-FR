import React, { useState, useEffect, useCallback } from 'react';
import { Users, UserCheck, ClipboardCheck, LogOut, LayoutDashboard, Settings } from 'lucide-react';
import {
  fetchEmployees,
  fetchLeaveRequests,
  logoutUserSession,
  clearLocalAuthState,
  IDLE_LOGOUT_MESSAGE
} from './api';
import useIdleTimeout from './hooks/useIdleTimeout';
import LoginPage from './components/LoginPage';
import OverviewDashboard from './components/OverviewDashboard';
import HRDashboard from './components/HRDashboard';
import LeaveApprovals from './components/LeaveApprovals';
import EmployeePortal from './components/EmployeePortal';
import AddEmployeeModal from './components/AddEmployeeModal';
import BreachModal from './components/BreachModal';
import DialogModal from './components/DialogModal';
import IdleWarningModal from './components/IdleWarningModal';
import SettingsPage from './components/SettingsPage';

export default function App() {
  const [currentUser, setCurrentUser] = useState(() => {
    const saved = localStorage.getItem('leavecore_user');
    return saved ? JSON.parse(saved) : null;
  });

  const [logoutNotice, setLogoutNotice] = useState(() => {
    return sessionStorage.getItem('leavecore_logout_notice') || '';
  });

  const [view, setView] = useState('portal'); // 'records' | 'approvals' | 'portal'
  const [employees, setEmployees] = useState([]);
  const [leaveRequests, setLeaveRequests] = useState([]);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [breachData, setBreachData] = useState(null);
  const [dialogData, setDialogData] = useState(null);

  const handleSessionEnded = useCallback((reasonMessage = null) => {
    setIsAddModalOpen(false);
    setBreachData(null);
    setDialogData(null);
    setEmployees([]);
    setLeaveRequests([]);
    setCurrentUser(null);
    if (reasonMessage) {
      setLogoutNotice(reasonMessage);
      sessionStorage.setItem('leavecore_logout_notice', reasonMessage);
    }
  }, []);

  const {
    isWarningOpen,
    remainingSeconds,
    handleStaySignedIn,
    handleLogoutNow
  } = useIdleTimeout({
    isAuthenticated: Boolean(currentUser),
    onIdleLogout: handleSessionEnded
  });

  // Global 401 Unauthorized Interceptor listener
  useEffect(() => {
    const onUnauthorized = (e) => {
      const msg = e.detail?.message || IDLE_LOGOUT_MESSAGE;
      handleSessionEnded(msg);
    };
    window.addEventListener('leavecore:unauthorized', onUnauthorized);
    return () => window.removeEventListener('leavecore:unauthorized', onUnauthorized);
  }, [handleSessionEnded]);

  const loadData = async () => {
    try {
      const [empData, reqData] = await Promise.all([
        fetchEmployees(),
        fetchLeaveRequests()
      ]);
      if (Array.isArray(empData)) setEmployees(empData);
      if (Array.isArray(reqData)) setLeaveRequests(reqData);
    } catch (err) {
      console.error('Data load error:', err);
    }
  };

  const currentUserId = currentUser?.id;
  const currentUserRole = currentUser?.role;

  useEffect(() => {
    if (currentUserId) {
      loadData();
      if (['ADMIN', 'HR', 'MANAGER', 'SUPERVISOR'].includes(currentUserRole)) {
        setView('dashboard');
      } else {
        setView('portal');
      }
    }
  }, [currentUserId, currentUserRole]);

  const handleUserUpdated = (updatedUser, newToken) => {
    localStorage.setItem('leavecore_user', JSON.stringify(updatedUser));
    if (newToken) {
      localStorage.setItem('leavecore_token', newToken);
    }
    setCurrentUser(updatedUser);
    loadData();
  };

  const handleLogout = async () => {
    await logoutUserSession();
    clearLocalAuthState(null);
    sessionStorage.removeItem('leavecore_logout_notice');
    setLogoutNotice('');
    localStorage.setItem(
      'leavecore_logout_broadcast',
      JSON.stringify({ timestamp: Date.now(), reason: null })
    );
    handleSessionEnded(null);
  };

  if (!currentUser) {
    return (
      <LoginPage
        logoutNotice={logoutNotice}
        onClearNotice={() => {
          setLogoutNotice('');
          sessionStorage.removeItem('leavecore_logout_notice');
        }}
        onLoginSuccess={(user) => {
          setLogoutNotice('');
          sessionStorage.removeItem('leavecore_logout_notice');
          setCurrentUser(user);
        }}
      />
    );
  }

  const isManagement = ['ADMIN', 'HR', 'MANAGER', 'SUPERVISOR'].includes(currentUser.role);

  return (
    <div className="bg-slate-100 min-h-screen text-slate-800 pb-12 font-sans overflow-x-hidden">
      <header className="bg-white border-b border-slate-200 sticky top-0 z-30 shadow-sm">
        <div className="max-w-6xl mx-auto px-3 sm:px-4">
          {/* Primary Header Row: Brand + Desktop Nav + Profile/Logout */}
          <div className="py-2.5 lg:py-0 lg:h-16 flex items-center justify-between gap-2 sm:gap-4">
            {/* Brand Logo & Title */}
            <div className="flex items-center gap-2 sm:gap-3 min-w-0">
              <img
                src="/logo.png"
                alt="Frontier Advisory Logo"
                className="h-9 sm:h-11 lg:h-12 w-auto object-contain shrink-0"
              />
              <div className="min-w-0">
                <h1 className="font-bold text-[#1178a4] leading-tight text-sm sm:text-base lg:text-lg truncate">
                  Leave Management System
                </h1>
                <p className="text-[11px] sm:text-xs text-slate-500 mt-0.5 truncate">
                  {currentUser.dept} Department
                </p>
              </div>
            </div>

            {/* Desktop Navigation Tabs (lg+) */}
            <div className="flex items-center gap-2 sm:gap-3 lg:gap-4 shrink-0">
              {isManagement && (
                <nav
                  aria-label="Primary Navigation"
                  className="hidden lg:flex items-center gap-1 bg-slate-100 p-1 rounded-xl border border-slate-200"
                >
                  <button
                    type="button"
                    onClick={() => setView('dashboard')}
                    className={`flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition ${
                      view === 'dashboard'
                        ? 'bg-white text-[#1178a4] shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <LayoutDashboard className="w-3.5 h-3.5 shrink-0" />
                    <span>Dashboard</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setView('records')}
                    className={`flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition ${
                      view === 'records'
                        ? 'bg-white text-[#1178a4] shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <Users className="w-3.5 h-3.5 shrink-0" />
                    <span>Staff Records</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setView('approvals')}
                    className={`flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition ${
                      view === 'approvals'
                        ? 'bg-white text-[#1178a4] shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <ClipboardCheck className="w-3.5 h-3.5 shrink-0" />
                    <span>Leave Approvals</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setView('portal')}
                    className={`flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition ${
                      view === 'portal'
                        ? 'bg-white text-[#1178a4] shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <UserCheck className="w-3.5 h-3.5 shrink-0" />
                    <span>My Portal</span>
                  </button>
                </nav>
              )}

              {/* User Profile & Logout */}
              <div
                className={`flex items-center gap-2 sm:gap-3 ${
                  isManagement ? 'lg:border-l lg:pl-4 lg:border-slate-200' : ''
                }`}
              >
                <div className="text-right min-w-0">
                  <div className="text-xs font-bold text-slate-900 leading-tight truncate max-w-[105px] sm:max-w-[160px] lg:max-w-none">
                    {currentUser.name}
                  </div>
                  <span className="inline-block px-2 py-0.5 mt-0.5 rounded-full text-[9px] sm:text-[10px] font-bold uppercase bg-sky-50 text-[#1178a4] border border-sky-200 whitespace-nowrap max-w-[115px] sm:max-w-none truncate">
                    {currentUser.role} &bull; {currentUser.dept}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() =>
                    setView(view === 'settings' ? (isManagement ? 'dashboard' : 'portal') : 'settings')
                  }
                  title="Account Settings"
                  aria-label="Account Settings"
                  className={`p-2 rounded-lg transition shrink-0 ${
                    view === 'settings'
                      ? 'bg-sky-50 text-[#1178a4]'
                      : 'text-slate-400 hover:text-[#1178a4] hover:bg-sky-50'
                  }`}
                >
                  <Settings className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  onClick={handleLogout}
                  title="Log out"
                  aria-label="Log out"
                  className="p-2 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition shrink-0"
                >
                  <LogOut className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>

          {/* Mobile & Tablet Navigation Bar (< lg) for Management Roles */}
          {isManagement && (
            <nav
              aria-label="Mobile Navigation"
              className="lg:hidden pb-2.5 pt-1.5 border-t border-slate-100"
            >
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 bg-slate-100 p-1 rounded-xl border border-slate-200">
                <button
                  type="button"
                  onClick={() => setView('dashboard')}
                  className={`flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold whitespace-nowrap transition ${
                    view === 'dashboard'
                      ? 'bg-white text-[#1178a4] shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <LayoutDashboard className="w-3.5 h-3.5 shrink-0" />
                  <span>Dashboard</span>
                </button>
                <button
                  type="button"
                  onClick={() => setView('records')}
                  className={`flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold whitespace-nowrap transition ${
                    view === 'records'
                      ? 'bg-white text-[#1178a4] shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Users className="w-3.5 h-3.5 shrink-0" />
                  <span>Staff Records</span>
                </button>
                <button
                  type="button"
                  onClick={() => setView('approvals')}
                  className={`flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold whitespace-nowrap transition ${
                    view === 'approvals'
                      ? 'bg-white text-[#1178a4] shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <ClipboardCheck className="w-3.5 h-3.5 shrink-0" />
                  <span>Leave Approvals</span>
                </button>
                <button
                  type="button"
                  onClick={() => setView('portal')}
                  className={`flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg text-xs font-semibold whitespace-nowrap transition ${
                    view === 'portal'
                      ? 'bg-white text-[#1178a4] shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <UserCheck className="w-3.5 h-3.5 shrink-0" />
                  <span>My Portal</span>
                </button>
              </div>
            </nav>
          )}
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-3 sm:px-4 mt-5 sm:mt-8">
        {view === 'settings' ? (
          <SettingsPage
            currentUser={currentUser}
            onUserUpdated={handleUserUpdated}
            onBack={() => setView(isManagement ? 'dashboard' : 'portal')}
            onShowDialog={setDialogData}
          />
        ) : view === 'dashboard' && isManagement ? (
          <OverviewDashboard
            currentUser={currentUser}
            employees={employees}
            leaveRequests={leaveRequests}
            onNavigate={setView}
          />
        ) : view === 'records' && isManagement ? (
          <HRDashboard
            currentUser={currentUser}
            employees={employees}
            onRefresh={loadData}
            onOpenAddModal={() => setIsAddModalOpen(true)}
            onShowDialog={setDialogData}
          />
        ) : view === 'approvals' && isManagement ? (
          <LeaveApprovals
            currentUser={currentUser}
            leaveRequests={leaveRequests}
            onRefresh={loadData}
            onShowDialog={setDialogData}
          />
        ) : (
          <EmployeePortal
            currentUser={currentUser}
            employees={employees}
            leaveRequests={leaveRequests}
            onRefresh={loadData}
            onBreachDetected={setBreachData}
            onShowDialog={setDialogData}
          />
        )}
      </main>

      {isAddModalOpen && (
        <AddEmployeeModal
          currentUser={currentUser}
          employees={employees}
          onClose={() => setIsAddModalOpen(false)}
          onSuccess={loadData}
        />
      )}

      {breachData && (
        <BreachModal
          breachData={breachData}
          onClose={() => setBreachData(null)}
        />
      )}

      {dialogData && (
        <DialogModal
          dialog={dialogData}
          onClose={() => setDialogData(null)}
        />
      )}

      <IdleWarningModal
        isOpen={isWarningOpen}
        remainingSeconds={remainingSeconds}
        onStaySignedIn={handleStaySignedIn}
        onLogoutNow={handleLogoutNow}
      />
    </div>
  );
}