import React, { useState, useEffect, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, API_BASE } from '../lib/api';
import {
  MessageSquare,
  Search,
  AlertCircle,
  Clock,
  Send,
  RefreshCw,
  ShieldCheck,
  Check,
  Paperclip,
  FileText,
  Video,
  Image as ImageIcon,
  X,
  UserPlus,
  Download,
  CheckCheck,
} from 'lucide-react';

interface GroupedThread {
  threadKey: string;
  contactId: number | null;
  fromE164: string;
  displayName: string;
  isSavedContact: boolean;
  latestBody: string;
  latestAt: string;
  unreadCount: number;
  totalCount: number;
  matchedCampaignName: string | null;
  hasMedia: boolean;
}

function getThreadKey(inq: any): string {
  return inq.contact_id ? String(inq.contact_id) : `unreg:${inq.from_e164}`;
}

function parseMediaPayload(raw: any): any | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

/**
 * Fetches Meta inbound media through our authenticated backend proxy (/api/replies/media/:mediaId)
 * and renders inline images, videos, or document download links inside chat bubbles.
 */
function InboundMediaAttachment({ media }: { media: any }) {
  const parsed = parseMediaPayload(media);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const mediaId = parsed?.id;
  const mediaType = (
    parsed?.type ||
    (parsed?.mime_type?.startsWith('video/')
      ? 'video'
      : parsed?.mime_type?.startsWith('audio/')
      ? 'audio'
      : parsed?.mime_type?.startsWith('application/')
      ? 'document'
      : 'image')
  ).toLowerCase();

  useEffect(() => {
    if (!mediaId) return;
    let active = true;
    let createdUrl: string | null = null;

    fetch(`${API_BASE}/api/replies/media/${encodeURIComponent(mediaId)}`, {
      headers: {
        Authorization: `Bearer ${localStorage.getItem('sb-token') || ''}`,
        'X-Org-Id': localStorage.getItem('active-org-id') || '',
      },
    })
      .then((res) => {
        if (!res.ok) throw new Error('Media load failed');
        return res.blob();
      })
      .then((blob) => {
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setBlobUrl(createdUrl);
      })
      .catch(() => {
        if (active) setError(true);
      });

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [mediaId]);

  if (!mediaId) return null;

  if (error) {
    return (
      <div className="p-2 rounded-lg bg-gray-100 border border-gray-200 text-[11px] text-gray-500 flex items-center gap-1.5">
        <ImageIcon size={13} />
        <span>Media unavailable (expired or inaccessible on Meta)</span>
      </div>
    );
  }

  if (!blobUrl) {
    return (
      <div className="w-48 h-28 rounded-lg bg-gray-100 animate-pulse flex items-center justify-center text-[11px] text-gray-400">
        Loading {mediaType}...
      </div>
    );
  }

  if (mediaType === 'video') {
    return (
      <video
        src={blobUrl}
        controls
        className="max-w-xs rounded-lg border border-gray-200 bg-black"
      />
    );
  }

  if (mediaType === 'document' || mediaType === 'audio') {
    const fileName = parsed?.filename || (mediaType === 'audio' ? 'voice-message.ogg' : 'document.pdf');
    return (
      <a
        href={blobUrl}
        download={fileName}
        className="flex items-center gap-2 p-2.5 rounded-lg bg-gray-100 hover:bg-gray-200 border border-gray-200 text-gray-800 text-xs transition"
      >
        <FileText size={16} className="text-emerald-700 shrink-0" />
        <span className="truncate max-w-[180px] font-semibold">{fileName}</span>
        <Download size={14} className="text-gray-500 shrink-0 ml-auto" />
      </a>
    );
  }

  return (
    <>
      <img
        src={blobUrl}
        alt="Customer attachment"
        onClick={() => setLightboxOpen(true)}
        className="max-w-[260px] max-h-64 rounded-lg border border-gray-200 object-cover cursor-zoom-in hover:opacity-95 transition"
      />
      {lightboxOpen && (
        <div
          onClick={() => setLightboxOpen(false)}
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
        >
          <div className="relative max-w-4xl max-h-[90vh]" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setLightboxOpen(false)}
              className="absolute -top-3 -right-3 bg-white text-gray-900 rounded-full p-1.5 shadow-lg hover:bg-gray-100"
            >
              <X size={16} />
            </button>
            <img src={blobUrl} alt="Full attachment" className="max-w-full max-h-[85vh] rounded-xl shadow-2xl" />
          </div>
        </div>
      )}
    </>
  );
}

