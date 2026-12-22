import React, { useState, useEffect, useRef } from 'react';
import {
  Search,
  Barcode,
  Shield,
  User,
  Smartphone,
  RefreshCw,
  ChevronDown,
  Car,
  Phone,
  MapPin,
  Boxes,
  X,
  ExternalLink,
  LogOut,
  Download,
  Database,
  Cloud,
  CheckCircle2,
  AlertCircle,
  Bell
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { globalSearchDevices, fetchCloudSyncStatus, triggerCloudSyncNow, fetchPendingPaymentAlerts, withAuthToken, fetchSyncOutboxStatus, retrySyncOutbox } from '../services/api';
import PendingPaymentNotificationModal from './PendingPaymentNotificationModal';

export default function Header({ onOpenScanner, onOpenTraceDrawer, onNavigateTab }) {
  const { user, roleInfo, logout, isMobileMode, setIsMobileMode } = useAuth();
  const [searchTerm, setSearchTerm] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [isSearching, setIsSearching] = useState(false);
  const [showResultsDropdown, setShowResultsDropdown] = useState(false);
  const [showUserDropdown, setShowUserDropdown] = useState(false);
  const [isPendingAlertsOpen, setIsPendingAlertsOpen] = useState(false);
  const [pendingAlertsSummary, setPendingAlertsSummary] = useState(null);
  const [latestDateReminder, setLatestDateReminder] = useState('');
  const searchInputRef = useRef(null);
  const searchDropdownRef = useRef(null);
  const userDropdownRef = useRef(null);

  // Periodic check for pending payment alerts (every 30 seconds)
  useEffect(() => {
    loadPendingSummary();
    const interval = setInterval(loadPendingSummary, 30000);
    return () => clearInterval(interval);
  }, []);

  const loadPendingSummary = async () => {
    try {
      const res = await fetchPendingPaymentAlerts();
      if (res.success && res.summary) {
        setPendingAlertsSummary(res.summary);
        if (res.date_reminders && res.date_reminders.length > 0) {
          setLatestDateReminder(res.date_reminders[0].reminder_text);
        }
      }
    } catch (e) {
      console.warn('Could not fetch pending payment alerts summary:', e);
    }
  };

  // Global Ctrl+K / Cmd+K shortcut
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
      if (e.key === 'Escape') {
        setShowResultsDropdown(false);
        setShowUserDropdown(false);
        searchInputRef.current?.blur();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Close search and user dropdowns on click outside
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (
        searchDropdownRef.current &&
        !searchDropdownRef.current.contains(e.target) &&
        !searchInputRef.current?.contains(e.target)
      ) {
        setShowResultsDropdown(false);
      }
      if (
        userDropdownRef.current &&
        !userDropdownRef.current.contains(e.target)
      ) {
        setShowUserDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Debounced search query
  useEffect(() => {
    if (!searchTerm.trim()) {
      setSearchResults([]);
      setShowResultsDropdown(false);
      return;
    }

    const timer = setTimeout(async () => {
      setIsSearching(true);
      try {
        const res = await globalSearchDevices(searchTerm.trim());
        if (res.success) {
          setSearchResults(res.data || []);
          setShowResultsDropdown(true);
        }
      } catch (err) {
        console.error('Search error:', err);
      } finally {
        setIsSearching(false);
      }
    }, 200);

    return () => clearTimeout(timer);
  }, [searchTerm]);

  const handleSelectResult = (item) => {
    onOpenTraceDrawer(item.imei_number);
    setShowResultsDropdown(false);
    setSearchTerm('');
  };

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    if (searchTerm.trim()) {
      onOpenTraceDrawer(searchTerm.trim());
      setShowResultsDropdown(false);
      setSearchTerm('');
    }
  };

  return (
    <header className="bg-white/90 backdrop-blur-md border-b border-slate-200 sticky top-0 z-30 px-4 py-2.5 flex items-center justify-between shadow-xs">
      
      {/* Brand & App Title */}
      <div className="flex items-center space-x-3">
        <div className="w-9 h-9 rounded-xl bg-slate-900 flex items-center justify-center text-white font-mono font-bold text-base shadow-sm">
          FT
        </div>
        <div>
          <h1 className="text-sm font-bold text-slate-900 tracking-wide flex items-center gap-2">
            FuelTracks <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-purple-50 text-purple-700 border border-purple-200">IMS</span>
          </h1>
          <p className="text-[11px] text-slate-500 hidden sm:block">Inventory & Traceability Platform</p>
        </div>
      </div>

      {/* Global Universal Search Bar (Ctrl + K) */}
      <div className="flex-1 max-w-lg mx-4 hidden md:block relative">
        <form onSubmit={handleSearchSubmit} className="relative">
          <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
          <input
            ref={searchInputRef}
            type="text"
            placeholder="Search IMEI, Vehicle (e.g. AP21TZ), Customer, Phone, SIM..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onFocus={() => {
              if (searchResults.length > 0) setShowResultsDropdown(true);
            }}
            className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-24 py-1.5 text-xs text-slate-800 placeholder-slate-400 font-medium focus:outline-none focus:border-slate-800 focus:bg-white transition-all"
          />

          <div className="absolute right-1.5 top-1 bottom-1 flex items-center gap-1">
            {isSearching ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin text-purple-600 mr-1" />
            ) : searchTerm ? (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="p-1 text-slate-400 hover:text-slate-600 rounded-md"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            ) : null}

            <button
              type="submit"
              className="px-2 py-1 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-[10px] font-bold shadow-2xs transition-colors cursor-pointer"
            >
              Trace
            </button>
          </div>
        </form>

        {/* Global Search Results Dropdown */}
        {showResultsDropdown && (
          <div
            ref={searchDropdownRef}
            className="absolute left-0 right-0 mt-2 bg-white border border-slate-200 rounded-2xl shadow-2xl p-2 z-50 max-h-96 overflow-y-auto space-y-1 animate-in fade-in-50 duration-150"
          >
            <div className="px-3 py-1.5 text-[10px] font-bold text-slate-400 uppercase tracking-wider flex items-center justify-between border-b border-slate-100 mb-1">
              <span>Matching Records ({searchResults.length})</span>
              <span className="text-[10px] text-slate-400">Click to trace journey</span>
            </div>

            {searchResults.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-400">
                No matching devices, vehicles, or IMEI numbers found.
              </div>
            ) : (
              searchResults.map((item) => (
                <div
                  key={item.id}
                  onClick={() => handleSelectResult(item)}
                  className="p-2.5 hover:bg-slate-50 rounded-xl cursor-pointer transition-colors border border-transparent hover:border-slate-200 flex items-center justify-between group"
                >
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-bold text-slate-900 text-xs group-hover:text-purple-700">
                        {item.imei_number}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-100 text-slate-600 font-medium">
                        {item.device_type_name}
                      </span>
                    </div>

                    <div className="flex items-center gap-3 text-[11px] text-slate-500">
                      {item.vehicle_number && (
                        <span className="flex items-center gap-1 font-semibold text-slate-700">
                          <Car className="w-3 h-3 text-amber-600" /> {item.vehicle_number}
                        </span>
                      )}
                      {item.customer_name && (
                        <span className="truncate max-w-[150px]">
                          👤 {item.customer_name}
                        </span>
                      )}
                      {item.current_holder_name && (
                        <span className="flex items-center gap-1">
                          <MapPin className="w-3 h-3 text-slate-400" /> {item.current_holder_name}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                      item.current_status === 'INSTALLED'
                        ? 'bg-emerald-100 text-emerald-800'
                        : item.current_status === 'WITH_DEALER'
                        ? 'bg-amber-100 text-amber-900'
                        : 'bg-purple-100 text-purple-800'
                    }`}>
                      {item.current_status}
                    </span>
                    <ExternalLink className="w-3.5 h-3.5 text-slate-400 group-hover:text-purple-600 transition-colors" />
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {/* Right Controls */}
      <div className="flex items-center space-x-2">

        {/* Pending Payment Notification Bell */}
        <button
          type="button"
          onClick={() => setIsPendingAlertsOpen(true)}
          className={`relative p-2 rounded-xl border transition-all cursor-pointer flex items-center justify-center ${
            (pendingAlertsSummary?.yesterday_pending_count || 0) > 0 || (pendingAlertsSummary?.total_pending_count || 0) > 0
              ? 'bg-amber-50 hover:bg-amber-100 text-amber-900 border-amber-300 shadow-2xs'
              : 'bg-slate-50 hover:bg-slate-100 text-slate-600 border-slate-200'
          }`}
          title={
            latestDateReminder
              ? `⚠️ Reminder: ${latestDateReminder}`
              : (pendingAlertsSummary?.yesterday_pending_count || 0) > 0
              ? `⚠️ ${pendingAlertsSummary.yesterday_pending_count} vehicle(s) fitted yesterday have pending payment!`
              : `${pendingAlertsSummary?.total_pending_count || 0} vehicle(s) with pending payments`
          }
        >
          <Bell className={`w-4 h-4 ${(pendingAlertsSummary?.yesterday_pending_count || 0) > 0 ? 'text-amber-600 animate-pulse' : 'text-slate-700'}`} />
          
          {/* Badge Count */}
          {(pendingAlertsSummary?.total_pending_count || 0) > 0 && (
            <span className={`absolute -top-1 -right-1 min-w-4 h-4 px-1 rounded-full text-[9px] font-mono font-bold text-white flex items-center justify-center shadow-xs ${
              (pendingAlertsSummary?.yesterday_pending_count || 0) > 0 ? 'bg-red-600 animate-bounce' : 'bg-amber-500'
            }`}>
              {pendingAlertsSummary.total_pending_count}
            </span>
          )}
        </button>

        {/* Scanner Modal Trigger */}
        <button
          onClick={onOpenScanner}
          className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer"
        >
          <Barcode className="w-4 h-4" />
          <span className="hidden sm:inline">Bulk Scan</span>
        </button>

        {/* Toggle Mobile App Mode */}
        <button
          onClick={() => setIsMobileMode(!isMobileMode)}
          className={`px-3 py-1.5 rounded-xl text-xs font-medium border flex items-center gap-1.5 transition-all cursor-pointer ${
            isMobileMode
              ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
              : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
          }`}
        >
          <Smartphone className="w-4 h-4" />
          <span className="hidden lg:inline">{isMobileMode ? 'Exit Field Mode' : 'Field App Mode'}</span>
        </button>

        {/* User Profile Dropdown */}
        <div className="relative" ref={userDropdownRef}>
          <button
            onClick={() => setShowUserDropdown(!showUserDropdown)}
            title={user?.name || 'My Account'}
            className="px-2.5 py-1.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-800 flex items-center gap-1.5 transition-all cursor-pointer shadow-2xs"
          >
            <div className="w-5 h-5 rounded-full bg-slate-800 text-white flex items-center justify-center text-[10px] font-bold">
              {(user?.name || 'U').charAt(0).toUpperCase()}
            </div>
            <span className="hidden sm:inline font-bold text-slate-800">{user?.name || 'Account'}</span>
            <ChevronDown className="w-3 h-3 text-slate-400" />
          </button>

          {showUserDropdown && (
            <div className="absolute right-0 mt-2 w-56 bg-white border border-slate-200 rounded-2xl shadow-2xl p-2.5 z-50 animate-in fade-in-50 duration-150 space-y-2">
              <div className="px-3 py-2 bg-slate-50 rounded-xl border border-slate-100 flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-slate-900 text-white flex items-center justify-center text-xs font-bold shrink-0">
                  {(user?.name || 'U').charAt(0).toUpperCase()}
                </div>
                <div className="overflow-hidden">
                  <div className="text-xs font-bold text-slate-900 truncate">{user?.name || 'Account'}</div>
                  <div className="text-[11px] text-slate-500 truncate">{user?.email || 'Active Session'}</div>
                </div>
              </div>

              {user?.role === 'SUPER_ADMIN' && (
                <div className="pt-1 border-t border-slate-100 space-y-1">
                  <a
                    href={withAuthToken('/api/reports/backup-database')}
                    download
                    onClick={() => setShowUserDropdown(false)}
                    className="w-full text-left px-3 py-2 rounded-xl text-xs font-bold text-slate-700 hover:bg-slate-100 flex items-center gap-2 transition-colors cursor-pointer"
                    title="Download a full live backup snapshot of your entire database"
                  >
                    <Download className="w-3.5 h-3.5 text-blue-600" />
                    <span>Download Database Backup</span>
                  </a>

                  <button
                    type="button"
                    onClick={async () => {
                      setShowUserDropdown(false);
                      try {
                        const res = await triggerCloudSyncNow();
                        alert(`Cloud Sync: ${res.message || 'Database snapshot uploaded to Cloud Storage!'}`);
                      } catch (err) {
                        alert(err.message || 'Cloud sync not configured yet. Add S3/R2 credentials in Render.');
                      }
                    }}
                    className="w-full text-left px-3 py-2 rounded-xl text-xs font-bold text-slate-700 hover:bg-slate-100 flex items-center gap-2 transition-colors cursor-pointer"
                    title="Manually trigger immediate cloud persistence sync"
                  >
                    <Cloud className="w-3.5 h-3.5 text-emerald-600" />
                    <span>Sync to Cloud Now</span>
                  </button>

                  <button
                    type="button"
                    onClick={async () => {
                      setShowUserDropdown(false);
                      try {
                        const status = await fetchSyncOutboxStatus();
                        const { PENDING = 0, FAILED = 0, SENT = 0 } = status.summary || {};
                        if (FAILED > 0 || PENDING > 0) {
                          const retryRes = await retrySyncOutbox();
                          alert(`Sync Outbox: Pending=${PENDING}, Failed=${FAILED}, Sent=${SENT}.\nRetried: ${retryRes.sent || 0} sent, ${retryRes.failed || 0} failed.`);
                        } else {
                          alert(`Sync Outbox Healthy: ${SENT} synced, 0 pending, 0 failed.`);
                        }
                      } catch (err) {
                        alert(err.message || 'Failed to check Sync Outbox status.');
                      }
                    }}
                    className="w-full text-left px-3 py-2 rounded-xl text-xs font-bold text-slate-700 hover:bg-slate-100 flex items-center gap-2 transition-colors cursor-pointer"
                    title="Inspect Sync Outbox queue and retry any failed Google Sheets/webhook syncs"
                  >
                    <RefreshCw className="w-3.5 h-3.5 text-amber-600" />
                    <span>Sync Outbox Status & Retry</span>
                  </button>
                </div>
              )}


              <div className="pt-1 border-t border-slate-100">
                <button
                  onClick={() => {
                    setShowUserDropdown(false);
                    logout();
                  }}
                  className="w-full text-left px-3 py-2 rounded-xl text-xs font-semibold text-red-600 hover:bg-red-50 flex items-center gap-2 transition-colors cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>Sign Out</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Direct Logout Icon */}
        <button
          onClick={logout}
          title="Sign Out to Login Portal"
          className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-xl transition-colors cursor-pointer hidden sm:flex"
        >
          <LogOut className="w-4 h-4" />
        </button>

      </div>

      {/* Pending Payment Notification Drawer & Action Modal */}
      <PendingPaymentNotificationModal
        isOpen={isPendingAlertsOpen}
        onClose={() => {
          setIsPendingAlertsOpen(false);
          loadPendingSummary();
        }}
        onOpenTraceDrawer={onOpenTraceDrawer}
        onNavigateToPendingPayments={() => {
          setIsPendingAlertsOpen(false);
          if (onNavigateTab) onNavigateTab('pending-payments');
        }}
        onNavigateToInstallations={() => {
          setIsPendingAlertsOpen(false);
          if (onNavigateTab) onNavigateTab('installations');
        }}
      />
    </header>
  );
}
