import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { api } from '../lib/api';
import { Building2, User, Smartphone, AlertTriangle, Bell, MessageSquare, Image as ImageIcon } from 'lucide-react';
import { WhatsAppSetupModal } from './WhatsAppSetupModal';

export function TopBar() {
  const { currentOrg, user, whatsAppStatus, updateWhatsAppStatusLocally } = useAuth();
  const navigate = useNavigate();
  const [showSetupModal, setShowSetupModal] = useState(false);
  const [unreadInquiries, setUnreadInquiries] = useState<any[]>([]);
  const [showNotifDropdown, setShowNotifDropdown] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;

    const loadUnread = async () => {
      try {
        const res = await api.replies.list();
        const rows = Array.isArray(res) ? res : (res as any)?.data ?? [];
        if (active) {
          // Notifications keep every individual unread inquiry separate (e.g., 3 messages = 3 notifications)
          setUnreadInquiries(rows.filter((r: any) => !r.handled));
        }
      } catch {}
    };

    loadUnread();
    const timer = setInterval(loadUnread, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [currentOrg?.id]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setShowNotifDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleNotificationClick = (inq: any) => {
    const threadKey = inq.contact_id ? String(inq.contact_id) : `unreg:${inq.from_e164}`;
    setShowNotifDropdown(false);
    navigate(`/replies?thread=${encodeURIComponent(threadKey)}`);
  };

  return (
    <>
      <header className="h-14 border-b border-gray-200 bg-white px-6 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-4">
          {/* Organization badge */}
          <div className="flex items-center gap-2 text-sm font-semibold text-gray-800 bg-gray-50 border border-gray-200 px-3 py-1.5 rounded-lg">
            <Building2 size={16} className="text-whatsapp-teal" />
            <span className="max-w-[150px] truncate">{currentOrg?.name ?? 'Business Workspace'}</span>
            <span className="text-xs bg-emerald-100 text-emerald-800 px-1.5 py-0.5 rounded font-normal">
              {currentOrg?.role ?? 'Owner'}
            </span>
          </div>

          {/* User's WhatsApp Integration Status */}
          {whatsAppStatus.isConnected ? (
            <div
              onClick={() => setShowSetupModal(true)}
              className="flex items-center gap-2 text-xs text-gray-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 rounded-md cursor-pointer hover:bg-emerald-100/60 transition"
              title="Click to view or edit your WhatsApp Business settings"
            >
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
              <Smartphone size={13} className="text-emerald-700" />
              <span className="font-semibold text-emerald-900">
                {whatsAppStatus.displayPhone || 'WhatsApp Connected'}
              </span>
              <span className="text-[10px] text-emerald-700 font-medium hidden lg:inline">
                ({whatsAppStatus.verifiedName || 'Meta Verified'})
              </span>
            </div>
          ) : (
            <button
              onClick={() => setShowSetupModal(true)}
              className="flex items-center gap-1.5 text-xs text-amber-900 bg-amber-50 border border-amber-300 px-2.5 py-1.5 rounded-md font-semibold hover:bg-amber-100 transition animate-pulse"
            >
              <AlertTriangle size={13} className="text-amber-600" />
              Connect WhatsApp Business Profile →
            </button>
          )}
        </div>

        <div className="flex items-center gap-3">
          {/* Inquiry Notification Bell (counts each inquiry individually) */}
          <div className="relative" ref={dropdownRef}>
            <button
              type="button"
              onClick={() => setShowNotifDropdown((o) => !o)}
              className="relative p-2 text-gray-600 hover:text-gray-900 hover:bg-gray-100 rounded-lg transition"
              title="Customer Inquiry Notifications"
            >
              <Bell size={18} />
              {unreadInquiries.length > 0 && (
                <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-red-600 text-white text-[10px] font-bold flex items-center justify-center shadow">
                  {unreadInquiries.length > 99 ? '99+' : unreadInquiries.length}
                </span>
              )}
            </button>

            {showNotifDropdown && (
              <div className="absolute right-0 mt-2 w-80 bg-white border border-gray-200 rounded-xl shadow-2xl z-50 overflow-hidden">
                <div className="px-4 py-2.5 border-b border-gray-100 flex items-center justify-between bg-gray-50">
                  <span className="text-xs font-bold text-gray-800">
                    Unread Inquiries ({unreadInquiries.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setShowNotifDropdown(false);
                      navigate('/replies');
                    }}
                    className="text-[11px] font-semibold text-emerald-700 hover:underline"
                  >
                    Open Inbox &rarr;
                  </button>
                </div>

                <div className="max-h-80 overflow-y-auto divide-y divide-gray-100">
                  {unreadInquiries.length === 0 ? (
                    <div className="p-6 text-center text-xs text-gray-400">
                      No new unread customer inquiries.
                    </div>
                  ) : (
                    unreadInquiries.slice(0, 20).map((inq) => (
                      <div
                        key={inq.id}
                        onClick={() => handleNotificationClick(inq)}
                        className="p-3 hover:bg-emerald-50/60 cursor-pointer transition space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-bold text-gray-900 truncate">
                            {inq.display_name || inq.contact_name || inq.from_name || inq.from_e164}
                          </span>
                          <span className="text-[10px] text-gray-400 font-mono shrink-0">
                            {new Date(inq.received_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                        <p className="text-[11px] text-gray-600 line-clamp-2 flex items-center gap-1">
                          {inq.media ? <ImageIcon size={11} className="text-emerald-700 shrink-0" /> : <MessageSquare size={11} className="text-gray-400 shrink-0" />}
                          <span className="truncate">{inq.body || '[attachment]'}</span>
                        </p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 text-sm text-gray-700 pl-2">
            <div className="w-7 h-7 rounded-full bg-whatsapp-teal/10 text-whatsapp-teal flex items-center justify-center font-bold text-xs">
              <User size={14} />
            </div>
            <span className="text-xs text-gray-600 hidden md:inline truncate max-w-[140px]">
              {user?.email ?? 'User'}
            </span>
          </div>
        </div>
      </header>

      {/* WhatsApp Onboarding / Credentials Modal */}
      <WhatsAppSetupModal
        isOpen={showSetupModal}
        onClose={() => setShowSetupModal(false)}
        onSuccess={(saved) => {
          updateWhatsAppStatusLocally({
            isConnected: true,
            displayPhone: saved.display_phone || saved.phone_number_id || 'Connected Number',
            verifiedName: saved.verified_name || 'Verified Business Account',
            qualityRating: saved.quality_rating || 'GREEN',
          });
        }}
      />
    </>
  );
}