export default function RepliesChatPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [inquiries, setInquiries] = useState<any[]>([]);
  const [selectedThreadKey, setSelectedThreadKey] = useState<string | null>(() => searchParams.get('thread'));
  const [threadData, setThreadData] = useState<any>(null);
  const [replyText, setReplyText] = useState('');
  const [attachedFile, setAttachedFile] = useState<File | null>(null);
  const [loading, setLoading] = useState(true);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [filter, setFilter] = useState<'all' | 'unhandled'>('all');
  const [search, setSearch] = useState('');
  const [notification, setNotification] = useState<{ msg: string; type: 'success' | 'error' } | null>(null);

  // Save-to-Contacts modal state for unsaved inquiries
  const [showSaveContactModal, setShowSaveContactModal] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [saveEmail, setSaveEmail] = useState('');
  const [savingContact, setSavingContact] = useState(false);

  const showToast = (msg: string, type: 'success' | 'error' = 'success') => {
    setNotification({ msg, type });
    setTimeout(() => setNotification(null), 3500);
  };

  // Group all inbound inquiries by single user (contact_id || from_e164)
  // so 3 inquiries from the same user appear as ONE conversation row in Replies.
  const groupedThreads: GroupedThread[] = useMemo(() => {
    const map = new Map<string, GroupedThread>();
    const sorted = [...inquiries].sort(
      (a, b) => new Date(b.received_at).getTime() - new Date(a.received_at).getTime()
    );

    for (const inq of sorted) {
      const key = getThreadKey(inq);
      const existing = map.get(key);
      const displayName = inq.display_name || inq.contact_name || inq.from_name || inq.from_e164;
      const isUnread = !inq.handled;

      if (!existing) {
        map.set(key, {
          threadKey: key,
          contactId: inq.contact_id || null,
          fromE164: inq.from_e164,
          displayName,
          isSavedContact: Boolean(inq.contact_id || inq.is_saved_contact),
          latestBody: inq.body || (inq.media ? '[media]' : ''),
          latestAt: inq.received_at,
          unreadCount: isUnread ? 1 : 0,
          totalCount: 1,
          matchedCampaignName: inq.matched_campaign_name || null,
          hasMedia: Boolean(inq.media),
        });
      } else {
        existing.totalCount += 1;
        if (isUnread) existing.unreadCount += 1;
        if (inq.contact_id) {
          existing.contactId = inq.contact_id;
          existing.isSavedContact = true;
        }
        if (inq.contact_name) existing.displayName = inq.contact_name;
        if (!existing.matchedCampaignName && inq.matched_campaign_name) {
          existing.matchedCampaignName = inq.matched_campaign_name;
        }
      }
    }

    return Array.from(map.values());
  }, [inquiries]);

  // 1. Fetch Inquiries List
  const fetchInquiries = async () => {
    try {
      const data = await api.replies.list();
      const rows = Array.isArray(data) ? data : (data as any)?.data ?? [];
      setInquiries(rows);
    } catch (err: any) {
      console.warn('Failed loading inquiries:', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchInquiries();
    const timer = setInterval(fetchInquiries, 10000);
    return () => clearInterval(timer);
  }, []);

  // Sync URL ?thread=... parameter if clicked from TopBar Bell notification
  useEffect(() => {
    const paramThread = searchParams.get('thread');
    if (paramThread && paramThread !== selectedThreadKey) {
      setSelectedThreadKey(paramThread);
    }
  }, [searchParams]);

  // Select first user thread by default (or if URL param points to an obsolete/missing key)
  useEffect(() => {
    if (groupedThreads.length === 0) return;
    if (!selectedThreadKey) {
      setSelectedThreadKey(groupedThreads[0].threadKey);
    }
  }, [groupedThreads, selectedThreadKey]);

  // 2. Fetch Active Unified Thread
  const fetchThread = async (threadKey: string) => {
    try {
      setThreadLoading(true);
      setThreadError(null);
      const data = await api.replies.getThread(threadKey);
      if (data) {
        setThreadData((data as any)?.data ?? data);
      }
    } catch (err: any) {
      console.warn('Failed loading thread:', err.message);
      setThreadData(null);
      setThreadError(err.message || 'Failed to load conversation');
    } finally {
      setThreadLoading(false);
    }
  };

  useEffect(() => {
    if (selectedThreadKey) {
      fetchThread(selectedThreadKey);
    }
  }, [selectedThreadKey]);

  const handleSelectThread = (threadKey: string) => {
    setSelectedThreadKey(threadKey);
    setSearchParams({ thread: threadKey });
  };

  const handleMarkThreadHandled = async (threadKey: string) => {
    try {
      await api.replies.markThreadHandled(threadKey);
      await fetchInquiries();
      await fetchThread(threadKey);
      showToast('Marked inquiries as read');
    } catch (err: any) {
      showToast(err.message || 'Failed to mark handled', 'error');
    }
  };

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if ((!replyText.trim() && !attachedFile) || !selectedThreadKey) return;

    setSending(true);
    try {
      let res: Response;
      const endpoint = `${API_BASE}/api/replies/${encodeURIComponent(selectedThreadKey)}/send`;
      if (attachedFile) {
        const fd = new FormData();
        fd.append('file', attachedFile);
        if (replyText.trim()) fd.append('text', replyText.trim());

        res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${localStorage.getItem('sb-token') || ''}`,
            'X-Org-Id': localStorage.getItem('active-org-id') || '',
          },
          body: fd,
        });
      } else {
        res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${localStorage.getItem('sb-token') || ''}`,
            'X-Org-Id': localStorage.getItem('active-org-id') || '',
          },
          body: JSON.stringify({ text: replyText.trim() }),
        });
      }

      const json = await res.json();
      if (!res.ok) {
        if (res.status === 409 && json.error?.code === 'WINDOW_CLOSED') {
          alert('Meta 24-Hour Customer Care Window is closed for this contact. You must send an approved template instead.');
          return;
        }
        throw new Error(json.error?.message || 'Send failed');
      }

      setReplyText('');
      setAttachedFile(null);
      await fetchThread(selectedThreadKey);
      await fetchInquiries();
      showToast('Reply dispatched to customer!');
    } catch (err: any) {
      showToast(`Failed to send: ${err.message}`, 'error');
    } finally {
      setSending(false);
    }
  };

  const handleOpenSaveContact = () => {
    if (!threadData) return;
    const defaultName =
      threadData.display_name && threadData.display_name !== threadData.from_e164
        ? threadData.display_name
        : `Customer ${(threadData.from_e164 || '').slice(-4)}`;
    setSaveName(defaultName);
    setSaveEmail('');
    setShowSaveContactModal(true);
  };

  const handleSaveContactSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!threadData?.from_e164 || !saveName.trim()) return;

    setSavingContact(true);
    try {
      const saved = await api.replies.saveContact({
        phone: threadData.from_e164,
        name: saveName.trim(),
        email: saveEmail.trim() || undefined,
      });
      const savedContact = (saved as any)?.data ?? saved;
      setShowSaveContactModal(false);
      await fetchInquiries();
      if (savedContact?.id) {
        const nextKey = String(savedContact.id);
        setSelectedThreadKey(nextKey);
        setSearchParams({ thread: nextKey });
        await fetchThread(nextKey);
      } else if (selectedThreadKey) {
        await fetchThread(selectedThreadKey);
      }
      showToast(`Saved "${saveName.trim()}" to Contacts!`);
    } catch (err: any) {
      showToast(err.message || 'Failed to save contact', 'error');
    } finally {
      setSavingContact(false);
    }
  };

  const filteredThreads = useMemo(() => {
    return groupedThreads.filter((t) => {
      if (filter === 'unhandled' && t.unreadCount === 0) return false;
      if (search.trim()) {
        const s = search.toLowerCase();
        return (
          t.displayName.toLowerCase().includes(s) ||
          t.fromE164.toLowerCase().includes(s) ||
          t.latestBody.toLowerCase().includes(s)
        );
      }
      return true;
    });
  }, [groupedThreads, filter, search]);

  const activeThreadSummary = groupedThreads.find((t) => t.threadKey === selectedThreadKey) || null;
  const usersNeedingReply = groupedThreads.filter((t) => t.unreadCount > 0).length;

  return (
    <div className="flex h-[calc(100vh-4rem)] overflow-hidden bg-white">
      {/* Toast Notification */}
      {notification && (
        <div
          className={`fixed top-4 right-4 z-50 px-4 py-2.5 rounded-xl shadow-xl text-xs font-bold text-white flex items-center gap-2 border ${
            notification.type === 'success' ? 'bg-emerald-900 border-emerald-500' : 'bg-red-900 border-red-500'
          }`}
        >
          {notification.type === 'success' ? <Check size={16} /> : <AlertCircle size={16} />}
          <span>{notification.msg}</span>
        </div>
      )}

      {/* Left Column: Unique Users List (Grouped by User) */}
      <div className="w-80 md:w-96 border-r border-gray-200 flex flex-col h-full bg-gray-50/50">
        <div className="p-4 border-b border-gray-200 space-y-3 bg-white">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-black text-gray-900 flex items-center gap-2">
              <MessageSquare size={18} className="text-emerald-800" />
              Replies Inbox
            </h2>
            <button onClick={fetchInquiries} className="text-gray-400 hover:text-gray-600" title="Refresh replies">
              <RefreshCw size={14} />
            </button>
          </div>

          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              placeholder="Search by name, phone or text..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-gray-100 rounded-lg border-none focus:ring-2 focus:ring-emerald-700 outline-none"
            />
          </div>

          <div className="flex items-center gap-2 text-xs">
            <button
              onClick={() => setFilter('all')}
              className={`px-3 py-1 rounded-full font-bold text-[11px] transition ${
                filter === 'all' ? 'bg-emerald-900 text-white' : 'bg-gray-200 text-gray-700'
              }`}
            >
              All Users ({groupedThreads.length})
            </button>
            <button
              onClick={() => setFilter('unhandled')}
              className={`px-3 py-1 rounded-full font-bold text-[11px] transition ${
                filter === 'unhandled' ? 'bg-emerald-900 text-white' : 'bg-gray-200 text-gray-700'
              }`}
            >
              Unread ({usersNeedingReply})
            </button>
          </div>
        </div>

        {/* Grouped User Conversations Scroll Area */}
        <div className="flex-1 overflow-y-auto divide-y divide-gray-100">
          {loading ? (
            <div className="p-8 text-center text-xs text-gray-500">Loading customer threads...</div>
          ) : filteredThreads.length === 0 ? (
            <div className="p-8 text-center text-xs text-gray-400">No customer replies in this filter.</div>
          ) : (
            filteredThreads.map((t) => {
              const isSelected = t.threadKey === selectedThreadKey;
              return (
                <div
                  key={t.threadKey}
                  onClick={() => handleSelectThread(t.threadKey)}
                  className={`p-3.5 cursor-pointer transition flex flex-col gap-1 ${
                    isSelected ? 'bg-emerald-50/80 border-l-4 border-l-emerald-800' : 'hover:bg-white bg-transparent'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs font-bold text-gray-900 truncate">{t.displayName}</span>
                      {!t.isSavedContact && (
                        <span className="text-[9px] font-bold bg-amber-100 text-amber-800 border border-amber-300 px-1.5 py-0.2 rounded shrink-0">
                          Unsaved
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {t.unreadCount > 0 && (
                        <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-emerald-600 text-white text-[10px] font-bold flex items-center justify-center">
                          {t.unreadCount}
                        </span>
                      )}
                      <span className="text-[10px] text-gray-400 font-mono">
                        {new Date(t.latestAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                  </div>

                  <p className="text-xs text-gray-600 line-clamp-2 flex items-center gap-1">
                    {t.hasMedia && <ImageIcon size={12} className="text-emerald-700 shrink-0" />}
                    <span className="truncate">{t.latestBody}</span>
                  </p>

                  <div className="flex items-center justify-between mt-1 pt-0.5">
                    <span className="text-[10px] font-mono text-gray-500">{t.fromE164}</span>
                    <div className="flex items-center gap-1.5">
                      {t.totalCount > 1 && (
                        <span className="text-[10px] text-gray-500 font-medium">{t.totalCount} msgs</span>
                      )}
                      {t.matchedCampaignName && (
                        <span className="text-[10px] font-semibold text-emerald-800 bg-emerald-100 px-1.5 py-0.2 rounded truncate max-w-[110px]">
                          Re: {t.matchedCampaignName}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Right Column: Unified Chat Thread View */}
      <div className="flex-1 flex flex-col h-full bg-white">
        {selectedThreadKey && threadLoading && !threadData ? (
          <div className="flex-1 flex flex-col items-center justify-center text-gray-400 space-y-2">
            <RefreshCw size={28} className="animate-spin text-emerald-700" />
            <p className="text-xs font-semibold">Loading conversation...</p>
          </div>
        ) : selectedThreadKey && threadError && !threadData ? (
          <div className="flex-1 flex flex-col items-center justify-center text-red-600 space-y-3 p-6">
            <AlertCircle size={32} />
            <p className="text-sm font-semibold">{threadError}</p>
            <button
              type="button"
              onClick={() => fetchThread(selectedThreadKey)}
              className="btn-secondary text-xs"
            >
              Retry Loading Chat
            </button>
          </div>
        ) : selectedThreadKey && threadData ? (
          <>
            {/* Thread Header */}
            <div className="p-4 border-b border-gray-200 flex flex-wrap items-center justify-between gap-3 bg-white shadow-sm">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-emerald-100 text-emerald-800 font-bold flex items-center justify-center text-sm">
                  {(threadData.display_name || threadData.contact?.name || 'C')[0].toUpperCase()}
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-bold text-gray-900">
                      {threadData.display_name || threadData.contact?.name}
                    </h3>
                    {threadData.is_saved_contact ? (
                      <span className="text-[10px] font-bold text-emerald-800 bg-emerald-100 border border-emerald-200 px-2 py-0.5 rounded-full">
                        Saved Contact
                      </span>
                    ) : (
                      <span className="text-[10px] font-bold text-amber-900 bg-amber-100 border border-amber-300 px-2 py-0.5 rounded-full">
                        Unsaved Inquiry
                      </span>
                    )}
                  </div>
                  <p className="text-xs font-mono text-gray-500">{threadData.from_e164 || threadData.contact?.whatsapp_e164}</p>
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                {!threadData.is_saved_contact && (
                  <button
                    type="button"
                    onClick={handleOpenSaveContact}
                    className="text-xs font-bold bg-amber-500 hover:bg-amber-600 text-white px-3 py-1.5 rounded-lg flex items-center gap-1.5 shadow-sm transition"
                  >
                    <UserPlus size={14} /> Save to Contacts
                  </button>
                )}

                {activeThreadSummary && activeThreadSummary.unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={() => handleMarkThreadHandled(selectedThreadKey)}
                    className="btn-secondary text-xs px-3 py-1.5 flex items-center gap-1.5"
                    title="Mark all unread inquiries from this user as read"
                  >
                    <CheckCheck size={14} /> Mark Read ({activeThreadSummary.unreadCount})
                  </button>
                )}

                {threadData.is_window_open ? (
                  <span className="text-xs font-bold text-emerald-800 bg-emerald-100 px-3 py-1 rounded-full flex items-center gap-1.5">
                    <ShieldCheck size={14} /> 24h Window Active (Free)
                  </span>
                ) : (
                  <span className="text-xs font-bold text-amber-900 bg-amber-100 px-3 py-1 rounded-full flex items-center gap-1.5">
                    <Clock size={14} /> 24h Window Closed (Requires Template)
                  </span>
                )}
              </div>
            </div>

            {/* Messages Thread Scroll View */}
            <div className="flex-1 overflow-y-auto p-6 space-y-4 bg-gray-50/50">
              {threadLoading ? (
                <div className="text-center text-xs text-gray-400 py-10">Loading thread history...</div>
              ) : (
                threadData.thread?.map((item: any, idx: number) => {
                  const isInbound = item.direction === 'inbound';
                  const parsedMedia = parseMediaPayload(item.media);
                  const hasMediaAttachment = Boolean(parsedMedia && parsedMedia.id);
                  const showBodyText =
                    item.body &&
                    !(
                      hasMediaAttachment &&
                      (item.body === '[image]' ||
                        item.body === '[sticker]' ||
                        item.body === '[video]' ||
                        item.body === '[document]')
                    );

                  return (
                    <div key={idx} className={`flex flex-col ${isInbound ? 'items-start' : 'items-end'}`}>
                      <div
                        className={`max-w-lg rounded-2xl p-3.5 shadow-sm text-xs space-y-2 ${
                          isInbound
                            ? 'bg-white text-gray-900 border border-gray-200 rounded-tl-none'
                            : 'bg-emerald-900 text-white rounded-tr-none'
                        }`}
                      >
                        {item.direction === 'campaign' && (
                          <span className="text-[10px] font-bold uppercase tracking-wider block text-emerald-300">
                            Broadcast Template Sent
                          </span>
                        )}

                        {hasMediaAttachment && <InboundMediaAttachment media={parsedMedia} />}

                        {showBodyText && <p className="whitespace-pre-wrap">{item.body}</p>}

                        <span
                          className={`text-[10px] block text-right font-mono ${
                            isInbound ? 'text-gray-400' : 'text-emerald-200'
                          }`}
                        >
                          {new Date(item.timestamp).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Input Bar */}
            <div className="p-4 border-t border-gray-200 bg-white space-y-2">
              {attachedFile && (
                <div className="inline-flex items-center gap-2 bg-emerald-50 border border-emerald-300 text-emerald-900 text-xs px-3 py-1.5 rounded-lg shadow-sm">
                  {attachedFile.type.startsWith('video/') ? (
                    <Video size={14} className="text-emerald-700" />
                  ) : attachedFile.type.startsWith('image/') ? (
                    <ImageIcon size={14} className="text-emerald-700" />
                  ) : (
                    <FileText size={14} className="text-emerald-700" />
                  )}
                  <span className="font-semibold truncate max-w-xs">{attachedFile.name}</span>
                  <span className="text-[10px] text-gray-500 font-mono">
                    ({(attachedFile.size / (1024 * 1024)).toFixed(2)} MB)
                  </span>
                  <button
                    type="button"
                    onClick={() => setAttachedFile(null)}
                    className="text-gray-400 hover:text-red-600 transition ml-1"
                  >
                    <X size={14} />
                  </button>
                </div>
              )}

              {threadData.is_window_open ? (
                <form onSubmit={handleSendReply} className="flex items-center gap-2">
                  <label
                    className="p-2.5 text-gray-500 hover:text-emerald-700 hover:bg-emerald-50 rounded-xl cursor-pointer border border-gray-200 transition"
                    title="Attach Image, Video, or Document (PDF)"
                  >
                    <Paperclip size={16} />
                    <input
                      type="file"
                      className="hidden"
                      accept="image/*,video/*,application/pdf,.doc,.docx,.xlsx,.csv"
                      onChange={(e) => {
                        if (e.target.files && e.target.files[0]) {
                          setAttachedFile(e.target.files[0]);
                        }
                      }}
                    />
                  </label>

                  <input
                    type="text"
                    placeholder={attachedFile ? 'Add a caption for this media...' : 'Type your WhatsApp follow-up response...'}
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    className="flex-1 py-2.5 px-4 text-xs border border-gray-300 rounded-xl outline-none focus:ring-2 focus:ring-emerald-700"
                    disabled={sending}
                  />
                  <button
                    type="submit"
                    disabled={sending || (!replyText.trim() && !attachedFile)}
                    className="btn-primary text-xs px-5 py-2.5 flex items-center gap-1.5 shadow"
                  >
                    <Send size={14} /> Send
                  </button>
                </form>
              ) : (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 flex items-center justify-between">
                  <span>
                    The 24-hour service window has elapsed. Meta only permits sending an approved template to this contact.
                  </span>
                  <button
                    onClick={() => (window.location.href = '/posts')}
                    className="btn-secondary text-xs px-3 py-1 font-bold"
                  >
                    Send Template &rarr;
                  </button>
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center text-gray-400 space-y-2">
            <MessageSquare size={36} className="text-gray-300" />
            <p className="text-sm font-semibold">Select a customer inquiry on the left to read and reply.</p>
          </div>
        )}
      </div>

      {/* Save Unsaved Inquiry to Contacts Modal */}
      {showSaveContactModal && threadData && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="card w-full max-w-md p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b pb-3">
              <div className="flex items-center gap-2">
                <UserPlus size={18} className="text-emerald-700" />
                <h2 className="text-base font-bold text-gray-900">Save Inquiry to Contacts</h2>
              </div>
              <button onClick={() => setShowSaveContactModal(false)} className="text-gray-400 hover:text-gray-600">
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveContactSubmit} className="space-y-3.5 text-xs">
              <div>
                <label className="label">WhatsApp Phone Number</label>
                <input
                  type="text"
                  className="input font-mono font-bold bg-gray-100"
                  value={threadData.from_e164 || ''}
                  readOnly
                />
              </div>
              <div>
                <label className="label">Customer Name *</label>
                <input
                  type="text"
                  className="input"
                  value={saveName}
                  onChange={(e) => setSaveName(e.target.value)}
                  placeholder="Enter contact name"
                  required
                />
              </div>
              <div>
                <label className="label">Email (Optional)</label>
                <input
                  type="email"
                  className="input"
                  value={saveEmail}
                  onChange={(e) => setSaveEmail(e.target.value)}
                  placeholder="customer@example.com"
                />
              </div>

              <div className="pt-2 flex justify-end gap-2 border-t">
                <button
                  type="button"
                  onClick={() => setShowSaveContactModal(false)}
                  className="btn-secondary text-xs"
                >
                  Cancel
                </button>
                <button type="submit" disabled={savingContact} className="btn-primary text-xs">
                  {savingContact ? 'Saving...' : 'Save Contact'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
