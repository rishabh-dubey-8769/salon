import { Children, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { formatSalonDistance, readStoredLocationFix, shouldAcceptLocationFix, storeLocationFix } from './location.js';
import {
  clearOfflineUserData,
  getOfflineRecord,
  getQueuedMessages,
  putOfflineRecord,
  queueMessage,
  removeQueuedMessage,
} from './offlineStorage.js';
import { mergeAdminManagementRecords } from './adminManagement.js';

const API_BASE = import.meta.env.VITE_API_BASE_URL || (import.meta.env.PROD ? 'https://salon-g34s.onrender.com' : '');
const money = (value) => `₹${Number(value || 0).toLocaleString('en-IN')}`;
const getTelHref = (value) => {
  const phone = typeof value === 'string' ? value.trim().replace(/[\s().-]/g, '') : '';
  return /^\+?[1-9]\d{9,14}$/.test(phone) ? `tel:${phone}` : '';
};
const bookingStatusLabel = (status) => {
  const labels = {
    pending_payment: 'Booking: pending',
    waiting: 'Booking: waiting',
    in_service: 'Service: in progress',
    completed: 'Service: completed',
    cancelled: 'Booking: cancelled',
    rejected: 'Booking: rejected',
  };
  return labels[status] || `Booking: ${String(status || 'unknown').replaceAll('_', ' ')}`;
};
const paymentStatusLabel = (status, bookingStatus) =>
  `Payment: ${bookingStatus === 'cancelled' ? 'cancelled' : String(status || 'pending').replaceAll('_', ' ')}`;
const canCustomerCancelBooking = (booking) =>
  ['pending_payment', 'waiting'].includes(booking.status) &&
  !booking.startedAt &&
  !booking.completedAt &&
  !(booking.paymentMethod === 'upi_manual' && booking.upiReference && booking.paymentStatus === 'pending') &&
  !(booking.status === 'waiting' && booking.paymentStatus === 'paid' && booking.paymentMode === 'full');
const formatWaitDuration = (minutes) => {
  const totalMinutes = Math.max(0, Math.floor(Number(minutes) || 0));
  if (totalMinutes <= 60) return `${totalMinutes} ${totalMinutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.floor(totalMinutes / 60);
  const remainingMinutes = totalMinutes % 60;
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}${remainingMinutes ? ` ${remainingMinutes} ${remainingMinutes === 1 ? 'minute' : 'minutes'}` : ''}`;
};
const formatClockDuration = (seconds) => {
  const totalSeconds = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(totalSeconds / 60);
  const remainingSeconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`;
};
function useDelayedLoader(active, delay = 250) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!active) {
      setVisible(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setVisible(true), delay);
    return () => window.clearTimeout(timer);
  }, [active, delay]);

  return visible;
}

const getNotificationPanelMessage = (notification, isAdmin) => {
  const details = notification.details || {};
  if (
    notification.type === 'booking_created' &&
    details.customerName &&
    details.salonName &&
    details.services?.length
  ) return 'New booking received; review the details below.';
  if (
    notification.type === 'upi_reference_required' &&
    details.salonName &&
    Number.isFinite(details.paymentAmount)
  ) return 'Pay the advance, then submit your UPI reference below.';
  if (notification.type === 'upi_reference_submitted' && details.upiReference) {
    return isAdmin
      ? 'Verify the payment credit before confirming this booking.'
      : 'Reference submitted; awaiting administrator verification.';
  }
  if (
    notification.type === 'booking_confirmed' &&
    details.salonName &&
    (Number.isFinite(details.queuePosition) || Number.isFinite(details.estimatedWaitMinutes))
  ) return 'Payment confirmed; see your queue details below.';
  if (
    notification.type === 'turn_approaching' &&
    details.salonName &&
    details.services?.length &&
    Number.isFinite(details.estimatedWaitMinutes)
  ) {
    const minutes = details.estimatedWaitMinutes;
    return minutes > 0
      ? `Your turn is coming up in about ${minutes} minute${minutes === 1 ? '' : 's'}.`
      : 'Your turn is coming up now.';
  }
  if (notification.type === 'account_blocked' && /blocked by an administrator/i.test(notification.message)) {
    return 'Blocked by an administrator. Message them for help.';
  }
  return notification.message;
};
const formatServiceTimestamp = (value) => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleString(undefined, {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    });
};
const getLocalDateString = (date = new Date()) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};
const formatAppointmentDate = (value) => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
};
const LIST_PAGE_SIZE = 10;
const PAGE_HASHES = {
  home: '#home',
  messages: '#messages',
  orders: '#orders',
  notifications: '#notifications',
  admin: '#dashboard',
  salon: '#owner',
  profile: '#profile',
  settings: '#settings',
};
const HASH_PAGES = Object.fromEntries(Object.entries(PAGE_HASHES).map(([page, hash]) => [hash, page]));
const getPageFromLocation = () => HASH_PAGES[window.location.hash] || 'home';
const getConversationIdFromLocation = () => {
  const conversationId = new URLSearchParams(window.location.search).get('conversationId') || '';
  return /^[a-f\d]{24}$/i.test(conversationId) ? conversationId : '';
};
const APP_SETTINGS_KEY = 'salonflow.preferences.v1';
const DEFAULT_APP_SETTINGS = {
  theme: 'day',
  accent: 'rose',
  textSize: 'standard',
  reduceMotion: false,
  compactCards: false,
  highContrast: false,
};
const APP_ACCENTS = ['rose', 'violet', 'ocean'];
const offlineSessionKey = 'active-session';
const offlineUserSnapshot = (user) => {
  const id = String(user?.id || user?._id || '');
  if (!id || !['admin', 'owner', 'user', 'customer'].includes(user.role)) return null;
  return {
    id,
    name: user.name || '',
    role: user.role,
    isActive: user.isActive !== false,
    profileImage: user.profileImage || '',
  };
};
const persistOfflineSession = async (user) => {
  const snapshot = offlineUserSnapshot(user);
  if (!snapshot || !snapshot.isActive) return;
  const previous = await getOfflineRecord(offlineSessionKey);
  if (previous?.userId && previous.userId !== snapshot.id) {
    await clearOfflineUserData(previous.userId);
  }
  await putOfflineRecord(offlineSessionKey, snapshot.id, { userId: snapshot.id, user: snapshot });
};
const clearOfflineSession = async () => {
  const cached = await getOfflineRecord(offlineSessionKey);
  if (cached?.userId) await clearOfflineUserData(cached.userId);
};
const loadAppSettings = () => {
  try {
    const stored = window.localStorage.getItem(APP_SETTINGS_KEY);
    if (!stored) return { settings: { ...DEFAULT_APP_SETTINGS }, error: '' };
    const value = JSON.parse(stored);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { settings: { ...DEFAULT_APP_SETTINGS }, error: 'Saved preferences were invalid, so defaults are being used.' };
    }
    return {
      settings: {
        theme: value.theme === 'night' || value.theme === 'system' ? value.theme : 'day',
        accent: APP_ACCENTS.includes(value.accent) ? value.accent : 'rose',
        textSize: value.textSize === 'large' ? 'large' : 'standard',
        reduceMotion: value.reduceMotion === true,
        compactCards: value.compactCards === true,
        highContrast: value.highContrast === true,
      },
      error: '',
    };
  } catch {
    return {
      settings: { ...DEFAULT_APP_SETTINGS },
      error: 'Could not load saved preferences. You can still change them for this visit.',
    };
  }
};

class ApiNetworkError extends Error {
  constructor() {
    super('Could not reach the server. Check your connection and try again.');
    this.name = 'ApiNetworkError';
  }
}

class ApiResponseError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'ApiResponseError';
    this.status = status;
    this.code = code;
  }
}

const isTransientNetworkError = (error) =>
  error instanceof ApiNetworkError ||
  (error instanceof ApiResponseError && error.status >= 500);
const SALON_SERVICES = [
  { name: 'Haircut', category: 'Haircut' },
  { name: 'Beard trim', category: 'Beard & Shave' },
  { name: 'Beard shave', category: 'Beard & Shave' },
  { name: 'Hair curl', category: 'Hair Styling' },
  { name: 'Hair color', category: 'Hair Color' },
  { name: 'Head massage', category: 'Head Massage' },
  { name: 'Face massage', category: 'Face Massage' },
];

function SalonServiceField({ service, onChange, id }) {
  const [open, setOpen] = useState(false);
  const fieldRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event) => {
      if (!fieldRef.current?.contains(event.target)) setOpen(false);
    };
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const selectService = (option) => {
    onChange({ ...service, name: option.name, category: option.category });
    setOpen(false);
  };

  return (
    <div className="salon-service-picker" ref={fieldRef}>
      <input
        id={id}
        value={service.name}
        onChange={(event) => {
          const name = event.target.value;
          const option = SALON_SERVICES.find((item) => item.name === name);
          onChange({
            ...service,
            name,
            category: option?.category || service.category || 'Other',
          });
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        maxLength={80}
        placeholder="Choose or type service"
        aria-label="Choose or type a service"
        aria-expanded={open}
        aria-controls={`${id}-options`}
        autoComplete="off"
        required
      />
      {open && (
        <div className="salon-service-options" id={`${id}-options`} role="listbox" aria-label="Service options">
          <button type="button" className="salon-service-custom" onClick={() => {
            onChange({ ...service, category: service.category || 'Other' });
            setOpen(false);
          }}>＋ Add new service</button>
          {SALON_SERVICES
            .filter((option) => !service.name || option.name.toLowerCase().includes(service.name.toLowerCase()))
            .map((option) => (
              <button type="button" role="option" aria-selected={service.name === option.name} key={option.name} onClick={() => selectService(option)}>
                {option.name}
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

function useLoadMore(items, resetKey) {
  const [visibleCount, setVisibleCount] = useState(LIST_PAGE_SIZE);
  useEffect(() => {
    setVisibleCount(LIST_PAGE_SIZE);
  }, [resetKey]);
  return {
    visibleItems: items.slice(0, visibleCount),
    hasMore: items.length > visibleCount,
    loadMore: () => setVisibleCount((count) => Math.min(count + LIST_PAGE_SIZE, items.length)),
  };
}

function LoadMoreButton({ shown, total, onClick, label = 'items' }) {
  if (shown >= total) return null;
  return (
    <div className="load-more-row">
      <button className="button button-soft button-small" type="button" aria-label={`Load 10 more ${label}`} onClick={onClick}>
        Load 10 more
      </button>
    </div>
  );
}

function BackArrowButton({ onClick, label = 'Back to home', className = '' }) {
  return (
    <button className={`text-button back-navigation ${className}`.trim()} type="button" onClick={onClick} aria-label={label} title={label}>
      <svg className="back-navigation-icon" viewBox="0 0 32 24" aria-hidden="true"><path d="M13 3 3 12l10 9M4 12h25" /></svg>
    </button>
  );
}

function PhoneIcon({ className = '' }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7.18 3.45h1.96c.58 0 1.09.39 1.24.95l.72 2.7c.13.49-.01 1.01-.37 1.37L9.16 10.04a13.67 13.67 0 0 0 4.8 4.8l1.57-1.57c.36-.36.88-.5 1.37-.37l2.7.72c.56.15.95.66.95 1.24v1.96c0 .68-.55 1.23-1.23 1.23C11.01 18.05 5.95 12.99 5.95 6.68c0-.68.55-1.23 1.23-1.23Z" />
    </svg>
  );
}

function MessagesNavIcon({ className = '', active = false }) {
  const gradientId = `messages-gradient-${useId().replaceAll(':', '')}`;
  return (
    <svg className={`${className} messages-nav-icon${active ? ' is-active' : ''}`} viewBox="0 0 24 24" aria-hidden="true">
      <defs>
        <linearGradient id={gradientId} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
          <stop className="messages-gradient-start" offset="0" />
          <stop className="messages-gradient-end" offset="1" />
        </linearGradient>
      </defs>
      <path className="messages-icon-panel" fill={`url(#${gradientId})`} d="M6 2.6h12a3.4 3.4 0 0 1 3.4 3.4v7.1a3.4 3.4 0 0 1-3.4 3.4h-1.5L7.5 23 9 16.5H6a3.4 3.4 0 0 1-3.4-3.4V6A3.4 3.4 0 0 1 6 2.6Z" />
      <path className="messages-icon-text" d="M7.1 8.7h9.8M7.1 12.5h6.5" />
    </svg>
  );
}

function ConfirmationDialog({ confirmation, onResolve }) {
  const [selectedOptions, setSelectedOptions] = useState({});
  useEffect(() => {
    setSelectedOptions(Object.fromEntries(
      (confirmation?.checkboxes || []).map(({ key, checkedByDefault }) => [key, Boolean(checkedByDefault)])
    ));
  }, [confirmation]);
  useEffect(() => {
    if (!confirmation) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') onResolve(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [confirmation, onResolve]);

  if (!confirmation) return null;
  return (
    <div className="dialog-backdrop confirmation-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onResolve(false);
    }}>
      <section className="auth-dialog confirmation-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirmation-title" aria-describedby="confirmation-message">
        <h2 id="confirmation-title">{confirmation.title}</h2>
        <p id="confirmation-message">{confirmation.message}</p>
        {!!confirmation.checkboxes?.length && <fieldset className="confirmation-options">
          {confirmation.checkboxes.map(({ key, label }) => <label key={key}>
            <input
              type="checkbox"
              checked={Boolean(selectedOptions[key])}
              onChange={(event) => setSelectedOptions((current) => ({ ...current, [key]: event.target.checked }))}
            />
            <span>{label}</span>
          </label>)}
        </fieldset>}
        <div className="confirmation-actions">
          <button className="button button-soft" type="button" onClick={() => onResolve(false)}>{confirmation.cancelLabel}</button>
          <button
            className={`button ${confirmation.danger ? 'button-confirm-danger' : 'button-primary'}`}
            type="button"
            autoFocus
            disabled={confirmation.requireOneOption && !Object.values(selectedOptions).some(Boolean)}
            onClick={() => onResolve(true, selectedOptions)}
          >{confirmation.confirmLabel}</button>
        </div>
      </section>
    </div>
  );
}

async function fetchApiResponse(url, options = {}) {
  const isReadRequest = (options.method || 'GET').toUpperCase() === 'GET';
  const retryableStatuses = [502, 503, 504];
  const attempts = isReadRequest ? 2 : 1;
  if (!window.navigator.onLine) throw new ApiNetworkError();
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let response;
    try {
      response = await fetch(url, options);
    } catch {
      if (!isReadRequest || attempt === attempts - 1) {
        throw new ApiNetworkError();
      }
      await new Promise((resolve) => window.setTimeout(resolve, 800));
      continue;
    }
    if (isReadRequest && retryableStatuses.includes(response.status) && attempt < attempts - 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 800));
      continue;
    }
    return response;
  }
  throw new ApiNetworkError();
}

async function api(path, options = {}) {
  const requestStartedAt = Date.now();
  const response = await fetchApiResponse(`${API_BASE}${path}`, {
    credentials: 'include',
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : null;
  if (!response.ok) {
    if (payload?.code === 'ACCOUNT_RESTRICTED') {
      window.dispatchEvent(new Event('salonflow:account-restricted'));
    }
    if (response.status === 401 && !path.startsWith('/api/auth/')) {
      window.dispatchEvent(new Event('salonflow:auth-expired'));
    }
    throw new ApiResponseError(
      payload?.message || `Request failed (${response.status}).`,
      response.status,
      payload?.code
    );
  }
  const responseReceivedAt = Date.now();
  const serverTime = Date.parse(payload?.serverTime);
  if (Number.isFinite(serverTime)) {
    payload.serverClockOffsetMs = serverTime - ((requestStartedAt + responseReceivedAt) / 2);
  }
  return payload;
}

function useOnlineStatus() {
  const [isOnline, setIsOnline] = useState(() => window.navigator.onLine);
  useEffect(() => {
    const updateStatus = () => setIsOnline(window.navigator.onLine);
    window.addEventListener('online', updateStatus);
    window.addEventListener('offline', updateStatus);
    return () => {
      window.removeEventListener('online', updateStatus);
      window.removeEventListener('offline', updateStatus);
    };
  }, []);
  return isOnline;
}

const updateOfflineMessage = async (userId, queuedMessage, sentMessage, syncError = '', serverConversationId = '') => {
  const conversationId = serverConversationId || queuedMessage.conversationId || queuedMessage.localConversationId;
  const conversationKey = `messages:conversation:${userId}:${conversationId}`;
  const savedConversation = await getOfflineRecord(conversationKey);
  const conversation = savedConversation || queuedMessage.conversationSnapshot;
  if (conversation && Array.isArray(conversation.messages)) {
    let replaced = false;
    const messages = conversation.messages.map((message) => {
      if (message.clientMessageId !== queuedMessage.clientMessageId) return message;
      replaced = true;
      return syncError
        ? { ...message, pending: false, syncError }
        : { ...sentMessage, pending: false };
    });
    if (!syncError && !replaced && sentMessage) messages.push({ ...sentMessage, pending: false });
    if (syncError && !replaced && queuedMessage.message) {
      messages.push({ ...queuedMessage.message, pending: false, syncError });
    }
    const incomingMessage = syncError ? queuedMessage.message : sentMessage;
    const incomingTime = new Date(incomingMessage?.createdAt || 0).getTime();
    const currentLastMessageTime = new Date(conversation.lastMessageAt || 0).getTime();
    const incomingIsLatest = Number.isFinite(incomingTime) &&
      (!Number.isFinite(currentLastMessageTime) || incomingTime >= currentLastMessageTime);
    await putOfflineRecord(conversationKey, userId, {
      ...conversation,
      id: conversationId,
      messages: sortMessagesBySentTime(messages).slice(-10),
      lastMessage: incomingIsLatest ? incomingMessage?.text || '' : conversation.lastMessage,
      lastMessageAt: incomingIsLatest ? incomingMessage?.createdAt || null : conversation.lastMessageAt,
      lastMessageSenderId: incomingIsLatest ? incomingMessage?.senderId || '' : conversation.lastMessageSenderId,
      cachedAt: Date.now(),
    });
  }

  if (queuedMessage.conversationId || serverConversationId) {
    const inboxKey = `messages:inbox:${userId}`;
    const savedInbox = await getOfflineRecord(inboxKey);
    if (savedInbox && Array.isArray(savedInbox.conversations)) {
      const conversations = savedInbox.conversations.map((item) => item.id === conversationId
        ? {
          ...item,
          ...(!syncError && sentMessage ? {
            lastMessage: sentMessage.text,
            lastMessageAt: sentMessage.createdAt,
            lastMessageSenderId: sentMessage.senderId,
          } : {}),
        }
        : item).sort((first, second) =>
        new Date(second.lastMessageAt || 0).getTime() - new Date(first.lastMessageAt || 0).getTime()
      );
      await putOfflineRecord(inboxKey, userId, { ...savedInbox, conversations, cachedAt: Date.now() });
    }
  }
};

function CoordinateFields({ latitude, longitude, pinCode = '', onChange, onError, required = true, currentLocationLabel = '◎ Use my current location', className = '' }) {
  const [locating, setLocating] = useState(false);

  const useCurrentLocation = () => {
    if (!navigator.geolocation) {
      onError('Location is not available in this browser.');
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      onChange('lat', coords.latitude.toFixed(7));
      onChange('lng', coords.longitude.toFixed(7));
      onError('');
      setLocating(false);
    }, () => {
      onError('Could not access location. Allow location access in your browser and try again.');
      setLocating(false);
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
  };

  return (
    <div className={`coordinate-fields ${className}`}>
      <label>Latitude<input type="number" step="any" min="-90" max="90" value={latitude} onChange={(event) => onChange('lat', event.target.value)} required={required} /></label>
      <label>Longitude<input type="number" step="any" min="-180" max="180" value={longitude} onChange={(event) => onChange('lng', event.target.value)} required={required} /></label>
      <label>Area PIN code<input type="text" inputMode="numeric" autoComplete="postal-code" value={pinCode} onChange={(event) => onChange('pinCode', event.target.value)} maxLength={20} placeholder="Enter area PIN code" /></label>
      <button type="button" className="button button-soft current-location-button" onClick={useCurrentLocation} disabled={locating} aria-busy={locating}>{locating && <span className="inline-loading-spinner button-loading-spinner" aria-hidden="true" />}{locating ? 'Getting your location…' : currentLocationLabel}</button>
      <p className="fine-print">Coordinates are filled from your browser location. You can also enter them manually.</p>
    </div>
  );
}

function getInitials(name = '') {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return parts.length === 1
    ? parts[0].slice(0, 2).toUpperCase()
    : `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function getSalonDirectionsUrl(salon, location) {
  const params = new URLSearchParams({
    api: '1',
    destination: `${salon.lat},${salon.lng}`,
    travelmode: 'driving',
  });
  if (location) params.set('origin', `${location.lat},${location.lng}`);
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

function MapsLocateLink({ salon, location, className = '', stopPropagation = false }) {
  return (
    <a
      className={`salon-map-link ${className}`.trim()}
      href={getSalonDirectionsUrl(salon, location)}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Locate ${salon.name} in Google Maps`}
      title={`Locate ${salon.name} in Google Maps`}
      onClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
    >
      <svg className="maps-locate-logo" viewBox="0 0 32 36" aria-hidden="true">
        <path fill="#4285F4" d="M16 1.5C8.5 1.5 2.5 7.4 2.5 14.8c0 9.1 11.6 19.6 12.1 20.1a2 2 0 0 0 2.8 0c.5-.5 12.1-11 12.1-20.1C29.5 7.4 23.5 1.5 16 1.5Z" />
        <path fill="#34A853" d="M4.6 8.3 14.2 13l-6.1 9.1c-2.7-3.1-5.6-7-5.6-11.3 0-.9.1-1.7.3-2.5Z" />
        <path fill="#FBBC04" d="m14.2 13 13.7-1.2c.2 1 .3 2 .3 3 0 3-1.8 6.4-4.1 9.5L14.2 13Z" />
        <path fill="#EA4335" d="M16 1.5c5.8 0 10.8 3.6 12.6 8.7l-14.4 2.1L4.6 8.3A13.4 13.4 0 0 1 16 1.5Z" />
        <circle cx="16" cy="14" r="5.1" fill="#fff" />
      </svg>
      <span>Locate</span>
    </a>
  );
}

function getSalonProfileUrl(salonId) {
  const url = new URL(window.location.pathname, window.location.origin);
  url.searchParams.set('salon', salonId);
  url.hash = 'home';
  return url.toString();
}

function loadCardImage(source) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    if (!source.startsWith('data:')) image.crossOrigin = 'anonymous';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('The salon logo could not be loaded for the visiting card. Check the image URL or upload the logo again.'));
    image.src = source;
  });
}

function roundCanvasRect(context, x, y, width, height, radius) {
  context.beginPath();
  context.roundRect(x, y, width, height, radius);
}

async function createSalonVisitingCard(salon) {
  const width = 1200;
  const height = 675;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Your browser could not prepare the visiting card image.');

  const cardGradient = context.createLinearGradient(0, 0, width, height);
  cardGradient.addColorStop(0, '#fffaf7');
  cardGradient.addColorStop(0.55, '#fffdfd');
  cardGradient.addColorStop(1, '#f5efff');
  context.fillStyle = cardGradient;
  context.fillRect(0, 0, width, height);

  context.strokeStyle = '#b86b91';
  context.lineWidth = 3;
  roundCanvasRect(context, 8, 8, width - 16, height - 16, 34);
  context.stroke();

  context.fillStyle = '#b44476';
  context.font = '800 30px Arial, sans-serif';
  context.fillText('SALONFLOW', 86, 90);
  context.fillStyle = '#857588';
  context.font = '600 19px Arial, sans-serif';
  context.fillText('SCAN TO VIEW SALON PROFILE', 86, 126);

  const logoX = 86;
  const logoY = 190;
  const logoSize = 142;
  if (salon.image) {
    const logo = await loadCardImage(salon.image);
    context.save();
    roundCanvasRect(context, logoX, logoY, logoSize, logoSize, 28);
    context.clip();
    const scale = Math.max(logoSize / logo.naturalWidth, logoSize / logo.naturalHeight);
    const drawnWidth = logo.naturalWidth * scale;
    const drawnHeight = logo.naturalHeight * scale;
    context.drawImage(logo, logoX + (logoSize - drawnWidth) / 2, logoY + (logoSize - drawnHeight) / 2, drawnWidth, drawnHeight);
    context.restore();
  } else {
    const logoGradient = context.createLinearGradient(logoX, logoY, logoX + logoSize, logoY + logoSize);
    logoGradient.addColorStop(0, '#dc4d83');
    logoGradient.addColorStop(1, '#7555c7');
    context.fillStyle = logoGradient;
    roundCanvasRect(context, logoX, logoY, logoSize, logoSize, 28);
    context.fill();
    context.fillStyle = '#fff';
    context.font = '800 66px Arial, sans-serif';
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.fillText(String(salon.name || 'S').trim().charAt(0).toUpperCase(), logoX + logoSize / 2, logoY + logoSize / 2);
    context.textAlign = 'left';
    context.textBaseline = 'alphabetic';
  }

  const textX = 270;
  const textWidth = 445;
  let nameFontSize = 54;
  context.font = `800 ${nameFontSize}px Arial, sans-serif`;
  while (context.measureText(salon.name).width > textWidth && nameFontSize > 34) {
    nameFontSize -= 2;
    context.font = `800 ${nameFontSize}px Arial, sans-serif`;
  }
  context.fillStyle = '#2c1e30';
  context.textBaseline = 'alphabetic';
  context.fillText(salon.name || 'Salon', textX, 242, textWidth);

  context.fillStyle = '#a34577';
  context.font = '700 22px Arial, sans-serif';
  context.fillText('AREA', textX, 300);
  context.fillStyle = '#514857';
  context.font = '500 25px Arial, sans-serif';
  const areaLines = [salon.address, salon.city].filter(Boolean);
  areaLines.slice(0, 2).forEach((line, index) => context.fillText(line, textX, 342 + index * 36, textWidth));
  if (salon.pinCode) {
    context.fillStyle = '#a34577';
    context.font = '700 22px Arial, sans-serif';
    context.fillText('PIN CODE', textX, 440);
    context.fillStyle = '#514857';
    context.font = '600 25px Arial, sans-serif';
    context.fillText(String(salon.pinCode), textX, 477);
  }
  if (salon.phone) {
    context.fillStyle = '#a34577';
    context.font = '700 22px Arial, sans-serif';
    context.fillText('CALL', textX, 535);
    context.fillStyle = '#514857';
    context.font = '600 25px Arial, sans-serif';
    context.fillText(String(salon.phone), textX, 572, textWidth);
  }

  const qrDataUrl = await QRCode.toDataURL(getSalonProfileUrl(salon.id), {
    width: 360,
    margin: 3,
    errorCorrectionLevel: 'H',
    color: { dark: '#321f37', light: '#ffffff' },
  });
  const qrImage = await loadCardImage(qrDataUrl);
  const qrX = 790;
  const qrY = 154;
  const qrSize = 330;
  context.fillStyle = '#fff';
  context.shadowColor = 'rgba(57, 34, 64, .16)';
  context.shadowBlur = 24;
  context.shadowOffsetY = 8;
  roundCanvasRect(context, qrX - 18, qrY - 18, qrSize + 36, qrSize + 36, 24);
  context.fill();
  context.shadowColor = 'transparent';
  context.shadowBlur = 0;
  context.shadowOffsetY = 0;
  context.drawImage(qrImage, qrX, qrY, qrSize, qrSize);
  context.fillStyle = '#75406e';
  context.font = '800 20px Arial, sans-serif';
  context.textAlign = 'center';
  context.fillText('SCAN TO OPEN THIS SALON', qrX + qrSize / 2, 552);

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('The visiting card image could not be downloaded.'));
        return;
      }
      resolve(blob);
    }, 'image/png');
  });
}

function SalonVisitingCardButton({ salon }) {
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');

  const download = async (event) => {
    event.stopPropagation();
    setDownloading(true);
    setError('');
    try {
      const blob = await createSalonVisitingCard(salon);
      const downloadUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = downloadUrl;
      link.download = `${String(salon.name || 'salon').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-visiting-card.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
    } catch (downloadError) {
      setError(downloadError.message);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="salon-visiting-card-action">
      <button className="salon-visiting-card-button" type="button" onClick={download} disabled={downloading} aria-label={`Download ${salon.name} visiting card`}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11m0 0 4-4m-4 4-4-4M5 15v4h14v-4" /></svg>
        Card
      </button>
      {error && <span className="salon-visiting-card-error" role="alert">{error}</span>}
    </div>
  );
}

async function resizeProfileImage(file) {
  if (!file.type.startsWith('image/')) throw new Error('Choose an image file.');
  if (file.size > 5 * 1024 * 1024) throw new Error('Choose an image smaller than 5 MB.');

  const imageUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = imageUrl;
    await image.decode();
    const scale = Math.min(1, 512 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    const result = canvas.toDataURL('image/webp', 0.82);
    if (result.length > 1_200_000) throw new Error('This image is too large. Choose a smaller image.');
    return result;
  } finally {
    URL.revokeObjectURL(imageUrl);
  }
}

async function resizeSalonImage(file) {
  if (!file.type.startsWith('image/')) throw new Error('Choose an image file.');
  if (file.size > 8 * 1024 * 1024) throw new Error('Choose an image smaller than 8 MB.');

  const imageUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = imageUrl;
    await image.decode();
    const scale = Math.min(1, 1200 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    const result = canvas.toDataURL('image/webp', 0.78);
    if (result.length > 400_000) throw new Error('This image is too large after compression. Choose another image.');
    return result;
  } finally {
    URL.revokeObjectURL(imageUrl);
  }
}

const toLocalDateTimeInput = (date) => {
  const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return localDate.toISOString().slice(0, 16);
};
const announcementDurations = {
  '5m': 5 * 60_000,
  '10m': 10 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '1d': 24 * 60 * 60_000,
  '1w': 7 * 24 * 60 * 60_000,
};

const normalizeAdminBroadcastHistory = (broadcasts) => broadcasts
  .filter((item) =>
    item &&
    typeof item.message === 'string' &&
    ['customers', 'salon_owners', 'both'].includes(item.audience) &&
    Number.isFinite(Date.parse(item.sentAt))
  )
  .map((item, index) => ({
    id: String(item.id || item._id || `${item.sentAt}-${index}`),
    audience: item.audience,
    message: item.message,
    sentAt: new Date(item.sentAt).toISOString(),
    recipientCount: Number.isFinite(item.recipientCount) && item.recipientCount >= 0 ? item.recipientCount : null,
    customerCount: Number.isFinite(item.customerCount) && item.customerCount >= 0 ? item.customerCount : null,
    salonOwnerCount: Number.isFinite(item.salonOwnerCount) && item.salonOwnerCount >= 0 ? item.salonOwnerCount : null,
  }))
  .sort((first, second) => new Date(second.sentAt).getTime() - new Date(first.sentAt).getTime())
  .slice(0, 5);

const getBroadcastRecipientSummary = (item) => {
  if (item.audience === 'customers') {
    const count = item.customerCount ?? item.recipientCount;
    return `${count ?? '—'} customer${count === 1 ? '' : 's'}`;
  }
  if (item.audience === 'salon_owners') {
    const count = item.salonOwnerCount ?? item.recipientCount;
    return `${count ?? '—'} salon owner${count === 1 ? '' : 's'}`;
  }
  if (Number.isFinite(item.customerCount) && Number.isFinite(item.salonOwnerCount)) {
    return `${item.customerCount} customer${item.customerCount === 1 ? '' : 's'} · ${item.salonOwnerCount} salon owner${item.salonOwnerCount === 1 ? '' : 's'}`;
  }
  return `${item.recipientCount ?? '—'} recipients`;
};

function AdminNotificationBroadcast({ userId }) {
  const [formOpen, setFormOpen] = useState(false);
  const [audience, setAudience] = useState('both');
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [recentSent, setRecentSent] = useState([]);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyWarning, setHistoryWarning] = useState('');
  const showSendingLoader = useDelayedLoader(sending);
  const historyKey = userId ? `admin-broadcast-history:${userId}` : '';
  const historyRequestVersionRef = useRef(0);

  useEffect(() => {
    if (!historyKey) return undefined;
    let active = true;
    let refreshing = false;
    const refreshHistory = async (initial = false) => {
      if (!active || refreshing) return;
      refreshing = true;
      if (initial) setHistoryLoading(true);
      const requestVersion = ++historyRequestVersionRef.current;
      try {
        const result = await api('/api/admin/notifications/broadcasts/recent');
        if (!Array.isArray(result.broadcasts)) throw new Error('The server returned an invalid broadcast history.');
        if (!active || requestVersion !== historyRequestVersionRef.current) return;
        const broadcasts = normalizeAdminBroadcastHistory(result.broadcasts);
        setRecentSent(broadcasts);
        setHistoryWarning('');
        try {
          await putOfflineRecord(historyKey, userId, broadcasts);
        } catch (storageError) {
          console.error('Could not cache recent admin notifications on this device.', storageError);
          if (active) setHistoryWarning('The latest history is synced to your account, but could not be cached on this device.');
        }
      } catch (requestError) {
        console.error('Could not load recent admin notifications from the server.', requestError);
        if (active && requestVersion === historyRequestVersionRef.current) {
          setHistoryWarning('Could not refresh recent notifications from your account; showing saved history if available.');
        }
      } finally {
        refreshing = false;
        if (active && initial) setHistoryLoading(false);
      }
    };

    const restoreAndRefresh = async () => {
      try {
        const cached = await getOfflineRecord(historyKey);
        if (active && Array.isArray(cached)) setRecentSent(normalizeAdminBroadcastHistory(cached));
      } catch (storageError) {
        console.error('Could not restore recent admin notifications from this device.', storageError);
      }
      if (active) await refreshHistory(true);
    };
    restoreAndRefresh();
    const timer = window.setInterval(() => refreshHistory(), 15_000);
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') refreshHistory();
    };
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      historyRequestVersionRef.current += 1;
    };
  }, [historyKey, userId]);

  const sendNotification = async (event) => {
    event.preventDefault();
    setError('');
    setNotice('');
    setSending(true);
    try {
      const result = await api('/api/admin/notifications/broadcast', {
        method: 'POST',
        body: JSON.stringify({ audience, message }),
      });
      setNotice(result.message || 'Notification sent.');
      historyRequestVersionRef.current += 1;
      const nextHistory = Array.isArray(result.recentBroadcasts)
        ? normalizeAdminBroadcastHistory(result.recentBroadcasts)
        : [];
      setRecentSent(nextHistory);
      if (historyKey) {
        try {
          await putOfflineRecord(historyKey, userId, nextHistory);
          setHistoryWarning(Array.isArray(result.recentBroadcasts) ? '' : 'Notification sent, but updated account history was not returned.');
        } catch (storageError) {
          console.error('The notification was sent, but its local history could not be saved.', storageError);
          setHistoryWarning('Notification sent and synced to your account, but this device cache could not be updated.');
        }
      }
      setMessage('');
      setFormOpen(false);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={`admin-notification-broadcast ${formOpen ? 'is-form-open' : ''}`}>
      {!formOpen && <button className="button button-primary button-small admin-announcement-open-form" type="button" onClick={() => {
        setError('');
        setNotice('');
        setFormOpen(true);
      }}>＋ Create notification</button>}
      {formOpen && <form className="admin-announcement-form" onSubmit={sendNotification}>
        <SearchableSelect label="Send to" value={audience} onChange={(event) => setAudience(event.target.value)}>
            <option value="customers">All customers</option>
            <option value="salon_owners">All salon owners</option>
            <option value="both">Customers and salon owners</option>
        </SearchableSelect>
        <label>Message
          <textarea value={message} onChange={(event) => setMessage(event.target.value)} maxLength={2000} rows={4} required placeholder="Write the notification message…" />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="admin-announcement-form-actions">
          <button className="button button-primary" type="submit" disabled={sending || !message.trim()}>{sending ? <>{showSendingLoader && <span className="inline-loading-spinner button-loading-spinner" aria-hidden="true" />}Sending…</> : 'Send notification'}</button>
          <button className="button button-soft" type="button" onClick={() => setFormOpen(false)} disabled={sending}>Cancel</button>
        </div>
      </form>}
      {notice && <p className="profile-success" role="status">{notice}</p>}
      <button
        className="admin-history-toggle"
        type="button"
        aria-expanded={historyExpanded}
        aria-controls="admin-broadcast-history"
        onClick={() => setHistoryExpanded((expanded) => !expanded)}
      >
        <span>Latest notifications ({recentSent.length})</span>
        <svg className="admin-history-toggle-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="m5 7.5 5 5 5-5" /></svg>
      </button>
      <section id="admin-broadcast-history" className="admin-notification-history" aria-label="Recent notifications sent by this admin" hidden={!historyExpanded}>
        {recentSent.length > 0 ? (
          <ol>
            {recentSent.slice(0, 5).map((item) => (
              <li key={item.id}>
                <div className="admin-notification-history-meta">
                  <span className="admin-notification-history-audience">{getBroadcastRecipientSummary(item)}</span>
                  <time dateTime={item.sentAt}>{new Date(item.sentAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
                </div>
                <p className="admin-notification-history-message">{item.message}</p>
              </li>
            ))}
          </ol>
        ) : historyLoading ? (
          <p className="admin-notification-history-loading" role="status"><span className="inline-loading-spinner" aria-hidden="true" />Loading recent notifications…</p>
        ) : (
          <p className="muted">No notifications sent yet.</p>
        )}
      </section>
      {historyWarning && <p className="admin-notification-history-warning" role="status">{historyWarning}</p>}
    </div>
  );
}

function LoadingState({ children, className = '' }) {
  return (
    <div className={`page-loading-state ${className}`} role="status" aria-live="polite">
      <span className="page-loading-spinner" aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}

function AnnouncementManager({ onChanged, userId }) {
  const [announcements, setAnnouncements] = useState([]);
  const [formOpen, setFormOpen] = useState(false);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [audience, setAudience] = useState('both');
  const [message, setMessage] = useState('');
  const [duration, setDuration] = useState('10m');
  const [startsAt, setStartsAt] = useState(() => toLocalDateTimeInput(new Date()));
  const [expiresAt, setExpiresAt] = useState(() => toLocalDateTimeInput(new Date(Date.now() + announcementDurations['10m'])));
  const [editingId, setEditingId] = useState('');
  const [deletingId, setDeletingId] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [cacheWarning, setCacheWarning] = useState('');
  const [notice, setNotice] = useState('');
  const showSavingLoader = useDelayedLoader(saving);
  const cacheKey = userId ? `admin-announcements:${userId}` : '';
  const recentAnnouncements = useMemo(() => [...announcements]
    .sort((first, second) =>
      new Date(second.createdAt || second.startsAt).getTime() - new Date(first.createdAt || first.startsAt).getTime()
    )
    .slice(0, 5), [announcements]);

  const loadAnnouncements = useCallback(async () => {
    try {
      const result = await api('/api/admin/announcements');
      if (!Array.isArray(result.announcements)) throw new Error('The server returned an invalid announcement list.');
      setAnnouncements(result.announcements);
      setLoadError('');
      if (cacheKey) {
        try {
          await putOfflineRecord(cacheKey, userId, result.announcements);
          setCacheWarning('');
        } catch (storageError) {
          console.error('Could not cache admin announcements on this device.', storageError);
          setCacheWarning('Messages are available, but could not be saved on this device.');
        }
      }
    } catch (requestError) {
      setLoadError(requestError.message);
    } finally {
      setLoading(false);
    }
  }, [cacheKey, userId]);

  useEffect(() => {
    let active = true;
    const initialize = async () => {
      if (cacheKey) {
        try {
          const cached = await getOfflineRecord(cacheKey);
          if (active && Array.isArray(cached)) {
            setAnnouncements(cached);
            setLoading(false);
          }
        } catch (storageError) {
          console.error('Could not restore admin announcements from this device.', storageError);
          if (active) setCacheWarning('Saved messages could not be restored; loading from the server.');
        }
      }
      if (active) await loadAnnouncements();
    };
    initialize();
    const timer = window.setInterval(loadAnnouncements, 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [cacheKey, loadAnnouncements]);

  const resetForm = () => {
    const now = new Date();
    setEditingId('');
    setAudience('both');
    setMessage('');
    setDuration('10m');
    setStartsAt(toLocalDateTimeInput(now));
    setExpiresAt(toLocalDateTimeInput(new Date(now.getTime() + announcementDurations['10m'])));
    setFormOpen(false);
  };

  const changeDuration = (nextDuration) => {
    setDuration(nextDuration);
    if (nextDuration !== 'custom') {
      const start = new Date();
      setStartsAt(toLocalDateTimeInput(start));
      setExpiresAt(toLocalDateTimeInput(new Date(start.getTime() + announcementDurations[nextDuration])));
    }
  };

  const editAnnouncement = (announcement) => {
    setFormOpen(true);
    setEditingId(announcement.id);
    setAudience(announcement.audience);
    setMessage(announcement.message);
    setDuration('custom');
    setStartsAt(toLocalDateTimeInput(new Date(announcement.startsAt)));
    setExpiresAt(toLocalDateTimeInput(new Date(announcement.expiresAt)));
    setError('');
    setNotice('');
    window.requestAnimationFrame(() => document.getElementById('admin-announcement-form')?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
  };

  const saveAnnouncement = async (event) => {
    event.preventDefault();
    setError('');
    setNotice('');
    const start = duration === 'custom' ? new Date(startsAt) : new Date();
    const end = duration === 'custom'
      ? new Date(expiresAt)
      : new Date(start.getTime() + announcementDurations[duration]);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) {
      setError('Choose valid announcement start and end times.');
      return;
    }
    if (end <= start) {
      setError('The end time must be after the start time.');
      return;
    }
    if (end <= new Date()) {
      setError('The end time must be in the future.');
      return;
    }
    setSaving(true);
    try {
      const result = await api(editingId ? `/api/admin/announcements/${editingId}` : '/api/admin/announcements', {
        method: editingId ? 'PATCH' : 'POST',
        body: JSON.stringify({ audience, message, startsAt: start.toISOString(), expiresAt: end.toISOString() }),
      });
      setNotice(result.message || (editingId ? 'Announcement updated.' : 'Announcement published.'));
      resetForm();
      await Promise.all([loadAnnouncements(), onChanged()]);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSaving(false);
    }
  };

  const deleteAnnouncement = async (announcementId) => {
    setError('');
    try {
      const result = await api(`/api/admin/announcements/${announcementId}`, { method: 'DELETE' });
      setNotice(result.message);
      setDeletingId('');
      if (editingId === announcementId) resetForm();
      await Promise.all([loadAnnouncements(), onChanged()]);
    } catch (requestError) {
      setError(requestError.message);
      setDeletingId('');
    }
  };

  return (
    <section className="admin-announcement-manager panel-box">
      <div className={`admin-announcement-publication ${formOpen ? 'is-form-open' : ''}`}>
        {!formOpen && <button className="button button-primary button-small admin-announcement-open-form" type="button" onClick={() => {
          resetForm();
          setFormOpen(true);
        }}>＋ Publish a general message</button>}
        {formOpen && <form className="admin-announcement-form" id="admin-announcement-form" onSubmit={saveAnnouncement}>
          <SearchableSelect label="Show to" value={audience} onChange={(event) => setAudience(event.target.value)}>
              <option value="customers">Customers</option>
              <option value="salon_owners">Salon owners</option>
              <option value="both">Both</option>
          </SearchableSelect>
          <label>Message
            <textarea value={message} onChange={(event) => setMessage(event.target.value)} maxLength={2000} rows={4} required placeholder="Write the general message…" />
          </label>
          <SearchableSelect label="Show duration" value={duration} onChange={(event) => changeDuration(event.target.value)}>
              <option value="5m">5 minutes</option>
              <option value="10m">10 minutes</option>
              <option value="30m">30 minutes</option>
              <option value="1h">1 hour</option>
              <option value="6h">6 hours</option>
              <option value="1d">1 day</option>
              <option value="1w">1 week</option>
              <option value="custom">Choose start and end time</option>
          </SearchableSelect>
          {duration === 'custom' ? (
            <div className="admin-announcement-datetime">
              <label>Starts at<input type="datetime-local" value={startsAt} onChange={(event) => setStartsAt(event.target.value)} required /></label>
              <label>Ends at<input type="datetime-local" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} required /></label>
            </div>
          ) : (
            <p className="fine-print admin-announcement-expiry">Starts immediately · Ends {new Date(expiresAt).toLocaleString()}</p>
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
          {notice && <p className="profile-success" role="status">{notice}</p>}
          <div className="admin-announcement-form-actions">
            <button className="button button-primary" type="submit" disabled={saving || !message.trim()}>{saving ? <>{showSavingLoader && <span className="inline-loading-spinner button-loading-spinner" aria-hidden="true" />}Saving…</> : editingId ? 'Save changes' : 'Publish message'}</button>
            {editingId && <button className="button button-soft" type="button" onClick={resetForm} disabled={saving}>Cancel edit</button>}
            {!editingId && <button className="button button-soft" type="button" onClick={resetForm} disabled={saving}>Cancel</button>}
          </div>
        </form>}

        <div className="admin-announcement-list">
          <button
            className="admin-history-toggle"
            type="button"
            aria-expanded={historyExpanded}
            aria-controls="admin-announcement-history"
            onClick={() => setHistoryExpanded((expanded) => !expanded)}
          >
            <span>Latest general messages ({recentAnnouncements.length})</span>
            <svg className="admin-history-toggle-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="m5 7.5 5 5 5-5" /></svg>
          </button>
          {loadError && <p className="form-error" role="alert">{loadError}</p>}
          {cacheWarning && <p className="admin-notification-history-warning" role="status">{cacheWarning}</p>}
          <div id="admin-announcement-history" className="admin-announcement-history" hidden={!historyExpanded}>
            {loading && <LoadingState className="page-loading-state-compact">Loading messages…</LoadingState>}
            {!loading && !recentAnnouncements.length && <p className="muted">No scheduled or active messages.</p>}
            {recentAnnouncements.map((announcement) => {
              const isLive = new Date(announcement.startsAt) <= new Date();
              return (
                <article className="admin-announcement-card" key={announcement.id}>
                  <div className="admin-announcement-card-copy">
                    <div className="admin-announcement-card-meta">
                      <span className={`status-pill ${isLive ? 'status-completed' : 'status-waiting'}`}>{isLive ? 'Published' : 'Scheduled'}</span>
                      <span>{announcement.audience === 'both' ? 'Customers & salon owners' : announcement.audience === 'customers' ? 'Customers' : 'Salon owners'}</span>
                    </div>
                    <p>{announcement.message}</p>
                    <small>{new Date(announcement.startsAt).toLocaleString()} – {new Date(announcement.expiresAt).toLocaleString()}</small>
                  </div>
                  <div className="admin-announcement-card-actions">
                    {deletingId === announcement.id ? (
                      <>
                        <button className="button button-confirm-danger button-small" type="button" onClick={() => deleteAnnouncement(announcement.id)}>Confirm delete</button>
                        <button className="button button-soft button-small" type="button" onClick={() => setDeletingId('')}>Cancel</button>
                      </>
                    ) : (
                      <>
                        <button className="button button-soft button-small" type="button" onClick={() => editAnnouncement(announcement)}>Edit</button>
                        <button className="button button-delete-action button-small" type="button" onClick={() => setDeletingId(announcement.id)}>Delete</button>
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      </div>
      <AdminNotificationBroadcast userId={userId} />
    </section>
  );
}

function ActiveBookingsPrompt({ count, cancelableCount, onDismiss, onViewBookings, onCancelAll }) {
  const [cancelling, setCancelling] = useState(false);
  const [cancelMessage, setCancelMessage] = useState('');
  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') onDismiss();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onDismiss]);

  const cancelBookings = async () => {
    setCancelling(true);
    setCancelMessage('');
    try {
      const message = await onCancelAll();
      if (message) setCancelMessage(message);
      else onDismiss();
    } catch (requestError) {
      setCancelMessage(requestError.message);
    } finally {
      setCancelling(false);
    }
  };

  return (
    <div className="dialog-backdrop active-bookings-prompt-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onDismiss();
    }}>
      <section className="auth-dialog active-bookings-prompt" role="alertdialog" aria-modal="true" aria-labelledby="active-bookings-title" aria-describedby="active-bookings-message">
        <h2 id="active-bookings-title">You have {count} active bookings</h2>
        <p id="active-bookings-message">You may cancel bookings only before service starts. In-progress services cannot be cancelled; bookings awaiting payment review or refund support may also be unavailable.</p>
        {cancelMessage && <p className="active-bookings-cancel-message" role="status">{cancelMessage}</p>}
        <div className="active-bookings-prompt-actions">
          <button className="button button-confirm-danger" type="button" disabled={!cancelableCount || cancelling} onClick={cancelBookings}>{cancelling ? 'Cancelling…' : `Cancel all bookings${cancelableCount ? ` (${cancelableCount})` : ''}`}</button>
          <button className="button button-primary" type="button" onClick={onViewBookings}>View bookings</button>
        </div>
      </section>
    </div>
  );
}

function ServiceCountdown({ booking, serverClockOffsetMs = 0 }) {
  const startedAt = new Date(booking.startedAt).getTime();
  const estimatedDurationMs = (Array.isArray(booking.services) ? booking.services : []).reduce(
    (total, service) => total + Math.max(0, Number(service.durationMinutes) || 0) * 60_000,
    0
  );
  const [now, setNow] = useState(() => Date.now() + serverClockOffsetMs);

  useEffect(() => {
    let timer;
    const tick = () => {
      const serverNow = Date.now() + serverClockOffsetMs;
      setNow(serverNow);
      timer = window.setTimeout(tick, 1000 - (serverNow % 1000) + 2);
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [serverClockOffsetMs]);

  if (!Number.isFinite(startedAt) || estimatedDurationMs <= 0) {
    return <span className="service-countdown-unavailable">Service timer unavailable</span>;
  }

  const elapsedMs = Math.max(0, now - startedAt);
  const remainingSeconds = Math.ceil(Math.max(0, estimatedDurationMs - elapsedMs) / 1000);
  const overtimeSeconds = Math.ceil(Math.max(0, elapsedMs - estimatedDurationMs) / 1000);
  const progress = Math.min(100, (elapsedMs / estimatedDurationMs) * 100);
  const isOvertime = remainingSeconds === 0;

  return (
    <div className={`service-countdown ${isOvertime ? 'is-overtime' : ''}`} role="timer" aria-label={isOvertime
      ? `Estimated service duration exceeded by ${formatClockDuration(overtimeSeconds)}`
      : `Estimated service time remaining ${formatClockDuration(remainingSeconds)}`}>
      <div className="service-countdown-heading">
        <span><i aria-hidden="true" />{isOvertime ? 'Estimated time exceeded' : 'Time remaining'}</span>
        <strong>{formatClockDuration(isOvertime ? overtimeSeconds : remainingSeconds)}{isOvertime ? ' over' : ''}</strong>
      </div>
      <div className="service-countdown-track" aria-hidden="true">
        <span style={{ width: `${progress}%` }} />
      </div>
    </div>
  );
}

function ServiceTimeSummary({ booking }) {
  const startedAt = formatServiceTimestamp(booking.startedAt);
  const completedAt = formatServiceTimestamp(booking.completedAt);
  return (
    <div className="service-time-summary">
      <span><strong>Started</strong> {startedAt || '—'}</span>
      <span><strong>Ended</strong> {completedAt || (booking.status === 'in_service' ? 'In progress' : '—')}</span>
    </div>
  );
}

function AccountSettingsButton({ onClick }) {
  return <div className="account-settings-control">
    <button className="account-settings-button" type="button" onClick={onClick} aria-label="Open settings" title="Settings">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <defs><linearGradient id="settings-gear-fill" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="var(--settings-gear-light)" /><stop offset=".52" stopColor="var(--settings-gear-mid)" /><stop offset="1" stopColor="var(--settings-gear-dark)" /></linearGradient></defs>
        <path d="m19.4 15 .1.1a1.8 1.8 0 0 1-2.5 2.5l-.1-.1a1.8 1.8 0 0 0-3 .8v.2a1.8 1.8 0 0 1-3.6 0v-.2a1.8 1.8 0 0 0-3-.8l-.1.1a1.8 1.8 0 0 1-2.5-2.5l.1-.1a1.8 1.8 0 0 0-.8-3h-.2a1.8 1.8 0 0 1 0-3.6h.2a1.8 1.8 0 0 0 .8-3l-.1-.1a1.8 1.8 0 0 1 2.5-2.5l.1.1a1.8 1.8 0 0 0 3-.8v-.2a1.8 1.8 0 0 1 3.6 0v.2a1.8 1.8 0 0 0 3 .8l.1-.1a1.8 1.8 0 0 1 2.5 2.5l-.1.1a1.8 1.8 0 0 0 .8 3h.2a1.8 1.8 0 0 1 0 3.6h-.2a1.8 1.8 0 0 0-.8 3Z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    </button>
    <span className="account-settings-label" aria-hidden="true">Settings</span>
  </div>;
}

function ProfilePage({ user, onUserUpdated, onBack, onSignOut, onAnnouncementChanged, onOpenSettings }) {
  const [name, setName] = useState(user.name || '');
  const [gender, setGender] = useState(user.gender || '');
  const [dateOfBirth, setDateOfBirth] = useState(user.dateOfBirth ? user.dateOfBirth.slice(0, 10) : '');
  const [locationLabel, setLocationLabel] = useState(user.location?.label || '');
  const [latitude, setLatitude] = useState(user.location?.lat ?? '');
  const [longitude, setLongitude] = useState(user.location?.lng ?? '');
  const [pinCode, setPinCode] = useState(user.location?.pinCode || '');
  const [profileImage, setProfileImage] = useState(user.profileImage || '');
  const [contactPhone, setContactPhone] = useState(user.contactPhone || '');
  const [editingProfile, setEditingProfile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [profileError, setProfileError] = useState('');
  const [profileMessage, setProfileMessage] = useState('');
  const chooseImage = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setProfileError('');
    try {
      setProfileImage(await resizeProfileImage(file));
    } catch (error) {
      setProfileError(error.message);
    } finally {
      event.target.value = '';
    }
  };

  const saveProfile = async (event) => {
    event.preventDefault();
    setSaving(true);
    setProfileError('');
    setProfileMessage('');
    try {
      const hasLocation = locationLabel.trim() || latitude !== '' || longitude !== '' || pinCode.trim();
      let location = null;
      if (hasLocation) {
        location = {
          label: locationLabel.trim(),
          pinCode: pinCode.trim(),
          ...(latitude !== '' && longitude !== '' ? { lat: Number(latitude), lng: Number(longitude) } : {}),
        };
      }
      const result = await api('/api/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          name,
          contactPhone,
          gender,
          dateOfBirth,
          location,
          profileImage: profileImage || null,
        }),
      });
      onUserUpdated(result.user);
      setProfileMessage('Your profile has been saved.');
      setEditingProfile(false);
    } catch (error) {
      setProfileError(error.message);
    } finally {
      setSaving(false);
    }
  };

  const cancelProfileEdit = () => {
    setName(user.name || '');
    setGender(user.gender || '');
    setDateOfBirth(user.dateOfBirth ? user.dateOfBirth.slice(0, 10) : '');
    setLocationLabel(user.location?.label || '');
    setLatitude(user.location?.lat ?? '');
    setLongitude(user.location?.lng ?? '');
    setPinCode(user.location?.pinCode || '');
    setProfileImage(user.profileImage || '');
    setContactPhone(user.contactPhone || '');
    setProfileError('');
    setProfileMessage('');
    setEditingProfile(false);
  };

  return (
    <section className="profile-page">
      <div className="account-profile-header">
        <button className="text-button profile-back back-navigation" onClick={onBack} aria-label="Back to salons" title="Back to salons"><svg className="back-navigation-icon" viewBox="0 0 32 24" aria-hidden="true"><path d="M13 3 3 12l10 9M4 12h25" /></svg></button>
        <div className="profile-page-heading">
          <div><h1>Your profile</h1></div>
        </div>
        <AccountSettingsButton onClick={onOpenSettings} />
        <button className="button signout-button profile-signout" type="button" onClick={onSignOut}>Sign out</button>
      </div>

      {user.role === 'admin' && <AnnouncementManager userId={user.id} onChanged={onAnnouncementChanged} />}

      <section className="profile-details panel-box">
        <div className="profile-details-heading">
          <h2>Details</h2>
          {!editingProfile && <button
            className="profile-edit-button"
            type="button"
            aria-label="Edit profile details"
            title="Edit profile details"
            onClick={() => {
              setProfileError('');
              setProfileMessage('');
              setEditingProfile(true);
            }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z" /></svg>
          </button>}
        </div>
        <div className="profile-photo-row">
          <div className="profile-photo profile-photo-large">
            {profileImage ? <img src={profileImage} alt={`${name || 'Your'} profile`} /> : <span>{getInitials(name)}</span>}
          </div>
          <div className="profile-photo-actions">
            <strong>Profile photo</strong>
            {editingProfile ? <>
              <small>Your photo is shown as a circle. Square and rectangular images both work.</small>
              <div className="profile-photo-buttons">
                <label className="button button-soft upload-photo">Upload photo<input type="file" accept="image/png,image/jpeg,image/webp" onChange={chooseImage} /></label>
                {profileImage && <button className="text-button danger-text" type="button" onClick={() => setProfileImage('')}>Remove photo</button>}
              </div>
            </> : <small>Saved profile photo</small>}
          </div>
        </div>

        {editingProfile ? (
          <form className="profile-edit-form" onSubmit={saveProfile}>
            <div className="profile-form-grid">
              <label>Full name<input autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required /></label>
              <label>Mobile number (optional)<input type="tel" inputMode="tel" autoComplete="tel" value={contactPhone} onChange={(event) => setContactPhone(event.target.value)} placeholder="+91 98765 43210" maxLength={24} required /><small className="profile-field-hint">Required so the salon can contact you about your booking. No OTP verification needed.</small></label>
              <SearchableSelect label="Gender (optional)" value={gender} onChange={(event) => setGender(event.target.value)}><option value="">(Select)</option><option value="Male">Male</option><option value="Female">Female</option><option value="Others">Others</option></SearchableSelect>
              <label>Date of birth<input type="date" value={dateOfBirth} onChange={(event) => setDateOfBirth(event.target.value)} /></label>
              <label>Location / area<input value={locationLabel} onChange={(event) => setLocationLabel(event.target.value)} maxLength={160} placeholder="Your area or address" /></label>
              <CoordinateFields
                latitude={latitude}
                longitude={longitude}
                pinCode={pinCode}
                onChange={(field, value) => {
                  if (field === 'lat') setLatitude(value);
                  else if (field === 'lng') setLongitude(value);
                  else setPinCode(value);
                }}
                onError={setProfileError}
                required={false}
              />
            </div>
            <div className="profile-contact-details">
              <div><span>Email</span><strong>{user.email || 'Not added'}</strong></div>
              <div><span>Verified sign-in phone</span><strong>{user.phone || 'Not added'}</strong></div>
              <div><span>UID</span><strong>{user.uid || 'Not assigned'}</strong></div>
              <p>The mobile number above is saved as a contact number for salons and is not OTP-verified. Your sign-in email and phone cannot be changed here.</p>
            </div>
            {profileError && <p className="form-error" role="alert">{profileError}</p>}
            <div className="profile-edit-actions">
              <button className="button button-primary profile-save" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button>
              <button className="button button-soft profile-save" type="button" onClick={cancelProfileEdit} disabled={saving}>Cancel</button>
            </div>
          </form>
        ) : (
          <>
            <div className="profile-readonly-grid">
              <div><span>Full name</span><strong>{name || 'Not added'}</strong></div>
              <div><span>Contact mobile</span><strong>{contactPhone || 'Not added'}</strong></div>
              <div><span>Gender</span><strong>{gender || 'Not added'}</strong></div>
              <div><span>Date of birth</span><strong>{dateOfBirth || 'Not added'}</strong></div>
              <div><span>Location / area</span><strong>{locationLabel || 'Not added'}</strong></div>
              <div><span>Latitude</span><strong>{latitude || 'Not added'}</strong></div>
              <div><span>Longitude</span><strong>{longitude || 'Not added'}</strong></div>
              <div><span>Area PIN code</span><strong>{pinCode || 'Not added'}</strong></div>
              <div><span>UID</span><strong>{user.uid || 'Not assigned'}</strong></div>
            </div>
            <div className="profile-contact-details">
              <div><span>Email</span><strong>{user.email || 'Not added'}</strong></div>
              <div><span>Verified sign-in phone</span><strong>{user.phone || 'Not added'}</strong></div>
              <p>Your sign-in email and verified phone cannot be changed here.</p>
            </div>
            {profileError && <p className="form-error" role="alert">{profileError}</p>}
            {profileMessage && <p className="profile-success" role="status">{profileMessage}</p>}
          </>
        )}
      </section>
    </section>
  );
}

function UpiPaymentDialog({ booking, payment, onClose, onSubmitReference }) {
  const [qrCode, setQrCode] = useState('');
  const [reference, setReference] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const submittedReference = booking.upiReference || '';

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(payment.upiUrl, { width: 240, margin: 1, errorCorrectionLevel: 'M' })
      .then((dataUrl) => { if (active) setQrCode(dataUrl); })
      .catch((qrError) => { if (active) setError(`Could not create the payment QR code: ${qrError.message}`); });
    return () => { active = false; };
  }, [payment.upiUrl]);

  const submit = async (event) => {
    event.preventDefault();
    if (!isOnline) return;
    setSaving(true);
    setError('');
    try {
      await onSubmitReference(booking.id, reference);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="dialog-backdrop upi-payment-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="auth-dialog upi-dialog" role="dialog" aria-modal="true" aria-labelledby="upi-payment-title">
        <button className="icon-button dialog-close close-control" onClick={onClose} aria-label="Close payment dialog">×</button>
        <span className="eyebrow">UPI advance</span>
        <h2 id="upi-payment-title">{booking.priority === 'express' ? 'Express booking' : 'Standard booking'}</h2>
        <div className="upi-payment-summary">
          <div><span>Services (pay at salon)</span><strong>{money(booking.total)}</strong></div>
          <div><span>{booking.priority === 'express' ? 'Express advance (pay now)' : 'Reservation advance (pay now)'}</span><strong>{money(payment.amount)}</strong></div>
          <div className="upi-payment-total"><span>Total booking cost</span><strong>{money(booking.total + payment.amount)}</strong></div>
        </div>
        <p className="muted">The advance payment is non-refundable. Pay the service amount directly to the salon after your visit.</p>
        <p className="upi-payee"><strong>Pay to:</strong> {payment.payeeName}<br /><strong>Reference:</strong> {payment.reference}</p>
        <div className="upi-qr-panel">
          <strong>Pay {money(payment.amount)} by scanning this UPI QR code</strong>
          {qrCode ? (
            <>
              <img src={qrCode} alt="UPI payment QR code" />
              <a className="button button-primary full-width" href={qrCode} download={`salonflow-upi-${booking.id}.png`}>Download payment QR</a>
            </>
          ) : (
            <span className="qr-preparing" role="status"><span className="payment-loader-spinner" aria-hidden="true" />Preparing QR code…</span>
          )}
          <span className="fine-print">Scan it with another device, or save it and use your UPI app’s “scan from gallery” option if available.</span>
        </div>
        <p className="fine-print">If your UPI app shows a security warning or declines the payment, stop and do not retry through that prompt. Verify the payee name and exact amount in the app before approving any payment.</p>
        {submittedReference ? (
          <div className="alert" role="status">{booking.paymentStatus === 'paid'
            ? `Reference ${submittedReference} saved. The payment was already confirmed by an administrator.`
            : `Reference ${submittedReference} submitted. Your booking stays pending until an administrator verifies the credit in the bank account. Do not assume the payment is confirmed yet.`}</div>
        ) : (
          <form className="upi-reference-form" onSubmit={submit}>
            <label>After paying, enter the 10–12 digit UPI reference number<input value={reference} onChange={(event) => setReference(event.target.value.replace(/\D/g, '').slice(0, 12))} inputMode="numeric" autoComplete="off" pattern="\d{10,12}" minLength={10} maxLength={12} placeholder="10–12 digit UPI reference" required /></label>
            <p className="fine-print">Entering a reference does not verify payment. The booking will enter the queue only after the admin checks the actual bank transaction.</p>
            {error && <p className="form-error" role="alert">{error}</p>}
            <button className="button button-primary full-width" type="submit" disabled={saving || reference.length < 10}>{saving ? 'Submitting reference…' : 'Submit reference for verification'}</button>
          </form>
        )}
      </section>
    </div>
  );
}

function ConfirmedUpiReferenceForm({ booking, onSubmitted }) {
  const [reference, setReference] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const result = await api(`/api/bookings/${booking._id || booking.id}/upi-reference`, {
        method: 'POST',
        body: JSON.stringify({ upiReference: reference }),
      });
      onSubmitted(result.booking);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="orders-history-reference-form" onSubmit={submit}>
      <label>UPI reference not submitted
        <input value={reference} onChange={(event) => setReference(event.target.value.replace(/\D/g, '').slice(0, 12))} inputMode="numeric" autoComplete="off" pattern="\d{10,12}" minLength={10} maxLength={12} placeholder="Enter 10–12 digit reference" required />
      </label>
      <p className="fine-print">Your payment and booking are already confirmed. Adding the reference only updates the booking record.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="button button-soft button-small" type="submit" disabled={saving || reference.length < 10}>{saving ? 'Saving reference…' : 'Add reference'}</button>
    </form>
  );
}

function OrdersHistoryPage({ user, onBack, serverClockOffsetMs, onClockSync, onCancelBooking, usingOfflineSession = false }) {
  const isOnline = useOnlineStatus() && !usingOfflineSession;
  const [bookings, setBookings] = useState([]);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [fromTime, setFromTime] = useState('');
  const [toTime, setToTime] = useState('');
  const [salon, setSalon] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [cancelActionError, setCancelActionError] = useState('');
  const [cancellingBookingId, setCancellingBookingId] = useState('');
  const requestIdRef = useRef(0);

  const getHistoryCacheKey = useCallback((requestedPage) => {
    const params = new URLSearchParams({
      page: String(requestedPage),
      limit: String(LIST_PAGE_SIZE),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    });
    if (fromDate) params.set('fromDate', fromDate);
    if (toDate) params.set('toDate', toDate);
    if (fromTime) params.set('fromTime', fromTime);
    if (toTime) params.set('toTime', toTime);
    if (salon.trim()) params.set('salon', salon.trim());
    if (status) params.set('status', status);
    return `history:${user.id}:${user.role}:${params.toString()}`;
  }, [fromDate, fromTime, salon, status, toDate, toTime, user.id, user.role]);

  const updateCachedBooking = async (bookingId, updates) => {
    try {
      for (let cachedPage = 1; cachedPage <= pages; cachedPage += 1) {
        const cacheKey = getHistoryCacheKey(cachedPage);
        const cached = await getOfflineRecord(cacheKey);
        if (!cached || !Array.isArray(cached.bookings)) continue;
        if (!cached.bookings.some((booking) => String(booking._id || booking.id) === String(bookingId))) continue;
        await putOfflineRecord(cacheKey, user.id, {
          ...cached,
          bookings: cached.bookings.map((booking) =>
            String(booking._id || booking.id) === String(bookingId)
              ? { ...booking, ...updates }
              : booking
          ),
        });
      }
    } catch (storageError) {
      console.error('Could not update saved booking history.', storageError);
      setError('The booking was updated, but its saved offline history could not be refreshed.');
    }
  };

  useEffect(() => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    if (page === 1) {
      setBookings([]);
    }
    setError('');
    const timer = window.setTimeout(async () => {
      const params = new URLSearchParams({
        page: String(page),
        limit: String(LIST_PAGE_SIZE),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      });
      if (fromDate) params.set('fromDate', fromDate);
      if (toDate) params.set('toDate', toDate);
      if (fromTime) params.set('fromTime', fromTime);
      if (toTime) params.set('toTime', toTime);
      if (salon.trim()) params.set('salon', salon.trim());
      if (status) params.set('status', status);
      const cacheKey = getHistoryCacheKey(page);
      let hasCachedBookings = false;
      try {
        const cached = await getOfflineRecord(cacheKey);
        if (requestId !== requestIdRef.current) return;
        if (cached && Array.isArray(cached.bookings)) {
          hasCachedBookings = true;
          setBookings((current) => page === 1
            ? cached.bookings
            : [...current, ...cached.bookings.filter((booking) => !current.some((item) => (item._id || item.id) === (booking._id || booking.id)))]);
          setPages(cached.pages || 1);
          setError('');
          setLoading(false);
        }
      } catch (storageError) {
        console.error('Could not read cached booking history.', storageError);
        if (!isOnline) setError('Saved booking history could not be opened offline.');
      }

      if (!isOnline) {
        if (!hasCachedBookings) setError('No saved booking history is available offline. Connect to load it.');
        if (requestId === requestIdRef.current) setLoading(false);
        return;
      }

      try {
        const result = await api(`/api/bookings/history?${params.toString()}`);
        if (requestId !== requestIdRef.current) return;
        if (!Array.isArray(result.bookings)) throw new Error('The server returned an invalid booking history.');
        if (Number.isFinite(result.serverClockOffsetMs)) onClockSync(result.serverClockOffsetMs);
        setBookings((current) => page === 1
          ? result.bookings
          : [...current, ...result.bookings.filter((booking) => !current.some((item) => (item._id || item.id) === (booking._id || booking.id)))]);
        setPages(result.pages || 1);
        try {
          await putOfflineRecord(cacheKey, user.id, {
            bookings: result.bookings,
            pages: result.pages || 1,
            cachedAt: Date.now(),
          });
        } catch (storageError) {
          console.error('Could not save booking history for offline viewing.', storageError);
          setError('History loaded, but could not be saved for offline viewing.');
        }
      } catch (requestError) {
        if (requestId === requestIdRef.current) {
          if (isTransientNetworkError(requestError)) {
            if (!hasCachedBookings) setError('No saved booking history is available offline. Connect to load it.');
          } else {
            setError(requestError.message);
          }
        }
      } finally {
        if (requestId === requestIdRef.current) setLoading(false);
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      requestIdRef.current += 1;
    };
  }, [fromDate, toDate, fromTime, toTime, salon, status, page, onClockSync, isOnline, user.id, user.role, getHistoryCacheKey]);

  const clearFilters = () => {
    setFromDate('');
    setToDate('');
    setFromTime('');
    setToTime('');
    setSalon('');
    setStatus('');
    setPage(1);
  };
  const changeFilter = (setter) => (event) => {
    setter(event.target.value);
    setPage(1);
  };
  const updateBookingReference = (updatedBooking) => {
    setBookings((current) => current.map((booking) =>
      (booking._id || booking.id) === (updatedBooking._id || updatedBooking.id)
        ? { ...booking, upiReference: updatedBooking.upiReference }
        : booking
    ));
    updateCachedBooking(updatedBooking._id || updatedBooking.id, { upiReference: updatedBooking.upiReference });
  };
  const cancelHistoryBooking = async (booking) => {
    const bookingId = booking._id || booking.id;
    setCancellingBookingId(bookingId);
    setCancelActionError('');
    try {
      if (await onCancelBooking(bookingId)) {
        setBookings((current) => current.map((item) =>
          (item._id || item.id) === bookingId ? { ...item, status: 'cancelled' } : item
        ));
        await updateCachedBooking(bookingId, { status: 'cancelled' });
      } else {
        setCancelActionError('This booking could not be cancelled. Please try again or contact support.');
      }
    } catch (requestError) {
      setCancelActionError(requestError.message);
    } finally {
      setCancellingBookingId('');
    }
  };

  return (
    <section className="orders-history-page">
      <div className="orders-history-heading-row">
        <BackArrowButton onClick={onBack} className="section-back-navigation" />
        <div className="orders-history-title">
          <h1>Orders &amp; history</h1>
          <p className="muted">
            {user.role === 'admin'
              ? 'All salons and customer bookings, newest first.'
              : user.role === 'owner'
                ? 'Bookings for your salons, newest first.'
                : 'Your salon bookings, newest first.'}
          </p>
        </div>
        <span aria-hidden="true" />
      </div>

      <div className="panel-box orders-history-filters" aria-label="Filter booking history">
        {user.role !== 'owner' && <label>Salon name<input value={salon} onChange={changeFilter(setSalon)} placeholder="Search salon name" /></label>}
        <label>Booked from<input type="date" value={fromDate} max={toDate || undefined} onChange={changeFilter(setFromDate)} /></label>
        <label>Booked to<input type="date" value={toDate} min={fromDate || undefined} onChange={changeFilter(setToDate)} /></label>
        <label>From time<input type="time" value={fromTime} onChange={changeFilter(setFromTime)} /></label>
        <label>To time<input type="time" value={toTime} onChange={changeFilter(setToTime)} /></label>
        <SearchableSelect label="Status" value={status} onChange={changeFilter(setStatus)}><option value="">All statuses</option><option value="pending_payment">Pending payment</option><option value="waiting">Waiting</option><option value="in_service">In service</option><option value="completed">Completed</option><option value="cancelled">Cancelled</option><option value="rejected">Rejected</option></SearchableSelect>
        <button className="button button-soft button-small" onClick={clearFilters} disabled={!salon && !fromDate && !toDate && !fromTime && !toTime && !status}>Clear filters</button>
      </div>

      {!isOnline && <p className="muted" role="status">Offline — showing previously saved booking history. Changes will refresh when you reconnect.</p>}
      {error && <div className="alert" role="alert">{error}</div>}
      {cancelActionError && <div className="alert" role="alert">{cancelActionError}</div>}
      {loading && <LoadingState className="orders-history-loading">Loading booking history…</LoadingState>}
      {!loading && !error && !bookings.length && <div className="panel-box profile-empty"><h3>No matching orders</h3><p className="muted">Try changing or clearing the filters.</p></div>}
      <div className="orders-history-list">
        {bookings.map((booking) => {
          const salonName = booking.salonId?.name || booking.salonSnapshot?.name || 'Salon';
          const customer = booking.userId;
          const salonOwner = booking.salonId?.ownerId;
          const salonDeleted = booking.salonId?.isDeleted || booking.salonSnapshot?.isDeleted;
          const ownerDeleted = salonOwner?.isDeleted || booking.salonSnapshot?.ownerDeleted;
          const customerDeleted = customer?.isDeleted || booking.customerSnapshot?.isDeleted;
          const salonOwnerName = booking.salonSnapshot?.ownerName || salonOwner?.name;
          return (
            <article className={`panel-box orders-history-card${salonDeleted || ownerDeleted || customerDeleted ? ' deleted-history-card' : ''}`} key={booking._id || booking.id}>
              <div className="orders-history-card-heading">
                <div>
                  <span className={`status-pill status-${booking.status || 'unknown'}`}>{bookingStatusLabel(booking.status)}</span>
                  <h2>{salonName}{salonDeleted && <DeletedRecordMarker label="Salon profile deleted" />}</h2>
                  <p>{booking.services?.map((service) => `${service.name}${Number.isFinite(service.price) ? ` (${money(service.price)})` : ''}`).join(' · ') || 'Services not recorded'}</p>
                  {(booking.salonId?.city || booking.salonId?.address || booking.salonSnapshot?.city || booking.salonSnapshot?.address) && <p>{[booking.salonId?.address || booking.salonSnapshot?.address, booking.salonId?.city || booking.salonSnapshot?.city].filter(Boolean).join(', ')}</p>}
                </div>
                <strong>{money(booking.total + (booking.expressFee || 0))}</strong>
              </div>
              <div className="orders-history-details">
                <div><span>Booked</span><strong>{new Date(booking.createdAt).toLocaleString()}</strong></div>
                {booking.appointmentDate && <div><span>Appointment</span><strong>{formatAppointmentDate(booking.appointmentDate)}</strong></div>}
                <div><span>Booking type</span><strong>{booking.priority === 'express' ? 'Express' : 'Standard'}</strong></div>
                <div><span>Advance payment</span><strong>{money(booking.paymentAmount)} · {paymentStatusLabel(booking.paymentStatus, booking.status)}</strong></div>
                <div><span>Service total</span><strong>{money(booking.total)}</strong></div>
                {booking.expressFee > 0 && <div><span>Express fee</span><strong>{money(booking.expressFee)}</strong></div>}
                <div><span>Payment method</span><strong>{booking.paymentMethod === 'upi_manual' ? 'UPI' : booking.paymentMethod || 'Not recorded'}</strong></div>
                <div><span>Service started</span><strong>{formatServiceTimestamp(booking.startedAt) || '—'}</strong></div>
                <div><span>Service ended</span><strong>{formatServiceTimestamp(booking.completedAt) || (booking.status === 'in_service' ? 'In progress' : '—')}</strong></div>
                {booking.estimatedWaitMinutes > 0 && <div><span>Estimated wait</span><strong>{formatWaitDuration(booking.estimatedWaitMinutes)}</strong></div>}
                {!['user', 'customer'].includes(user.role) && (customer || booking.customerSnapshot?.name) && <div><span>Customer</span><strong>{booking.customerSnapshot?.name || customer?.name || 'Customer'}{user.role === 'admin' && customer?.uid ? ` · ${customer.uid}` : ''}{customer?.contactPhone ? ` · ${customer.contactPhone}` : ''}{customerDeleted && <DeletedRecordMarker label="Customer account deleted" />}</strong></div>}
                {salonOwnerName && <div><span>Salon owner</span><strong>{salonOwnerName}{user.role === 'admin' && salonOwner?.uid ? ` · ${salonOwner.uid}` : ''}{ownerDeleted && <DeletedRecordMarker label="Salon owner account deleted" />}</strong></div>}
                {booking.upiReference && <div><span>UPI reference</span><strong>{booking.upiReference}</strong></div>}
                {booking.rejectionReason && <div><span>Rejection reason</span><strong>{booking.rejectionReason}</strong></div>}
                {booking.rejectionFeedback && <div><span>Your feedback</span><strong>{booking.rejectionFeedback}</strong></div>}
              </div>
              {booking.status === 'in_service' && <ServiceCountdown booking={booking} serverClockOffsetMs={serverClockOffsetMs} />}
              {['user', 'customer'].includes(user.role) && canCustomerCancelBooking(booking) && <button className="text-button danger-text orders-history-cancel" type="button" disabled={Boolean(cancellingBookingId)} onClick={() => cancelHistoryBooking(booking)}>{cancellingBookingId === (booking._id || booking.id) ? 'Cancelling…' : 'Cancel booking'}</button>}
              {['user', 'customer'].includes(user.role) &&
                booking.paymentMethod === 'upi_manual' &&
                booking.paymentStatus === 'paid' &&
                !booking.upiReference &&
                ['waiting', 'in_service', 'completed'].includes(booking.status) &&
                <ConfirmedUpiReferenceForm booking={booking} onSubmitted={updateBookingReference} />}
            </article>
          );
        })}
      </div>

      <div className="orders-history-pagination">
        {page < pages && <button className="button button-soft button-small" disabled={loading} onClick={() => setPage((current) => current + 1)}>{loading ? <><span className="inline-loading-spinner button-loading-spinner" aria-hidden="true" />Loading…</> : 'Load 10 more'}</button>}
      </div>
    </section>
  );
}

const emptyService = () => ({ name: '', category: '', price: '', durationMinutes: '30' });
const emptySalonDraft = () => ({
  ownerName: '',
  name: '',
  city: '',
  address: '',
  phone: '',
  lat: '',
  lng: '',
  pinCode: '',
  image: '',
  images: [],
  services: [emptyService()],
});
const salonToDraft = (salon, ownerName) => ({
  ownerName: ownerName || '',
  name: salon.name || '',
  city: salon.city || '',
  address: salon.address || '',
  phone: salon.phone || '',
  lat: String(salon.lat ?? ''),
  lng: String(salon.lng ?? ''),
  pinCode: salon.pinCode || '',
  image: salon.image || '',
  images: salon.images || [],
  services: (salon.services || []).map((service) => ({
    _id: service._id,
    name: service.name || '',
    category: service.category || '',
    price: String(service.price ?? ''),
    durationMinutes: String(service.durationMinutes ?? 30),
  })),
});

function SalonProfilePage({ user, salons, loaded, onRefresh, onSalonChanged, onUserUpdated, onBack, onSignOut, onOpenSettings }) {
  const [selectedId, setSelectedId] = useState(salons[0]?.id || '');
  const [creating, setCreating] = useState(false);
  const [editingSalon, setEditingSalon] = useState(false);
  const [draft, setDraft] = useState(emptySalonDraft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [openStatusUpdating, setOpenStatusUpdating] = useState(false);
  const [openStatusTarget, setOpenStatusTarget] = useState(null);

  const selectedSalon = salons.find((salon) => salon.id === selectedId);
  const serviceList = useLoadMore(draft.services, `${creating}:${selectedId}`);

  useEffect(() => {
    if (!salons.some((salon) => salon.id === selectedId)) {
      setSelectedId(salons[0]?.id || '');
    }
  }, [salons, selectedId]);

  useEffect(() => {
    setDraft(creating ? emptySalonDraft() : selectedSalon ? salonToDraft(selectedSalon, user.name) : emptySalonDraft());
    setError('');
    setMessage('');
  }, [creating, selectedId, selectedSalon, user.name]);

  useEffect(() => {
    setEditingSalon(false);
  }, [creating, selectedId]);

  const updateField = (field, value) => setDraft((current) => ({ ...current, [field]: value }));
  const uploadSalonLogo = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setError('');
    try {
      const image = await resizeSalonImage(file);
      const totalSize = [image, ...(draft.images || [])].reduce((total, photo) => total + (photo?.length || 0), 0);
      if (totalSize > 1_400_000) throw new Error('The combined image size is too large. Remove a photo or choose a smaller logo.');
      updateField('image', image);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      event.target.value = '';
    }
  };
  const uploadSalonPhotos = async (event) => {
    const files = Array.from(event.target.files || []);
    if (!files.length) return;
    setError('');
    try {
      const newImages = await Promise.all(files.map(resizeSalonImage));
      const images = [...(draft.images || []), ...newImages];
      if (images.length > 5) throw new Error('You can upload up to 5 salon photos.');
      const totalSize = [draft.image, ...images].reduce((total, image) => total + (image?.length || 0), 0);
      if (totalSize > 1_400_000) throw new Error('The combined image size is too large. Remove a photo or choose smaller images.');
      setDraft((current) => ({ ...current, images }));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      event.target.value = '';
    }
  };
  const removeSalonPhoto = (index) => setDraft((current) => ({
    ...current,
    images: (current.images || []).filter((_, imageIndex) => imageIndex !== index),
  }));
  const removeSalonLogo = () => updateField('image', '');
  const updateService = (index, field, value) => setDraft((current) => ({
    ...current,
    services: current.services.map((service, serviceIndex) =>
      serviceIndex === index ? { ...service, [field]: value } : service
    ),
  }));
  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    setMessage('');
    const body = {
      ...draft,
      ownerName: creating ? undefined : draft.ownerName.trim(),
      lat: Number(draft.lat),
      lng: Number(draft.lng),
      services: draft.services.map((service) => ({
        ...(service._id ? { _id: service._id } : {}),
        name: service.name.trim(),
        category: service.category.trim(),
        price: Number(service.price),
        durationMinutes: Number(service.durationMinutes),
      })),
      images: draft.images || [],
    };

    try {
      const result = creating
        ? await api('/api/salons', { method: 'POST', body: JSON.stringify(body) })
        : await api(`/api/salons/mine/${selectedId}`, { method: 'PATCH', body: JSON.stringify(body) });
      if (result.owner) onUserUpdated({ ...user, ...result.owner });
      await onRefresh();
      await onSalonChanged();
      setCreating(false);
      setEditingSalon(false);
      if (result.salon?.id) setSelectedId(result.salon.id);
      setMessage(result.message);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSaving(false);
    }
  };

  const changeOpenStatus = async (isOpen) => {
    if (!selectedSalon || openStatusUpdating) return;
    setOpenStatusUpdating(true);
    setOpenStatusTarget(isOpen);
    setError('');
    try {
      const result = await api(`/api/salons/mine/${selectedSalon.id}/open`, {
        method: 'PATCH',
        body: JSON.stringify({ isOpen }),
      });
      await onRefresh();
      await onSalonChanged();
      setMessage(result.message || `Salon marked ${isOpen ? 'open' : 'closed'}.`);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setOpenStatusUpdating(false);
      setOpenStatusTarget(null);
    }
  };

  const startCreating = () => {
    setCreating(true);
    setMessage('');
    setError('');
  };

  const cancelSalonEdit = () => {
    if (selectedSalon) setDraft(salonToDraft(selectedSalon, user.name));
    setError('');
    setMessage('');
    setEditingSalon(false);
  };

  return (
    <section className="profile-page salon-profile-page">
      <div className="salon-profile-header">
        <button className="text-button profile-back back-navigation" onClick={onBack} aria-label="Back to salons" title="Back to salons"><svg className="back-navigation-icon" viewBox="0 0 32 24" aria-hidden="true"><path d="M13 3 3 12l10 9M4 12h25" /></svg></button>
        <div className="profile-page-heading">
          <div><h1>{creating || !selectedSalon ? 'Create your salon profile' : selectedSalon.name}</h1></div>
        </div>
        <AccountSettingsButton onClick={onOpenSettings} />
        <button className="button signout-button profile-signout" type="button" onClick={onSignOut}>Sign out</button>
      </div>

      <div className="salon-owner-account-details panel-box" aria-label="Owner account details">
        <div><span>Account name</span><strong>{user.name || 'Not added'}</strong></div>
        <div><span>Email</span><strong>{user.email || 'Not added'}</strong></div>
        <div><span>Phone</span><strong>{selectedSalon?.phone || user.contactPhone || 'Not added'}</strong></div>
        <div><span>UID</span><strong>{user.uid || 'Not assigned'}</strong></div>
      </div>

      {!loaded ? <LoadingState className="salon-profile-loading">Loading your salons…</LoadingState> : (
        <>
          <div className="salon-profile-toolbar">
            {salons.length > 0 && !creating && <SearchableSelect label="Salon" value={selectedId} onChange={(event) => { setSelectedId(event.target.value); setMessage(''); setError(''); }}>{salons.map((salon) => <option key={salon.id} value={salon.id}>{salon.name}</option>)}</SearchableSelect>}
            <button type="button" className="button button-soft" onClick={startCreating}>+ Add a salon</button>
          </div>

          {!creating && selectedSalon && (
            <div className="salon-profile-status panel-box">
              <div><span className="eyebrow">Salon status</span><strong>{selectedSalon.isApproved ? 'Approved and listed' : 'Awaiting admin approval'}</strong></div>
              <label className={`salon-status-toggle ${selectedSalon.isOpen ? 'is-open' : 'is-closed'} ${openStatusUpdating ? 'is-updating' : ''}`} title={selectedSalon.isApproved ? 'Toggle salon open status' : 'Salon must be approved before opening'} aria-busy={openStatusUpdating}>
                <input type="checkbox" role="switch" aria-label="Salon open status" disabled={!selectedSalon.isApproved || openStatusUpdating} checked={selectedSalon.isOpen} onChange={(event) => changeOpenStatus(event.target.checked)} />
                <span className="salon-status-track" aria-hidden="true"><span /></span>
                <strong>{openStatusUpdating ? <><span className="salon-status-spinner" aria-hidden="true" />Updating {openStatusTarget ? 'open' : 'closed'}…</> : selectedSalon.isOpen ? 'Open' : 'Closed'}</strong>
              </label>
            </div>
          )}

          {creating && <div className="salon-profile-toolbar"><button type="button" className="text-button back-navigation" onClick={() => setCreating(false)} aria-label="Cancel adding salon" title="Cancel adding salon"><svg className="back-navigation-icon" viewBox="0 0 32 24" aria-hidden="true"><path d="M13 3 3 12l10 9M4 12h25" /></svg></button></div>}
          {loaded && !salons.length && !creating && <div className="panel-box profile-empty"><h3>Your salon profile starts here</h3><p className="muted">Add salon details and services to submit your salon for approval.</p><button className="button button-primary" onClick={startCreating}>Create salon profile</button></div>}

          {!creating && selectedSalon && !editingSalon && (
            <section className="salon-profile-details panel-box">
              <div className="profile-details-heading">
                <h2>Details</h2>
                <button
                  className="profile-edit-button"
                  type="button"
                  aria-label={`Edit ${selectedSalon.name} details`}
                  title="Edit salon details"
                  onClick={() => {
                    setError('');
                    setMessage('');
                    setEditingSalon(true);
                  }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z" /></svg>
                </button>
              </div>
              <div className="salon-profile-readonly-grid">
                <div><span>Salon name</span><strong>{selectedSalon.name || 'Not added'}</strong></div>
                <div><span>City</span><strong>{selectedSalon.city || 'Not added'}</strong></div>
                <div><span>Address</span><strong>{selectedSalon.address || 'Not added'}</strong></div>
                <div><span>Salon phone</span><strong>{selectedSalon.phone || 'Not added'}</strong></div>
                <div><span>Latitude</span><strong>{selectedSalon.lat ?? 'Not added'}</strong></div>
                <div><span>Longitude</span><strong>{selectedSalon.lng ?? 'Not added'}</strong></div>
                <div><span>Area PIN code</span><strong>{selectedSalon.pinCode || 'Not added'}</strong></div>
              </div>
              <div className="salon-profile-readonly-media">
                <div className="salon-logo-preview">
                  {selectedSalon.image ? <img src={selectedSalon.image} alt={`${selectedSalon.name} logo`} /> : <span>{getInitials(selectedSalon.name || 'Salon')}</span>}
                </div>
                <div><span>Salon profile logo</span><strong>{selectedSalon.image ? 'Uploaded' : 'Not added'}</strong></div>
              </div>
              {!!selectedSalon.images?.length && <div className="salon-gallery-previews">
                {selectedSalon.images.map((image, index) => <div className="salon-gallery-item" key={`${index}-${image.slice(0, 32)}`}><img src={image} alt={`${selectedSalon.name} photo ${index + 1}`} /></div>)}
              </div>}
              <div className="salon-profile-readonly-services">
                <h3>Services and prices</h3>
                {selectedSalon.services?.length
                  ? selectedSalon.services.map((service, index) => <div className="salon-profile-readonly-service" key={service._id || `${service.name}-${index}`}>
                    <strong>{service.name}</strong>
                    <span>{service.category || 'Service'}</span>
                    <span>{money(Number(service.price) || 0)} · {service.durationMinutes || 30} min</span>
                  </div>)
                  : <p className="muted">No services added.</p>}
              </div>
              {error && <p className="form-error" role="alert">{error}</p>}
              {message && <p className="profile-success" role="status">{message}</p>}
            </section>
          )}

          {(creating || (selectedSalon && editingSalon)) && (
            <form className="salon-profile-form panel-box" onSubmit={submit}>
              <h2>{creating ? 'Salon details' : 'Edit details'}</h2>
              <div className="salon-profile-fields">
                {!creating && <label>Account owner name<input value={draft.ownerName} onChange={(event) => updateField('ownerName', event.target.value)} maxLength={80} required /></label>}
                <label>Salon name<input value={draft.name} onChange={(event) => updateField('name', event.target.value)} maxLength={100} required /></label>
                <label>City<input value={draft.city} onChange={(event) => updateField('city', event.target.value)} maxLength={80} required /></label>
                <label className="salon-profile-wide">Address<input value={draft.address} onChange={(event) => updateField('address', event.target.value)} maxLength={200} required /></label>
                <label>Salon phone<input type="tel" value={draft.phone} onChange={(event) => updateField('phone', event.target.value)} maxLength={20} /></label>
                <CoordinateFields
                  latitude={draft.lat}
                  longitude={draft.lng}
                  pinCode={draft.pinCode}
                  onChange={updateField}
                  onError={setError}
                  currentLocationLabel="◎ Use my current location for the salon"
                  className="salon-profile-wide"
                />
              </div>

              <div className="salon-image-editor">
                <div className="salon-logo-editor">
                  <div className="salon-logo-preview">{draft.image ? <img src={draft.image} alt="Salon logo preview" /> : <span>{getInitials(draft.name || 'Salon')}</span>}</div>
                  <div className="salon-image-actions">
                    <strong>Salon profile logo</strong>
                    <small>This image is used as your salon’s display photo.</small>
                    <div className="profile-photo-buttons">
                      <label className="button button-soft upload-photo">Upload logo<input type="file" accept="image/png,image/jpeg,image/webp" onChange={uploadSalonLogo} /></label>
                      {draft.image && <button className="text-button danger-text" type="button" onClick={removeSalonLogo}>Remove logo</button>}
                    </div>
                  </div>
                </div>
                <div className="salon-gallery-editor">
                  <div className="panel-title-row"><div><h3>Salon photos</h3><p className="muted">Upload up to 5 photos of your salon.</p></div><label className="button button-soft button-small upload-photo">Add photos<input type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={uploadSalonPhotos} disabled={(draft.images || []).length >= 5} /></label></div>
                  {(draft.images || []).length > 0 &&                   <div className="salon-gallery-previews">{draft.images.map((image, index) => <div className="salon-gallery-item" key={`${index}-${image.slice(0, 32)}`}><img src={image} alt={`Salon photo ${index + 1}`} /><button className="close-control" type="button" onClick={() => removeSalonPhoto(index)} aria-label={`Remove salon photo ${index + 1}`}>×</button></div>)}</div>}
                </div>
              </div>

              <div className="salon-services-editor">
                <div className="panel-title-row"><div><h3>Services and prices</h3><p className="muted">Add, edit, or remove services. Keep at least one service on the salon profile.</p></div><button type="button" className="button button-soft button-small" onClick={() => setDraft((current) => ({ ...current, services: [...current.services, emptyService()] }))}>+ Add service</button></div>
                {serviceList.visibleItems.map((service, index) => (
                  <div className="salon-service-edit-row" key={service._id || `new-${index}`}>
                    <label>Service<SalonServiceField id={`salon-service-name-${index}`} service={service} onChange={(value) => setDraft((current) => ({
                      ...current,
                      services: current.services.map((item, serviceIndex) => serviceIndex === index ? value : item),
                    }))} /></label>
                    <label>Price (₹)<input type="number" min="0" step="0.01" value={service.price} onChange={(event) => updateService(index, 'price', event.target.value)} required /></label>
                    <label>Duration (minutes)<input type="number" min="5" max="300" step="1" value={service.durationMinutes} onChange={(event) => updateService(index, 'durationMinutes', event.target.value)} required /></label>
                    <button type="button" className="text-button danger-text salon-service-remove" disabled={draft.services.length === 1} onClick={() => setDraft((current) => ({ ...current, services: current.services.filter((_, serviceIndex) => serviceIndex !== index) }))}>Remove</button>
                  </div>
                ))}
                <LoadMoreButton shown={serviceList.visibleItems.length} total={draft.services.length} onClick={serviceList.loadMore} label="services" />
              </div>
              {error && <p className="form-error" role="alert">{error}</p>}
              {message && <p className="profile-success" role="status">{message}</p>}
              <div className="profile-edit-actions">
                <button className="button button-primary profile-save" type="submit" disabled={saving}>{saving ? 'Saving…' : creating ? 'Submit salon for approval' : 'Save salon profile'}</button>
                {!creating && <button className="button button-soft profile-save" type="button" onClick={cancelSalonEdit} disabled={saving}>Cancel</button>}
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}

function SearchableSelect({
  label,
  value,
  options,
  children,
  placeholder,
  onChange,
  showLabel = true,
  className = '',
  triggerClassName = '',
  disabled = false,
  required = false,
  'aria-label': ariaLabel,
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [menuOffsetX, setMenuOffsetX] = useState(0);
  const containerRef = useRef(null);
  const triggerRef = useRef(null);
  const searchInputRef = useRef(null);
  const selectId = useId();
  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
  const childOptions = Children.toArray(children)
    .filter((child) => isValidElement(child) && child.type === 'option')
    .map((option) => {
      const getText = (node) => {
        if (typeof node === 'string' || typeof node === 'number') return String(node);
        if (Array.isArray(node)) return node.map(getText).join('');
        if (isValidElement(node)) return getText(node.props.children);
        return '';
      };
      return {
        value: String(option.props.value ?? getText(option.props.children)),
        label: getText(option.props.children).trim(),
        disabled: Boolean(option.props.disabled),
      };
    });
  const suppliedOptions = Array.isArray(options)
    ? options.map((option) => ({ ...option, value: String(option.value ?? '') }))
    : childOptions;
  const sortedOptions = Array.isArray(options)
    ? [...suppliedOptions].sort((left, right) => collator.compare(left.label, right.label))
    : suppliedOptions;
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const filteredOptions = sortedOptions.filter((option) =>
    option.label.toLocaleLowerCase().includes(normalizedSearch)
  );
  const optionList = useLoadMore(filteredOptions, `${open}:${normalizedSearch}`);
  const selectedValue = String(value ?? '');
  const selectedLabel = sortedOptions.find((option) => option.value === selectedValue)?.label || placeholder;

  const positionMenu = useCallback(() => {
    const bounds = containerRef.current?.getBoundingClientRect();
    if (!bounds) return;
    const viewportWidth = window.visualViewport?.width || document.documentElement.clientWidth || window.innerWidth;
    const menuWidth = Math.min(Math.max(bounds.width, 260), Math.max(0, viewportWidth - 24));
    const maxMenuLeft = Math.max(12, viewportWidth - menuWidth - 12);
    const menuLeft = Math.max(12, Math.min(bounds.left, maxMenuLeft));
    setMenuOffsetX(menuLeft - bounds.left);
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event) => {
      if (!containerRef.current?.contains(event.target)) setOpen(false);
    };
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        setOpen(false);
        setSearch('');
        window.requestAnimationFrame(() => triggerRef.current?.focus());
      }
    };
    const handleViewportChange = () => positionMenu();
    positionMenu();
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleViewportChange);
    window.visualViewport?.addEventListener('resize', handleViewportChange);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleViewportChange);
      window.visualViewport?.removeEventListener('resize', handleViewportChange);
    };
  }, [open, positionMenu]);

  const openMenu = () => {
    positionMenu();
    setOpen(true);
  };

  const selectOption = (nextValue) => {
    onChange?.({ target: { value: nextValue } });
    setOpen(false);
    setSearch('');
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  };

  return (
    <div className={`admin-search-select-field ${showLabel ? '' : 'is-compact'} ${className}`}>
      {showLabel && <span id={`${selectId}-label`}>{label}</span>}
      <div className="admin-search-select" ref={containerRef}>
        <button
          ref={triggerRef}
          type="button"
          className={`admin-search-select-trigger ${triggerClassName}`}
          role="combobox"
          aria-label={ariaLabel || label}
          aria-labelledby={showLabel ? `${selectId}-label` : undefined}
          aria-expanded={open}
          aria-controls={`${selectId}-listbox`}
          aria-required={required || undefined}
          aria-haspopup="listbox"
          disabled={disabled}
          onClick={() => (open ? setOpen(false) : openMenu())}
          onKeyDown={(event) => {
            if (!open && ['ArrowDown', 'Enter', ' '].includes(event.key)) {
              event.preventDefault();
              openMenu();
            }
          }}
        >
          <span className="admin-search-select-value">{selectedLabel}</span><span aria-hidden="true">⌄</span>
        </button>
        {open && (
          <div className="admin-search-select-menu" style={{ left: `${menuOffsetX}px` }}>
            <div className="admin-search-select-search">
              <input
                ref={searchInputRef}
                type="text"
                className="admin-search-select-input"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    containerRef.current?.querySelector('[role="option"]:not(:disabled)')?.focus();
                  }
                }}
                placeholder={`Search ${label.toLocaleLowerCase()}...`}
                aria-label={`Search ${label.toLocaleLowerCase()}`}
              />
              {search && (
                <button
                  type="button"
                  className="admin-search-select-clear"
                  aria-label={`Clear ${label.toLocaleLowerCase()} search`}
                  title="Clear search"
                  onClick={() => {
                    setSearch('');
                    searchInputRef.current?.focus();
                  }}
                >×</button>
              )}
            </div>
            <div className="admin-search-select-options" id={`${selectId}-listbox`} role="listbox" aria-label={label}>
              {optionList.visibleItems.map((option, index) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={selectedValue === option.value}
                  className={selectedValue === option.value ? 'is-selected' : ''}
                  disabled={option.disabled}
                  key={`${option.value || 'empty-option'}-${index}`}
                  onKeyDown={(event) => {
                    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                    event.preventDefault();
                    const choices = [...(containerRef.current?.querySelectorAll('[role="option"]:not(:disabled)') || [])];
                    const index = choices.indexOf(event.currentTarget);
                    choices[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
                  }}
                  onClick={() => selectOption(option.value)}
                >
                  {option.label}
                </button>
              ))}
              {!filteredOptions.length && <span className="admin-search-select-empty">No matches found.</span>}
              <LoadMoreButton shown={optionList.visibleItems.length} total={filteredOptions.length} onClick={optionList.loadMore} label="options" />
            </div>
          </div>
        )}
        {required && (
          <select
            className="admin-search-select-native"
            value={selectedValue}
            required
            disabled={disabled}
            aria-hidden="true"
            role="none"
            tabIndex={-1}
            onChange={() => {}}
            onInvalid={(event) => {
              event.preventDefault();
              openMenu();
              window.requestAnimationFrame(() => triggerRef.current?.focus());
            }}
          >
            {sortedOptions.map((option, index) => (
              <option value={option.value} disabled={option.disabled} key={`${option.value}-${index}`}>{option.label}</option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}

function DeletedRecordMarker({ label }) {
  return <span className="deleted-record-marker" role="status" title={`${label} was permanently deleted.`}>NULL · {label}</span>;
}

function AdminManagement({ userId, customers = [], salons = [], bookingFocus, onBookingFocusConsumed, onChanged, onConfirm }) {
  const [section, setSection] = useState('bookings');
  const [search, setSearch] = useState('');
  const [bookingFocusId, setBookingFocusId] = useState(bookingFocus?.bookingId || '');
  const [activeFilter, setActiveFilter] = useState('');
  const [bookingStatus, setBookingStatus] = useState('');
  const [bookingCustomer, setBookingCustomer] = useState('');
  const [bookingSalon, setBookingSalon] = useState('');
  const [bookingFromDate, setBookingFromDate] = useState('');
  const [bookingToDate, setBookingToDate] = useState('');
  const [records, setRecords] = useState([]);
  const [recordsKey, setRecordsKey] = useState('');
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [editingId, setEditingId] = useState('');
  const [draft, setDraft] = useState(null);
  const [creating, setCreating] = useState(false);
  const [createDraft, setCreateDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [updatingCustomerId, setUpdatingCustomerId] = useState('');
  const requestIdRef = useRef(0);
  const recordsRef = useRef(records);
  recordsRef.current = records;
  const recordsKeyRef = useRef(recordsKey);
  recordsKeyRef.current = recordsKey;
  const appliedBookingFocusRef = useRef(bookingFocus?.requestId || 0);
  const focusedBookingRef = useRef(null);
  const createServiceList = useLoadMore(createDraft?.services || [], `create:${section}:${creating}`);
  const editServiceList = useLoadMore(draft?.services || [], `edit:${editingId}`);
  const recordsCacheKey = useMemo(() => {
    const filters = section === 'bookings'
      ? { search: search.trim(), bookingFocusId, bookingStatus, bookingCustomer, bookingSalon, bookingFromDate, bookingToDate }
      : { search: search.trim(), activeFilter };
    return userId
      ? `admin-management:${userId}:${section}:${encodeURIComponent(JSON.stringify(filters))}`
      : '';
  }, [userId, section, search, activeFilter, bookingFocusId, bookingStatus, bookingCustomer, bookingSalon, bookingFromDate, bookingToDate]);
  const visibleRecords = recordsKey === recordsCacheKey ? records : [];

  const loadRecords = useCallback(async (requestedPage = page) => {
    const requestId = ++requestIdRef.current;
    setError('');
    let baseRecords = recordsKeyRef.current === recordsCacheKey ? recordsRef.current : [];
    let hasCachedRecords = false;
    let cachedPage = page;
    if (requestedPage === 1 && recordsCacheKey) {
      try {
        const cached = await getOfflineRecord(recordsCacheKey);
        if (requestId !== requestIdRef.current) return;
        if (cached && Array.isArray(cached.records)) {
          baseRecords = cached.records;
          hasCachedRecords = true;
          cachedPage = Number.isInteger(cached.page) && cached.page > 0 ? cached.page : 1;
          setRecords(baseRecords);
          setRecordsKey(recordsCacheKey);
          setPages(Number.isInteger(cached.pages) && cached.pages > 0 ? cached.pages : 1);
          setPage(cachedPage);
          setLoading(false);
        }
      } catch (storageError) {
        console.error('Could not restore admin management records from this device.', storageError);
        setError('Saved management records could not be opened; loading the latest records.');
      }
    }
    if (!hasCachedRecords && !baseRecords.length) setLoading(true);
    else setLoading(false);
    try {
      const params = new URLSearchParams({ page: String(requestedPage), limit: String(LIST_PAGE_SIZE) });
      if (search.trim()) params.set('search', search.trim());
      let endpoint = '/api/admin/management/';
      if (section === 'customers') {
        endpoint += 'customers';
        if (activeFilter === 'deleted') params.set('deleted', 'true');
        else if (activeFilter) params.set('active', activeFilter);
      } else if (section === 'salons') {
        endpoint += 'salons';
        if (activeFilter === 'deleted') params.set('deleted', 'true');
        else {
          if (activeFilter === 'true' || activeFilter === 'false') params.set('active', activeFilter);
          if (activeFilter === 'pending') params.set('approved', 'false');
          if (activeFilter === 'approved') params.set('approved', 'true');
          if (activeFilter === 'open') params.set('open', 'true');
          if (activeFilter === 'closed') params.set('open', 'false');
        }
      } else {
        endpoint += 'bookings';
        if (bookingFocusId) params.set('bookingId', bookingFocusId);
        if (bookingStatus) params.set('status', bookingStatus);
        if (bookingCustomer) params.set('customerId', bookingCustomer);
        if (bookingSalon) params.set('salonId', bookingSalon);
        if (bookingFromDate) params.set('fromDate', bookingFromDate);
        if (bookingToDate) params.set('toDate', bookingToDate);
      }
      const result = await api(`${endpoint}?${params.toString()}`);
      const nextRecords = result[section];
      if (!Array.isArray(nextRecords)) {
        throw new Error('The server returned an invalid records response. Please refresh and try again.');
      }
      if (requestId !== requestIdRef.current) return;
      setError('');
      const currentRecords = requestedPage === 1
        ? baseRecords
        : recordsKeyRef.current === recordsCacheKey ? recordsRef.current : [];
      const refreshedRecords = requestedPage === 1
        ? mergeAdminManagementRecords(nextRecords, currentRecords)
        : mergeAdminManagementRecords(currentRecords, nextRecords);
      const nextPages = result.pages || 1;
      setRecords(refreshedRecords);
      setRecordsKey(recordsCacheKey);
      setPages(nextPages);
      if (cachedPage > nextPages) setPage(nextPages);
      if (recordsCacheKey) {
        try {
          await putOfflineRecord(recordsCacheKey, userId, {
            records: refreshedRecords,
            page: Math.min(cachedPage || requestedPage, nextPages),
            pages: nextPages,
            cachedAt: Date.now(),
          });
        } catch (storageError) {
          console.error('Could not save admin management records on this device.', storageError);
          if (requestId === requestIdRef.current) setError('Records loaded, but could not be saved on this device.');
        }
      }
    } catch (requestError) {
      if (requestId === requestIdRef.current) {
        if (!hasCachedRecords && !baseRecords.length && requestedPage === 1) {
          setRecords([]);
          setRecordsKey(recordsCacheKey);
          setError(requestError.message);
        } else {
          setError(`Could not refresh records. Showing saved records. ${requestError.message}`);
        }
      }
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [section, search, activeFilter, bookingStatus, bookingCustomer, bookingSalon, bookingFromDate, bookingToDate, bookingFocusId, page, recordsCacheKey, userId]);

  useEffect(() => {
    if (!bookingFocus?.bookingId || bookingFocus.requestId === appliedBookingFocusRef.current) return;
    appliedBookingFocusRef.current = bookingFocus.requestId;
    requestIdRef.current += 1;
    setSection('bookings');
    setSearch('');
    setActiveFilter('');
    setBookingFocusId(bookingFocus.bookingId);
    setBookingStatus('');
    setBookingCustomer('');
    setBookingSalon('');
    setBookingFromDate('');
    setBookingToDate('');
    setPage(1);
    setPages(1);
    setRecords([]);
    setError('');
  }, [bookingFocus?.bookingId, bookingFocus?.requestId]);

  useEffect(() => {
    if (bookingFocus?.bookingId !== bookingFocusId) return;
    if (section !== 'bookings' || !bookingFocusId || !visibleRecords.some((record) => (record.id || record._id) === bookingFocusId)) return;
    focusedBookingRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    onBookingFocusConsumed(bookingFocus?.requestId);
  }, [section, bookingFocusId, visibleRecords, bookingFocus?.bookingId, bookingFocus?.requestId, onBookingFocusConsumed]);

  useEffect(() => {
    const timer = window.setTimeout(loadRecords, 250);
    return () => window.clearTimeout(timer);
  }, [loadRecords]);

  useEffect(() => {
    if (section !== 'bookings') return undefined;
    const timer = window.setInterval(() => loadRecords(page), 30_000);
    return () => window.clearInterval(timer);
  }, [section, page, loadRecords]);

  const switchSection = (nextSection) => {
    requestIdRef.current += 1;
    if (nextSection !== 'bookings' && bookingFocusId && bookingFocus?.bookingId === bookingFocusId) {
      onBookingFocusConsumed(bookingFocus?.requestId);
    }
    setSection(nextSection);
    setPage(1);
    setPages(1);
    setLoading(false);
    setError('');
    setEditingId('');
    setDraft(null);
    setCreating(false);
    setMessage('');
    setBookingStatus('');
    setBookingCustomer('');
    setBookingSalon('');
    setBookingFromDate('');
    setBookingToDate('');
    setBookingFocusId('');
  };

  const updateDraft = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
  const updateCreateField = (key, value) => setCreateDraft((current) => ({ ...current, [key]: value }));
  const updateService = (index, key, value) => setDraft((current) => ({
    ...current,
    services: current.services.map((service, itemIndex) => itemIndex === index ? { ...service, [key]: value } : service),
  }));
  const announce = (result) => {
    setMessage(result.message);
    setError('');
    setEditingId('');
    setDraft(null);
    setCreating(false);
    setCreateDraft(null);
    loadRecords(1);
    onChanged();
  };

  const startCreate = () => {
    setMessage('');
    setError('');
    setCreating(true);
    setEditingId('');
    setCreateDraft(section === 'customers'
      ? { name: '', email: '', role: 'user', locationLabel: '', locationLat: '', locationLng: '', locationPinCode: '' }
      : { ownerId: customers.find((customer) => customer.role === 'owner')?.id || '', name: '', city: '', address: '', phone: '', lat: '', lng: '', pinCode: '', services: [{ name: '', category: '', price: '', durationMinutes: 30 }] });
  };

  const submitCreate = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const endpoint = section === 'customers' ? 'customers' : 'salons';
      let body;
      if (section === 'customers') {
        const hasLocation = createDraft.locationLabel || createDraft.locationLat !== '' || createDraft.locationLng !== '' || createDraft.locationPinCode;
        body = {
          ...createDraft,
          location: hasLocation
            ? {
              label: createDraft.locationLabel,
              pinCode: createDraft.locationPinCode,
              ...(createDraft.locationLat !== '' && createDraft.locationLng !== ''
                ? { lat: Number(createDraft.locationLat), lng: Number(createDraft.locationLng) }
                : {}),
            }
            : null,
        };
        delete body.locationLabel;
        delete body.locationLat;
        delete body.locationLng;
        delete body.locationPinCode;
      } else {
        body = {
          ...createDraft,
          lat: Number(createDraft.lat),
          lng: Number(createDraft.lng),
          services: createDraft.services.map((service) => ({
            name: service.name.trim(),
            category: service.category.trim(),
            price: Number(service.price),
            durationMinutes: Number(service.durationMinutes),
          })),
        };
      }
      const result = await api(`/api/admin/management/${endpoint}`, { method: 'POST', body: JSON.stringify(body) });
      announce(result);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (record) => {
    setMessage('');
    setError('');
    setCreating(false);
    setEditingId(record.id || record._id);
    setDraft(section === 'customers'
      ? {
        name: record.name || '',
        email: record.email || '',
        phone: record.phone || '',
        contactPhone: record.contactPhone || '',
        role: record.role,
        gender: record.gender || '',
        dateOfBirth: record.dateOfBirth ? new Date(record.dateOfBirth).toISOString().slice(0, 10) : '',
        locationLabel: record.location?.label || '',
        locationLat: record.location?.lat ?? '',
        locationLng: record.location?.lng ?? '',
        locationPinCode: record.location?.pinCode || '',
        isActive: record.isActive !== false,
      }
      : {
        ownerId: record.ownerId?.id || record.ownerId?._id || '',
        name: record.name,
        city: record.city,
        address: record.address,
        phone: record.phone || '',
        lat: record.lat,
        lng: record.lng,
        pinCode: record.pinCode || '',
        image: record.image || '',
        isActive: record.isActive !== false,
        isApproved: record.isApproved,
        isOpen: record.isOpen,
        services: record.services.map((service) => ({ _id: service._id, name: service.name, category: service.category, price: service.price, durationMinutes: service.durationMinutes })),
      });
  };

  const submitEdit = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      const existingRecord = records.find((record) => String(record.id || record._id) === String(editingId));
      const nextIsActive = draft.isActive !== false;
      if (existingRecord && nextIsActive !== (existingRecord.isActive !== false)) {
        const entity = section === 'customers' ? 'customer account' : 'salon';
        const name = existingRecord.name || `this ${entity}`;
        if (!await onConfirm({
          title: nextIsActive ? `Unblock this ${entity}?` : `Block this ${entity}?`,
          message: nextIsActive
            ? `Restore access for ${name}? Any other edited details will also be saved.`
            : `Restrict access for ${name}? Any other edited details will also be saved.`,
          confirmLabel: nextIsActive ? 'Unblock' : 'Block',
          danger: !nextIsActive,
        })) return;
      }
      const endpoint = section === 'customers' ? 'customers' : 'salons';
      let body = draft;
      if (section === 'customers') {
        const hasLocation = draft.locationLabel || draft.locationLat !== '' || draft.locationLng !== '' || draft.locationPinCode;
        const location = hasLocation
          ? {
            label: draft.locationLabel,
            pinCode: draft.locationPinCode,
            ...(draft.locationLat !== '' && draft.locationLng !== ''
              ? { lat: Number(draft.locationLat), lng: Number(draft.locationLng) }
              : {}),
          }
          : null;
        body = {
          ...draft,
          location,
        };
        delete body.locationLabel;
        delete body.locationLat;
        delete body.locationLng;
        delete body.locationPinCode;
      } else {
        body = {
          ...draft,
          lat: Number(draft.lat),
          lng: Number(draft.lng),
          services: draft.services.map((service) => ({
            ...(service._id ? { _id: service._id } : {}),
            name: service.name.trim(),
            category: service.category.trim(),
            price: Number(service.price),
            durationMinutes: Number(service.durationMinutes),
          })),
        };
      }
      const result = await api(`/api/admin/management/${endpoint}/${editingId}`, { method: 'PATCH', body: JSON.stringify(body) });
      announce(result);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSaving(false);
    }
  };

  const toggleCustomerAccess = async (record) => {
    const recordId = String(record.id || record._id);
    const isActive = record.isActive !== false;
    if (!await onConfirm({
      title: isActive ? 'Block this customer account?' : 'Unblock this customer account?',
      message: isActive
        ? `Restrict ${record.name || 'this customer'} to administrator chat and sign-out only?`
        : `Restore normal access for ${record.name || 'this customer'}?`,
      confirmLabel: isActive ? 'Block account' : 'Unblock account',
      danger: isActive,
    })) return;
    setUpdatingCustomerId(recordId);
    setError('');
    try {
      const result = await api(`/api/admin/management/customers/${recordId}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !isActive }),
      });
      announce(result);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setUpdatingCustomerId('');
    }
  };

  const toggleSalonAccess = async (record) => {
    const recordId = String(record.id || record._id);
    const isActive = record.isActive !== false;
    if (!await onConfirm({
      title: isActive ? 'Block this salon?' : 'Unblock this salon?',
      message: isActive
        ? `Customers will not be able to access ${record.name || 'this salon'} until it is unblocked.`
        : `Restore customer access to ${record.name || 'this salon'}?`,
      confirmLabel: isActive ? 'Block salon' : 'Unblock salon',
      danger: isActive,
    })) return;
    setError('');
    try {
      const result = await api(`/api/admin/management/salons/${recordId}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !isActive }),
      });
      announce(result);
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const confirmDeepDelete = async (title, message) => {
    const choice = await onConfirm({
      title,
      message,
      confirmLabel: 'Delete',
      cancelLabel: 'Cancel',
      danger: true,
      returnSelection: true,
      checkboxes: [{
        key: 'deleteEverything',
        label: 'Also remove related notifications and rating data (booking and chat history is retained).',
      }],
    });
    if (!choice?.confirmed) return null;
    if (choice.deleteEverything && !await onConfirm({
      title: 'Confirm Delete Everything',
      message: 'Delete all related non-transaction data? Booking transactions and chat messages remain available as history.',
      confirmLabel: 'Delete Everything',
      cancelLabel: 'Cancel',
      danger: true,
    })) return null;
    return Boolean(choice.deleteEverything);
  };

  const deleteRecord = async (record, action = 'record') => {
    const label = record.name || record.salonId?.name || record.salonSnapshot?.name || 'this record';
    let path;
    let body;
    if (section === 'bookings') {
      const choice = await onConfirm({
        title: 'Delete booking history?',
        message: 'Choose whose history should no longer show this booking. Deleting for both permanently removes the booking and all related in-app notification history.',
        confirmLabel: 'Delete selected history',
        cancelLabel: 'Keep booking',
        danger: true,
        returnSelection: true,
        requireOneOption: true,
        checkboxes: [
          { key: 'customer', label: 'Delete for customer' },
          { key: 'salonOwner', label: 'Delete for salon owner' },
        ],
      });
      if (!choice?.confirmed) return;
      if (choice.customer && choice.salonOwner && !await onConfirm({
        title: 'Confirm Delete Everything',
        message: 'This will permanently erase the booking and every in-app history trace for both parties. No copy will be retained.',
        confirmLabel: 'Delete Everything',
        cancelLabel: 'Keep booking',
        danger: true,
      })) return;
      path = `/api/admin/management/bookings/${record._id || record.id}`;
      body = { customer: Boolean(choice.customer), salonOwner: Boolean(choice.salonOwner) };
    } else {
      const isCustomer = section === 'customers';
      const isOwnerDelete = section === 'salons' && action === 'owner';
      const deleteEverything = await confirmDeepDelete(
        isCustomer ? 'Delete customer account?' : isOwnerDelete ? 'Delete salon owner account?' : 'Delete salon profile?',
        isCustomer
          ? `Permanently delete "${label}" and scrub its contact and sign-in details? Booking and chat history will remain with a deleted-account marker.`
          : isOwnerDelete
            ? `Permanently delete the owner account and all salons owned by "${label}"? Booking and chat history will remain for affected parties.`
            : `Permanently delete salon "${label}"? Booking history will remain available to affected parties with a deleted-salon marker.`
      );
      if (deleteEverything === null) return;
      path = isCustomer
        ? `/api/admin/management/customers/${record.id || record._id}`
        : isOwnerDelete
          ? `/api/admin/management/owners/${record.ownerId?._id || record.ownerId?.id}`
          : `/api/admin/management/salons/${record.id || record._id}`;
      body = { deleteEverything };
    }
    try {
      const result = await api(path, { method: 'DELETE', body: JSON.stringify(body) });
      announce(result);
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const updateBookingStatus = async (booking, status) => {
    try {
      const result = await api(`/api/admin/management/bookings/${booking._id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      setMessage(result.message);
      setError('');
      await loadRecords(1);
      onChanged();
    } catch (requestError) {
      setError(/no submitted UPI reference/i.test(requestError.message)
        ? `${requestError.message} The API is likely still running older code. Restart the local backend or deploy the updated backend, then retry.`
        : requestError.message);
    }
  };

  const confirmUpiPayment = async (booking) => {
    const referenceNote = booking.upiReference
      ? `Submitted UPI reference: ${booking.upiReference}.`
      : 'The customer has not submitted a UPI reference. Confirm only if the amount and transaction timing match the customer and booking in your bank account.';
    const confirmed = await onConfirm({
      title: 'Confirm payment and booking slot?',
      message: `${referenceNote} Confirm that ₹${booking.paymentAmount} was actually credited to the platform account and matches this booking. This marks payment as received and places the booking in the queue.`,
      confirmLabel: 'Confirm payment & slot',
    });
    if (!confirmed) return;
    try {
      const result = await api(`/api/admin/management/bookings/${booking._id}/payment-confirmation`, {
        method: 'PATCH',
      });
      setMessage(result.message);
      setError('');
      await loadRecords(1);
      onChanged();
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const cancelUnreferencedUpiBooking = async (booking) => {
    if (!await onConfirm({
      title: 'Cancel this unpaid booking?',
      message: 'This will cancel the booking because no UPI reference has been submitted. If the customer already paid, the advance is not automatically refundable.',
      confirmLabel: 'Cancel booking',
      danger: true,
    })) return;
    try {
      const result = await api(`/api/admin/management/bookings/${booking._id}/payment-cancellation`, {
        method: 'PATCH',
      });
      setMessage(result.message);
      setError('');
      await loadRecords(1);
      onChanged();
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const rejectUpiPayment = async (booking) => {
    if (!await onConfirm({
      title: 'Reject payment reference?',
      message: `Reject UPI reference ${booking.upiReference} and cancel this booking? First check that the transaction is not credited to the platform account.`,
      confirmLabel: 'Reject reference',
      danger: true,
    })) return;
    try {
      const result = await api(`/api/admin/management/bookings/${booking._id}/payment-rejection`, {
        method: 'PATCH',
      });
      setMessage(result.message);
      setError('');
      await loadRecords(1);
      onChanged();
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const addCreateService = () => setCreateDraft((current) => ({ ...current, services: [...current.services, { name: '', category: '', price: '', durationMinutes: 30 }] }));
  const updateCreateService = (index, key, value) => setCreateDraft((current) => ({
    ...current,
    services: current.services.map((service, itemIndex) => itemIndex === index ? { ...service, [key]: value } : service),
  }));

  return (
    <section className="admin-management">
      <div className="segmented admin-management-tabs" role="tablist">
        <button type="button" className={section === 'bookings' ? 'active' : ''} onClick={() => switchSection('bookings')}>Bookings</button>
        <button type="button" className={section === 'customers' ? 'active' : ''} onClick={() => switchSection('customers')}>Customers</button>
        <button type="button" className={section === 'salons' ? 'active' : ''} onClick={() => switchSection('salons')}>Salons &amp; services</button>
      </div>
      <div className={`admin-management-filters ${section === 'bookings' ? 'admin-booking-filters' : ''}`}>
        <label className="admin-record-search">Search {section === 'customers' ? 'UID, name, email, phone, or location' : section === 'salons' ? 'salon, owner UID/name/email, city, address, or service' : 'customer or salon UID, name, or service'}<input value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} placeholder="Type to search..." /></label>
        {section === 'customers' && <>
          <SearchableSelect label="Account status" value={activeFilter} onChange={(event) => { setActiveFilter(event.target.value); setPage(1); }}><option value="">All active accounts</option><option value="true">Active</option><option value="false">Blocked</option><option value="deleted">Deleted accounts</option></SearchableSelect>
        </>}
        {section === 'salons' && <SearchableSelect label="Salon status" value={activeFilter} onChange={(event) => { setActiveFilter(event.target.value); setPage(1); }}><option value="">All active salons</option><option value="true">Active</option><option value="false">Blocked</option><option value="pending">Pending approval</option><option value="approved">Approved</option><option value="open">Open</option><option value="closed">Closed</option><option value="deleted">Deleted salons / owners</option></SearchableSelect>}
        {section === 'bookings' && <>
          <SearchableSelect label="Booking status" value={bookingStatus} onChange={(event) => { setBookingStatus(event.target.value); setPage(1); }}><option value="">All statuses</option><option value="pending_payment">Pending payment</option><option value="waiting">Waiting</option><option value="in_service">In service</option><option value="completed">Completed</option><option value="cancelled">Cancelled</option><option value="rejected">Rejected</option></SearchableSelect>
          <SearchableSelect
            label="Customer"
            value={bookingCustomer}
            placeholder="All customers"
            options={[
              { value: '', label: 'All customers' },
              ...customers.filter((customer) => customer.role === 'user').map((customer) => ({
                value: customer.id,
                label: `${customer.name || 'Customer'}${customer.email ? ` · ${customer.email}` : ''}${customer.uid ? ` · ${customer.uid}` : ''}`,
              })),
            ]}
            onChange={(event) => { setBookingCustomer(event.target.value); setPage(1); }}
          />
          <SearchableSelect
            label="Salon"
            value={bookingSalon}
            placeholder="All salons"
            options={[
              { value: '', label: 'All salons' },
              ...salons.map((salon) => ({
                value: salon.id,
                label: `${salon.name || 'Salon'}${salon.ownerName ? ` · ${salon.ownerName}` : ''}${salon.ownerEmail ? ` · ${salon.ownerEmail}` : ''}${salon.ownerUid ? ` · ${salon.ownerUid}` : ''}`,
              })),
            ]}
            onChange={(event) => { setBookingSalon(event.target.value); setPage(1); }}
          />
          <label>Booked from<input type="date" value={bookingFromDate} max={bookingToDate || undefined} onChange={(event) => { setBookingFromDate(event.target.value); setPage(1); }} /></label>
          <label>Booked to<input type="date" value={bookingToDate} min={bookingFromDate || undefined} onChange={(event) => { setBookingToDate(event.target.value); setPage(1); }} /></label>
        </>}
        {section !== 'bookings' && <button className="button button-primary admin-create-button" onClick={startCreate}>+ Add {section === 'customers' ? 'account' : 'salon'}</button>}
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {message && <p className="profile-success" role="status">{message}</p>}

      {creating && (
        <form className="panel-box admin-record-editor" onSubmit={submitCreate}>
          <div className="panel-title-row"><h3>{section === 'customers' ? 'Create account' : 'Create salon'}</h3><button type="button" className="text-button" onClick={() => setCreating(false)}>Cancel</button></div>
          {section === 'customers' ? (
            <div className="admin-editor-grid">
              <label>Full name<input value={createDraft.name} onChange={(event) => setCreateDraft((current) => ({ ...current, name: event.target.value }))} maxLength={80} required /></label>
              <label>Email<input type="email" value={createDraft.email} onChange={(event) => setCreateDraft((current) => ({ ...current, email: event.target.value }))} required /></label>
              <SearchableSelect label="Account type" value={createDraft.role} onChange={(event) => setCreateDraft((current) => ({ ...current, role: event.target.value }))}><option value="user">Customer</option><option value="owner">Salon owner</option></SearchableSelect>
              <label>Location / area<input value={createDraft.locationLabel} onChange={(event) => updateCreateField('locationLabel', event.target.value)} maxLength={160} /></label>
              <CoordinateFields latitude={createDraft.locationLat} longitude={createDraft.locationLng} pinCode={createDraft.locationPinCode} onChange={(field, value) => updateCreateField(field === 'lat' ? 'locationLat' : field === 'lng' ? 'locationLng' : 'locationPinCode', value)} onError={setError} required={false} />
              <p className="fine-print admin-editor-note">A random initial password is generated. The account holder must use Forgot password to set their own password.</p>
            </div>
          ) : (
            <>
              <div className="admin-editor-grid">
                <SearchableSelect label="Salon owner" value={createDraft.ownerId} onChange={(event) => setCreateDraft((current) => ({ ...current, ownerId: event.target.value }))} required><option value="">Choose an owner</option>{customers.filter((customer) => customer.role === 'owner').map((owner) => <option key={owner.id} value={owner.id}>{owner.name} · {owner.email} · {owner.uid}</option>)}</SearchableSelect>
                <label>Salon name<input value={createDraft.name} onChange={(event) => setCreateDraft((current) => ({ ...current, name: event.target.value }))} required /></label>
                <label>City<input value={createDraft.city} onChange={(event) => updateCreateField('city', event.target.value)} required /></label>
                <label>Address<input value={createDraft.address} onChange={(event) => updateCreateField('address', event.target.value)} required /></label>
                <CoordinateFields latitude={createDraft.lat} longitude={createDraft.lng} pinCode={createDraft.pinCode} onChange={updateCreateField} onError={setError} currentLocationLabel="◎ Use my current location for the salon" />
                <label>Phone<input value={createDraft.phone} onChange={(event) => setCreateDraft((current) => ({ ...current, phone: event.target.value }))} /></label>
              </div>
              <div className="admin-service-editor"><div className="panel-title-row"><h4>Services</h4><button type="button" className="button button-soft button-small" onClick={addCreateService}>+ Add service</button></div>
                {createServiceList.visibleItems.map((service, index) => <div className="admin-service-row" key={index}>{[['name','Service'],['category','Category'],['price','Price'],['durationMinutes','Minutes']].map(([key,label]) => <label key={key}>{label}<input type={key === 'price' || key === 'durationMinutes' ? 'number' : 'text'} min={key === 'durationMinutes' ? 5 : 0} value={service[key]} onChange={(event) => updateCreateService(index, key, event.target.value)} required /></label>)}<button type="button" className="text-button danger-text" disabled={createDraft.services.length === 1} onClick={() => setCreateDraft((current) => ({ ...current, services: current.services.filter((_, itemIndex) => itemIndex !== index) }))}>Remove</button></div>)}
                <LoadMoreButton shown={createServiceList.visibleItems.length} total={createDraft.services.length} onClick={createServiceList.loadMore} label="services" />
              </div>
            </>
          )}
          <button className="button button-primary" type="submit" disabled={saving}>{saving ? 'Creating…' : `Create ${section === 'customers' ? 'account' : 'salon'}`}</button>
        </form>
      )}

      {loading && recordsKey !== recordsCacheKey && <LoadingState className="admin-records-loading">Loading records…</LoadingState>}
      {!loading && recordsKey === recordsCacheKey && !visibleRecords.length && <div className="panel-box profile-empty"><p className="muted">No matching records.</p></div>}
      <div className="admin-record-list">
        {visibleRecords.map((record) => {
          if (!record || typeof record !== 'object') return null;
          const recordId = record.id || record._id;
          const isEditing = editingId === recordId;
          const customerIsActive = record.isActive !== false;
          const customerMobile = record.contactPhone || record.phone || '';
          const customerVerifiedPhone = record.phone && record.phone !== customerMobile ? record.phone : '';
          const customerCallHref = !record.isDeleted ? getTelHref(customerMobile) : '';
          const ownerMobile = record.ownerId?.contactPhone || record.ownerId?.phone || '';
          const salonMobile = record.phone || '';
          const salonCallHref = !record.isDeleted && !record.ownerId?.isDeleted
            ? getTelHref(ownerMobile || salonMobile)
            : '';
          return (
            <article
              className={`panel-box admin-record-card ${section === 'bookings' ? 'admin-booking-record-card' : ''} ${section === 'salons' ? 'admin-salon-record-card' : ''} ${section === 'customers' ? 'admin-customer-record-card' : ''} ${String(recordId) === bookingFocusId ? 'admin-booking-focused' : ''}`}
              key={recordId}
              ref={section === 'bookings' && String(recordId) === bookingFocusId ? focusedBookingRef : undefined}
            >
              {section === 'customers' && <>
                <div className="admin-record-summary admin-customer-summary">
                  <div className="admin-customer-information">
                    <div className="admin-customer-heading">
                      <strong>{record.name}</strong>
                      {customerCallHref && <a className="admin-call-button" href={customerCallHref} aria-label={`Call ${record.name || 'customer'}`} title={`Call ${record.name || 'customer'}`}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 3.5h3l2 5-2 1.5a15 15 0 0 0 6.5 6.5l1.5-2 5 2v3a1 1 0 0 1-1 1A17 17 0 0 1 3.5 4.5a1 1 0 0 1 1-1Z" /></svg></a>}
                    </div>
                    <div className="admin-record-badges admin-customer-badges"><span className="status-pill">Customer</span>{record.isDeleted ? <DeletedRecordMarker label="Customer account deleted" /> : <span className={`status-pill ${customerIsActive ? 'status-waiting' : 'status-cancelled'}`}>{customerIsActive ? 'Active' : 'Blocked'}</span>}</div>
                    <div className="admin-customer-details">
                      <div className="admin-customer-detail"><strong>UID</strong><span>{record.uid || 'Pending assignment'}</span></div>
                      <div className="admin-customer-detail"><strong>Email</strong><span>{record.email || 'Not added'}</span></div>
                      <div className="admin-customer-detail"><strong>Mobile number</strong><span>{customerMobile || 'Not added'}</span></div>
                      {customerVerifiedPhone && <div className="admin-customer-detail"><strong>Verified phone</strong><span>{customerVerifiedPhone}</span></div>}
                      <div className="admin-customer-detail"><strong>Account created</strong><span>{(record.accountCreatedAt || record.createdAt) ? new Date(record.accountCreatedAt || record.createdAt).toLocaleString() : 'Unknown'}</span></div>
                      <div className="admin-customer-detail"><strong>Last updated</strong><span>{record.updatedAt ? new Date(record.updatedAt).toLocaleString() : 'Unknown'}</span></div>
                    </div>
                  </div>
                </div>
                {!record.isDeleted && isEditing && (
                  <form className="admin-record-editor" onSubmit={submitEdit}>
                    <div className="admin-editor-grid">
                      <label>Name<input value={draft.name} onChange={(event) => updateDraft('name', event.target.value)} required /></label>
                      <label>Email<input type="email" value={draft.email} onChange={(event) => updateDraft('email', event.target.value)} required /></label>
                      <label>Profile image (data URL)<input value={draft.profileImage || ''} onChange={(event) => updateDraft('profileImage', event.target.value)} /></label>
                      <label>Verified phone<input value={draft.phone} onChange={(event) => updateDraft('phone', event.target.value)} placeholder="+country code or blank" /></label>
                      <label>Contact phone<input value={draft.contactPhone} onChange={(event) => updateDraft('contactPhone', event.target.value)} /></label>
                      <SearchableSelect label="Account type" value={draft.role} onChange={(event) => updateDraft('role', event.target.value)}><option value="user">Customer</option><option value="owner">Salon owner</option></SearchableSelect>
                      <SearchableSelect label="Gender" value={draft.gender} onChange={(event) => updateDraft('gender', event.target.value)}><option value="">Not specified</option><option value="Male">Male</option><option value="Female">Female</option><option value="Others">Others</option></SearchableSelect>
                      <label>Date of birth<input type="date" value={draft.dateOfBirth} onChange={(event) => updateDraft('dateOfBirth', event.target.value)} /></label>
                      <label>Location<input value={draft.locationLabel} onChange={(event) => updateDraft('locationLabel', event.target.value)} /></label>
                      <CoordinateFields latitude={draft.locationLat} longitude={draft.locationLng} pinCode={draft.locationPinCode} onChange={(field, value) => updateDraft(field === 'lat' ? 'locationLat' : field === 'lng' ? 'locationLng' : 'locationPinCode', value)} onError={setError} required={false} />
                      <label className="admin-check"><input type="checkbox" checked={draft.isActive} onChange={(event) => updateDraft('isActive', event.target.checked)} /> Account active (uncheck to block)</label>
                    </div>
                    <div className="admin-editor-actions"><button className="button button-primary button-small" disabled={saving}>Save customer</button><button type="button" className="text-button" onClick={() => { setEditingId(''); setDraft(null); }}>Cancel</button></div>
                  </form>
                )}
                {!record.isDeleted && !isEditing && <div className="admin-record-actions"><button type="button" className="button button-soft button-small" onClick={() => startEdit(record)}>Edit</button><button type="button" className="button button-soft button-small" onClick={() => toggleCustomerAccess(record)} disabled={updatingCustomerId === String(recordId)}>{updatingCustomerId === String(recordId) ? (customerIsActive ? 'Blocking…' : 'Unblocking…') : customerIsActive ? 'Block account' : 'Unblock account'}</button><button type="button" className="button button-delete-action button-small" onClick={() => deleteRecord(record)}>Delete</button></div>}
              </>}

              {section === 'salons' && <>
                <div className="admin-record-summary admin-salon-summary">
                  <div className="admin-salon-summary-main">
                    <div className="admin-salon-heading">
                      <div><strong>{record.name}</strong>{record.isDeleted ? <DeletedRecordMarker label="Salon profile deleted" /> : <span>{[record.address, record.city].filter(Boolean).join(', ')}</span>}</div>
                      {salonCallHref && <a className="admin-call-button" href={salonCallHref} aria-label={`Call ${record.ownerId?.name || 'salon owner'}`} title={`Call ${record.ownerId?.name || 'salon owner'}`}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 3.5h3l2 5-2 1.5a15 15 0 0 0 6.5 6.5l1.5-2 5 2v3a1 1 0 0 1-1 1A17 17 0 0 1 3.5 4.5a1 1 0 0 1 1-1Z" /></svg></a>}
                      <div className="admin-record-badges admin-salon-badges">
                        {record.isDeleted ? <DeletedRecordMarker label="Salon account deleted" /> : <>
                          <span className="status-pill">{record.isApproved ? 'Approved' : 'Pending'}</span>
                          <span className={`status-pill ${record.isActive ? 'status-waiting' : 'status-cancelled'}`}>{record.isActive ? 'Active' : 'Blocked'}</span>
                          <span className="status-pill">{record.isOpen ? 'Open' : 'Closed'}</span>
                        </>}
                      </div>
                    </div>
                    <div className="admin-salon-details">
                      <div className="admin-salon-detail"><strong>Owner account</strong><span>{record.ownerId?.name || 'No linked owner'}{record.ownerId?.email ? ` · ${record.ownerId.email}` : ''}{record.ownerId?.uid ? ` · UID: ${record.ownerId.uid}` : ''}{record.ownerId?.isDeleted && <DeletedRecordMarker label="Owner account deleted" />}</span></div>
                      <div className="admin-salon-detail"><strong>Owner account history</strong><span>Created: {record.ownerId?.createdAt ? new Date(record.ownerId.createdAt).toLocaleString() : 'Unknown'} · Updated: {record.ownerId?.updatedAt ? new Date(record.ownerId.updatedAt).toLocaleString() : 'Unknown'}</span></div>
                      <div className="admin-salon-detail"><strong>Salon account history</strong><span>Created: {record.createdAt ? new Date(record.createdAt).toLocaleString() : 'Unknown'} · Updated: {record.updatedAt ? new Date(record.updatedAt).toLocaleString() : 'Unknown'}</span></div>
                      <div className="admin-salon-detail admin-salon-services"><strong>Services &amp; prices</strong><span>{(Array.isArray(record.services) ? record.services : []).map((service) => `${service.name} ${money(service.price)}`).join(' · ')}</span></div>
                      {ownerMobile && <div className="admin-salon-detail"><strong>Owner mobile</strong><span>{ownerMobile}</span></div>}
                      {salonMobile && salonMobile !== ownerMobile && <div className="admin-salon-detail"><strong>Salon phone</strong><span>{salonMobile}</span></div>}
                    </div>
                  </div>
                </div>
                {!record.isDeleted && isEditing && (
                  <form className="admin-record-editor" onSubmit={submitEdit}>
                    <div className="admin-editor-grid">
                      <label>Name<input value={draft.name} onChange={(event) => updateDraft('name', event.target.value)} required /></label>
                      <SearchableSelect label="Salon owner" value={draft.ownerId} onChange={(event) => updateDraft('ownerId', event.target.value)} required><option value="">Select owner</option>{customers.filter((customer) => customer.role === 'owner').map((customer) => <option value={customer.id} key={customer.id}>{customer.name}{customer.email ? ` · ${customer.email}` : ''}{customer.uid ? ` · ${customer.uid}` : ''}</option>)}</SearchableSelect>
                      <label>City<input value={draft.city} onChange={(event) => updateDraft('city', event.target.value)} required /></label>
                      <label>Address<input value={draft.address} onChange={(event) => updateDraft('address', event.target.value)} required /></label>
                      <CoordinateFields latitude={draft.lat} longitude={draft.lng} pinCode={draft.pinCode} onChange={updateDraft} onError={setError} currentLocationLabel="◎ Use my current location for the salon" />
                      <label>Phone<input value={draft.phone} onChange={(event) => updateDraft('phone', event.target.value)} /></label>
                      <label>Image URL<input value={draft.image} onChange={(event) => updateDraft('image', event.target.value)} /></label>
                      <label className="admin-check"><input type="checkbox" checked={draft.isActive} onChange={(event) => updateDraft('isActive', event.target.checked)} /> Active (uncheck to block)</label>
                      <label className="admin-check"><input type="checkbox" checked={draft.isApproved} onChange={(event) => updateDraft('isApproved', event.target.checked)} /> Approved for discovery</label>
                      <label className="admin-check"><input type="checkbox" checked={draft.isOpen} onChange={(event) => updateDraft('isOpen', event.target.checked)} /> Open for booking</label>
                    </div>
                    <div className="admin-service-editor"><div className="panel-title-row"><h4>Services &amp; prices</h4><button type="button" className="button button-soft button-small" onClick={() => setDraft((current) => ({ ...current, services: [...current.services, { name: '', category: '', price: '', durationMinutes: 30 }] }))}>+ Add service</button></div>
                      {editServiceList.visibleItems.map((service, index) => <div className="admin-service-row" key={service._id || `new-${index}`}>{[['name','Service'],['category','Category'],['price','Price'],['durationMinutes','Minutes']].map(([key,label]) => <label key={key}>{label}<input type={key === 'price' || key === 'durationMinutes' ? 'number' : 'text'} min={key === 'durationMinutes' ? 5 : 0} value={service[key]} onChange={(event) => updateService(index, key, event.target.value)} required /></label>)}<button type="button" className="text-button danger-text" disabled={draft.services.length === 1} onClick={() => setDraft((current) => ({ ...current, services: current.services.filter((_, itemIndex) => itemIndex !== index) }))}>Remove</button></div>)}
                      <LoadMoreButton shown={editServiceList.visibleItems.length} total={draft.services.length} onClick={editServiceList.loadMore} label="services" />
                    </div>
                    <div className="admin-editor-actions"><button className="button button-primary button-small" disabled={saving}>Save salon</button><button type="button" className="text-button" onClick={() => { setEditingId(''); setDraft(null); }}>Cancel</button></div>
                  </form>
                )}
                {!record.isDeleted && !isEditing && <div className="admin-record-actions admin-salon-actions">
                  {record.ownerId && <button className="button button-soft button-small" onClick={() => startEdit(record)} aria-label="Edit salon" title="Edit salon">Edit</button>}
                  {record.ownerId && <button className="button button-soft button-small" onClick={() => toggleSalonAccess(record)} aria-label={record.isActive ? 'Block salon' : 'Unblock salon'} title={record.isActive ? 'Block salon' : 'Unblock salon'}>{record.isActive ? 'Block' : 'Unblock'}</button>}
                  {record.ownerId?.salonCount > 1 && <button className="button button-delete-action button-small" onClick={() => deleteRecord(record, 'salon')} aria-label="Delete salon" title="Delete salon">Delete salon</button>}
                  {record.ownerId && <button className="button button-delete-action button-small" onClick={() => deleteRecord(record, 'owner')} aria-label="Delete owner account" title="Delete owner account">Delete owner</button>}
                </div>}
              </>}

              {section === 'bookings' && <>
                <div className="admin-record-summary">
                  <div className="admin-booking-summary-main">
                    <strong>{record.userId?.name || record.customerSnapshot?.name || 'Customer'}{record.userId?.isDeleted && <DeletedRecordMarker label="Customer account deleted" />} · {record.salonId?.name || record.salonSnapshot?.name || 'Salon'}{(record.salonId?.isDeleted || record.salonSnapshot?.isDeleted) && <DeletedRecordMarker label="Salon profile deleted" />}</strong>
                    <dl className="admin-booking-details">
                      <div><dt>Email</dt><dd>                      {record.userId?.email || 'No email'}{record.userId?.isDeleted && <DeletedRecordMarker label="Customer account deleted" />}</dd></div>
                      {record.userId?.uid && <div><dt>Customer UID</dt><dd>{record.userId.uid}</dd></div>}
                      {(record.salonId?.ownerId?.uid || record.salonSnapshot?.ownerName) && <div><dt>Salon owner</dt><dd>{record.salonId?.ownerId?.name || record.salonSnapshot?.ownerName}{record.salonId?.ownerId?.uid ? ` · UID: ${record.salonId.ownerId.uid}` : ''}{(record.salonId?.ownerId?.isDeleted || record.salonSnapshot?.ownerDeleted) && <DeletedRecordMarker label="Salon owner account deleted" />}</dd></div>}
                      <div><dt>Services</dt><dd>{(Array.isArray(record.services) ? record.services : []).map((service) => service.name).join(', ') || 'Not recorded'}</dd></div>
                      {record.appointmentDate && <div><dt>Appointment</dt><dd>{formatAppointmentDate(record.appointmentDate)}</dd></div>}
                      {record.paymentMethod === 'upi_manual' && <>
                        <div><dt>UPI advance</dt><dd>{money(record.paymentAmount)}</dd></div>
                        <div><dt>Platform payee</dt><dd>{record.upiPayeeName || 'Not recorded'}</dd></div>
                        <div><dt>UPI reference</dt><dd>{record.upiReference || 'Not submitted'}</dd></div>
                      </>}
                      <div><dt>Services payable at salon</dt><dd>{money(record.total)}</dd></div>
                      <div><dt>Booked</dt><dd>{new Date(record.createdAt).toLocaleString()}</dd></div>
                      <div><dt>Service started</dt><dd>{formatServiceTimestamp(record.startedAt) || '—'}</dd></div>
                      <div><dt>Service ended</dt><dd>{formatServiceTimestamp(record.completedAt) || (record.status === 'in_service' ? 'In progress' : '—')}</dd></div>
                      <div><dt>Booking type</dt><dd>{record.priority === 'express' ? 'Express' : 'Standard'}</dd></div>
                    </dl>
                  </div>
                  <div className="admin-record-badges"><span className={`status-pill status-${record.status || 'unknown'}`}>{bookingStatusLabel(record.status)}</span><span className="status-pill">{paymentStatusLabel(record.paymentStatus, record.status)}</span>{record.deletedForCustomers && <DeletedRecordMarker label="Removed from customer history" />}{record.deletedForSalonOwners && <DeletedRecordMarker label="Removed from salon owner history" />}</div>
                </div>
                <div className="admin-record-actions"><span className="admin-booking-amount">{record.status === 'cancelled' ? `${money(record.paymentAmount)} advance payment cancelled · services ${money(record.total)}` : record.paymentStatus === 'paid' ? `${money(record.paymentAmount)} advance payment received · services ${money(record.total)}` : `${money(record.paymentAmount)} advance payment pending · services ${money(record.total)}`}</span>{record.paymentMethod === 'upi_manual' && record.status === 'pending_payment' && record.paymentStatus === 'pending' && <><button className="button button-primary button-small" onClick={() => confirmUpiPayment(record)}>Confirm payment &amp; slot</button>{record.upiReference ? <button className="button button-soft button-small" onClick={() => rejectUpiPayment(record)}>Reject reference</button> : <button className="button button-soft button-small danger-text" onClick={() => cancelUnreferencedUpiBooking(record)}>Cancel booking</button>}</>}{record.status === 'waiting' && <button className="button button-primary button-small" onClick={() => updateBookingStatus(record, 'in_service')}>Start service</button>}{record.status === 'in_service' && <button className="button button-soft button-small" onClick={() => updateBookingStatus(record, 'completed')}>Complete service</button>}<button className="button button-delete-action button-small" type="button" onClick={() => deleteRecord(record)}>Delete booking</button></div>
              </>}
            </article>
          );
        })}
      </div>
      <div className="admin-pagination">
        {page < pages && <button className="button button-soft button-small" disabled={loading} onClick={() => setPage((current) => current + 1)}>{loading ? <><span className="inline-loading-spinner button-loading-spinner" aria-hidden="true" />Loading…</> : 'Load 10 more'}</button>}
      </div>
      <p className="fine-print admin-safety-note">Deleted accounts are scrubbed and cannot sign in. Transaction and chat history is retained when an account or salon is deleted. Admins may separately remove a booking from one party’s history or permanently erase it for both.</p>
    </section>
  );
}

function AuthDialog({ onClose, onSignedIn, notify }) {
  const [mode, setMode] = useState('login');
  const [accountType, setAccountType] = useState('user');
  const [name, setName] = useState('');
  const [contact, setContact] = useState('');
  const [mobileNumber, setMobileNumber] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [otpDigits, setOtpDigits] = useState(['', '', '', '', '', '']);
  const [sent, setSent] = useState(false);
  const [verified, setVerified] = useState(false);
  const [verificationToken, setVerificationToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const otpInputs = useRef([]);

  const contactBody = { email: contact.trim() };
  const resetVerification = () => {
    setSent(false);
    setVerified(false);
    setVerificationToken('');
    setOtpDigits(['', '', '', '', '', '']);
    setPassword('');
    setConfirmation('');
    setError('');
  };
  const switchMode = (nextMode) => {
    setMode(nextMode);
    setContact('');
    setName('');
    setMobileNumber('');
    resetVerification();
  };

  const sendCode = async () => {
    setBusy(true);
    setError('');
    try {
      const purpose = mode === 'reset' ? 'reset_password' : 'register';
      const result = await api('/api/auth/send-otp', {
        method: 'POST',
        body: JSON.stringify({ ...contactBody, purpose }),
      });
      setSent(true);
      setVerified(false);
      setVerificationToken('');
      setOtpDigits(['', '', '', '', '', '']);
      notify(result.message);
      window.setTimeout(() => otpInputs.current[0]?.focus(), 0);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  };

  const verifyCode = async () => {
    setBusy(true);
    setError('');
    try {
      const purpose = mode === 'reset' ? 'reset_password' : 'register';
      const result = await api('/api/auth/verify-otp', {
        method: 'POST',
        body: JSON.stringify({ ...contactBody, purpose, otp: otpDigits.join('') }),
      });
      setVerified(true);
      setVerificationToken(result.verificationToken);
      setError('');
      notify(result.message);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  };

  const updateOtpDigit = (index, value) => {
    const enteredDigits = value.replace(/\D/g, '');
    if (enteredDigits.length > 1) {
      const digits = Array.from({ length: 6 }, (_, digitIndex) => enteredDigits[digitIndex] || '');
      setOtpDigits(digits);
      otpInputs.current[Math.min(enteredDigits.length, 5)]?.focus();
      setError('');
      return;
    }
    const digit = enteredDigits;
    setOtpDigits((current) => current.map((item, itemIndex) => itemIndex === index ? digit : item));
    setError('');
    if (digit && index < 5) otpInputs.current[index + 1]?.focus();
  };

  const handleOtpPaste = (event) => {
    const pastedDigits = event.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    if (!pastedDigits) return;
    event.preventDefault();
    const digits = Array.from({ length: 6 }, (_, index) => pastedDigits[index] || '');
    setOtpDigits(digits);
    otpInputs.current[Math.min(pastedDigits.length, 5)]?.focus();
  };

  const handleOtpKeyDown = (event, index) => {
    if (event.key === 'Backspace' && !otpDigits[index] && index > 0) {
      otpInputs.current[index - 1]?.focus();
    } else if (event.key === 'ArrowLeft' && index > 0) {
      otpInputs.current[index - 1]?.focus();
    } else if (event.key === 'ArrowRight' && index < 5) {
      otpInputs.current[index + 1]?.focus();
    }
  };

  const submit = async (event) => {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (mode === 'login') {
        const result = await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ ...contactBody, password }),
        });
        onSignedIn(result.user);
        onClose();
        return;
      }
      if (!verified) throw new Error('Verify your contact before continuing.');
      if (password !== confirmation) throw new Error('Passwords do not match.');

      const path = mode === 'reset' ? '/api/auth/reset-password' : '/api/auth/register';
      const body = mode === 'reset'
        ? { ...contactBody, password, verificationToken }
        : { ...contactBody, contactPhone: mobileNumber, name, password, accountType, verificationToken };
      const result = await api(path, { method: 'POST', body: JSON.stringify(body) });
      onSignedIn(result.user);
      onClose();
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-backdrop auth-dialog-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="auth-dialog" role="dialog" aria-modal="true" aria-labelledby="auth-title">
        <button className="icon-button dialog-close close-control" onClick={onClose} aria-label="Close dialog">×</button>
        <span className="eyebrow">SalonFlow account</span>
        <h2 id="auth-title">{mode === 'login' ? 'Welcome back' : mode === 'reset' ? 'Reset your password' : 'Create your account'}</h2>
        <p className="muted">Your next great salon visit starts here.</p>
        <div className="segmented auth-tabs" role="tablist">
          <button type="button" className={mode === 'login' ? 'active' : ''} onClick={() => switchMode('login')}>Sign in</button>
          <button type="button" className={mode === 'register' ? 'active' : ''} onClick={() => switchMode('register')}>Create account</button>
        </div>
        <form className="stack-form" onSubmit={submit}>
          {mode === 'login' ? (
            <>
              <label>Email address
                <input type="email" autoComplete="email" placeholder="you@example.com" value={contact} onChange={(event) => setContact(event.target.value)} required />
              </label>
              <label>Password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
              <button type="button" className="text-button" onClick={() => switchMode('reset')}>Forgot password?</button>
            </>
          ) : !verified ? (
            <>
              <label>Email address
                <input type="email" autoComplete="email" placeholder="you@example.com" value={contact} onChange={(event) => { setContact(event.target.value); resetVerification(); }} required />
              </label>
              {!sent ? (
                <>
              <button type="button" className="button button-primary full-width" onClick={sendCode} disabled={busy || !contact.trim()}>{busy ? 'Sending…' : 'Send OTP'}</button>
                </>
              ) : (
                <>
                  <p className="otp-instruction">Enter the 6-digit code sent to {contact.trim()}.</p>
                  <div className="otp-digit-group" role="group" aria-label="6-digit verification code">
                    {otpDigits.map((digit, index) => (
                      <input
                        key={index}
                        ref={(element) => { otpInputs.current[index] = element; }}
                        type="text"
                        inputMode="numeric"
                        autoComplete={index === 0 ? 'one-time-code' : 'off'}
                        aria-label={`OTP digit ${index + 1}`}
                        maxLength={1}
                        value={digit}
                        onChange={(event) => updateOtpDigit(index, event.target.value)}
                        onKeyDown={(event) => handleOtpKeyDown(event, index)}
                        onPaste={handleOtpPaste}
                        required
                      />
                    ))}
                  </div>
                  <button type="button" className="button button-primary full-width" onClick={verifyCode} disabled={busy || otpDigits.join('').length !== 6}>{busy ? 'Verifying…' : 'Verify OTP'}</button>
                  <button type="button" className="text-button" onClick={sendCode} disabled={busy}>{busy ? 'Please wait…' : 'Resend OTP'}</button>
                </>
              )}
            </>
          ) : (
            <>
              <p className="otp-verified" role="status">✓ Email verified: {contact.trim()}</p>
              <button type="button" className="text-button" onClick={resetVerification}>Change email</button>
              {mode === 'register' && (
                <>
                  <label>Your name<input autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} required maxLength={80} /></label>
                  <SearchableSelect label="Account type" value={accountType} onChange={(event) => setAccountType(event.target.value)}><option value="user">Customer</option><option value="owner">Salon owner</option></SearchableSelect>
                  <label>Mobile number<input type="tel" inputMode="tel" autoComplete="tel" placeholder="+91 98765 43210" value={mobileNumber} onChange={(event) => setMobileNumber(event.target.value)} maxLength={24} required /><small className="profile-field-hint">Required for every account. This number is saved without OTP verification.</small></label>
                </>
              )}
              <label>{mode === 'reset' ? 'New password' : 'Password'}<input type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} required /></label>
              <label>Confirm password<input type="password" autoComplete="new-password" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} required /></label>
            </>
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
          {(mode === 'login' || verified) && <button className="button button-primary full-width" type="submit" disabled={busy}>{busy ? 'Working…' : mode === 'login' ? 'Sign in' : mode === 'reset' ? 'Update password' : 'Create account'}</button>}
        </form>
        <p className="fine-print">{mode === 'login' ? 'Passwords are never sent back to your browser.' : mode === 'register' ? 'Email verification is required. Mobile numbers are required for all accounts and are not OTP-verified.' : 'Passwords are never sent back to your browser. Verification codes expire after five minutes.'}</p>
      </section>
    </div>
  );
}

function MessageComposer({ recipient, onSend, onClose }) {
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setSending(true);
    setError('');
    try {
      await onSend(message);
      setSent(true);
      setMessage('');
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSending(false);
    }
  };

  return (
    <form className="message-composer" onSubmit={submit}>
      <label>Message {recipient}<textarea value={message} onChange={(event) => setMessage(event.target.value)} rows={3} maxLength={2000} required placeholder="Write your message..." /></label>
      {error && <p className="form-error" role="alert">{error}</p>}
      {sent && <p className="profile-success" role="status">Message sent.</p>}
      <div className="message-composer-actions"><button className="button button-primary button-small" type="submit" disabled={sending || !message.trim()}>{sending ? 'Sending…' : 'Send message'}</button><button className="text-button" type="button" onClick={onClose}>Close</button></div>
    </form>
  );
}

const hasExchangedMessages = (conversation) => Array.isArray(conversation.messages) && conversation.messages.length > 0;

const mergeConversations = (current, incoming) => {
  const conversationsById = new Map(current.filter(hasExchangedMessages).map((conversation) => [conversation.id, conversation]));
  for (const conversation of incoming.filter(hasExchangedMessages)) conversationsById.set(conversation.id, conversation);
  return [...conversationsById.values()].sort((first, second) =>
    new Date(second.lastMessageAt || 0).getTime() - new Date(first.lastMessageAt || 0).getTime()
  );
};

const sortMessagesBySentTime = (messages) => [...messages].sort((first, second) =>
  new Date(first.createdAt || 0).getTime() - new Date(second.createdAt || 0).getTime() ||
  String(first.id || first.clientMessageId || '').localeCompare(String(second.id || second.clientMessageId || ''))
);
const MESSAGE_PIN_DURATIONS = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  always: null,
};
const MESSAGE_PIN_DURATION_CHOICES = [
  { value: '1h', label: '1 hour' },
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: 'always', label: 'Always' },
];
const isMessagePinned = (message, now = Date.now()) => {
  if (!message?.pinnedAt) return false;
  const pinnedAt = new Date(message.pinnedAt).getTime();
  if (!Number.isFinite(pinnedAt)) return false;
  if (message.pinnedDuration === 'always') return true;
  const duration = Object.prototype.hasOwnProperty.call(MESSAGE_PIN_DURATIONS, message.pinnedDuration)
    ? MESSAGE_PIN_DURATIONS[message.pinnedDuration]
    : MESSAGE_PIN_DURATIONS['24h'];
  const expiresAt = message.pinnedExpiresAt
    ? new Date(message.pinnedExpiresAt).getTime()
    : pinnedAt + duration;
  return Number.isFinite(expiresAt) && expiresAt > now;
};

function ChatMessageMenuIcon({ name }) {
  const paths = {
    info: <><circle cx="10" cy="10" r="7" /><path d="M10 9v5" /><path d="M10 6h.01" /></>,
    reply: <><path d="m8 5-5 5 5 5" /><path d="M3 10h8a6 6 0 0 1 6 6" /></>,
    copy: <><path d="M7 6V3h10v12h-3" /><rect x="3" y="7" width="11" height="10" rx="1.5" /></>,
    pin: <><path d="M7 3h6l-1 4 3 2v2H5V9l3-2-1-4Z" /><path d="M10 11v6" /></>,
    select: <><rect x="3" y="3" width="14" height="14" rx="2" /><path d="m6 10 2.5 2.5L14 7" /></>,
    edit: <><path d="m4 14-.8 3 3-.8L17 5.4 14.6 3 4 14Z" /><path d="m12.8 4.8 2.4 2.4" /></>,
    delete: <><path d="M4 6h12M8 6V4h4v2M6 6l.8 11h6.4L14 6" /><path d="M8.5 9v5M11.5 9v5" /></>,
  };
  return <svg className="chat-message-menu-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false">{paths[name]}</svg>;
}

function MessagesPage({
  user,
  usingOfflineSession = false,
  initialConversationId,
  onConversationChange,
  onConfirm,
  onOpenAdminChat,
  openingAdminChat = false,
  openingAdminChatLoader = false,
  ownerSalons = [],
  onOwnerBlock,
  onAdminBlock,
}) {
  const isOnline = useOnlineStatus() && !usingOfflineSession;
  const [conversations, setConversations] = useState([]);
  const [conversationId, setConversationId] = useState(initialConversationId || '');
  const [activeConversation, setActiveConversation] = useState(null);
  const [loadingConversation, setLoadingConversation] = useState(Boolean(initialConversationId));
  const [draft, setDraft] = useState('');
  const [replyingTo, setReplyingTo] = useState(null);
  const [messageMenuId, setMessageMenuId] = useState('');
  const [messageInfoId, setMessageInfoId] = useState('');
  const [pinningMessageId, setPinningMessageId] = useState('');
  const [pinDurationMessage, setPinDurationMessage] = useState(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedMessageIds, setSelectedMessageIds] = useState([]);
  const [messageActionNotice, setMessageActionNotice] = useState('');
  const [deletingMessageId, setDeletingMessageId] = useState('');
  const [editingMessageId, setEditingMessageId] = useState('');
  const [editDraft, setEditDraft] = useState('');
  const [savingMessageId, setSavingMessageId] = useState('');
  const [messageClock, setMessageClock] = useState(Date.now);
  const [search, setSearch] = useState('');
  const [recipients, setRecipients] = useState([]);
  const [selectedRecipient, setSelectedRecipient] = useState(null);
  const [inboxLoading, setInboxLoading] = useState(true);
  const [recipientLoading, setRecipientLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [loadingMoreChats, setLoadingMoreChats] = useState(false);
  const [hasMoreConversations, setHasMoreConversations] = useState(false);
  const [participantDetailsOpen, setParticipantDetailsOpen] = useState(false);
  const [showScrollToLatest, setShowScrollToLatest] = useState(false);
  const [error, setError] = useState('');
  const [ownerBlockSalonId, setOwnerBlockSalonId] = useState(ownerSalons[0]?.id || '');
  const inboxRequestRef = useRef(0);
  const conversationRequestRef = useRef(0);
  const loadedConversationPageRef = useRef(1);
  const loadingMoreChatsRef = useRef(false);
  const conversationsRef = useRef([]);
  const conversationIdRef = useRef(conversationId);
  const selectedRecipientRef = useRef(selectedRecipient);
  const activeConversationRef = useRef(activeConversation);
  const chatHistoryRef = useRef(null);
  const messageMenuRef = useRef(null);
  const messageElementsRef = useRef(new Map());
  const messageHighlightRef = useRef(null);
  const messageHighlightTimerRef = useRef(0);
  const swipeStartRef = useRef(null);
  const pendingJumpMessageIdRef = useRef('');
  const chatIsNearBottomRef = useRef(true);
  conversationIdRef.current = conversationId;
  selectedRecipientRef.current = selectedRecipient;
  activeConversationRef.current = activeConversation;

  useEffect(() => {
    const timer = window.setInterval(() => setMessageClock(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    setMessageMenuId('');
    setMessageInfoId('');
    setMessageActionNotice('');
    setSelectionMode(false);
    setSelectedMessageIds([]);
    setParticipantDetailsOpen(false);
    setEditingMessageId('');
    setEditDraft('');
  }, [conversationId]);

  useEffect(() => {
    if (!messageInfoId) return undefined;
    const closeOnEscape = (event) => {
      if (event.key === 'Escape') setMessageInfoId('');
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [messageInfoId]);

  const loadInbox = useCallback(async (quiet = false) => {
    const requestId = quiet ? inboxRequestRef.current : ++inboxRequestRef.current;
    const cacheKey = `messages:inbox:${user.id}`;
    let hasCachedInbox = false;
    if (!quiet) setInboxLoading(true);
    if (!quiet) {
      try {
        const cached = await getOfflineRecord(cacheKey);
        if (requestId !== inboxRequestRef.current) return;
        if (cached && Array.isArray(cached.conversations)) {
          hasCachedInbox = true;
          const cachedConversations = cached.conversations.filter(hasExchangedMessages);
          conversationsRef.current = cachedConversations;
          setConversations(cachedConversations);
          loadedConversationPageRef.current = cached.pagesLoaded || 1;
          setHasMoreConversations(isOnline && loadedConversationPageRef.current < (cached.pages || 1));
          setError('');
          setInboxLoading(false);
        }
      } catch (storageError) {
        console.error('Could not read cached conversations.', storageError);
        if (!isOnline) setError('Saved conversations could not be opened offline.');
      }
    }

    if (!isOnline) {
      if (!quiet && !hasCachedInbox) setError('No saved conversations are available offline. Connect to load them.');
      if (!quiet && requestId === inboxRequestRef.current) setInboxLoading(false);
      return;
    }

    try {
      const result = await api('/api/messages?page=1&limit=10');
      if (requestId === inboxRequestRef.current) {
        const pageConversations = (result.conversations || []).filter(hasExchangedMessages);
        const mergedConversations = quiet
          ? mergeConversations(conversationsRef.current, pageConversations)
          : pageConversations;
        if (quiet) {
          setHasMoreConversations((result.pages || 1) > loadedConversationPageRef.current);
        } else {
          loadedConversationPageRef.current = 1;
          setHasMoreConversations((result.pages || 1) > 1);
        }
        conversationsRef.current = mergedConversations;
        setConversations(mergedConversations);
        await putOfflineRecord(cacheKey, user.id, {
          conversations: mergedConversations,
          pages: result.pages || 1,
          pagesLoaded: loadedConversationPageRef.current,
          cachedAt: Date.now(),
        });
      }
    } catch (requestError) {
      if (requestId === inboxRequestRef.current) {
        if (isTransientNetworkError(requestError) && (hasCachedInbox || conversationsRef.current.length > 0)) {
          setError('Could not refresh conversations. Showing saved copies.');
        } else {
          setError(requestError.message);
        }
      }
    } finally {
      if (requestId === inboxRequestRef.current && !quiet) setInboxLoading(false);
    }
  }, [isOnline, user.id]);

  const loadMoreConversations = async () => {
    if (!isOnline || !hasMoreConversations || loadingMoreChatsRef.current) return;
    loadingMoreChatsRef.current = true;
    setLoadingMoreChats(true);
    setError('');
    const nextPage = loadedConversationPageRef.current + 1;
    try {
      const result = await api(`/api/messages?page=${nextPage}&limit=10`);
      const mergedConversations = mergeConversations(conversationsRef.current, result.conversations || []);
      conversationsRef.current = mergedConversations;
      setConversations(mergedConversations);
      loadedConversationPageRef.current = nextPage;
      setHasMoreConversations(nextPage < (result.pages || 1));
      await putOfflineRecord(`messages:inbox:${user.id}`, user.id, {
        conversations: mergedConversations,
        pages: result.pages || 1,
        pagesLoaded: nextPage,
        cachedAt: Date.now(),
      });
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      loadingMoreChatsRef.current = false;
      setLoadingMoreChats(false);
    }
  };

  const chooseReplyTarget = (message) => {
    if (isDeletedChat) return;
    setMessageMenuId('');
    if (message.pending || message.syncError) {
      setError(message.pending
        ? 'Wait for this message to sync before replying to it.'
        : 'This message was not sent, so it cannot be replied to.');
      return;
    }
    setReplyingTo(message);
    setError('');
  };

  const showMessageInfo = (message) => {
    setMessageMenuId('');
    setMessageInfoId(message.id);
    setError('');
    setMessageActionNotice('');
  };

  const copyMessageTexts = async (messages) => {
    const text = messages.map((message) => message.text).filter(Boolean).join('\n');
    if (!text) {
      setError('There is no message text to copy.');
      return false;
    }
    if (!navigator.clipboard?.writeText) {
      setError('Clipboard access is unavailable in this browser.');
      return false;
    }

    setMessageMenuId('');
    setError('');
    try {
      await navigator.clipboard.writeText(text);
      setMessageActionNotice(messages.length === 1 ? 'Message copied to clipboard.' : 'Selected messages copied to clipboard.');
      return true;
    } catch (copyError) {
      console.error('Could not copy chat messages to the clipboard.', copyError);
      setError('Could not copy the message. Check clipboard permissions and try again.');
      return false;
    }
  };

  const startMessageSelection = (message) => {
    setMessageMenuId('');
    setMessageActionNotice('');
    setSelectionMode(true);
    setSelectedMessageIds([message.id]);
  };

  const toggleSelectedMessage = (messageId) => {
    setMessageActionNotice('');
    setSelectedMessageIds((current) => current.includes(messageId)
      ? current.filter((id) => id !== messageId)
      : [...current, messageId]);
  };

  const cancelMessageSelection = () => {
    setSelectionMode(false);
    setSelectedMessageIds([]);
  };

  const copySelectedMessages = async () => {
    const selectedIds = new Set(selectedMessageIds);
    const selectedMessages = (activeConversationRef.current?.messages || [])
      .filter((message) => selectedIds.has(message.id) && !message.referenceSnapshot);
    if (await copyMessageTexts(selectedMessages)) cancelMessageSelection();
  };

  const setMessagePin = async (message, pinned, duration) => {
    setMessageMenuId('');
    setError('');
    setMessageActionNotice('');
    const currentConversation = activeConversationRef.current;
    const currentMessage = currentConversation?.messages?.find((item) => item.id === message.id) || message;
    if (!isOnline || !currentConversation || currentConversation.id.startsWith('pending:') || currentMessage.pending || currentMessage.syncError) {
      setError('Connect to the internet and wait for this message to sync before pinning it.');
      return;
    }

    setPinningMessageId(message.id);
    try {
      const result = await api(`/api/messages/${currentConversation.id}/${message.id}/pin`, {
        method: 'PATCH',
        body: JSON.stringify(pinned ? { pinned: true, duration } : { pinned: false }),
      });
      const latestConversation = activeConversationRef.current;
      if (!latestConversation || latestConversation.id !== currentConversation.id) return;
      const messages = latestConversation.messages.map((item) => item.id === message.id
        ? {
          ...item,
          pinnedAt: result.pinnedMessage.pinnedAt,
          pinnedBy: result.pinnedMessage.pinnedBy,
          pinnedExpiresAt: result.pinnedMessage.pinnedExpiresAt,
          pinnedDuration: result.pinnedMessage.pinnedDuration,
        }
        : item);
      const updatedConversation = { ...latestConversation, messages };
      activeConversationRef.current = updatedConversation;
      setActiveConversation(updatedConversation);
      try {
        await putOfflineRecord(`messages:conversation:${user.id}:${currentConversation.id}`, user.id, {
          ...updatedConversation,
          cachedAt: Date.now(),
        });
      } catch (storageError) {
        console.error('The pin status was saved, but the cached chat could not be updated.', storageError);
        setError('Message pin updated, but this device could not update its saved chat copy.');
      }
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setPinningMessageId('');
    }
  };

  const handleMessagePinAction = (message) => {
    setMessageMenuId('');
    const currentConversation = activeConversationRef.current;
    const currentMessage = currentConversation?.messages?.find((item) => item.id === message.id) || message;
    if (isMessagePinned(currentMessage, messageClock)) {
      setMessagePin(currentMessage, false);
      return;
    }
    if (!isOnline || !currentConversation || currentConversation.id.startsWith('pending:') || currentMessage.pending || currentMessage.syncError) {
      setError('Connect to the internet and wait for this message to sync before pinning it.');
      return;
    }
    setError('');
    setPinDurationMessage(currentMessage);
  };

  const deleteMessage = async (message) => {
    const confirmed = await onConfirm({
      title: 'Delete this message?',
      message: 'This will permanently delete the message for both people in this conversation. This action cannot be undone.',
      confirmLabel: 'Delete message',
      cancelLabel: 'Keep message',
      danger: true,
    });
    if (!confirmed) return;

    setMessageMenuId('');
    setDeletingMessageId(message.id);
    setError('');
    try {
      const currentConversation = activeConversationRef.current;
      if (!currentConversation) throw new Error('Open the conversation again before deleting this message.');
      if (message.pending || message.syncError) {
        if (!message.clientMessageId) throw new Error('This queued message could not be identified for deletion.');
        await removeQueuedMessage(message.clientMessageId);
      } else {
        if (!isOnline || currentConversation.id.startsWith('pending:')) {
          throw new Error('Connect to the internet before deleting a sent message.');
        }
        await api(`/api/messages/${currentConversation.id}/${message.id}`, { method: 'DELETE' });
      }

      const messages = currentConversation.messages
        .filter((item) => item.id !== message.id)
        .map((item) => item.replyTo?.messageId === message.id ? { ...item, replyTo: null } : item);
      const latestMessage = [...messages].reverse().find((item) => !item.referenceSnapshot);
      const updatedConversation = {
        ...currentConversation,
        messages,
        lastMessage: latestMessage?.text || '',
        lastMessageAt: latestMessage?.createdAt || null,
        lastMessageSenderId: latestMessage?.senderId || '',
        unreadCount: Math.max(0, Number(currentConversation.unreadCount || 0) - (
          message.recipientId === user.id && !message.readAt ? 1 : 0
        )),
      };
      activeConversationRef.current = updatedConversation;
      setActiveConversation(updatedConversation);
      if (replyingTo?.id === message.id) setReplyingTo(null);
      setSelectedMessageIds((current) => current.filter((id) => id !== message.id));

      const deletedUnread = message.recipientId === user.id && !message.readAt ? 1 : 0;
      const updatedConversations = conversationsRef.current.map((conversation) => (
        conversation.id === currentConversation.id
          ? {
            ...conversation,
            lastMessage: updatedConversation.lastMessage,
            lastMessageAt: updatedConversation.lastMessageAt,
            lastMessageSenderId: updatedConversation.lastMessageSenderId,
            unreadCount: Math.max(0, Number(conversation.unreadCount || 0) - deletedUnread),
          }
          : conversation
      )).sort((first, second) =>
        new Date(second.lastMessageAt || 0).getTime() - new Date(first.lastMessageAt || 0).getTime()
      );
      conversationsRef.current = updatedConversations;
      setConversations(updatedConversations);
      try {
        await Promise.all([
          putOfflineRecord(`messages:conversation:${user.id}:${currentConversation.id}`, user.id, {
            ...updatedConversation,
            cachedAt: Date.now(),
          }),
          putOfflineRecord(`messages:inbox:${user.id}`, user.id, {
            conversations: updatedConversations,
            pages: Math.max(loadedConversationPageRef.current, 1),
            pagesLoaded: loadedConversationPageRef.current,
            cachedAt: Date.now(),
          }),
        ]);
      } catch (storageError) {
        console.error('The message was deleted, but the saved chat copy could not be updated.', storageError);
        setError('Message deleted, but this device could not update its saved chat copy.');
      }
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setDeletingMessageId('');
    }
  };

  const canEditMessage = (message, now = messageClock) => {
    const createdAt = new Date(message.createdAt).getTime();
    return message.senderId === user.id &&
      !message.pending &&
      !message.syncError &&
      !message.referenceSnapshot &&
      Number.isFinite(createdAt) &&
      createdAt <= now &&
      now - createdAt <= 5 * 60 * 1000;
  };

  const beginEditMessage = (message) => {
    if (!canEditMessage(message, Date.now())) {
      setMessageMenuId('');
      setError('Messages can only be edited within five minutes of sending.');
      return;
    }
    setMessageMenuId('');
    setEditingMessageId(message.id);
    setEditDraft(message.text);
    setError('');
  };

  const saveEditedMessage = async (event, message) => {
    event.preventDefault();
    const text = editDraft.trim();
    if (!text || savingMessageId) return;
    if (!canEditMessage(message, Date.now())) {
      setEditingMessageId('');
      setError('Messages can only be edited within five minutes of sending.');
      return;
    }
    if (!isOnline || activeConversationRef.current?.id.startsWith('pending:')) {
      setError('Connect to the internet before editing a sent message.');
      return;
    }

    setSavingMessageId(message.id);
    setError('');
    try {
      const currentConversation = activeConversationRef.current;
      if (!currentConversation) throw new Error('Open the conversation again before editing this message.');
      const result = await api(`/api/messages/${currentConversation.id}/${message.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ message: text }),
      });
      const messages = currentConversation.messages.map((item) =>
        item.id === message.id
          ? { ...item, text: result.editedMessage.text, editedAt: result.editedMessage.editedAt }
          : item
      );
      const latestConversationMessage = sortMessagesBySentTime(
        currentConversation.messages.filter((item) => !item.referenceSnapshot)
      ).at(-1);
      const isLatestMessage = latestConversationMessage?.id === message.id;
      const updatedConversation = {
        ...currentConversation,
        messages,
        lastMessage: isLatestMessage
          ? result.editedMessage.text
          : currentConversation.lastMessage,
      };
      activeConversationRef.current = updatedConversation;
      setActiveConversation(updatedConversation);
      const updatedConversations = conversationsRef.current.map((conversation) =>
        conversation.id === currentConversation.id && isLatestMessage
          ? { ...conversation, lastMessage: result.editedMessage.text }
          : conversation
      );
      conversationsRef.current = updatedConversations;
      setConversations(updatedConversations);
      try {
        await Promise.all([
          putOfflineRecord(`messages:conversation:${user.id}:${currentConversation.id}`, user.id, {
            ...updatedConversation,
            cachedAt: Date.now(),
          }),
          putOfflineRecord(`messages:inbox:${user.id}`, user.id, {
            conversations: updatedConversations,
            pages: Math.max(loadedConversationPageRef.current, 1),
            pagesLoaded: loadedConversationPageRef.current,
            cachedAt: Date.now(),
          }),
        ]);
      } catch (storageError) {
        console.error('The message was edited, but the saved chat copy could not be updated.', storageError);
        setError('Message edited, but this device could not update its saved chat copy.');
      }
      setEditingMessageId('');
      setEditDraft('');
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSavingMessageId('');
    }
  };

  const toggleMessageMenu = (event, message) => {
    if (isDeletedChat) return;
    event.stopPropagation();
    if (messageMenuId === message.id) {
      setMessageMenuId('');
      return;
    }
    setMessageMenuId(message.id);
  };

  const beginMessageSwipe = (event, message) => {
    if (isDeletedChat) return;
    if (event.pointerType === 'mouse' || event.target.closest?.('button, a')) return;
    swipeStartRef.current = { id: message.id, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const finishMessageSwipe = (event, message) => {
    if (isDeletedChat) return;
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || start.id !== message.id) return;
    const deltaX = event.clientX - start.x;
    const deltaY = event.clientY - start.y;
    if (Math.abs(deltaX) >= 58 && Math.abs(deltaX) > Math.abs(deltaY) * 1.35) {
      chooseReplyTarget(message);
    }
  };

  const scrollToMessage = (messageId) => {
    const target = messageElementsRef.current.get(messageId);
    const history = chatHistoryRef.current;
    if (!target || !history?.contains(target)) return;
    if (messageHighlightTimerRef.current) window.clearTimeout(messageHighlightTimerRef.current);
    messageHighlightRef.current?.classList.remove('is-reference-highlight');
    messageHighlightRef.current = target;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    messageHighlightTimerRef.current = window.setTimeout(() => {
      if (!target.isConnected || !history.contains(target)) {
        messageHighlightRef.current = null;
        messageHighlightTimerRef.current = 0;
        return;
      }
      const targetBounds = target.getBoundingClientRect();
      const historyBounds = history.getBoundingClientRect();
      target.style.setProperty('--highlight-top', `${targetBounds.top}px`);
      target.style.setProperty('--highlight-left', `${historyBounds.left}px`);
      target.style.setProperty('--highlight-width', `${historyBounds.width}px`);
      target.style.setProperty('--highlight-height', `${targetBounds.height}px`);
      target.classList.remove('is-reference-highlight');
      void target.offsetWidth;
      target.classList.add('is-reference-highlight');
      messageHighlightTimerRef.current = window.setTimeout(() => {
        target.classList.remove('is-reference-highlight');
        if (messageHighlightRef.current === target) messageHighlightRef.current = null;
        messageHighlightTimerRef.current = 0;
      }, 1050);
    }, 450);
  };

  const updateChatScrollPosition = () => {
    const history = chatHistoryRef.current;
    if (!history) return;
    const isNearBottom = history.scrollHeight - history.clientHeight - history.scrollTop <= 72;
    chatIsNearBottomRef.current = isNearBottom;
    setShowScrollToLatest(!isNearBottom);
  };

  const scrollToLatestMessage = () => {
    const history = chatHistoryRef.current;
    if (!history) return;
    chatIsNearBottomRef.current = true;
    history.scrollTo({ top: history.scrollHeight, behavior: 'smooth' });
    setShowScrollToLatest(false);
  };

  const jumpToMessage = (replyTo, referencingMessageId) => {
    if (!replyTo?.messageId) return;
    if (messageElementsRef.current.has(replyTo.messageId)) {
      scrollToMessage(replyTo.messageId);
      return;
    }
    pendingJumpMessageIdRef.current = replyTo.messageId;
    setActiveConversation((current) => {
      if (!current || current.messages.some((message) => message.id === replyTo.messageId)) return current;
      const referencingIndex = current.messages.findIndex((message) => message.id === referencingMessageId);
      const referencedMessage = {
        id: replyTo.messageId,
        senderId: replyTo.senderId,
        recipientId: replyTo.senderId === user.id
          ? String(selectedChatParticipant?._id || selectedChatParticipant?.id || '')
          : user.id,
        text: replyTo.text,
        createdAt: replyTo.createdAt,
        readAt: null,
        referenceSnapshot: true,
      };
      const messages = [...current.messages];
      messages.splice(referencingIndex < 0 ? 0 : referencingIndex, 0, referencedMessage);
      return { ...current, messages };
    });
  };

  useEffect(() => {
    const pendingMessageId = pendingJumpMessageIdRef.current;
    if (!pendingMessageId || !messageElementsRef.current.has(pendingMessageId)) return;
    pendingJumpMessageIdRef.current = '';
    scrollToMessage(pendingMessageId);
  }, [activeConversation?.messages]);

  const loadConversation = useCallback(async (id, quiet = false) => {
    const requestId = ++conversationRequestRef.current;
    if (!id) {
      setActiveConversation(null);
      setLoadingConversation(false);
      return;
    }
    if (!quiet) setLoadingConversation(true);
    const cacheKey = `messages:conversation:${user.id}:${id}`;
    let hasCachedConversation = false;
    if (!quiet || !isOnline) {
      try {
        const cached = await getOfflineRecord(cacheKey);
        if (requestId !== conversationRequestRef.current) return;
        if (cached && Array.isArray(cached.messages)) {
          hasCachedConversation = true;
          let pendingMessages = [];
          try {
            const queuedMessages = await getQueuedMessages(user.id);
            const participantId = String(
              activeConversationRef.current?.id === id
                ? activeConversationRef.current.participant?._id || activeConversationRef.current.participant?.id || ''
                : cached.participant?._id || cached.participant?.id || ''
            );
            pendingMessages = queuedMessages
              .filter((message) => (
                message.conversationId === id ||
                (!message.conversationId && participantId && String(message.recipientId) === participantId)
              ) && message.message)
              .map((message) => message.message);
          } catch (storageError) {
            console.error('Could not read the pending message queue.', storageError);
          }
          const messages = [...cached.messages];
          pendingMessages.forEach((message) => {
            if (!messages.some((item) => item.clientMessageId === message.clientMessageId)) {
              messages.push(message);
            }
          });
          setActiveConversation({ ...cached, messages: sortMessagesBySentTime(messages).slice(-10) });
          setError('');
          if (!isOnline) setLoadingConversation(false);
        }
      } catch (storageError) {
        console.error('Could not read cached conversation.', storageError);
        if (!isOnline) setError('Saved conversation could not be opened offline.');
      }
    }

    if (!isOnline) {
      if (!hasCachedConversation) {
        setError('No saved copy of this conversation is available offline.');
      }
      setLoadingConversation(false);
      return;
    }

    try {
      const result = await api(`/api/messages/${id}`);
      if (requestId !== conversationRequestRef.current) return;
      let mergedConversation = result.conversation;
      try {
        const cached = await getOfflineRecord(cacheKey);
        const localMessages = Array.isArray(cached?.messages)
          ? cached.messages.filter((message) => message.pending || message.syncError)
          : [];
        const serverMessageIds = new Set(result.conversation.messages.map((message) => message.clientMessageId).filter(Boolean));
        const preservedMessages = localMessages.filter((message) =>
          message.clientMessageId && !serverMessageIds.has(message.clientMessageId)
        );
        if (preservedMessages.length) {
          mergedConversation = {
            ...result.conversation,
            messages: sortMessagesBySentTime([...result.conversation.messages, ...preservedMessages]).slice(-10),
          };
        }
      } catch (storageError) {
        console.error('Could not merge saved pending messages into the latest conversation.', storageError);
      }
      setActiveConversation(mergedConversation);
      setError('');
      try {
        await putOfflineRecord(cacheKey, user.id, {
          ...mergedConversation,
          cachedAt: Date.now(),
        });
      } catch (storageError) {
        console.error('Could not save conversation for offline viewing.', storageError);
        setError('Conversation loaded, but could not be saved for offline viewing.');
      }
      await loadInbox(true);
    } catch (requestError) {
      if (requestId === conversationRequestRef.current) {
        if (requestError.message === 'Conversation not found.') {
          setConversationId('');
          onConversationChange('');
          setActiveConversation(null);
          setError('');
          await loadInbox(true);
          return;
        }
        if (isTransientNetworkError(requestError) && hasCachedConversation) {
          setError('Could not refresh this conversation. Showing saved messages.');
        } else {
          setError(requestError.message);
          if (!hasCachedConversation && !quiet) setActiveConversation(null);
        }
      }
    } finally {
      if (requestId === conversationRequestRef.current) {
        setLoadingConversation(false);
      }
    }
  }, [isOnline, loadInbox, onConversationChange, user.id]);

  useEffect(() => {
    loadInbox();
    const timer = window.setInterval(() => {
      if (window.navigator.onLine) loadInbox(true);
    }, 15_000);
    return () => {
      window.clearInterval(timer);
      inboxRequestRef.current += 1;
    };
  }, [loadInbox, user.id]);

  useEffect(() => {
    setConversationId(initialConversationId || '');
  }, [initialConversationId]);

  useEffect(() => {
    pendingJumpMessageIdRef.current = '';
    setReplyingTo(null);
    setPinDurationMessage(null);
  }, [conversationId, selectedRecipient]);

  useLayoutEffect(() => {
    chatIsNearBottomRef.current = true;
    setShowScrollToLatest(false);
    if (chatHistoryRef.current) chatHistoryRef.current.scrollTop = chatHistoryRef.current.scrollHeight;
  }, [conversationId, selectedRecipient]);

  useLayoutEffect(() => {
    const history = chatHistoryRef.current;
    if (!history) return;
    if (chatIsNearBottomRef.current) {
      history.scrollTop = history.scrollHeight;
    } else {
      setShowScrollToLatest(true);
    }
  }, [activeConversation?.messages, conversationId]);

  useLayoutEffect(() => {
    if (!messageMenuId) return undefined;
    const positionMenu = () => {
      const menu = messageMenuRef.current;
      const bubble = menu?.closest('.chat-message-bubble');
      const trigger = bubble?.querySelector('.chat-message-menu-toggle');
      const history = chatHistoryRef.current;
      if (!menu || !trigger || !history) return;

      const triggerBounds = trigger.getBoundingClientRect();
      const historyBounds = history.getBoundingClientRect();
      const viewport = window.visualViewport;
      const viewportTop = viewport?.offsetTop || 0;
      const viewportLeft = viewport?.offsetLeft || 0;
      const viewportBottom = viewportTop + (viewport?.height || window.innerHeight);
      const viewportRight = viewportLeft + (viewport?.width || window.innerWidth);
      const safeTop = Math.max(viewportTop + 8, historyBounds.top + 8);
      const safeBottom = Math.min(viewportBottom - 8, historyBounds.bottom - 8);
      const availableAbove = Math.max(0, triggerBounds.top - safeTop - 4);
      const availableBelow = Math.max(0, safeBottom - triggerBounds.bottom - 4);
      const naturalHeight = menu.scrollHeight;
      const opensAbove = availableBelow < naturalHeight && availableAbove > availableBelow;
      const availableHeight = opensAbove ? availableAbove : availableBelow;
      const maxHeight = Math.max(0, Math.min(naturalHeight, availableHeight));
      menu.style.maxHeight = `${maxHeight}px`;

      const menuBounds = menu.getBoundingClientRect();
      const minLeft = Math.max(viewportLeft + 8, historyBounds.left + 8);
      const maxLeft = Math.max(minLeft, Math.min(
        viewportRight - menuBounds.width - 8,
        historyBounds.right - menuBounds.width - 8
      ));
      const desiredLeft = triggerBounds.right - menuBounds.width;
      const left = Math.min(Math.max(desiredLeft, minLeft), maxLeft);
      const menuHeight = Math.min(menu.scrollHeight, maxHeight);
      const desiredTop = opensAbove
        ? triggerBounds.top - menuHeight - 4
        : triggerBounds.bottom + 4;
      const top = Math.min(Math.max(desiredTop, safeTop), Math.max(safeTop, safeBottom - menuHeight));
      menu.style.top = `${top}px`;
      menu.style.right = 'auto';
      menu.style.left = `${left}px`;
    };

    positionMenu();
    const history = chatHistoryRef.current;
    history?.addEventListener('scroll', positionMenu, { passive: true });
    window.addEventListener('resize', positionMenu);
    window.addEventListener('scroll', positionMenu, true);
    window.visualViewport?.addEventListener('resize', positionMenu);
    window.visualViewport?.addEventListener('scroll', positionMenu);
    return () => {
      history?.removeEventListener('scroll', positionMenu);
      window.removeEventListener('resize', positionMenu);
      window.removeEventListener('scroll', positionMenu, true);
      window.visualViewport?.removeEventListener('resize', positionMenu);
      window.visualViewport?.removeEventListener('scroll', positionMenu);
    };
  }, [messageMenuId]);

  useEffect(() => {
    if (user.isActive !== false) return;
    conversationsRef.current = [];
    setConversations([]);
    loadedConversationPageRef.current = 1;
    setHasMoreConversations(false);
    setConversationId('');
    setSelectedRecipient(null);
    setActiveConversation(null);
    setLoadingConversation(false);
    onConversationChange('');
  }, [user.isActive, onConversationChange]);

  useEffect(() => {
    onConversationChange(conversationId);
    if (conversationId) setSelectedRecipient(null);
    loadConversation(conversationId);
    if (!conversationId) return undefined;
    const timer = window.setInterval(() => loadConversation(conversationId, true), 7_000);
    return () => {
      window.clearInterval(timer);
      conversationRequestRef.current += 1;
    };
  }, [conversationId, loadConversation, onConversationChange]);

  useEffect(() => {
    if (!conversationId || activeConversation?.id !== conversationId) return;
    putOfflineRecord(
      `messages:conversation:${user.id}:${conversationId}`,
      user.id,
      { ...activeConversation, cachedAt: Date.now() }
    ).catch((storageError) => {
      console.error('Could not save conversation for offline viewing.', storageError);
    });
  }, [activeConversation, conversationId, user.id]);

  useEffect(() => {
    const refreshAfterSync = (event) => {
      const { conversationId: syncedConversationId, recipientId } = event.detail || {};
      const currentRecipientId = selectedRecipientRef.current?._id || selectedRecipientRef.current?.id ||
        activeConversationRef.current?.localRecipientId;
      if (syncedConversationId && recipientId && String(currentRecipientId) === String(recipientId)) {
        setSelectedRecipient(null);
        setSearch('');
        setConversationId(syncedConversationId);
        setActiveConversation((current) => current?.localRecipientId === String(recipientId)
          ? { ...current, id: syncedConversationId }
          : current);
      }
      loadInbox(true);
      if (conversationIdRef.current) loadConversation(conversationIdRef.current, true);
    };
    window.addEventListener('salonflow:offline-sync-complete', refreshAfterSync);
    return () => window.removeEventListener('salonflow:offline-sync-complete', refreshAfterSync);
  }, [conversationId, loadConversation, loadInbox]);

  useEffect(() => {
    if (!ownerBlockSalonId && ownerSalons[0]?.id) setOwnerBlockSalonId(ownerSalons[0].id);
  }, [ownerBlockSalonId, ownerSalons]);

  useEffect(() => {
    const trimmedSearch = search.trim();
    if (trimmedSearch.length < 2 || !isOnline) {
      setRecipients([]);
      setRecipientLoading(false);
      return undefined;
    }
    let active = true;
    setRecipientLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const result = await api(`/api/messages/recipients?search=${encodeURIComponent(trimmedSearch)}`);
        if (active) setRecipients(result.recipients || []);
      } catch (requestError) {
        if (active) setError(requestError.message);
      } finally {
        if (active) setRecipientLoading(false);
      }
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [isOnline, search, user.role]);

  const send = async (event) => {
    event.preventDefault();
    if (!draft.trim() || sending) return;
    setSending(true);
    setError('');
    const text = draft.trim();
    const clientMessageId = window.crypto?.randomUUID
      ? window.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const clientCreatedAt = new Date().toISOString();
    const queueCurrentMessage = async () => {
      const currentConversation = conversationId && activeConversation?.id === conversationId
        ? activeConversation
        : null;
      const participant = currentConversation?.participant || selectedRecipient;
      const recipientId = String(participant?._id || participant?.id || '');
      if (!recipientId) throw new Error('Choose a conversation recipient before sending a message.');
      const localConversationId = currentConversation?.id || (
        activeConversation?.localRecipientId === recipientId
          ? activeConversation.id
          : `pending:${recipientId}`
      );
      const conversationSnapshot = currentConversation || (
        activeConversation?.localRecipientId === recipientId
          ? activeConversation
          : { id: localConversationId, localRecipientId: recipientId, participant, messages: [] }
      );
      const localMessage = {
        id: clientMessageId,
        clientMessageId,
        senderId: user.id,
        recipientId,
        text,
        replyTo: replyingTo ? {
          messageId: replyingTo.id,
          senderId: replyingTo.senderId,
          text: replyingTo.text,
          createdAt: replyingTo.createdAt,
        } : null,
        createdAt: clientCreatedAt,
        readAt: null,
        pending: true,
      };
      setActiveConversation((current) => {
        const base = current && current.id === conversationSnapshot.id ? current : conversationSnapshot;
        const messages = sortMessagesBySentTime([...(base.messages || []), localMessage]).slice(-10);
        const latestMessage = messages[messages.length - 1];
        return {
          ...base,
          messages,
          lastMessage: latestMessage?.text || '',
          lastMessageAt: latestMessage?.createdAt || null,
          lastMessageSenderId: latestMessage?.senderId || '',
        };
      });
      try {
        await queueMessage({
          clientMessageId,
          userId: user.id,
          conversationId: currentConversation?.id || '',
          localConversationId,
          recipientId,
          text,
          replyToMessageId: replyingTo?.id || '',
          message: localMessage,
          conversationSnapshot,
          createdAt: Date.parse(clientCreatedAt),
        });
      } catch (queueError) {
        setActiveConversation((current) => {
          if (!current || current.id !== conversationSnapshot.id) return current;
          const messages = current.messages.filter((message) => message.clientMessageId !== clientMessageId);
          const lastMessage = messages[messages.length - 1];
          return {
            ...current,
            messages,
            lastMessage: lastMessage?.text || conversationSnapshot.lastMessage || '',
            lastMessageAt: lastMessage?.createdAt || conversationSnapshot.lastMessageAt || null,
            lastMessageSenderId: lastMessage?.senderId || conversationSnapshot.lastMessageSenderId || '',
          };
        });
        throw queueError;
      }
      const updatedConversations = conversationsRef.current.map((conversation) =>
        conversation.id === currentConversation?.id &&
          new Date(localMessage.createdAt).getTime() >= new Date(conversation.lastMessageAt || 0).getTime()
          ? {
            ...conversation,
            lastMessage: text,
            lastMessageAt: localMessage.createdAt,
            lastMessageSenderId: user.id,
          }
          : conversation
      ).sort((first, second) =>
        new Date(second.lastMessageAt || 0).getTime() - new Date(first.lastMessageAt || 0).getTime()
      );
      if (currentConversation) {
        conversationsRef.current = updatedConversations;
        setConversations(updatedConversations);
        try {
          await putOfflineRecord(`messages:inbox:${user.id}`, user.id, {
            conversations: updatedConversations,
            pages: Math.max(loadedConversationPageRef.current, 1),
            pagesLoaded: loadedConversationPageRef.current,
            cachedAt: Date.now(),
          });
        } catch (storageError) {
          console.error('Could not update the saved conversation list.', storageError);
        }
      }
      setDraft('');
      setReplyingTo(null);
      window.dispatchEvent(new Event('salonflow:offline-message-queued'));
    };

    try {
      await queueCurrentMessage();
    } catch (queueError) {
      setError(queueError.message);
    } finally {
      setSending(false);
    }
  };

  const beginAdminConversation = async () => {
    setError('');
    try {
      const result = await onOpenAdminChat();
      if (result?.conversationId) setConversationId(result.conversationId);
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const selectedChatParticipant = activeConversation?.participant || selectedRecipient;
  const isDeletedChat = user.role !== 'admin' && Boolean(selectedChatParticipant?.isDeleted);
  const mobileNumber = selectedChatParticipant?.contactPhone || selectedChatParticipant?.phone || '';
  const salonContacts = selectedChatParticipant?.salonContacts || [];
  const salonProfiles = selectedChatParticipant?.role === 'owner'
    ? selectedChatParticipant.salonProfiles || []
    : [];
  const salonCallContact = salonContacts.find((contact) => contact.phone);
  const callNumber = mobileNumber || salonCallContact?.phone || '';
  const phoneHref = getTelHref(callNumber);
  const ownerBlockedSalonIds = selectedChatParticipant?.ownerBlockedSalonIds || [];
  const canShowParticipantPhone = user.role === 'admin' ||
    (user.role === 'user' && selectedChatParticipant?.role === 'owner');
  const canOfferCall = (
    user.role === 'admin' ||
    (user.role === 'user' && selectedChatParticipant?.role === 'owner' && !selectedChatParticipant?.isDeleted)
  );
  const isBlockedInSelectedSalon = ownerBlockedSalonIds.includes(ownerBlockSalonId);
  const isOwnerCustomerConversation = user.role === 'owner' && selectedChatParticipant?.role === 'user';
  const messageInfoRecord = (activeConversation?.messages || []).find((message) => message.id === messageInfoId);
  const activePinnedMessages = (activeConversation?.messages || [])
    .filter((message) => isMessagePinned(message, messageClock))
    .sort((first, second) => new Date(second.pinnedAt).getTime() - new Date(first.pinnedAt).getTime());
  const formatMessageInfoTimestamp = (timestamp) => {
    const date = timestamp ? new Date(timestamp) : null;
    return date && Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Not available';
  };

  const changeAdminBlock = async () => {
    if (!selectedChatParticipant || !onAdminBlock) return;
    try {
      const isActive = await onAdminBlock(selectedChatParticipant, selectedChatParticipant.isActive !== false);
      if (isActive === null) return;
      setActiveConversation((current) => current && ({
        ...current,
        participant: { ...current.participant, isActive },
      }));
      setSelectedRecipient((current) => current && ({ ...current, isActive }));
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const changeOwnerBlock = async () => {
    if (!selectedChatParticipant || !ownerBlockSalonId || !onOwnerBlock) return;
    try {
      const blocked = await onOwnerBlock(ownerBlockSalonId, selectedChatParticipant._id, !isBlockedInSelectedSalon);
      if (blocked === null) return;
      const updateBlockedSalons = (participant) => ({
        ...participant,
        ownerBlockedSalonIds: blocked
          ? [...new Set([...(participant.ownerBlockedSalonIds || []), ownerBlockSalonId])]
          : (participant.ownerBlockedSalonIds || []).filter((id) => id !== ownerBlockSalonId),
      });
      setActiveConversation((current) => current && ({
        ...current,
        participant: updateBlockedSalons(current.participant),
      }));
      setSelectedRecipient((current) => current && updateBlockedSalons(current));
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  return (
    <section className="messages-page">
      <div className="messages-page-heading">
        <div><span className="eyebrow">Private one-to-one chats</span><h1>Messages</h1></div>
        {user.role !== 'admin' && <button className="button button-soft button-small" type="button" onClick={beginAdminConversation} disabled={openingAdminChat} aria-busy={openingAdminChat}>{openingAdminChat && openingAdminChatLoader && <span className="inline-loading-spinner button-loading-spinner" aria-hidden="true" />}{openingAdminChat ? 'Opening chat…' : 'Chat with admin'}</button>}
      </div>
      {!isOnline && <p className="muted" role="status">Offline — showing saved chats. Messages sent here will sync when you reconnect; starting a new conversation requires internet.</p>}
      <div className="messages-layout">
        <aside className={`messages-inbox panel-box ${conversationId || selectedRecipient ? 'has-open-chat' : ''}`} aria-label="Your conversations">
          {user.isActive !== false && <div className="messages-recipient-search">
            <label htmlFor="message-recipient">Start a conversation</label>
            <div className="messages-recipient-search-control">
              <input id="message-recipient" value={search} onChange={(event) => { setSearch(event.target.value); setSelectedRecipient(null); }} placeholder={user.role === 'admin' ? 'Search name, UID, email, or mobile' : 'Find a person to message'} />
              {search && <button type="button" className="messages-search-clear" aria-label="Clear search" title="Clear search" onClick={() => {
                setSearch('');
                setRecipients([]);
                setSelectedRecipient(null);
              }}>×</button>}
            </div>
            {recipientLoading && <small className="muted"><span className="inline-loading-spinner button-loading-spinner" aria-hidden="true" />Searching…</small>}
            {!!recipients.length && <div className="messages-recipient-results">{recipients.map((recipient) => {
              const details = user.role === 'admin'
                ? [
                  recipient.uid,
                  recipient.email,
                  recipient.contactPhone || recipient.phone,
                  ...(recipient.salonNames || []).map((salonName) => `Salon: ${salonName}`),
                  ...(recipient.salonContacts || []).map((contact) => `${contact.salonName}: ${contact.phone}`),
                ].filter(Boolean).join(' · ')
                : '';
              return <button type="button" key={recipient._id || recipient.id} onClick={() => {
                setConversationId('');
                setActiveConversation(null);
                setLoadingConversation(false);
                setSelectedRecipient(recipient);
                setRecipients([]);
              }}>
                <strong>{recipient.name}</strong>
                <small>{recipient.role === 'owner' ? 'Salon owner' : 'Customer'}{details ? ` · ${details}` : ''}</small>
              </button>;
            })}</div>}
            {search.trim().length >= 2 && !recipientLoading && !recipients.length && !selectedRecipient && <small className="muted">No matching active accounts.</small>}
            {selectedRecipient && <p className="messages-selected-recipient">New chat with <strong>{selectedRecipient.name}</strong><button className="text-button" type="button" onClick={() => setSelectedRecipient(null)}>Change</button></p>}
          </div>}
          {inboxLoading && <LoadingState className="messages-page-loading-overlay">Loading conversations…</LoadingState>}
          {!inboxLoading && !conversations.length && <p className="muted messages-empty-inbox">Your private conversations will appear here.</p>}
          <div className="messages-conversation-list">
            {conversations.map((conversation) =>             <button type="button" className={`messages-conversation-item ${conversation.id === conversationId ? 'active' : ''}`} key={conversation.id} onClick={() => {
              if (conversation.id === conversationId) return;
              setActiveConversation(null);
              setLoadingConversation(true);
              setSelectedRecipient(null);
              setConversationId(conversation.id);
            }}>
              <span className={`messages-avatar ${conversation.participant?.profileImage ? 'has-image' : ''}`}>{conversation.participant?.profileImage ? <img src={conversation.participant.profileImage} alt="" /> : getInitials(conversation.participant?.name || 'User')}</span>
              <span className="messages-conversation-copy"><strong>{conversation.participant?.name || 'SalonFlow user'}</strong><small>{conversation.lastMessage || 'Open conversation'}</small></span>
              <span className="messages-conversation-meta"><time>{conversation.lastMessageAt ? new Date(conversation.lastMessageAt).toLocaleDateString() : ''}</time>{conversation.unreadCount > 0 && <b className="messages-unread-count">{conversation.unreadCount}</b>}</span>
            </button>)}
          </div>
          {hasMoreConversations && <button type="button" className="messages-load-more" onClick={loadMoreConversations} disabled={loadingMoreChats || !isOnline}>
            {loadingMoreChats ? <><span className="inline-loading-spinner button-loading-spinner" aria-hidden="true" />Loading chats…</> : 'Load 10 more chats'}
          </button>}
          {!hasMoreConversations && conversations.length > 0 && <small className="messages-end-of-inbox">You’re all caught up.</small>}
        </aside>
        <section className="messages-chat panel-box" aria-label="Conversation">
          {!activeConversation && !selectedRecipient && (loadingConversation
            ? <div className="messages-chat-placeholder messages-conversation-loading" role="status" aria-live="polite">
              <span className="messages-loading-art" aria-hidden="true">
                <span className="messages-loading-ring" />
                <span className="messages-loading-bubble"><svg viewBox="0 0 24 24"><path d="M5 6.5h14v10H11l-4.5 3v-3H5z" /><path d="M8.5 10h7M8.5 13h4.5" /></svg></span>
              </span>
              <h2>Opening your conversation</h2>
              <p>Please wait while we load the latest messages.</p>
              <span className="messages-loading-dots" aria-hidden="true"><i /><i /><i /></span>
            </div>
            : <div className="messages-chat-placeholder"><span aria-hidden="true">✉</span><h2>Select a conversation</h2><p className="muted">Only you and the other participant can view these messages. Chats keep the latest 10 messages.</p></div>)}
          {(activeConversation || selectedRecipient) && <div className="messages-chat-content">
            <header className="messages-chat-heading">
              <span className={`messages-avatar ${selectedChatParticipant?.profileImage ? 'has-image' : ''}`}>
                {selectedChatParticipant?.profileImage
                  ? <img src={selectedChatParticipant.profileImage} alt="" />
                  : getInitials(selectedChatParticipant?.name || 'User')}
              </span>
              <div className="messages-chat-person">
                <div className="messages-chat-title">
                  <strong>{selectedChatParticipant?.name || 'SalonFlow user'}</strong>
                  {selectedChatParticipant?.isDeleted && <DeletedRecordMarker label="Account deleted" />}
                  {!isDeletedChat && <div
                    className="messages-profile-details-wrap"
                  onBlur={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget)) setParticipantDetailsOpen(false);
                  }}
                  >
                    <button
                      type="button"
                      className="messages-profile-toggle"
                      aria-label="Show participant details and actions"
                      aria-expanded={participantDetailsOpen}
                      aria-controls="messages-participant-details"
                      title="Participant details and actions"
                      onClick={() => setParticipantDetailsOpen((open) => !open)}
                    >
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
                    </button>
                    {participantDetailsOpen && <div className="messages-profile-popover" id="messages-participant-details" role="region" aria-label="Participant details and actions">
                      <div className="messages-chat-details">
                        <small>Email: {selectedChatParticipant?.email || 'Not available'}</small>
                        {user.role === 'admin' && <small>UID: {selectedChatParticipant?.uid || 'Not available'}</small>}
                        {canShowParticipantPhone && <small>Phone: {callNumber || 'Not available'}</small>}
                        {['admin', 'user'].includes(user.role) && selectedChatParticipant?.salonNames?.length > 0 && <small>Salon: {selectedChatParticipant.salonNames.join(', ')}</small>}
                      </div>
                      <small className="messages-retention-note">Only the latest 10 messages are stored.</small>
                      {(user.role === 'admin' || (['admin', 'user'].includes(user.role) && salonProfiles.length > 0) || (isOwnerCustomerConversation && ownerSalons.length > 0)) && <div className="messages-profile-actions">
                        {user.role === 'admin' && selectedChatParticipant && <button className="messages-action-button" type="button" onClick={changeAdminBlock}>
                          {selectedChatParticipant.isActive === false ? 'Unblock account' : 'Block account'}
                        </button>}
                        {['admin', 'user'].includes(user.role) && salonProfiles.length > 0 && <span className="messages-salon-profile-links">
                          {salonProfiles.map((salon) => <a
                            className="messages-salon-profile-link"
                            href={getSalonProfileUrl(salon.id)}
                            key={salon.id}
                            aria-label={`Book an appointment at ${salon.name}`}
                            title={`Open ${salon.name} booking profile`}
                          >
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10h16v10H4zM3 10l2-6h14l2 6M8 20v-6h4v6M15 14h2" /></svg>
                            <span>{salonProfiles.length === 1 ? 'Book this salon' : `Book ${salon.name}`}</span>
                            <span aria-hidden="true">→</span>
                          </a>)}
                        </span>}
                        {isOwnerCustomerConversation && ownerSalons.length > 0 && <div className="messages-owner-block">
                          <SearchableSelect aria-label="Select salon for customer block" label="Salon" showLabel={false} value={ownerBlockSalonId} onChange={(event) => setOwnerBlockSalonId(event.target.value)}>
                            {ownerSalons.map((salon) => <option value={salon.id} key={salon.id}>{salon.name}</option>)}
                          </SearchableSelect>
                          <button className="messages-action-button" type="button" onClick={changeOwnerBlock}>
                            {isBlockedInSelectedSalon ? 'Unblock at salon' : 'Block at salon'}
                          </button>
                        </div>}
                      </div>}
                    </div>}
                  </div>}
                </div>
              </div>
              <div className="messages-chat-actions">
                {canOfferCall && phoneHref
                  ? <a className="messages-action-icon messages-call-icon" href={phoneHref} aria-label={`Call ${mobileNumber ? selectedChatParticipant.name : salonCallContact?.salonName || selectedChatParticipant.name}`} title={`Call ${mobileNumber ? selectedChatParticipant.name : salonCallContact?.salonName || selectedChatParticipant.name}`}>
                    <PhoneIcon />
                  </a>
                  : <button className="messages-action-icon messages-call-icon" type="button" aria-label="Calling unavailable" title={canOfferCall ? 'No phone number is saved for this account' : 'Calling is unavailable for this conversation'} disabled>
                    <PhoneIcon />
                  </button>}
              </div>
              <button type="button" className="text-button messages-close-chat" aria-label="Close conversation" title="Close conversation" onClick={() => {
                setConversationId('');
                setSelectedRecipient(null);
                setActiveConversation(null);
                setError('');
              }}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
              </button>
            </header>
            {activePinnedMessages.length > 0 && <div className="messages-pinned-strip" role="group" aria-label="Pinned messages">
              {activePinnedMessages.map((message, index) => {
                const pinnedAt = new Date(message.pinnedAt);
                const expiresAt = message.pinnedDuration === 'always'
                  ? null
                  : message.pinnedExpiresAt
                    ? new Date(message.pinnedExpiresAt)
                    : new Date(pinnedAt.getTime() + (MESSAGE_PIN_DURATIONS[message.pinnedDuration] || MESSAGE_PIN_DURATIONS['24h']));
                const durationLabel = MESSAGE_PIN_DURATION_CHOICES.find((choice) => choice.value === message.pinnedDuration)?.label || '24 hours';
                return <button
                  key={message.id}
                  type="button"
                  className="messages-pinned-item"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    scrollToMessage(message.id);
                  }}
                  aria-label={`Jump to pinned message ${index + 1}: ${message.text}`}
                  title={`Jump to pinned message; pinned for ${durationLabel}${expiresAt && Number.isFinite(expiresAt.getTime()) ? `; expires ${expiresAt.toLocaleString()}` : ''}`}
                >
                  <ChatMessageMenuIcon name="pin" />
                  <span><strong>{index === 0 ? 'Pinned message' : `Pinned message ${index + 1}`}</strong><small>{message.text}</small></span>
                  {Number.isFinite(pinnedAt.getTime()) && <time dateTime={pinnedAt.toISOString()}>{pinnedAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>}
                </button>;
              })}
            </div>}
            {isDeletedChat && <p className="deleted-chat-notice" role="status">This account was permanently deleted. Chat history remains available, but messaging, calling, replies, and message actions are disabled.</p>}
            <div className="messages-chat-history-wrap">
              <div
                className="messages-chat-history"
                ref={chatHistoryRef}
                onScroll={updateChatScrollPosition}
                onClick={(event) => {
                  if (!event.target.closest('.chat-message-menu-wrap')) setMessageMenuId('');
                }}
                aria-live="polite"
              >
              {selectionMode && <div className="chat-message-selection-toolbar" role="toolbar" aria-label="Selected message actions">
                <strong>{selectedMessageIds.length} selected</strong>
                <button type="button" onClick={copySelectedMessages} disabled={!selectedMessageIds.length}>
                  <ChatMessageMenuIcon name="copy" />Copy
                </button>
                <button type="button" onClick={cancelMessageSelection}>Cancel</button>
              </div>}
              {messageActionNotice && <p className="chat-message-action-status" role="status">{messageActionNotice}</p>}
              {(activeConversation?.messages || []).map((message, messageIndex, allMessages) => {
                const referencedMessage = message.replyTo
                  ? activeConversation.messages.find((item) => item.id === message.replyTo.messageId)
                  : null;
                const replySenderId = String(message.replyTo?.senderId || referencedMessage?.senderId || '');
                const replyAuthor = replySenderId === String(user.id)
                  ? 'You'
                  : selectedChatParticipant?.name || 'Message';
                const previousMessage = allMessages.slice(0, messageIndex).reverse()
                  .find((item) => !item.referenceSnapshot);
                const hasMessageTail = !message.referenceSnapshot &&
                  (!previousMessage || String(previousMessage.senderId) !== String(message.senderId));
                const status = message.pending ? 'queued' : message.syncError ? 'failed' : message.readAt ? 'read' : message.deliveredAt ? 'delivered' : 'sent';
                const statusLabel = {
                  queued: 'Waiting to send',
                  failed: 'Message not sent',
                  sent: 'Sent',
                  delivered: 'Delivered',
                  read: 'Seen',
                }[status];
                const messageTimestamp = new Date(message.editedAt || message.createdAt);
                return <div
                  key={message.id}
                  id={`chat-message-${message.id}`}
                  ref={(element) => {
                    if (element) messageElementsRef.current.set(message.id, element);
                    else messageElementsRef.current.delete(message.id);
                  }}
                  className={`chat-message ${message.senderId === user.id ? 'sent' : 'received'} ${message.senderId === user.id && message.readAt ? 'is-read' : ''} ${selectedMessageIds.includes(message.id) ? 'is-selected' : ''} ${messageMenuId === message.id ? 'is-menu-open' : ''} ${deletingMessageId === message.id ? 'is-deleting' : ''} ${message.replyTo ? 'has-reply' : ''} ${hasMessageTail ? 'has-message-tail' : ''}`}
                  onPointerDown={(event) => { if (!isDeletedChat) beginMessageSwipe(event, message); }}
                  onPointerUp={(event) => { if (!isDeletedChat) finishMessageSwipe(event, message); }}
                  onPointerCancel={() => { swipeStartRef.current = null; }}
                >
                  <div className={`chat-message-card${message.replyTo ? ' has-reply' : ''}`}>
                    {message.replyTo && <button
                      className="chat-message-quote"
                      type="button"
                      onClick={() => jumpToMessage(message.replyTo, message.id)}
                      aria-label={`Jump to message from ${replyAuthor}`}
                      title="Jump to referenced message"
                    >
                      <strong>{replyAuthor}</strong><span>{message.replyTo.text}</span>
                    </button>}
                    <div className="chat-message-bubble">
                        {editingMessageId === message.id
                          ? <form className="chat-message-edit-form" onSubmit={(event) => saveEditedMessage(event, message)}>
                            <textarea
                              value={editDraft}
                              onChange={(event) => setEditDraft(event.target.value)}
                              maxLength={2000}
                              aria-label="Edit message"
                              autoFocus
                              required
                            />
                            <div>
                              <button type="submit" disabled={savingMessageId === message.id || !editDraft.trim() || !isOnline}>
                                {savingMessageId === message.id ? 'Saving…' : 'Save'}
                              </button>
                              <button type="button" onClick={() => { setEditingMessageId(''); setEditDraft(''); }} disabled={savingMessageId === message.id}>Cancel</button>
                            </div>
                          </form>
                          : <p>{message.text}</p>}
                        {deletingMessageId === message.id && <span className="chat-message-deleting" role="status">
                          <span className="inline-loading-spinner" aria-hidden="true" />Deleting message…
                        </span>}
                        {!message.referenceSnapshot && !isDeletedChat && <div className="chat-message-menu-wrap">
                          <button
                            className="chat-message-menu-toggle"
                            type="button"
                            aria-label="Message options"
                            aria-haspopup="menu"
                            aria-expanded={messageMenuId === message.id}
                            title="Message options"
                            onClick={(event) => toggleMessageMenu(event, message)}
                          >
                            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
                          </button>
                          {messageMenuId === message.id && <div ref={messageMenuRef} className="chat-message-menu" role="menu">
                            {message.senderId === user.id && !message.pending && !message.syncError && <button type="button" role="menuitem" onClick={() => showMessageInfo(message)}>
                              <ChatMessageMenuIcon name="info" />Info
                            </button>}
                            <button type="button" role="menuitem" onClick={() => chooseReplyTarget(message)}>
                              <ChatMessageMenuIcon name="reply" />Reply
                            </button>
                            <button type="button" role="menuitem" onClick={() => copyMessageTexts([message])}>
                              <ChatMessageMenuIcon name="copy" />Copy
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => handleMessagePinAction(message)}
                              disabled={!isOnline || Boolean(pinningMessageId) || message.pending || Boolean(message.syncError)}
                            >
                              <ChatMessageMenuIcon name="pin" />{isMessagePinned(message, messageClock) ? 'Unpin' : 'Pin'}
                            </button>
                            <button type="button" role="menuitem" onClick={() => startMessageSelection(message)}>
                              <ChatMessageMenuIcon name="select" />Select
                            </button>
                            {canEditMessage(message) && <button
                              type="button"
                              role="menuitem"
                              onClick={() => beginEditMessage(message)}
                              disabled={Boolean(savingMessageId) || !isOnline}
                            ><ChatMessageMenuIcon name="edit" />Edit</button>}
                            {message.senderId === user.id && <button
                              type="button"
                              role="menuitem"
                              disabled={Boolean(deletingMessageId)}
                              onClick={() => deleteMessage(message)}
                            ><ChatMessageMenuIcon name="delete" />{deletingMessageId === message.id ? 'Deleting…' : 'Delete'}</button>}
                          </div>}
                      </div>}
                    </div>
                  </div>
                  {message.syncError && <small className="form-error" role="status">Not sent: {message.syncError}</small>}
                  <div className="chat-message-footer">
                    {selectionMode && !message.referenceSnapshot && <button
                      type="button"
                      className="chat-message-select-toggle"
                      aria-label={selectedMessageIds.includes(message.id) ? 'Deselect message' : 'Select message'}
                      aria-pressed={selectedMessageIds.includes(message.id)}
                      onClick={() => toggleSelectedMessage(message.id)}
                    >
                      {selectedMessageIds.includes(message.id) && <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3 3 7-7" /></svg>}
                    </button>}
                    {isMessagePinned(message, messageClock) && <span className="chat-message-pin-indicator" role="img" title="Pinned message" aria-label="Pinned message">
                      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7 3h6l-1 4 3 2v2H5V9l3-2-1-4Z" /><path d="M10 11v6" /></svg>
                    </span>}
                    <time dateTime={messageTimestamp.toISOString()}>{messageTimestamp.toLocaleString()}</time>
                    {message.editedAt && <small className="chat-message-edited" title={`Edited ${messageTimestamp.toLocaleString()}`}>Edited</small>}
                    {message.senderId === user.id && !message.referenceSnapshot && <span className={`chat-message-status is-${status}`} role="img" aria-label={statusLabel} title={statusLabel}>
                      {status === 'queued' ? (
                        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" /></svg>
                      ) : status === 'failed' ? (
                        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" /><path d="M8 4.5v4M8 11.2v.3" /></svg>
                      ) : status === 'delivered' || status === 'read' ? (
                        <svg viewBox="0 0 18 16" aria-hidden="true"><path d="m1.5 8 3.5 3.5 7-7" /><path d="m6.5 8 3.5 3.5 7-7" /></svg>
                      ) : (
                        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3.5 3.5 7-7" /></svg>
                      )}
                    </span>}
                  </div>
                </div>;
              })}
                {!activeConversation?.messages.length && <p className="muted messages-first-note">Start the conversation with a message.</p>}
              </div>
              {showScrollToLatest && <button className="messages-scroll-to-latest" type="button" onClick={scrollToLatestMessage} aria-label="Scroll to latest messages" title="Scroll to latest messages">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
              </button>}
            </div>
            <form className="messages-chat-compose" onSubmit={send}>
              {replyingTo && !isDeletedChat && <div className="messages-reply-preview">
                <span><strong>Replying to {replyingTo.senderId === user.id ? 'your message' : selectedChatParticipant?.name || 'message'}</strong><small>{replyingTo.text}</small></span>
                <button type="button" onClick={() => setReplyingTo(null)} aria-label="Cancel reply" title="Cancel reply">×</button>
              </div>}
              {error && <p className="form-error" role="alert">{error}</p>}
              <textarea value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={2000} rows={2} placeholder={isDeletedChat ? 'Messaging is disabled for this account' : 'Write a message…'} aria-label="Message" required disabled={isDeletedChat} />
              <button className="messages-send-button" type="submit" aria-label="Send message" title="Send message" disabled={isDeletedChat || sending || !draft.trim()} aria-busy={sending}>
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-6-6 6 6-6 6" /></svg>
              </button>
            </form>
          </div>}
          {pinDurationMessage && <div
            className="dialog-backdrop auth-dialog-backdrop"
            role="presentation"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setPinDurationMessage(null);
            }}
          >
            <section className="auth-dialog chat-pin-duration-dialog" role="dialog" aria-modal="true" aria-labelledby="chat-pin-duration-title">
              <h2 id="chat-pin-duration-title">Pin message</h2>
              <p>Choose how long this message stays pinned.</p>
              <fieldset className="chat-pin-duration-options">
                <legend>Choose a duration to pin</legend>
                {MESSAGE_PIN_DURATION_CHOICES.map((choice) => <button
                  key={choice.value}
                  type="button"
                  className="chat-pin-duration-choice"
                  disabled={Boolean(pinningMessageId)}
                  onClick={() => {
                    const message = pinDurationMessage;
                    setPinDurationMessage(null);
                    if (message) setMessagePin(message, true, choice.value);
                  }}
                >{choice.label}</button>)}
              </fieldset>
              <div className="chat-pin-duration-actions">
                <button type="button" className="button button-soft" onClick={() => setPinDurationMessage(null)}>Cancel</button>
              </div>
            </section>
          </div>}
          {messageInfoId && <div
            className="dialog-backdrop auth-dialog-backdrop"
            onClick={(event) => {
              if (event.target === event.currentTarget) setMessageInfoId('');
            }}
          >
            <section className="auth-dialog chat-message-info-dialog" role="dialog" aria-modal="true" aria-labelledby="chat-message-info-title">
              <button className="chat-message-info-close" type="button" aria-label="Close message info" onClick={() => setMessageInfoId('')}>
                <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15" /></svg>
              </button>
              <h2 id="chat-message-info-title">Message info</h2>
              {messageInfoRecord
                ? <>
                  <p className="chat-message-info-preview">{messageInfoRecord.text}</p>
                  <dl className="chat-message-info-list">
                    <div><dt>Sent</dt><dd>{formatMessageInfoTimestamp(messageInfoRecord.createdAt)}</dd></div>
                    <div><dt>Delivered</dt><dd>{messageInfoRecord.deliveredAt ? formatMessageInfoTimestamp(messageInfoRecord.deliveredAt) : 'Not delivered yet'}</dd></div>
                    <div><dt>Seen</dt><dd>{messageInfoRecord.readAt ? formatMessageInfoTimestamp(messageInfoRecord.readAt) : 'Not seen yet'}</dd></div>
                  </dl>
                </>
                : <p role="status">This message is no longer available in the open conversation.</p>}
            </section>
          </div>}
          {error && !activeConversation && !selectedRecipient && <p className="form-error messages-page-error" role="alert">{error}</p>}
        </section>
      </div>
    </section>
  );
}

function NotificationUpiReferenceForm({ bookingId, onSubmit, onCancel, isOnline = true }) {
  const [reference, setReference] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      await onSubmit(bookingId, reference);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSaving(false);
    }
  };

  const cancel = async () => {
    if (!isOnline) return;
    setCancelling(true);
    setError('');
    try {
      await onCancel(bookingId);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setCancelling(false);
    }
  };

  return (
    <form className="notification-upi-reference-form" onSubmit={submit}>
      <label htmlFor={`upi-reference-${bookingId}`}>Enter your UPI payment reference (10–12 digits)
        <input id={`upi-reference-${bookingId}`} value={reference} onChange={(event) => setReference(event.target.value.replace(/\D/g, '').slice(0, 12))} inputMode="numeric" autoComplete="off" pattern="\d{10,12}" minLength={10} maxLength={12} placeholder="10–12 digit reference" required />
      </label>
      <p className="fine-print">Sending the reference does not confirm payment; the administrator must verify it. Only cancel if you have not paid. Any UPI advance already paid is not automatically refundable.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="notification-upi-reference-actions">
        <button className="button button-primary button-small" type="submit" disabled={!isOnline || saving || cancelling || reference.length < 10}>{saving ? 'Sending…' : 'Send reference'}</button>
        <button className="button button-soft button-small notification-cancel-booking" type="button" onClick={cancel} disabled={!isOnline || saving || cancelling}>{cancelling ? 'Cancelling…' : 'Cancel booking'}</button>
      </div>
    </form>
  );
}

async function syncDevicePushSubscription({ requestPermission = false } = {}) {
  const supported = window.isSecureContext &&
    'Notification' in window &&
    'PushManager' in window &&
    'serviceWorker' in navigator;
  if (!supported) return 'unsupported';

  let permission = Notification.permission;
  let config;
  if (requestPermission) {
    const permissionRequest = Notification.requestPermission();
    const configRequest = api('/api/push/config');
    [permission, config] = await Promise.all([permissionRequest, configRequest]);
  } else {
    if (permission === 'denied') return 'denied';
    config = await api('/api/push/config');
  }

  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'available';
  if (!config.enabled || !config.publicKey) return 'not-configured';

  const registration = await navigator.serviceWorker.register('/service-worker.js');
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription && !requestPermission) return 'available';
  if (!subscription) {
    const encodedKey = config.publicKey.replace(/-/g, '+').replace(/_/g, '/');
    const applicationServerKey = Uint8Array.from(
      atob(encodedKey.padEnd(Math.ceil(encodedKey.length / 4) * 4, '=')),
      (character) => character.charCodeAt(0)
    );
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    });
  }

  const currentStatus = await api(`/api/push/status?endpoint=${encodeURIComponent(subscription.endpoint)}`);
  if (!currentStatus.subscribed) {
    await api('/api/push/subscriptions', {
      method: 'POST',
      body: JSON.stringify(subscription.toJSON()),
    });
  }
  return 'enabled';
}

function DevicePushSettings({ isOnline, usingOfflineSession }) {
  const [status, setStatus] = useState('checking');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const supported = window.isSecureContext &&
    'Notification' in window &&
    'PushManager' in window &&
    'serviceWorker' in navigator;

  const registerExistingSubscription = useCallback(async () => {
    if (!supported) {
      setStatus('unsupported');
      return;
    }
    if (!isOnline || usingOfflineSession) {
      setStatus('offline');
      return;
    }
    try {
      setStatus(await syncDevicePushSubscription());
    } catch (requestError) {
      setStatus('error');
      setMessage(requestError.message);
    }
  }, [isOnline, supported, usingOfflineSession]);

  useEffect(() => {
    registerExistingSubscription();
  }, [registerExistingSubscription]);

  const enable = async () => {
    setBusy(true);
    setMessage('');
    try {
      const nextStatus = await syncDevicePushSubscription({ requestPermission: true });
      setStatus(nextStatus);
      if (nextStatus === 'enabled') setMessage('Device notifications are on for this account on this device.');
    } catch (requestError) {
      setStatus('error');
      setMessage(requestError.message || 'Could not enable device notifications.');
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    setMessage('');
    try {
      const registration = await navigator.serviceWorker.getRegistration('/');
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        await api('/api/push/subscriptions', {
          method: 'DELETE',
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        });
        await subscription.unsubscribe();
      }
      setStatus('available');
      setMessage('Device notifications are off on this device.');
    } catch (requestError) {
      setStatus('error');
      setMessage(requestError.message || 'Could not disable device notifications.');
    } finally {
      setBusy(false);
    }
  };

  const copy = {
    checking: ['Checking device support…', 'muted'],
    enabled: ['Device notifications are enabled on this device.', 'push-enabled'],
    available: ['Get new account alerts as device notifications.', 'muted'],
    offline: ['Reconnect to manage device notifications.', 'muted'],
    unsupported: ['This browser or connection does not support web push. Use HTTPS and a supported browser.', 'muted'],
    denied: ['Notifications are blocked in browser settings. Allow them for SalonFlow there, then try again.', 'form-error'],
    'not-configured': ['The server needs its free VAPID push keys configured before devices can subscribe.', 'form-error'],
    error: [message || 'Device notification settings could not be loaded.', 'form-error'],
  }[status];
  const canEnable = ['available', 'offline', 'error'].includes(status) && isOnline && !usingOfflineSession;

  return (
    <section className="device-push-panel" aria-label="Device notification settings">
      <span className="device-push-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></svg>
      </span>
      <div className="device-push-copy">
        <strong>Device notifications</strong>
        <p className={copy[1]} role={['form-error', 'push-enabled'].includes(copy[1]) ? 'status' : undefined}>{copy[0]}</p>
        {message && status !== 'error' && <small role="status">{message}</small>}
      </div>
      {status === 'enabled'
        ? <button className="button button-soft button-small" type="button" onClick={disable} disabled={busy || !isOnline}>{busy ? 'Saving…' : 'Turn off'}</button>
        : <button className="button button-primary button-small" type="button" onClick={enable} disabled={busy || !canEnable || ['checking', 'unsupported', 'denied', 'not-configured'].includes(status)}>{busy ? 'Enabling…' : status === 'error' ? 'Retry' : 'Enable'}</button>}
    </section>
  );
}

function DevicePushPrompt({ userId, isOnline, isReady, usingOfflineSession }) {
  const [status, setStatus] = useState('checking');
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const busyRef = useRef(false);

  const checkStatus = useCallback(async () => {
    if (busyRef.current) return;
    if (!userId || !isReady) {
      setStatus('idle');
      return;
    }
    if (!isOnline || usingOfflineSession) {
      setStatus('offline');
      return;
    }
    setStatus('checking');
    setErrorMessage('');
    try {
      setStatus(await syncDevicePushSubscription());
    } catch (requestError) {
      setErrorMessage(requestError.message || 'Device notification status could not be checked.');
      setStatus('error');
    }
  }, [isOnline, isReady, userId, usingOfflineSession]);

  useEffect(() => {
    setDismissed(false);
    checkStatus();
  }, [checkStatus]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') checkStatus();
    };
    window.addEventListener('focus', checkStatus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('focus', checkStatus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [checkStatus]);

  const enable = async () => {
    busyRef.current = true;
    setBusy(true);
    setErrorMessage('');
    try {
      setStatus(await syncDevicePushSubscription({ requestPermission: true }));
    } catch (requestError) {
      setErrorMessage(requestError.message || 'Device notifications could not be enabled.');
      setStatus('error');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (
    !userId ||
    !isReady ||
    !isOnline ||
    usingOfflineSession ||
    dismissed ||
    !['available', 'denied', 'unsupported', 'not-configured', 'error'].includes(status)
  ) return null;

  const content = {
    available: {
      title: 'Turn on SalonFlow notifications',
      message: 'Get booking updates and important account alerts on this device. Your browser will ask you to allow notifications.',
    },
    denied: {
      title: 'Notifications are blocked',
      message: 'Allow notifications for SalonFlow in your browser or device site settings, then choose Check again.',
    },
    unsupported: {
      title: 'Notifications aren’t available here',
      message: 'Use a supported browser and a secure HTTPS connection to receive device notifications.',
    },
    'not-configured': {
      title: 'Notifications aren’t ready yet',
      message: 'Device notifications are not configured on the SalonFlow server yet. Please try again later.',
    },
    error: {
      title: 'Could not check notifications',
      message: errorMessage || 'Please check your connection and try again.',
    },
  }[status];

  return (
    <div className="dialog-backdrop device-push-prompt-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) setDismissed(true);
    }}>
      <section className="auth-dialog device-push-prompt" role="dialog" aria-modal="true" aria-labelledby="device-push-prompt-title" aria-describedby="device-push-prompt-message">
        <span className="device-push-prompt-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></svg>
        </span>
        <h2 id="device-push-prompt-title">{content.title}</h2>
        <p id="device-push-prompt-message">{content.message}</p>
        {status === 'denied' && <p className="device-push-prompt-help">In your browser’s site settings, change Notifications to Allow, return here, and check again.</p>}
        {status === 'error' && <p className="device-push-prompt-help" role="status">{errorMessage}</p>}
        <div className="device-push-prompt-actions">
          {status === 'available' && <button className="button button-primary" type="button" onClick={enable} disabled={busy} autoFocus>
            {busy ? 'Enabling…' : 'Enable notifications'}
          </button>}
          {['denied', 'error'].includes(status) && <button className="button button-primary" type="button" onClick={checkStatus} disabled={busy} autoFocus>
            {busy ? 'Checking…' : 'Check again'}
          </button>}
          <button className="button button-soft" type="button" onClick={() => setDismissed(true)}>{status === 'available' ? 'Not now' : 'Close'}</button>
        </div>
      </section>
    </div>
  );
}

function NotificationsPage({
  userId,
  usingOfflineSession = false,
  onUnreadChange,
  isAdmin,
  isCustomer,
  onOpenBooking,
  onSubmitUpiReference,
  onCancelBooking,
}) {
  const isOnline = useOnlineStatus() && !usingOfflineSession;
  const [notifications, setNotifications] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const [unreadCount, setUnreadCount] = useState(0);
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState(null);
  const [view, setView] = useState('all');
  const [focusNotificationId, setFocusNotificationId] = useState('');
  const [highlightedNotificationId, setHighlightedNotificationId] = useState('');
  const [pendingStarIds, setPendingStarIds] = useState(() => new Set());
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const showMarkAllReadLoader = useDelayedLoader(markingAllRead);
  const notificationRequestRef = useRef(0);

  const loadNotifications = useCallback(async (requestedPage = page) => {
    const requestId = ++notificationRequestRef.current;
    const cacheKey = `notifications:${userId}:${view}:${isAdmin ? requestedPage : 1}`;
    let hasCachedNotifications = false;
    try {
      const cached = await getOfflineRecord(cacheKey);
      if (requestId !== notificationRequestRef.current) return;
      if (cached && Array.isArray(cached.notifications)) {
        hasCachedNotifications = true;
        setNotifications(cached.notifications);
        setUnreadCount(cached.unreadCount || 0);
        setPagination(cached.pagination || null);
        onUnreadChange(cached.unreadCount || 0);
        setError('');
        setLoading(false);
      }
    } catch (storageError) {
      console.error('Could not read cached notifications.', storageError);
      if (!isOnline) setError('Saved notifications could not be opened offline.');
    }

    if (!isOnline) {
      if (!hasCachedNotifications) setError('No saved notifications are available offline. Connect to load them.');
      if (requestId === notificationRequestRef.current) setLoading(false);
      return;
    }

    try {
      const query = isAdmin
        ? `?page=${requestedPage}&limit=20${view === 'starred' ? '&view=starred' : ''}`
        : '';
      const result = await api(`/api/notifications${query}`);
      if (requestId !== notificationRequestRef.current) return;
      setNotifications(result.notifications || []);
      setUnreadCount(result.unreadCount || 0);
      setPagination(result.pagination || null);
      if (result.pagination?.page && result.pagination.page !== page) setPage(result.pagination.page);
      onUnreadChange(result.unreadCount || 0);
      try {
        await putOfflineRecord(cacheKey, userId, {
          notifications: result.notifications || [],
          unreadCount: result.unreadCount || 0,
          pagination: result.pagination || null,
          cachedAt: Date.now(),
        });
      } catch (storageError) {
        console.error('Could not save notifications for offline viewing.', storageError);
        setError('Notifications loaded, but could not be saved for offline viewing.');
      }
    } catch (requestError) {
      if (requestId === notificationRequestRef.current) {
        if (isTransientNetworkError(requestError) && hasCachedNotifications) {
          setError('Could not refresh notifications. Showing saved copies.');
        } else {
          setError(requestError.message);
        }
      }
    } finally {
      if (requestId === notificationRequestRef.current) setLoading(false);
    }
  }, [isAdmin, isOnline, onUnreadChange, page, userId, view]);

  useEffect(() => {
    loadNotifications(page);
    const timer = window.setInterval(() => {
      if (window.navigator.onLine) loadNotifications();
    }, 20_000);
    return () => {
      window.clearInterval(timer);
      notificationRequestRef.current += 1;
    };
  }, [loadNotifications, page]);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return undefined;
    const handleServiceWorkerMessage = (event) => {
      if (event.data?.type === 'salonflow:refresh-navigation-badges') {
        loadNotifications();
      }
    };
    navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage);
    return () => navigator.serviceWorker.removeEventListener('message', handleServiceWorkerMessage);
  }, [loadNotifications]);

  useEffect(() => {
    if (!focusNotificationId || loading || view !== 'all') return undefined;
    const target = document.getElementById(`notification-${focusNotificationId}`);
    if (!target) return undefined;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.focus({ preventScroll: true });
    setHighlightedNotificationId(focusNotificationId);
    setFocusNotificationId('');
    return undefined;
  }, [focusNotificationId, loading, notifications, view]);

  useEffect(() => {
    if (!highlightedNotificationId) return undefined;
    const timer = window.setTimeout(() => setHighlightedNotificationId(''), 1050);
    return () => window.clearTimeout(timer);
  }, [highlightedNotificationId]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const markRead = async (notificationId) => {
    if (!isOnline) return;
    try {
      await api(`/api/notifications/${notificationId}/read`, { method: 'PATCH' });
      await loadNotifications();
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const markAllRead = async () => {
    if (!isOnline || markingAllRead) return;
    setMarkingAllRead(true);
    try {
      await api('/api/notifications/read-all', { method: 'PATCH' });
      await loadNotifications();
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setMarkingAllRead(false);
    }
  };

  const toggleStar = async (notification) => {
    if (!isOnline || pendingStarIds.has(notification.id)) return;
    setPendingStarIds((current) => new Set(current).add(notification.id));
    try {
      await api(`/api/notifications/${notification.id}/star`, {
        method: 'PATCH',
        body: JSON.stringify({ starred: !notification.starredAt }),
      });
      await loadNotifications(page);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setPendingStarIds((current) => {
        const next = new Set(current);
        next.delete(notification.id);
        return next;
      });
    }
  };

  const openGeneralNotification = async (notification) => {
    if (!isOnline) return;
    try {
      const result = await api(`/api/notifications/${notification.id}/position?limit=20`);
      setLoading(true);
      setNotifications([]);
      setPagination(null);
      setView('all');
      setPage(result.page);
      setFocusNotificationId(notification.id);
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const changeView = (nextView) => {
    setLoading(true);
    setNotifications([]);
    setPagination(null);
    setPage(1);
    setView(nextView);
  };

  const openBookingNotification = (notification) => {
    if (!isOnline || !notification.bookingId || !onOpenBooking) return;
    if (!notification.readAt) markRead(notification.id);
    onOpenBooking(notification.bookingId);
  };

  const submitBookingReference = async (bookingId, reference) => {
    await onSubmitUpiReference(bookingId, reference);
    await loadNotifications();
  };

  const cancelBookingFromNotification = async (bookingId) => {
    const cancelled = await onCancelBooking(bookingId);
    if (!cancelled) throw new Error('The booking could not be cancelled. Please try again.');
    await loadNotifications();
  };

  return (
    <section className="notifications-page">
      <div className="messages-page-heading"><div><span className="eyebrow">Account updates</span><h1>Notifications</h1></div>{unreadCount > 0 && <button className="button button-soft button-small" type="button" onClick={markAllRead} disabled={!isOnline || markingAllRead} aria-busy={markingAllRead}>{markingAllRead && showMarkAllReadLoader && <span className="inline-loading-spinner button-loading-spinner" aria-hidden="true" />}{markingAllRead ? 'Marking read…' : 'Mark all read'}</button>}</div>
      <DevicePushSettings isOnline={isOnline} usingOfflineSession={usingOfflineSession} />
      {isAdmin && <div className="notification-tabs" role="tablist" aria-label="Notification lists">
        <button type="button" role="tab" aria-selected={view === 'all'} className={view === 'all' ? 'active' : ''} onClick={() => changeView('all')}>All notifications</button>
        <button type="button" role="tab" aria-selected={view === 'starred'} className={view === 'starred' ? 'active' : ''} onClick={() => changeView('starred')}><span aria-hidden="true">★</span> Starred</button>
      </div>}
      {!isOnline && <p className="muted" role="status">Offline — showing previously saved notifications. New updates load when you reconnect; notification actions need internet.</p>}
      {error && <div className="alert" role="alert">{error}</div>}
      {loading && <LoadingState className="notifications-loading">Loading notifications…</LoadingState>}
      {!loading && !notifications.length && !error && <div className="panel-box profile-empty"><h3>{view === 'starred' ? 'No starred notifications' : 'You’re all caught up'}</h3><p className="muted">{view === 'starred' ? 'Star an admin notification to keep it easy to find.' : 'Important booking updates will appear here.'}</p></div>}
      <div className="notifications-list">{notifications.map((notification) => {
        const details = notification.details || {};
        const createdAt = new Date(notification.createdAt).getTime();
        const notificationDate = Number.isFinite(createdAt) ? new Date(createdAt) : null;
        const notificationTimestamp = notificationDate
          ? notificationDate.toLocaleString(undefined, { day: '2-digit', month: 'short', year: '2-digit', hour: 'numeric', minute: '2-digit' })
          : 'Date unavailable';
        const notificationTitle = notification.type === 'booking_created'
          ? 'New booking'
          : notification.type === 'upi_reference_submitted'
            ? 'UPI reference submitted'
            : notification.title;
        const elapsedSeconds = Number.isFinite(createdAt) ? Math.max(0, Math.floor((now - createdAt) / 1000)) : 0;
        const remainingSeconds = Number.isFinite(details.estimatedWaitMinutes)
          ? Math.max(0, Math.ceil(details.estimatedWaitMinutes * 60 - elapsedSeconds))
          : null;
        return <article
          id={`notification-${notification.id}`}
          tabIndex={-1}
          className={`notification-card panel-box ${notification.type === 'upi_reference_submitted' ? 'upi-reference-submitted' : ''} ${notification.readAt ? '' : 'unread'} ${highlightedNotificationId === notification.id ? 'reference-target' : ''}`}
          key={notification.id}
        >
          <span className="notification-icon" aria-hidden="true">◷</span>
          <div className="notification-card-content">
            <div className="notification-title-row">
              <h2>{notificationTitle}</h2>
              <div className="notification-title-actions">
                {isAdmin && <button
                  className={`notification-star-button ${notification.starredAt ? 'is-starred' : ''}`}
                  type="button"
                  disabled={!isOnline || pendingStarIds.has(notification.id)}
                  aria-label={notification.starredAt ? 'Remove notification from starred' : 'Star notification'}
                  aria-pressed={Boolean(notification.starredAt)}
                  title={notification.starredAt ? 'Unstar notification' : 'Star notification'}
                  onClick={() => toggleStar(notification)}
                >{notification.starredAt ? '★' : '☆'}</button>}
                {isAdmin && ['booking_created', 'upi_reference_submitted'].includes(notification.type) && notification.bookingId && <button className="notification-open-booking" type="button" onClick={() => openBookingNotification(notification)} disabled={!isOnline} aria-label="Open booking in admin management" title="Open booking">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 5l7 7-7 7" /></svg>
                </button>}
              </div>
            </div>
            <p>{getNotificationPanelMessage(notification, isAdmin)}</p>
            {(details.customerName || (isAdmin && details.customerUid) || details.upiReference || Number.isFinite(details.paymentAmount) || details.salonName || details.services?.length || Number.isFinite(details.total) || remainingSeconds !== null) && <div className="notification-details">
              {(details.customerName || Number.isFinite(details.total) || Number.isFinite(details.paymentAmount)) && <div className="notification-details-summary">
                {details.customerName && <span><strong>Customer</strong>{details.customerName}</span>}
                {Number.isFinite(details.total) && <span><strong>Total</strong>{money(details.total)}</span>}
                {Number.isFinite(details.paymentAmount) && <span><strong>UPI advance</strong>{money(details.paymentAmount)}</span>}
              </div>}
              {(isAdmin && details.customerUid || details.salonName || details.services?.length || details.upiReference || Number.isFinite(details.queuePosition) || remainingSeconds !== null || details.salonEmail || details.salonPhone) && <div className="notification-details-expanded">
                {isAdmin && details.customerUid && <span><strong>Customer UID</strong>{details.customerUid}</span>}
                {details.salonName && <span><strong>Salon</strong>{details.salonName}{[details.salonAddress, details.salonCity].filter(Boolean).join(', ') && <small>{[details.salonAddress, details.salonCity].filter(Boolean).join(', ')}</small>}</span>}
                {!!details.services?.length && <span><strong>Services</strong>{details.services.map((service) => `${service.name}${Number.isFinite(service.price) ? ` · ${money(service.price)}` : ''}${Number.isFinite(service.durationMinutes) ? ` · ${service.durationMinutes} min` : ''}`).join(' · ')}</span>}
                {details.upiReference && <span><strong>UPI reference</strong>{details.upiReference}</span>}
                {Number.isFinite(details.queuePosition) && <span><strong>Queue</strong>Position {details.queuePosition} · {details.peopleAhead || 0} {details.peopleAhead === 1 ? 'person' : 'people'} ahead</span>}
                {remainingSeconds !== null && <span className="notification-countdown"><strong>Wait estimate</strong><b>{formatClockDuration(remainingSeconds)}</b></span>}
                {(details.salonEmail || details.salonPhone) && <span><strong>Owner contact</strong><span className="notification-contact">{details.salonEmail && <a href={`mailto:${details.salonEmail}`}>{details.salonEmail}</a>}{details.salonPhone && <a href={`tel:${details.salonPhone}`}>{details.salonPhone}</a>}</span></span>}
              </div>}
            </div>}
            <div className="notification-card-footer">
              <time dateTime={notificationDate?.toISOString()} title={notificationDate?.toLocaleString()}>{notificationTimestamp}</time>
              {details.mapUrl && <a className="button button-soft button-small" href={details.mapUrl} target="_blank" rel="noopener noreferrer">Locate on map</a>}
              {isAdmin && view === 'starred' && notification.starredAt && <button className="button button-soft button-small notification-reference-link" type="button" onClick={() => openGeneralNotification(notification)} disabled={!isOnline} aria-label="Go to this notification in all notifications" title="Find in all notifications"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 5l7 7-7 7" /></svg></button>}
            </div>
            {isCustomer && notification.type === 'upi_reference_required' && notification.bookingId && <NotificationUpiReferenceForm bookingId={notification.bookingId} onSubmit={submitBookingReference} onCancel={cancelBookingFromNotification} isOnline={isOnline} />}
          </div>
          {!notification.readAt && <button className="text-button" type="button" onClick={() => markRead(notification.id)} disabled={!isOnline}>Mark read</button>}
        </article>;
      })}</div>
      {isAdmin && pagination?.pages > 1 && <div className="notification-pagination">
        <button className="button button-soft button-small" type="button" disabled={!pagination.hasPreviousPage || loading} onClick={() => setPage((current) => Math.max(1, current - 1))}>Previous</button>
        <span>Page {pagination.page} of {pagination.pages} · {pagination.total} {view === 'starred' ? 'starred' : 'notifications'}</span>
        <button className="button button-soft button-small" type="button" disabled={!pagination.hasNextPage || loading} onClick={() => setPage((current) => current + 1)}>Next</button>
      </div>}
    </section>
  );
}

function SettingsPage({ settings, storageError, onChange, onReset, onBack }) {
  const setSetting = (key) => (event) => onChange(key, event.target.checked);
  const setSystemTheme = (event) => {
    const theme = event.target.checked
      ? 'system'
      : (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'night' : 'day');
    onChange('theme', theme);
  };
  return (
    <section className="settings-page">
      <header className="settings-page-heading">
        <button className="button button-soft button-small settings-back-button" type="button" onClick={onBack}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5m7 7-7-7 7-7" /></svg>
          Account
        </button>
        <div><h1>Settings</h1><p>Personalize how the app looks and feels on this device.</p></div>
      </header>

      {storageError && <p className="settings-storage-message" role="status">{storageError}</p>}

      <div className="settings-grid">
        <section className="panel-box settings-panel settings-appearance-panel">
          <div className="settings-panel-heading"><div><h2>Appearance</h2><p>Choose your atmosphere and accent.</p></div></div>
          <div className="settings-field">
            <h3>Theme mode</h3>
            <div className="settings-theme-choices" role="group" aria-label="Theme mode">
              <button className={`settings-theme-choice ${settings.theme === 'day' ? 'selected' : ''}`} type="button" aria-pressed={settings.theme === 'day'} onClick={() => onChange('theme', 'day')}>
                <span className="settings-theme-symbol day-symbol" aria-hidden="true">☀</span><span><strong>Day</strong><small>Bright and airy</small></span>
              </button>
              <button className={`settings-theme-choice ${settings.theme === 'night' ? 'selected' : ''}`} type="button" aria-pressed={settings.theme === 'night'} onClick={() => onChange('theme', 'night')}>
                <span className="settings-theme-symbol night-symbol" aria-hidden="true">☾</span><span><strong>Night</strong><small>Soft on the eyes</small></span>
              </button>
            </div>
            <label className="settings-toggle settings-system-theme-toggle">
              <span className="settings-toggle-copy"><strong>Follow device appearance</strong><small>Switch between Day and Night when your device theme changes.</small></span>
              <input type="checkbox" checked={settings.theme === 'system'} onChange={setSystemTheme} />
              <span className="settings-switch" aria-hidden="true" />
            </label>
          </div>
          <div className="settings-field">
            <h3>Accent color</h3>
            <div className="settings-accent-choices" role="group" aria-label="Accent color">
              {[
                ['rose', 'Rose', '#d94d6b'],
                ['violet', 'Violet', '#8256b5'],
                ['ocean', 'Ocean', '#247d98'],
              ].map(([value, label, color]) => <button
                key={value}
                className={`settings-accent-choice ${settings.accent === value ? 'selected' : ''}`}
                type="button"
                aria-pressed={settings.accent === value}
                onClick={() => onChange('accent', value)}
              ><span style={{ '--settings-swatch': color }} aria-hidden="true" />{label}</button>)}
            </div>
          </div>
        </section>

        <section className="panel-box settings-panel">
          <div className="settings-panel-heading"><span className="settings-panel-icon comfort-icon" aria-hidden="true">Aa</span><div><h2>Comfort &amp; focus</h2><p>Adjust reading, contrast and motion.</p></div></div>
          <div className="settings-field">
            <h3>Text size</h3>
            <div className="settings-size-choices" role="group" aria-label="Text size">
              <button className={settings.textSize === 'standard' ? 'selected' : ''} type="button" aria-pressed={settings.textSize === 'standard'} onClick={() => onChange('textSize', 'standard')}>Standard</button>
              <button className={settings.textSize === 'large' ? 'selected' : ''} type="button" aria-pressed={settings.textSize === 'large'} onClick={() => onChange('textSize', 'large')}>Larger text</button>
            </div>
          </div>
          <label className="settings-toggle">
            <span className="settings-toggle-copy"><strong>Reduce motion</strong><small>Limit decorative movement and smooth scrolling.</small></span>
            <input type="checkbox" checked={settings.reduceMotion} onChange={setSetting('reduceMotion')} />
            <span className="settings-switch" aria-hidden="true" />
          </label>
          <label className="settings-toggle">
            <span className="settings-toggle-copy"><strong>Enhanced contrast</strong><small>Strengthen text, borders and keyboard focus outlines.</small></span>
            <input type="checkbox" checked={settings.highContrast} onChange={setSetting('highContrast')} />
            <span className="settings-switch" aria-hidden="true" />
          </label>
          <label className="settings-toggle">
            <span className="settings-toggle-copy"><strong>Compact salon cards</strong><small>Show more salons with less scrolling.</small></span>
            <input type="checkbox" checked={settings.compactCards} onChange={setSetting('compactCards')} />
            <span className="settings-switch" aria-hidden="true" />
          </label>
        </section>

        <section className="settings-note">
          <span aria-hidden="true">▣</span>
          <p><strong>Your preferences stay on this device.</strong> They do not change your account details or other people’s experience.</p>
          <button className="text-button settings-reset-button" type="button" onClick={onReset}>Restore defaults</button>
        </section>
      </div>
    </section>
  );
}

function RestrictedAccountPage({ onOpenAdminChat, onOpenNotifications, onSignOut, openingAdminChat = false, openingAdminChatLoader = false }) {
  return (
    <section className="restricted-account-page panel-box">
      <span className="eyebrow">Account access</span>
      <h1>Your account is restricted</h1>
      <p className="muted">You can view notifications, contact the administrator, or sign out. Contact the administrator to clarify the restriction.</p>
      <div className="restricted-account-actions">
        <button className="button button-soft" type="button" onClick={onOpenNotifications}>View notifications</button>
        <button className="button button-primary" type="button" onClick={onOpenAdminChat} disabled={openingAdminChat} aria-busy={openingAdminChat}>{openingAdminChat && openingAdminChatLoader && <span className="inline-loading-spinner button-loading-spinner" aria-hidden="true" />}{openingAdminChat ? 'Opening chat…' : 'Message admin'}</button>
        <button className="button signout-button restricted-signout" type="button" onClick={onSignOut}>Sign out</button>
      </div>
    </section>
  );
}

export function RejectionFeedbackPage() {
  const token = new URLSearchParams(window.location.search).get('rejection-feedback') || '';
  const [details, setDetails] = useState(null);
  const [feedback, setFeedback] = useState('');
  const [customFeedback, setCustomFeedback] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (!token) {
      setError('This feedback link is invalid or expired.');
      setLoading(false);
      return;
    }
    api(`/api/bookings/rejection-feedback?token=${encodeURIComponent(token)}`)
      .then(setDetails)
      .catch((requestError) => setError(requestError.message))
      .finally(() => setLoading(false));
  }, [token]);

  const submitFeedback = async (event) => {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      const result = await api('/api/bookings/rejection-feedback', {
        method: 'POST',
        body: JSON.stringify({ token, feedback, customFeedback }),
      });
      setSubmitted(true);
      setDetails((current) => ({ ...current, message: result.message }));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="app-shell feedback-shell">
      <header className="topbar feedback-topbar"><a className="brand" href="/"><img className="brand-mark" src="/icons/salonflow-logo.svg" alt="" aria-hidden="true" />SalonFlow</a></header>
      <main className="feedback-main">
        <section className="panel-box rejection-feedback-card">
          <span className="eyebrow">Customer feedback</span>
          <h1>Tell us what happened</h1>
          {loading && <LoadingState className="feedback-loading">Checking your secure feedback link…</LoadingState>}
          {details && !submitted && <form className="stack-form" onSubmit={submitFeedback}>
            <p>Your booking at <strong>{details.salonName}</strong> was rejected.</p>
            <p className="feedback-rejection-reason"><strong>Salon’s reason:</strong> {details.rejectionReason}</p>
            <fieldset className="feedback-options">
              <legend>What best describes your experience?</legend>
              {details.options.map((option) => <label key={option}>
                <input type="radio" name="rejection-feedback" value={option} checked={feedback === option} onChange={() => setFeedback(option)} />
                <span>{option}</span>
              </label>)}
            </fieldset>
            <label>Additional comments (optional)<textarea value={customFeedback} onChange={(event) => setCustomFeedback(event.target.value)} maxLength={500} rows={4} placeholder="Share any details you would like the salon to know." /></label>
            {feedback === 'Other' && !customFeedback.trim() && <small className="muted">Please add a short explanation for “Other”.</small>}
            {error && <p className="form-error" role="alert">{error}</p>}
            <button className="button button-primary" type="submit" disabled={submitting || !feedback || (feedback === 'Other' && !customFeedback.trim())}>{submitting ? 'Submitting…' : 'Submit feedback'}</button>
          </form>}
          {submitted && <p className="profile-success" role="status">{details?.message || 'Thank you. Your feedback has been saved.'}</p>}
          {!loading && error && !details && <p className="form-error" role="alert">{error}</p>}
        </section>
      </main>
    </div>
  );
}

function SalonQrDialog({ salon, onClose }) {
  const [cardUrl, setCardUrl] = useState('');
  const [cardBlob, setCardBlob] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    let cardObjectUrl = '';
    setCardUrl('');
    setCardBlob(null);
    setError('');
    createSalonVisitingCard(salon)
      .then((blob) => {
        if (active) {
          cardObjectUrl = URL.createObjectURL(blob);
          setCardBlob(blob);
          setCardUrl(cardObjectUrl);
        }
      })
      .catch((cardError) => {
        if (active) setError(`Could not create this salon visiting card: ${cardError.message}`);
      });
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      active = false;
      if (cardObjectUrl) URL.revokeObjectURL(cardObjectUrl);
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose, salon]);

  const downloadName = `${salon.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-visiting-card.png`;
  const salonLocation = [salon.address, salon.city, salon.pinCode && `PIN ${salon.pinCode}`].filter(Boolean).join(' · ');

  return (
    <div className="dialog-backdrop salon-qr-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="auth-dialog salon-qr-dialog" role="dialog" aria-modal="true" aria-labelledby="salon-qr-title">
        <button className="icon-button close-control salon-qr-close" type="button" onClick={onClose} aria-label="Close salon QR code">×</button>
        <span className="eyebrow">Share your salon</span>
        <h2 id="salon-qr-title">{salon.name}</h2>
        <p className="salon-qr-location">{salonLocation}</p>
        <div className="salon-qr-image-frame">
          {cardUrl ? <img className="salon-qr-visiting-card" src={cardUrl} alt={`${salon.name} visiting card with salon profile QR code`} /> : error ? <p className="form-error" role="alert">{error}</p> : <p className="muted" role="status">Creating your visiting card and QR code…</p>}
        </div>
        <p className="fine-print">Scan the QR code on the card to open this salon’s profile on SalonFlow.</p>
        <div className="salon-qr-actions">
          <button className="button button-soft" type="button" onClick={onClose}>Close</button>
          <a className={`button button-primary ${cardBlob ? '' : 'is-disabled'}`} href={cardUrl || undefined} download={downloadName} aria-disabled={!cardBlob} onClick={(event) => {
            if (!cardBlob) event.preventDefault();
          }}>↓ Download visiting card</a>
        </div>
      </section>
    </div>
  );
}

function OwnerCalendarDialog({ salonId, salonName, onClose }) {
  const [visibleMonth, setVisibleMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [selectedDate, setSelectedDate] = useState(() => getLocalDateString());
  const [bookings, setBookings] = useState([]);
  const [viewMode, setViewMode] = useState('month');
  const [searchTerm, setSearchTerm] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const requestIdRef = useRef(0);
  const closeButtonRef = useRef(null);
  const monthKey = `${visibleMonth.getFullYear()}-${String(visibleMonth.getMonth() + 1).padStart(2, '0')}`;

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const previouslyFocused = document.activeElement;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.body.style.overflow = 'hidden';
    closeButtonRef.current?.focus();
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
      if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) previouslyFocused.focus();
    };
  }, [onClose]);

  useEffect(() => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError('');
    setBookings([]);
    setSelectedDate((current) => current.startsWith(`${monthKey}-`) ? current : `${monthKey}-01`);
    api(`/api/bookings/owner/${encodeURIComponent(salonId)}/calendar?month=${encodeURIComponent(monthKey)}`)
      .then((result) => {
        if (requestId !== requestIdRef.current) return;
        const monthBookings = Array.isArray(result.bookings) ? result.bookings : [];
        setBookings(monthBookings);
        setSelectedDate((current) => current.startsWith(`${monthKey}-`)
          ? current
          : monthBookings[0]?.appointmentDate || `${monthKey}-01`);
      })
      .catch((requestError) => {
        if (requestId === requestIdRef.current) setError(requestError.message);
      })
      .finally(() => {
        if (requestId === requestIdRef.current) setLoading(false);
      });
    return () => { requestIdRef.current += 1; };
  }, [monthKey, salonId]);

  const filteredBookings = useMemo(() => {
    const searchValue = searchTerm.trim().toLocaleLowerCase();
    if (!searchValue) return bookings;
    return bookings.filter((booking) => (
      [booking.customerName, ...(booking.services || []).map((service) => service.name)]
        .join(' ')
        .toLocaleLowerCase()
        .includes(searchValue)
    ));
  }, [bookings, searchTerm]);
  const bookingsByDate = useMemo(() => {
    const grouped = new Map();
    for (const booking of filteredBookings) {
      const current = grouped.get(booking.appointmentDate) || [];
      current.push(booking);
      grouped.set(booking.appointmentDate, current);
    }
    return grouped;
  }, [filteredBookings]);
  const selectedBookings = bookingsByDate.get(selectedDate) || [];
  const agendaDates = [...new Set(filteredBookings.map((booking) => booking.appointmentDate))].sort();
  const year = visibleMonth.getFullYear();
  const month = visibleMonth.getMonth();
  const todayDate = getLocalDateString();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const leadingDays = (new Date(year, month, 1).getDay() + 6) % 7;
  const calendarCellCount = Math.ceil((leadingDays + daysInMonth) / 7) * 7;
  const years = Array.from({ length: 31 }, (_, index) => year - 15 + index);
  const monthLabel = visibleMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

  const changeMonth = (amount) => setVisibleMonth((current) => new Date(current.getFullYear(), current.getMonth() + amount, 1));
  const changeMonthPart = (field, value) => {
    setVisibleMonth((current) => new Date(
      field === 'year' ? Number(value) : current.getFullYear(),
      field === 'month' ? Number(value) : current.getMonth(),
      1
    ));
  };
  const showToday = () => {
    const today = new Date();
    setVisibleMonth(new Date(today.getFullYear(), today.getMonth(), 1));
    setSelectedDate(getLocalDateString(today));
  };
  const renderBooking = (booking, showDate = false) => {
    const createdAt = new Date(booking.createdAt);
    return <article className="owner-calendar-booking" key={booking.id}>
      {showDate
        ? <span className="owner-calendar-date-chip">{new Date(`${booking.appointmentDate}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })}</span>
        : <span className="owner-calendar-queue-number">#{booking.queueSequence}</span>}
      <div className="owner-calendar-booking-info">
        <strong>{booking.customerName}</strong>
        <span>{(booking.services || []).map((service) => service.name).join(' · ') || 'Service not listed'}</span>
        <small>{showDate ? `Queue #${booking.queueSequence} · ` : ''}Booking placed {Number.isNaN(createdAt.getTime()) ? '' : createdAt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</small>
      </div>
      <span className={`owner-calendar-status ${booking.status === 'in_service' ? 'is-in-service' : ''}`}>{booking.status === 'in_service' ? 'In service' : 'Confirmed'}</span>
    </article>;
  };

  return (
    <div className="owner-calendar-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="owner-calendar-dialog" role="dialog" aria-modal="true" aria-labelledby="owner-calendar-title">
        <header className="owner-calendar-header">
          <div><span className="eyebrow">Salon planner</span><h2 id="owner-calendar-title">{salonName} calendar</h2></div>
          <button ref={closeButtonRef} className="icon-button close-control owner-calendar-close" type="button" onClick={onClose} aria-label="Close booking calendar">×</button>
        </header>
        <div className="owner-calendar-controls">
          <button className="owner-calendar-today" type="button" onClick={showToday}>Today</button>
          <div className="owner-calendar-navigation">
            <button className="owner-calendar-arrow" type="button" onClick={() => changeMonth(-1)} aria-label="Previous month">‹</button>
            <div className="owner-calendar-month-select"><SearchableSelect className="owner-calendar-month-select-control" aria-label="Month" label="Month" showLabel={false} value={month} onChange={(event) => changeMonthPart('month', event.target.value)}>{Array.from({ length: 12 }, (_, index) => <option value={index} key={index}>{new Date(2000, index, 1).toLocaleDateString(undefined, { month: 'long' })}</option>)}</SearchableSelect></div>
            <div className="owner-calendar-year-select"><SearchableSelect className="owner-calendar-year-select-control" aria-label="Year" label="Year" showLabel={false} value={year} onChange={(event) => changeMonthPart('year', event.target.value)}>{years.map((optionYear) => <option value={optionYear} key={optionYear}>{optionYear}</option>)}</SearchableSelect></div>
            <button className="owner-calendar-arrow" type="button" onClick={() => changeMonth(1)} aria-label="Next month">›</button>
          </div>
        </div>
        <div className="owner-calendar-toolbar">
          <div className="owner-calendar-view-toggle" role="group" aria-label="Calendar view">
            <button type="button" className={viewMode === 'month' ? 'active' : ''} aria-pressed={viewMode === 'month'} onClick={() => setViewMode('month')}>Month</button>
            <button type="button" className={viewMode === 'agenda' ? 'active' : ''} aria-pressed={viewMode === 'agenda'} onClick={() => setViewMode('agenda')}>Agenda</button>
          </div>
          <label className="owner-calendar-search"><span className="sr-only">Search customers or services</span><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.5 4.5" /></svg><input value={searchTerm} onChange={(event) => setSearchTerm(event.target.value)} placeholder="Find customer or service" />{searchTerm && <button className="owner-calendar-search-clear" type="button" onClick={() => setSearchTerm('')} aria-label="Clear calendar search" title="Clear search">×</button>}</label>
        </div>
        {viewMode === 'month' && <><div className="owner-calendar-weekdays" aria-hidden="true">{['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((day) => <span key={day}>{day}</span>)}</div>
        <div className="owner-calendar-grid" role="grid" aria-label={monthLabel}>
          {Array.from({ length: calendarCellCount }, (_, index) => {
            const day = index - leadingDays + 1;
            if (day < 1 || day > daysInMonth) return <span className="owner-calendar-empty" role="gridcell" key={`empty-${index}`} />;
            const date = `${monthKey}-${String(day).padStart(2, '0')}`;
            const count = bookingsByDate.get(date)?.length || 0;
            return <button
              className={`owner-calendar-day ${date === selectedDate ? 'is-selected' : ''} ${date === todayDate ? 'is-today' : ''} ${count ? 'has-bookings' : ''}`}
              type="button"
              role="gridcell"
              aria-pressed={date === selectedDate}
              aria-label={`${formatAppointmentDate(date)}${count ? `, ${count} confirmed ${count === 1 ? 'booking' : 'bookings'}` : ''}`}
              key={date}
              onClick={() => setSelectedDate(date)}
            >
              <span>{day}</span>
              {count > 0 && <sup>{count}</sup>}
            </button>;
          })}
        </div></>}
        {viewMode === 'month' && !searchTerm && !loading && !error && !filteredBookings.length && <p className="owner-calendar-no-results">No confirmed bookings in {monthLabel}. Future bookings will appear on their dates here.</p>}
        {viewMode === 'agenda' && <section className="owner-calendar-agenda owner-calendar-month-agenda" aria-live="polite">
          <div className="owner-calendar-agenda-heading"><div><span className="eyebrow">Month agenda</span><h3>{monthLabel}</h3></div><span className="owner-calendar-count">{filteredBookings.length} confirmed</span></div>
          {loading && <p className="muted" role="status">Loading bookings…</p>}
          {error && <p className="form-error" role="alert">{error}</p>}
          {!loading && !error && !filteredBookings.length && <p className="muted">{searchTerm ? 'No bookings match your search.' : 'No confirmed bookings this month. They will appear here when available.'}</p>}
          {agendaDates.map((date) => <div className="owner-calendar-agenda-day" key={date}>
            <h4>{formatAppointmentDate(date)} <span>{(bookingsByDate.get(date) || []).length} booked</span></h4>
            {(bookingsByDate.get(date) || []).map((booking) => renderBooking(booking, true))}
          </div>)}
          {!!filteredBookings.length && <p className="owner-calendar-time-note">Entries are ordered by queue number. This booking system stores appointment dates, not reserved start times.</p>}
        </section>}
        {viewMode === 'month' && searchTerm && !loading && !error && !filteredBookings.length && <p className="owner-calendar-no-results">No bookings match “{searchTerm}” in {monthLabel}.</p>}
        {viewMode === 'month' && <section className="owner-calendar-agenda" aria-live="polite">
          <div className="owner-calendar-agenda-heading"><div><span className="eyebrow">Day schedule</span><h3>{formatAppointmentDate(selectedDate)}</h3></div><span className="owner-calendar-count">{selectedBookings.length} confirmed</span></div>
          {loading && <p className="muted" role="status">Loading bookings…</p>}
          {error && <p className="form-error" role="alert">{error}</p>}
          {!loading && !error && !selectedBookings.length && <p className="muted">{searchTerm ? 'No bookings match your search on this date.' : 'No confirmed bookings for this date.'}</p>}
          {!!selectedBookings.length && <p className="owner-calendar-time-note">Bookings are ordered by queue number. The booking system currently stores a date, not a reserved appointment start time.</p>}
          <div className="owner-calendar-bookings">{selectedBookings.map((booking) => renderBooking(booking))}</div>
        </section>}
      </section>
    </div>
  );
}

const isRunningAsInstalledApp = () => (
  window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true
);

const isInstalledAppOnDevice = async () => {
  if (isRunningAsInstalledApp()) return true;
  if (typeof navigator.getInstalledRelatedApps !== 'function') return false;

  try {
    const relatedApps = await navigator.getInstalledRelatedApps();
    const manifestUrl = new URL('/manifest.webmanifest', window.location.origin);
    return relatedApps.some((app) => {
      if (app.platform !== 'webapp' || !app.url) return false;
      const appManifestUrl = new URL(app.url, window.location.href);
      return appManifestUrl.origin === manifestUrl.origin &&
        appManifestUrl.pathname === manifestUrl.pathname;
    });
  } catch (error) {
    console.error('Could not check whether SalonFlow is installed on this device.', error);
    return false;
  }
};

function InstallAppButton() {
  const [installPrompt, setInstallPrompt] = useState(null);
  const [installed, setInstalled] = useState(isRunningAsInstalledApp);
  const [message, setMessage] = useState('');
  const messageTimeoutRef = useRef(null);

  useEffect(() => {
    let active = true;
    let detectionRequest = 0;
    const displayMode = window.matchMedia('(display-mode: standalone)');
    const refreshInstalledState = async () => {
      const request = ++detectionRequest;
      const detectedInstalled = await isInstalledAppOnDevice();
      if (active && request === detectionRequest) setInstalled(detectedInstalled);
    };
    const captureInstallPrompt = (event) => {
      event.preventDefault();
      setInstallPrompt(event);
      setInstalled(false);
    };
    const markInstalled = () => {
      detectionRequest += 1;
      setInstalled(true);
      setInstallPrompt(null);
      window.clearTimeout(messageTimeoutRef.current);
      messageTimeoutRef.current = null;
      setMessage('');
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') refreshInstalledState();
    };

    window.addEventListener('beforeinstallprompt', captureInstallPrompt);
    window.addEventListener('appinstalled', markInstalled);
    window.addEventListener('focus', refreshInstalledState);
    window.addEventListener('pageshow', refreshInstalledState);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    if (displayMode.addEventListener) {
      displayMode.addEventListener('change', refreshInstalledState);
    } else {
      displayMode.addListener(refreshInstalledState);
    }
    const statusRefreshTimer = typeof navigator.getInstalledRelatedApps === 'function'
      ? window.setInterval(refreshWhenVisible, 30_000)
      : 0;
    refreshInstalledState();
    return () => {
      active = false;
      detectionRequest += 1;
      window.clearTimeout(messageTimeoutRef.current);
      if (statusRefreshTimer) window.clearInterval(statusRefreshTimer);
      window.removeEventListener('beforeinstallprompt', captureInstallPrompt);
      window.removeEventListener('appinstalled', markInstalled);
      window.removeEventListener('focus', refreshInstalledState);
      window.removeEventListener('pageshow', refreshInstalledState);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      if (displayMode.removeEventListener) {
        displayMode.removeEventListener('change', refreshInstalledState);
      } else {
        displayMode.removeListener(refreshInstalledState);
      }
    };
  }, []);

  const clearMessage = () => {
    window.clearTimeout(messageTimeoutRef.current);
    messageTimeoutRef.current = null;
    setMessage('');
  };

  const showMessage = (nextMessage) => {
    window.clearTimeout(messageTimeoutRef.current);
    setMessage(nextMessage);
    messageTimeoutRef.current = window.setTimeout(() => {
      messageTimeoutRef.current = null;
      setMessage('');
    }, 6000);
  };

  const openApp = () => {
    clearMessage();
    window.location.assign('/#home');
  };

  const installApp = async () => {
    if (installed) {
      openApp();
      return;
    }

    if (!installPrompt) {
      if (await isInstalledAppOnDevice()) {
        setInstalled(true);
        openApp();
        return;
      }

      showMessage('Open app on your device.');
      return;
    }

    const prompt = installPrompt;
    setInstallPrompt(null);
    clearMessage();
    try {
      await prompt.prompt();
      const { outcome } = await prompt.userChoice;
      showMessage(outcome === 'accepted'
        ? 'Follow the browser prompt to finish installing SalonFlow.'
        : 'Installation was cancelled. You can try again from your browser menu.');
    } catch (error) {
      console.error('Could not start the SalonFlow installation prompt.', error);
      showMessage('Open app on your device.');
    }
  };

  return (
    <div className="footer-install-control">
      <button className={`footer-install-button ${installed ? 'is-installed' : ''}`} type="button" onClick={installed ? openApp : installApp} aria-label={installed ? 'Open SalonFlow app' : 'Install SalonFlow app'}>
        {installed
          ? <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 8.5h14v11H5z" /><path d="M10 5h9v9m0-9-8 8" /></svg>
          : <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.75h10A1.75 1.75 0 0 1 18.75 5.5v13A1.75 1.75 0 0 1 17 20.25H7a1.75 1.75 0 0 1-1.75-1.75v-13A1.75 1.75 0 0 1 7 3.75Z" /><path d="M12 7.5v7m-3-3 3 3 3-3M10 17.5h4" /></svg>}
        <span>{installed ? 'Open app' : 'Install app'}</span>
      </button>
      {message && <small className="footer-install-message" role="status">{message}</small>}
    </div>
  );
}

function ShareAppButton() {
  const [message, setMessage] = useState('');

  const shareApp = async () => {
    const url = new URL('/', window.location.origin).href;
    const shareData = {
      title: 'SalonFlow',
      text: 'Discover salons and book your next appointment with SalonFlow.',
      url,
    };

    try {
      if (navigator.share) {
        await navigator.share(shareData);
        setMessage('Thanks for sharing SalonFlow.');
        return;
      }

      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        setMessage('Website link copied.');
        return;
      }

      const temporaryInput = document.createElement('textarea');
      temporaryInput.value = url;
      temporaryInput.setAttribute('readonly', '');
      temporaryInput.style.position = 'fixed';
      temporaryInput.style.opacity = '0';
      document.body.appendChild(temporaryInput);
      temporaryInput.select();
      document.execCommand('copy');
      temporaryInput.remove();
      setMessage('Website link copied.');
    } catch (error) {
      if (error?.name !== 'AbortError') {
        console.error('Could not share SalonFlow.', error);
        setMessage('Sharing is unavailable. Copy the address bar link.');
      }
    }
  };

  return (
    <div className="footer-share-control">
      <button className="footer-share-button" type="button" onClick={shareApp} aria-label="Share SalonFlow website">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="18" cy="5" r="2.5" /><circle cx="6" cy="12" r="2.5" /><circle cx="18" cy="19" r="2.5" /><path d="m8.2 10.8 7.6-4.5M8.2 13.2l7.6 4.5" /></svg>
        <span>Share app</span>
      </button>
      {message && <small className="footer-share-message" role="status">{message}</small>}
    </div>
  );
}

function App() {
  const isOnline = useOnlineStatus();
  const [salons, setSalons] = useState([]);
  const [salonImageIndexes, setSalonImageIndexes] = useState({});
  const [mySalonRatings, setMySalonRatings] = useState({});
  const [ratingSavingFor, setRatingSavingFor] = useState('');
  const [salonsReady, setSalonsReady] = useState(false);
  const [sessionReady, setSessionReady] = useState(false);
  const [usingOfflineSession, setUsingOfflineSession] = useState(false);
  const [bootLoaderVisible, setBootLoaderVisible] = useState(true);
  const [selectedSalon, setSelectedSalon] = useState(null);
  const [bookingPanelOpen, setBookingPanelOpen] = useState(false);
  const [user, setUser] = useState(null);
  const currentUserIdRef = useRef('');
  currentUserIdRef.current = user?.id || '';
  const [page, setPage] = useState(getPageFromLocation);
  const [appSettingsState, setAppSettingsState] = useState(loadAppSettings);
  const appSettings = appSettingsState.settings;
  const [salonSearchOpen, setSalonSearchOpen] = useState(false);
  const [activeConversationId, setActiveConversationId] = useState(getConversationIdFromLocation);
  const pendingMessageConversationRef = useRef(getConversationIdFromLocation());
  const [unreadMessages, setUnreadMessages] = useState(0);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [openingAdminChat, setOpeningAdminChat] = useState(false);
  const openingAdminChatLoader = useDelayedLoader(openingAdminChat);
  const searchInputRef = useRef(null);
  const [search, setSearch] = useState('');
  const [openOnly, setOpenOnly] = useState(false);
  const [maxWait, setMaxWait] = useState('');
  const [maxPrice, setMaxPrice] = useState('');
  const [maxDistance, setMaxDistance] = useState('');
  const locationFixRef = useRef(null);
  const [location, setLocation] = useState(() => {
    const storedFix = readStoredLocationFix();
    locationFixRef.current = storedFix;
    return storedFix ? { lat: storedFix.lat, lng: storedFix.lng } : null;
  });
  const [locationStatus, setLocationStatus] = useState(() => locationFixRef.current ? 'ready' : 'detecting');
  const [selectedServices, setSelectedServices] = useState([]);
  const [priority, setPriority] = useState('standard');
  const [appointmentDate, setAppointmentDate] = useState(() => getLocalDateString());
  const [bookings, setBookings] = useState([]);
  const [upiPayment, setUpiPayment] = useState(null);
  const [upiReturnAttention, setUpiReturnAttention] = useState(false);
  const [nonRefundableNoticeOpen, setNonRefundableNoticeOpen] = useState(false);
  const [confirmation, setConfirmation] = useState(null);
  const confirmationResolverRef = useRef(null);
  const upiWasHiddenRef = useRef(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [announcementInfo, setAnnouncementInfo] = useState({ hasActiveAnnouncement: false, announcement: null });
  const [announcementLoadError, setAnnouncementLoadError] = useState('');
  const [toast, setToast] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState(null);
  const [adminDashboardTab, setAdminDashboardTab] = useState('dashboard');
  const [adminBookingFocus, setAdminBookingFocus] = useState({ bookingId: '', requestId: 0 });
  const [activeBookingsPromptOpen, setActiveBookingsPromptOpen] = useState(false);
  const [activeBookingsPromptCount, setActiveBookingsPromptCount] = useState(0);
  const [period, setPeriod] = useState('month');
  const [reportSalon, setReportSalon] = useState('');
  const [reportCustomer, setReportCustomer] = useState('');
  const [serviceCategory, setServiceCategory] = useState('');
  const [pendingSalons, setPendingSalons] = useState([]);
  const [adminSalons, setAdminSalons] = useState([]);
  const [adminCustomers, setAdminCustomers] = useState([]);
  const [ownerSalons, setOwnerSalons] = useState([]);
  const [serverClockOffsetMs, setServerClockOffsetMs] = useState(0);
  const [salonOpenUpdates, setSalonOpenUpdates] = useState({});

  useEffect(() => {
    if (!getConversationIdFromLocation()) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('conversationId');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, []);

  useEffect(() => {
    if (!sessionReady || !pendingMessageConversationRef.current) return;
    if (!user) {
      setAuthOpen(true);
      return;
    }
    pendingMessageConversationRef.current = '';
  }, [sessionReady, user]);
  const [ownerSalonsLoaded, setOwnerSalonsLoaded] = useState(false);
  const [ownerSalonId, setOwnerSalonId] = useState('');
  const [ownerHasFutureBookings, setOwnerHasFutureBookings] = useState(false);
  const [ownerCalendarOpen, setOwnerCalendarOpen] = useState(false);
  const [queue, setQueue] = useState([]);
  const [blockedCustomers, setBlockedCustomers] = useState([]);
  const [rejectingBookingId, setRejectingBookingId] = useState('');
  const [rejectionReasonCode, setRejectionReasonCode] = useState('no_show');
  const [rejectionDetails, setRejectionDetails] = useState('');
  const [ownerBookingHistory, setOwnerBookingHistory] = useState([]);
  const [showSalonForm, setShowSalonForm] = useState(false);
  const [messageSalonId, setMessageSalonId] = useState('');
  const [messageBookingId, setMessageBookingId] = useState('');
  const [newSalon, setNewSalon] = useState({
    name: '', city: '', address: '', phone: '', lat: '', lng: '', pinCode: '',
    serviceName: 'Hair Cut', serviceCategory: 'Haircut', servicePrice: '299', serviceDuration: '30',
  });
  const bookingWaits = useRef(new Map());
  const activeBookingsPromptDismissedRef = useRef(false);
  const activeBookingsPromptUserIdRef = useRef('');
  const salonRequestIdRef = useRef(0);
  const bookingTriggerRef = useRef(null);
  const bookingCloseRef = useRef(null);
  const pendingAdminChatRef = useRef(false);
  const toastTimerRef = useRef(null);
  const ownerQueueRequestRef = useRef(0);
  const requestedSalonIdRef = useRef(new URLSearchParams(window.location.search).get('salon') || '');
  const [salonQr, setSalonQr] = useState(null);

  const applyLocationFix = useCallback((position, userRequested = false) => {
    const candidate = {
      lat: position.coords.latitude,
      lng: position.coords.longitude,
      accuracy: position.coords.accuracy,
      timestamp: position.timestamp || Date.now(),
    };
    const validFix = shouldAcceptLocationFix(null, candidate) &&
      candidate.timestamp <= Date.now() + 5_000 &&
      Date.now() - candidate.timestamp <= 60_000;
    if (!validFix || (!userRequested && !shouldAcceptLocationFix(locationFixRef.current, candidate))) {
      if (!locationFixRef.current) setLocationStatus('imprecise');
      return false;
    }
    locationFixRef.current = candidate;
    storeLocationFix(candidate);
    salonRequestIdRef.current += 1;
    setLocation({ lat: candidate.lat, lng: candidate.lng });
    setLocationStatus('ready');
    return true;
  }, []);

  const closeBookingPanel = useCallback(() => {
    setBookingPanelOpen(false);
    bookingTriggerRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
    const applyTheme = () => {
      root.dataset.theme = appSettings.theme === 'system'
        ? (systemTheme.matches ? 'night' : 'day')
        : appSettings.theme;
    };
    applyTheme();
    if (appSettings.theme === 'system') systemTheme.addEventListener('change', applyTheme);
    root.dataset.accent = appSettings.accent;
    root.dataset.textSize = appSettings.textSize;
    root.dataset.reduceMotion = String(appSettings.reduceMotion);
    root.dataset.compactCards = String(appSettings.compactCards);
    root.dataset.highContrast = String(appSettings.highContrast);
    try {
      window.localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
      setAppSettingsState((current) => current.error ? { ...current, error: '' } : current);
    } catch {
      setAppSettingsState((current) => ({
        ...current,
        error: 'Could not save preferences. Your changes will last for this visit only.',
      }));
    }
    return () => {
      if (appSettings.theme === 'system') systemTheme.removeEventListener('change', applyTheme);
    };
  }, [appSettings]);

  const changeAppSetting = (key, value) => {
    setAppSettingsState((current) => ({
      ...current,
      settings: { ...current.settings, [key]: value },
    }));
  };
  const resetAppSettings = () => {
    setAppSettingsState((current) => ({ ...current, settings: { ...DEFAULT_APP_SETTINGS } }));
  };

  useEffect(() => {
    if (!bookingPanelOpen) return undefined;
    if (!window.matchMedia('(max-width: 900px)').matches) {
      setBookingPanelOpen(false);
      return undefined;
    }
    const previousOverflow = document.body.style.overflow;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') closeBookingPanel();
    };
    const handleResize = () => {
      if (!window.matchMedia('(max-width: 900px)').matches) setBookingPanelOpen(false);
    };
    document.body.style.overflow = 'hidden';
    bookingCloseRef.current?.focus();
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleResize);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleResize);
    };
  }, [bookingPanelOpen, closeBookingPanel]);

  const notify = useCallback((message) => {
    setToast(message);
    window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(''), 3500);
  }, []);

  const refreshAnnouncement = useCallback(async () => {
    if (user?.isActive === false || !isOnline || usingOfflineSession) return;
    try {
      const result = await api('/api/announcements/active');
      if (typeof result?.hasActiveAnnouncement !== 'boolean') {
        throw new Error('The server returned an invalid announcement response.');
      }
      setAnnouncementInfo(result);
      setAnnouncementLoadError('');
    } catch (requestError) {
      if (isTransientNetworkError(requestError) && (!window.navigator.onLine || usingOfflineSession)) return;
      setAnnouncementInfo({ hasActiveAnnouncement: false, announcement: null });
      setAnnouncementLoadError(requestError.message);
    }
  }, [user?.id, user?.isActive, isOnline, usingOfflineSession]);

  const refreshNavigationBadges = useCallback(async () => {
    if (!user || !isOnline || usingOfflineSession) return;
    try {
      const messageResult = await api('/api/messages/unread-count');
      setUnreadMessages(messageResult.unreadCount || 0);
      const notificationResult = await api('/api/notifications/unread-count');
      setUnreadNotifications(notificationResult.unreadCount || 0);
    } catch (requestError) {
      if (isTransientNetworkError(requestError) && (!window.navigator.onLine || usingOfflineSession)) return;
      setError(requestError.message);
    }
  }, [user?.id, user?.isActive, isOnline, usingOfflineSession]);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return undefined;
    const handleServiceWorkerMessage = (event) => {
      if (event.data?.type === 'salonflow:refresh-navigation-badges') {
        refreshNavigationBadges();
      }
    };
    navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage);
    return () => navigator.serviceWorker.removeEventListener('message', handleServiceWorkerMessage);
  }, [refreshNavigationBadges]);

  const pendingUpiBookingIds = bookings
    .filter((booking) =>
      booking.paymentMethod === 'upi_manual' &&
      booking.paymentStatus === 'pending' &&
      booking.status === 'pending_payment' &&
      !booking.upiReference
    )
    .map((booking) => String(booking._id || booking.id));
  if (
    upiPayment?.booking?.paymentMethod === 'upi_manual' &&
    upiPayment.booking.paymentStatus === 'pending' &&
    upiPayment.booking.status === 'pending_payment' &&
    !upiPayment.booking.upiReference
  ) {
    pendingUpiBookingIds.push(String(upiPayment.booking._id || upiPayment.booking.id));
  }
  const pendingUpiBookingKey = [...new Set(pendingUpiBookingIds)].sort().join('|');

  useEffect(() => {
    if (!upiPayment || upiPayment.booking.upiReference) {
      upiWasHiddenRef.current = false;
      return undefined;
    }

    const showReturnAttention = () => {
      if (!upiWasHiddenRef.current) return;
      upiWasHiddenRef.current = false;
      setUpiReturnAttention(true);
      notify('Welcome back. Tap the highlighted notifications bell to submit your UPI reference.');
      refreshNavigationBadges();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        upiWasHiddenRef.current = true;
      } else {
        showReturnAttention();
      }
    };
    const handleWindowBlur = () => {
      upiWasHiddenRef.current = true;
    };
    const handleWindowFocus = () => {
      if (document.visibilityState === 'visible') showReturnAttention();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('focus', handleWindowFocus);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('focus', handleWindowFocus);
      upiWasHiddenRef.current = false;
    };
  }, [upiPayment?.booking?.id, upiPayment?.booking?.upiReference, notify, refreshNavigationBadges]);

  useEffect(() => {
    if (
      !sessionReady ||
      !['user', 'customer'].includes(user?.role) ||
      !pendingUpiBookingKey
    ) {
      setUpiReturnAttention(false);
      return undefined;
    }

    setUpiReturnAttention(true);
    const timer = window.setInterval(() => {
      notify('Your booking is waiting for its UPI reference. Tap the highlighted bell to send it or cancel the booking.');
      setUpiReturnAttention(true);
      refreshNavigationBadges();
    }, 35_000);
    return () => window.clearInterval(timer);
  }, [sessionReady, user?.id, user?.role, pendingUpiBookingKey, notify, refreshNavigationBadges]);

  useEffect(() => {
    const handleAccountRestricted = () => {
      setUser((current) => current && ({ ...current, isActive: false }));
      setPage((current) => ['messages', 'notifications'].includes(current) ? current : 'home');
      setSalonSearchOpen(false);
    };
    window.addEventListener('salonflow:account-restricted', handleAccountRestricted);
    return () => window.removeEventListener('salonflow:account-restricted', handleAccountRestricted);
  }, []);

  useEffect(() => {
    const handleAuthExpired = () => {
      const expiredUserId = currentUserIdRef.current;
      setUser(null);
      setUsingOfflineSession(false);
      setBookings([]);
      setActiveConversationId('');
      setError('Your session expired. Sign in again to continue.');
      if (expiredUserId) {
        clearOfflineUserData(expiredUserId).catch((storageError) => {
          console.error('Could not clear offline data after the session expired.', storageError);
          setError('Your session expired, and saved account data could not be cleared from this device.');
        });
      }
    };
    window.addEventListener('salonflow:auth-expired', handleAuthExpired);
    return () => window.removeEventListener('salonflow:auth-expired', handleAuthExpired);
  }, []);

  useEffect(() => {
    if (!sessionReady) return undefined;
    if (!user) {
      setUnreadMessages(0);
      setUnreadNotifications(0);
      return undefined;
    }
    refreshNavigationBadges();
    const timer = window.setInterval(refreshNavigationBadges, 20_000);
    return () => window.clearInterval(timer);
  }, [sessionReady, user?.id, refreshNavigationBadges]);

  useEffect(() => {
    if (page !== 'home') setSalonSearchOpen(false);
  }, [page]);

  useEffect(() => {
    if (page !== 'home' || !salonSearchOpen) return undefined;
    const focusFrame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => window.cancelAnimationFrame(focusFrame);
  }, [page, salonSearchOpen]);

  const startAdminConversation = async () => {
    setOpeningAdminChat(true);
    try {
      const result = await api('/api/messages/admin', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setActiveConversationId(result.conversationId);
      setPage('messages');
      return result;
    } finally {
      setOpeningAdminChat(false);
    }
  };

  const openAdminContact = () => {
    if (!user) {
      pendingAdminChatRef.current = true;
      setAuthOpen(true);
      return;
    }
    if (user.role === 'admin') {
      setPage('messages');
      return;
    }
    startAdminConversation().catch((requestError) => setError(requestError.message));
  };

  const closeAuth = () => {
    pendingAdminChatRef.current = false;
    setAuthOpen(false);
  };

  const handleSignedIn = (nextUser) => {
    setUser(nextUser);
    setUsingOfflineSession(false);
    persistOfflineSession(nextUser).catch((storageError) => {
      console.error('Could not save the signed-in account for offline use.', storageError);
      setError('You are signed in, but this browser could not save your account for offline use.');
    });
    const pendingConversationId = pendingMessageConversationRef.current;
    if (pendingConversationId) {
      setActiveConversationId(pendingConversationId);
      pendingMessageConversationRef.current = '';
    }
    setPage(pendingConversationId ? 'messages' : 'home');
    notify(`Welcome, ${nextUser.name}.`);
    if (pendingAdminChatRef.current) {
      pendingAdminChatRef.current = false;
      startAdminConversation().catch((requestError) => setError(requestError.message));
    }
  };

  const requestConfirmation = useCallback((options) => new Promise((resolve) => {
    confirmationResolverRef.current = resolve;
    setConfirmation({
      title: options.title || 'Please confirm',
      message: options.message,
      confirmLabel: options.confirmLabel || 'Continue',
      cancelLabel: options.cancelLabel || 'Cancel',
      danger: Boolean(options.danger),
      checkboxes: options.checkboxes || [],
      requireOneOption: Boolean(options.requireOneOption),
      returnSelection: Boolean(options.returnSelection),
    });
  }), []);

  const resolveConfirmation = useCallback((confirmed, selection = {}) => {
    const resolve = confirmationResolverRef.current;
    const returnSelection = confirmation?.returnSelection;
    confirmationResolverRef.current = null;
    setConfirmation(null);
    resolve?.(returnSelection ? { confirmed, ...selection } : confirmed);
  }, [confirmation]);

  useEffect(() => () => window.clearTimeout(toastTimerRef.current), []);

  const loadSalons = useCallback(async () => {
    if (user?.isActive === false) {
      setSalonsReady(true);
      return;
    }
    const requestId = ++salonRequestIdRef.current;
    const params = new URLSearchParams();
    if (search.trim()) params.set('search', search.trim());
    if (openOnly) params.set('openNow', 'true');
    if (maxWait) params.set('maxWait', maxWait);
    if (maxPrice) params.set('maxPrice', maxPrice);
    if (maxDistance && location) params.set('maxDistanceKm', maxDistance);
    if (location) {
      params.set('lat', String(location.lat));
      params.set('lng', String(location.lng));
    }
    const cacheKey = `salons:${params.toString()}`;
    let hasCachedSalons = false;
    try {
      const cached = await getOfflineRecord(cacheKey);
      if (requestId !== salonRequestIdRef.current) return;
      if (cached && Array.isArray(cached.salons)) {
        hasCachedSalons = true;
        setSalons(cached.salons);
        if (!requestedSalonIdRef.current) {
          setSelectedSalon((previous) => cached.salons.find((salon) => salon.id === previous?.id) || cached.salons[0] || null);
        }
      }
    } catch (storageError) {
      console.error('Could not read cached salon listings.', storageError);
      if (!isOnline) setError('Saved salon listings could not be opened offline.');
    }
    if (!isOnline) {
      if (!hasCachedSalons) setError('No saved salon listings are available offline. Connect to refresh nearby salons.');
      setSalonsReady(true);
      return;
    }
    try {
      const result = await api(`/api/salons?${params.toString()}`);
      if (requestId !== salonRequestIdRef.current) return;
      setSalons(result.salons);
      try {
        await putOfflineRecord(cacheKey, 'public', {
          salons: result.salons,
          cachedAt: Date.now(),
        });
      } catch (storageError) {
        console.error('Could not save salon listings for offline viewing.', storageError);
      }
      if (Number.isFinite(result.serverClockOffsetMs)) setServerClockOffsetMs(result.serverClockOffsetMs);
      const requestedSalonId = requestedSalonIdRef.current;
      let linkedSalon = requestedSalonId && result.salons.find((salon) => salon.id === requestedSalonId);
      if (requestedSalonId && !linkedSalon) {
        try {
          const salonResult = await api(`/api/salons/${encodeURIComponent(requestedSalonId)}`);
          linkedSalon = salonResult.salon;
        } catch (requestError) {
          if (requestId === salonRequestIdRef.current) {
            requestedSalonIdRef.current = '';
            setError(requestError.message);
            const url = new URL(window.location.href);
            url.searchParams.delete('salon');
            window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
          }
        }
      }
      if (requestId !== salonRequestIdRef.current) return;
      if (linkedSalon) {
        requestedSalonIdRef.current = '';
        setSelectedSalon(linkedSalon);
        setSelectedServices([]);
        setPage('home');
        setBookingPanelOpen(window.matchMedia('(max-width: 900px)').matches);
        const url = new URL(window.location.href);
        url.searchParams.delete('salon');
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      } else if (!requestedSalonId) {
        setSelectedSalon((previous) => result.salons.find((salon) => salon.id === previous?.id) || result.salons[0] || null);
      }
      if (linkedSalon || !requestedSalonId) setError('');
    } catch (requestError) {
      if (requestId === salonRequestIdRef.current) {
        if (isTransientNetworkError(requestError) && hasCachedSalons) {
          setError('Could not refresh nearby salons. Showing saved listings.');
        } else {
          setError(requestError.message);
        }
      }
    } finally {
      if (requestId === salonRequestIdRef.current) setSalonsReady(true);
    }
  }, [search, openOnly, maxWait, maxPrice, maxDistance, location, user?.id, user?.isActive, isOnline]);

  const submitSalonRating = async (salonId, rating) => {
    if (!user) {
      setAuthOpen(true);
      return;
    }
    if (user.role !== 'user') {
      notify('Only customer accounts can rate salons.');
      return;
    }
    setRatingSavingFor(salonId);
    try {
      const result = await api(`/api/salons/${salonId}/rating`, {
        method: 'POST',
        body: JSON.stringify({ rating }),
      });
      setMySalonRatings((current) => ({ ...current, [salonId]: result.rating }));
      setSalons((current) => current.map((salon) => salon.id === salonId
        ? { ...salon, rating: result.average, ratingCount: result.ratingCount }
        : salon));
      notify(result.message);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setRatingSavingFor('');
    }
  };

  const loadBookings = useCallback(async () => {
    if (!user || user.isActive === false || !isOnline || usingOfflineSession) return;
    try {
      const result = await api('/api/bookings/my-bookings');
      if (Number.isFinite(result.serverClockOffsetMs)) setServerClockOffsetMs(result.serverClockOffsetMs);
      if (activeBookingsPromptUserIdRef.current !== user.id) {
        activeBookingsPromptUserIdRef.current = user.id;
        activeBookingsPromptDismissedRef.current = false;
      }
      const activeBookingCount = ['user', 'customer'].includes(user.role)
        ? result.bookings.filter((booking) => ['pending_payment', 'waiting', 'in_service'].includes(booking.status)).length
        : 0;
      setActiveBookingsPromptCount(activeBookingCount);
      if (activeBookingCount < 2) {
        activeBookingsPromptDismissedRef.current = false;
        setActiveBookingsPromptOpen(false);
      } else if (!activeBookingsPromptDismissedRef.current) {
        setActiveBookingsPromptOpen(true);
      }
      for (const booking of result.bookings) {
        const previousWait = bookingWaits.current.get(booking.id);
        const currentWait = booking.estimatedWaitMinutes;
        if (
          booking.status === 'waiting' &&
          Number.isFinite(currentWait) &&
          currentWait <= 10 &&
          (previousWait === undefined || previousWait > 10)
        ) {
          notify(`Your turn at ${booking.salonId?.name || 'the salon'} is coming up in about ${currentWait} minutes.`);
        }
        bookingWaits.current.set(booking.id, currentWait);
      }
      setBookings(result.bookings);
    } catch (requestError) {
      setError(requestError.message);
    }
  }, [user, notify, isOnline, usingOfflineSession]);

  const loadReport = useCallback(async () => {
    if (!user || user.isActive === false || !isOnline || usingOfflineSession || !['admin', 'owner'].includes(user.role)) return;
    const params = new URLSearchParams({ period });
    if (reportSalon) params.set('salonId', reportSalon);
    if (user.role === 'admin' && reportCustomer) params.set('customerId', reportCustomer);
    if (serviceCategory) params.set('serviceCategory', serviceCategory);
    const endpoint = user.role === 'admin' ? '/api/admin/reports' : '/api/bookings/owner/report';
    try {
      const result = await api(`${endpoint}?${params.toString()}`);
      setReport(result.report);
    } catch (requestError) {
      setError(requestError.message);
    }
  }, [user, period, reportSalon, reportCustomer, serviceCategory, isOnline, usingOfflineSession]);

  const loadOwnerSalons = useCallback(async () => {
    if (user?.role !== 'owner' || user.isActive === false) return;
    if (!isOnline || usingOfflineSession) {
      setOwnerSalonsLoaded(true);
      return;
    }
    try {
      const result = await api('/api/salons/mine');
      setOwnerSalons(result.salons);
      setOwnerSalonId((current) => result.salons.some((salon) => salon.id === current) ? current : result.salons[0]?.id || '');
      setOwnerSalonsLoaded(true);
    } catch (requestError) {
      setOwnerSalonsLoaded(true);
      setError(requestError.message);
    }
  }, [user, isOnline, usingOfflineSession]);

  const loadQueue = useCallback(async () => {
    if (!ownerSalonId || user?.isActive === false || !isOnline || usingOfflineSession) return;
    const requestId = ++ownerQueueRequestRef.current;
    try {
      const result = await api(`/api/bookings/owner/${ownerSalonId}/queue`);
      if (requestId !== ownerQueueRequestRef.current) return;
      setQueue(result.queue);
      setOwnerHasFutureBookings(Boolean(result.hasFutureBookings));
      if (Number.isFinite(result.serverClockOffsetMs)) setServerClockOffsetMs(result.serverClockOffsetMs);
      setBlockedCustomers(Array.isArray(result.blockedCustomers) ? result.blockedCustomers : []);
      setOwnerBookingHistory(Array.isArray(result.bookings) ? result.bookings : []);
      setError((current) => current.includes('/api/bookings/owner/') && current.endsWith('/history') ? '' : current);
    } catch (requestError) {
      if (requestId === ownerQueueRequestRef.current) setError(requestError.message);
    }
  }, [ownerSalonId, user?.isActive, isOnline, usingOfflineSession]);

  useEffect(() => {
    let active = true;
    const bootstrapSession = async () => {
      try {
        const result = await api('/api/auth/me');
        if (!active) return;
        setUser(result.user);
        setUsingOfflineSession(false);
        if (result.user?.isActive !== false) {
          try {
            await persistOfflineSession(result.user);
          } catch (storageError) {
            console.error('Could not save the account for offline startup.', storageError);
            setError('You are signed in, but this browser could not save your account for offline use.');
          }
        }
      } catch (authError) {
        if (isTransientNetworkError(authError)) {
          try {
            const cached = await getOfflineRecord(offlineSessionKey);
            const snapshot = offlineUserSnapshot(cached?.user);
            if (active && snapshot && cached.userId === snapshot.id && snapshot.isActive) {
              setUser(snapshot);
              setUsingOfflineSession(true);
            }
          } catch (storageError) {
            console.error('Could not restore the saved offline account.', storageError);
            if (active) setError('Saved account data could not be opened on this device.');
          }
        } else if (authError.status === 401 || authError.status === 403) {
          try {
            await clearOfflineSession();
          } catch (storageError) {
            console.error('Could not clear the expired offline account.', storageError);
          }
          if (active) {
            setUser(null);
            setUsingOfflineSession(false);
          }
        } else if (active) {
          setError(authError.message);
        }
      } finally {
        if (active) setSessionReady(true);
      }
    };
    bootstrapSession();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!isOnline || !usingOfflineSession || !user?.id) return undefined;
    let active = true;
    let checking = false;
    const verifySession = async () => {
      if (!active || checking) return;
      checking = true;
      try {
        const result = await api('/api/auth/me');
        if (!active) return;
        setUser(result.user);
        setUsingOfflineSession(false);
        if (result.user?.isActive !== false) {
          try {
            await persistOfflineSession(result.user);
          } catch (storageError) {
            console.error('Could not refresh the saved offline account.', storageError);
          }
        }
      } catch (authError) {
        if (!active) return;
        if (authError.status === 401 || authError.status === 403) {
          try {
            await clearOfflineSession();
          } catch (storageError) {
            console.error('Could not clear the expired offline account.', storageError);
          }
          if (active) {
            setUser(null);
            setUsingOfflineSession(false);
          }
        } else if (!isTransientNetworkError(authError)) {
          setError(authError.message);
        }
      } finally {
        checking = false;
      }
    };
    verifySession();
    const timer = window.setInterval(verifySession, 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [isOnline, usingOfflineSession, user?.id]);

  useEffect(() => {
    if (user?.isActive !== false || !user.id) return;
    clearOfflineUserData(user.id).catch((storageError) => {
      console.error('Could not clear restricted account offline data.', storageError);
      setError('This account is restricted, but its saved offline data could not be cleared.');
    });
  }, [user?.id, user?.isActive]);

  useEffect(() => {
    if (!sessionReady || !user?.id || user.isActive === false || usingOfflineSession) return undefined;
    let active = true;
    let flushing = false;
    let flushRequestedAgain = false;
    const flushQueuedMessages = async () => {
      if (!active || !window.navigator.onLine) return;
      if (flushing) {
        flushRequestedAgain = true;
        return;
      }
      flushing = true;
      try {
        const queuedMessages = await getQueuedMessages(user.id);
        for (const queuedMessage of queuedMessages) {
          if (!active || !window.navigator.onLine) break;
          let result;
          try {
            const isNewConversation = !queuedMessage.conversationId;
            result = await api(isNewConversation ? '/api/messages/start' : `/api/messages/${queuedMessage.conversationId}`, {
              method: 'POST',
              body: JSON.stringify({
                ...(isNewConversation ? { recipientId: queuedMessage.recipientId } : {}),
                message: queuedMessage.text,
                replyToMessageId: queuedMessage.replyToMessageId || undefined,
                clientMessageId: queuedMessage.clientMessageId,
                clientCreatedAt: queuedMessage.message.createdAt,
              }),
            });
            if (!result?.sentMessage) throw new ApiNetworkError();
          } catch (sendError) {
            if (!active) break;
            if (isTransientNetworkError(sendError)) break;
            await removeQueuedMessage(queuedMessage.clientMessageId);
            try {
              await updateOfflineMessage(user.id, queuedMessage, null, sendError.message);
            } catch (storageError) {
              console.error('Could not update a failed offline message.', storageError);
            }
            if (active) setError(`An offline message could not be sent: ${sendError.message}`);
            window.dispatchEvent(new Event('salonflow:offline-sync-complete'));
            continue;
          }

          if (!active) break;
          try {
            await updateOfflineMessage(user.id, queuedMessage, result.sentMessage, '', result.conversationId);
          } catch (storageError) {
            console.error('Could not update the saved copy of a sent offline message.', storageError);
            if (active) setError('A queued message was sent, but its saved copy could not be updated.');
          }
          await removeQueuedMessage(queuedMessage.clientMessageId);
          window.dispatchEvent(new CustomEvent('salonflow:offline-sync-complete', {
            detail: {
              conversationId: result.conversationId,
              recipientId: queuedMessage.recipientId,
            },
          }));
        }
      } catch (storageError) {
        console.error('Could not process the saved message queue.', storageError);
        if (active) setError('Saved messages could not be accessed for syncing.');
      } finally {
        flushing = false;
        if (active && flushRequestedAgain) {
          flushRequestedAgain = false;
          window.setTimeout(flushQueuedMessages, 0);
        }
      }
    };

    const requestSync = () => { flushQueuedMessages(); };
    requestSync();
    window.addEventListener('online', requestSync);
    window.addEventListener('salonflow:offline-message-queued', requestSync);
    const timer = window.setInterval(requestSync, 30_000);
    return () => {
      active = false;
      window.removeEventListener('online', requestSync);
      window.removeEventListener('salonflow:offline-message-queued', requestSync);
      window.clearInterval(timer);
    };
  }, [sessionReady, user?.id, user?.isActive, usingOfflineSession]);

  useEffect(() => {
    if (!sessionReady) return undefined;
    if (user?.isActive === false) return undefined;
    refreshAnnouncement();
    const timer = window.setInterval(refreshAnnouncement, 15_000);
    return () => window.clearInterval(timer);
  }, [sessionReady, user?.id, user?.role, user?.isActive, refreshAnnouncement]);

  useEffect(() => {
    if (!announcementInfo.announcement) return undefined;
    if (user?.isActive === false) return undefined;
    const expiryDelay = new Date(announcementInfo.announcement.expiresAt).getTime() - Date.now();
    if (expiryDelay <= 0) {
      refreshAnnouncement();
      return undefined;
    }
    const timer = window.setTimeout(refreshAnnouncement, expiryDelay + 25);
    return () => window.clearTimeout(timer);
  }, [announcementInfo, refreshAnnouncement, user?.isActive]);

  useEffect(() => {
    const expectedHash = PAGE_HASHES[page];
    if (window.location.hash === expectedHash) return;
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}${expectedHash}`);
  }, [page]);

  useEffect(() => {
    if (!sessionReady) return;
    if (user?.isActive === false && !['messages', 'notifications', 'home'].includes(page)) {
      setPage('home');
      return;
    }
    const pageAllowed = page === 'home' ||
      (Boolean(user) && (page === 'orders' || page === 'profile' || page === 'settings' || page === 'messages' || page === 'notifications')) ||
      (page === 'salon' && user?.role === 'owner') ||
      (page === 'admin' && user?.role === 'admin');
    if (!pageAllowed) setPage('home');
  }, [page, sessionReady, user]);

  useEffect(() => {
    if (!salonsReady || !sessionReady) return undefined;
    const timer = window.setTimeout(() => setBootLoaderVisible(false), 450);
    return () => window.clearTimeout(timer);
  }, [salonsReady, sessionReady]);

  useEffect(() => {
    if (!bootLoaderVisible) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [bootLoaderVisible]);

  useEffect(() => {
    if (user?.role !== 'user' || user.isActive === false) {
      setMySalonRatings({});
      return undefined;
    }
    if (!isOnline || usingOfflineSession) return undefined;
    let active = true;
    api('/api/salons/my-ratings')
      .then((result) => {
        if (active) setMySalonRatings(result.ratings || {});
      })
      .catch((requestError) => {
        if (active) setError(requestError.message);
      });
    return () => { active = false; };
  }, [user?.id, user?.role, isOnline, usingOfflineSession]);

  useEffect(() => {
    if (user?.isActive === false) return undefined;
    if (!navigator.geolocation) {
      setLocationStatus('unavailable');
      return undefined;
    }
    const watchId = navigator.geolocation.watchPosition(
      applyLocationFix,
      () => {
        if (!locationFixRef.current) setLocationStatus('unavailable');
      },
      { enableHighAccuracy: true, maximumAge: 30_000, timeout: 30_000 }
    );
    return () => navigator.geolocation.clearWatch(watchId);
  }, [applyLocationFix, user?.isActive]);

  useEffect(() => {
    const timer = window.setTimeout(loadSalons, 250);
    return () => window.clearTimeout(timer);
  }, [loadSalons]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      loadSalons();
      loadBookings();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [loadSalons, loadBookings]);

  useEffect(() => {
    loadBookings();
    loadReport();
    loadOwnerSalons();
  }, [loadBookings, loadReport, loadOwnerSalons]);

  useEffect(() => {
    if (user?.role !== 'admin' || user.isActive === false || !isOnline || usingOfflineSession) return;
    api('/api/admin/management/salon-options').then((result) => setAdminSalons(result.salons)).catch((requestError) => setError(requestError.message));
    api('/api/admin/salons/pending').then((result) => setPendingSalons(result.salons)).catch((requestError) => setError(requestError.message));
    api('/api/admin/management/customer-options').then((result) => setAdminCustomers(result.customers)).catch((requestError) => setError(requestError.message));
  }, [user, isOnline, usingOfflineSession]);

  useEffect(() => {
    if (user?.role !== 'owner' || user.isActive === false || !ownerSalonId) return undefined;
    loadQueue();
    const timer = window.setInterval(loadQueue, 20_000);
    return () => {
      ownerQueueRequestRef.current += 1;
      window.clearInterval(timer);
    };
  }, [user, ownerSalonId, loadQueue]);

  const fastest = useMemo(() => salons.filter((salon) => salon.isOpen).sort((a, b) => a.waitMinutes - b.waitMinutes)[0], [salons]);
  const selectedTotal = (selectedSalon?.services || [])
    .filter((service) => selectedServices.includes(service._id))
    .reduce((sum, service) => sum + service.price, 0);
  const advanceAmount = priority === 'express' ? 25 : 1;
  const bookingTotal = selectedTotal + advanceAmount;

  const locateMe = () => {
    if (!navigator.geolocation) {
      notify('Location is not available in this browser.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        if (applyLocationFix(position, true)) notify('Your current location is updated now.');
        else notify('Could not update your location with a reliable fix. Please try again in an open area.');
      },
      (locationError) => {
        if (!locationFixRef.current) setLocationStatus('unavailable');
        notify(locationError.code === 3
          ? 'Could not get a precise location in time. Please try again in an open area.'
          : 'Location permission was not granted. Allow location access in your browser to show distances.');
      },
      { enableHighAccuracy: true, timeout: 30_000, maximumAge: 0 }
    );
  };

  const toggleService = (serviceId) => {
    setSelectedServices((current) => current.includes(serviceId)
      ? current.filter((id) => id !== serviceId)
      : [...current, serviceId]);
  };

  const bookNow = async () => {
    if (!user) {
      setAuthOpen(true);
      return;
    }
    const activeBookingCount = bookings.filter((booking) => ['pending_payment', 'waiting', 'in_service'].includes(booking.status)).length;
    if (['user', 'customer'].includes(user.role) && activeBookingCount >= 2) {
      activeBookingsPromptDismissedRef.current = false;
      setActiveBookingsPromptCount(activeBookingCount);
      setActiveBookingsPromptOpen(true);
      setError('');
      return;
    }
    if (!selectedSalon || !selectedServices.length) {
      notify('Choose at least one service to continue.');
      return;
    }
    if (!appointmentDate || appointmentDate < getLocalDateString()) {
      notify('Choose an appointment date today or later.');
      return;
    }
    setBusy(true);
    try {
      const result = await api('/api/bookings', {
        method: 'POST',
        body: JSON.stringify({
          salonId: selectedSalon.id,
          serviceIds: selectedServices,
          priority,
          appointmentDate,
          appointmentTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        }),
      });
      if (!result.payment?.upiUrl || !result.booking) {
        throw new Error('The server did not return valid UPI payment instructions. Your booking was not completed.');
      }
      setSelectedServices([]);
      setUpiPayment({ booking: result.booking, payment: result.payment });
      await loadBookings();
      refreshNavigationBadges();
    } catch (requestError) {
      if (/at most 2 active bookings/i.test(requestError.message)) {
        activeBookingsPromptDismissedRef.current = false;
        setActiveBookingsPromptCount(Math.max(2, activeBookingCount));
        setActiveBookingsPromptOpen(true);
        setError('');
      } else {
        setError(requestError.message);
      }
    } finally {
      setBusy(false);
    }
  };

  const requestBooking = () => {
    if (!user) {
      bookNow();
      return;
    }
    const activeBookingCount = bookings.filter((booking) => ['pending_payment', 'waiting', 'in_service'].includes(booking.status)).length;
    if (['user', 'customer'].includes(user.role) && activeBookingCount >= 2) {
      activeBookingsPromptDismissedRef.current = false;
      setActiveBookingsPromptCount(activeBookingCount);
      setActiveBookingsPromptOpen(true);
      return;
    }
    setNonRefundableNoticeOpen(true);
  };

  const submitUpiReference = async (bookingId, upiReference) => {
    const result = await api(`/api/bookings/${bookingId}/upi-reference`, {
      method: 'POST',
      body: JSON.stringify({ upiReference }),
    });
    setUpiPayment((current) => current && current.booking.id === bookingId
      ? { ...current, booking: { ...current.booking, ...result.booking, upiReference } }
      : current);
    setBookings((current) => current.map((booking) =>
      String(booking._id || booking.id) === String(bookingId)
        ? { ...booking, upiReference }
        : booking
    ));
    await loadBookings();
    await refreshNavigationBadges();
    return result;
  };

  const openUpiPayment = (booking, payment = booking.upiPayment) => {
    if (!payment?.upiUrl) {
      setError('UPI payment instructions are unavailable for this booking. Contact support before paying.');
      return;
    }
    setUpiPayment({ booking, payment });
  };

  const cancelBooking = async (bookingId) => {
    try {
      const result = await api(`/api/bookings/${bookingId}/cancel`, { method: 'POST' });
      if (result.walletCreditReturned) {
        setUser((current) => current && ({
          ...current,
          walletCredits: (current.walletCredits || 0) + result.walletCreditReturned,
        }));
      }
      setUpiPayment((current) => current?.booking?.id === bookingId ? null : current);
      setBookings((current) => current.map((booking) =>
        String(booking._id || booking.id) === String(bookingId)
          ? { ...booking, status: 'cancelled' }
          : booking
      ));
      notify(result.message);
      await loadBookings();
      await loadSalons();
      return true;
    } catch (requestError) {
      setError(requestError.message);
      notify(requestError.message);
      return false;
    }
  };

  const cancelAllEligibleBookings = async () => {
    const candidates = bookings.filter(canCustomerCancelBooking);
    if (!candidates.length) {
      return 'No bookings can be cancelled right now. In-progress services and bookings awaiting payment review or refund support are protected.';
    }

    const results = await Promise.all(candidates.map(async (booking) => {
      try {
        const result = await api(`/api/bookings/${booking.id || booking._id}/cancel`, { method: 'POST' });
        return { booking, result };
      } catch (requestError) {
        return { booking, error: requestError.message };
      }
    }));

    const successful = results.filter((result) => result.result);
    const failures = results.filter((result) => result.error);
    const creditsReturned = successful.reduce(
      (total, result) => total + (Number(result.result.walletCreditReturned) || 0),
      0
    );
    if (creditsReturned) {
      setUser((current) => current && ({
        ...current,
        walletCredits: (current.walletCredits || 0) + creditsReturned,
      }));
    }

    await Promise.all([loadBookings(), loadSalons()]);
    if (!failures.length) return '';

    const failureDetails = failures.map(({ booking, error: reason }) =>
      `${booking.salonId?.name || booking.salonSnapshot?.name || 'Salon'}: ${reason}`
    ).join(' ');
    const message = `Cancelled ${successful.length} booking${successful.length === 1 ? '' : 's'}. ${failureDetails}`;
    notify(message);
    return message;
  };

  const signOut = async () => {
    const confirmed = await requestConfirmation({
      title: 'Sign out?',
      message: 'Are you sure you want to log out?',
      confirmLabel: 'Sign out',
      danger: true,
    });
    if (!confirmed) return;
    try {
      await api('/api/auth/logout', { method: 'POST' });
      const signedOutUserId = user?.id;
      setUser(null);
      setUsingOfflineSession(false);
      setBookings([]);
      setOwnerSalons([]);
      setOwnerSalonId('');
      setOwnerSalonsLoaded(false);
      setPage('home');
      try {
        await clearOfflineUserData(signedOutUserId);
      } catch (storageError) {
        console.error('Could not clear offline account data after sign-out.', storageError);
        setError('You signed out, but saved account data could not be cleared from this device.');
      }
      notify('You have signed out.');
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const sendMessage = async (path, message) => {
    const result = await api(path, {
      method: 'POST',
      body: JSON.stringify({ message }),
    });
    setActiveConversationId(result.conversationId || '');
    notify(result.message);
    window.setTimeout(() => setPage('messages'), 500);
    return result;
  };

  const setQueueStatus = async (bookingId, status, extra = {}) => {
    try {
      const result = await api(`/api/bookings/${bookingId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status, ...extra }),
      });
      setRejectingBookingId('');
      setRejectionDetails('');
      if (result.warning) setError(result.warning);
      else if (status === 'rejected') notify('Booking rejected and removed from the queue. A feedback email was sent.');
      await loadQueue();
      await loadReport();
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const setCustomerBlocked = async (salonId, customerId, blocked) => {
    if (!await requestConfirmation({
      title: blocked ? 'Block this customer?' : 'Unblock this customer?',
      message: blocked
        ? 'Block this customer from making future bookings at this salon? Their current booking will not be changed.'
        : 'Allow this customer to make new bookings at this salon again?',
      confirmLabel: blocked ? 'Block customer' : 'Unblock customer',
      danger: blocked,
    })) return null;
    try {
      const result = await api(`/api/salons/mine/${salonId}/customers/${customerId}/block`, {
        method: 'PATCH',
        body: JSON.stringify({ blocked }),
      });
      notify(result.message);
      await loadQueue();
      return blocked;
    } catch (requestError) {
      setError(requestError.message);
      return null;
    }
  };

  const setAccountBlocked = async (participant, blocked) => {
    if (!await requestConfirmation({
      title: blocked ? 'Block this account?' : 'Unblock this account?',
      message: blocked
        ? `Restrict ${participant.name || 'this account'} to administrator chat and sign-out only?`
        : `Restore normal access for ${participant.name || 'this account'}?`,
      confirmLabel: blocked ? 'Block account' : 'Unblock account',
      danger: blocked,
    })) return null;
    try {
      const result = await api(`/api/admin/management/customers/${participant._id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !blocked }),
      });
      notify(result.message);
      return result.customer.isActive;
    } catch (requestError) {
      setError(requestError.message);
      return null;
    }
  };

  const retryRejectionEmail = async (bookingId) => {
    try {
      const result = await api(`/api/bookings/${bookingId}/rejection-email`, { method: 'POST' });
      notify(result.message);
      await loadQueue();
    } catch (requestError) {
      setError(requestError.message);
    }
  };
  const setSalonApproval = async (salonId, isApproved) => {
    try {
      await api(`/api/admin/salons/${salonId}/approval`, {
        method: 'PATCH',
        body: JSON.stringify({ isApproved }),
      });
      setPendingSalons((current) => current.filter((salon) => salon.id !== salonId));
      await loadSalons();
      const result = await api('/api/admin/management/salon-options');
      setAdminSalons(result.salons);
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const downloadReport = async () => {
    const params = new URLSearchParams({ period });
    if (reportSalon) params.set('salonId', reportSalon);
    if (user?.role === 'admin' && reportCustomer) params.set('customerId', reportCustomer);
    if (serviceCategory) params.set('serviceCategory', serviceCategory);
    const path = user?.role === 'admin' ? '/api/admin/reports.csv' : '/api/bookings/owner/report.csv';
    try {
      const response = await fetchApiResponse(`${API_BASE}${path}?${params}`, { credentials: 'include' });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.message || 'Could not download report.');
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'salonflow-activity.csv';
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const clearReportFilters = () => {
    setReportSalon('');
    setReportCustomer('');
    setServiceCategory('');
  };

  const createSalon = async (event) => {
    event.preventDefault();
    try {
      const form = newSalon;
      const result = await api('/api/salons', {
        method: 'POST',
        body: JSON.stringify({
          name: form.name,
          city: form.city,
          address: form.address,
          phone: form.phone,
          lat: Number(form.lat),
          lng: Number(form.lng),
          pinCode: form.pinCode,
          services: [{
            name: form.serviceName,
            category: form.serviceCategory,
            price: Number(form.servicePrice),
            durationMinutes: Number(form.serviceDuration),
          }],
        }),
      });
      notify(result.message);
      setShowSalonForm(false);
      await loadOwnerSalons();
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const setSalonOpen = async (salon, isOpen) => {
    if (salonOpenUpdates[salon.id]) return;
    setSalonOpenUpdates((current) => ({ ...current, [salon.id]: true }));
    try {
      await api(`/api/salons/mine/${salon.id}/open`, {
        method: 'PATCH',
        body: JSON.stringify({ isOpen }),
      });
      await loadOwnerSalons();
      await loadSalons();
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSalonOpenUpdates((current) => {
        const next = { ...current };
        delete next[salon.id];
        return next;
      });
    }
  };

  const reportPathForOwner = user?.role === 'owner' && page === 'salon';
  const focusSalonSearch = () => {
    setPage('home');
    if (page === 'home' && salonSearchOpen) {
      searchInputRef.current?.focus();
      searchInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else {
      setSalonSearchOpen(true);
    }
  };
  const openHome = () => {
    setPage('home');
    setSalonSearchOpen(false);
  };
  const openProtectedPage = (destination) => {
    if (destination === 'messages') setActiveConversationId('');
    if (user?.isActive === false && !['messages', 'notifications'].includes(destination)) {
      setPage('home');
      return;
    }
    if (user) {
      setPage(destination);
      return;
    }
    setAuthOpen(true);
  };
  const openAdminBooking = (bookingId) => {
    setAdminBookingFocus((current) => ({ bookingId, requestId: current.requestId + 1 }));
    setAdminDashboardTab('management');
    setPage('admin');
  };
  const consumeAdminBookingFocus = useCallback((requestId) => {
    setAdminBookingFocus((current) => (
      current.requestId === requestId ? { ...current, bookingId: '' } : current
    ));
  }, []);
  const salonList = useLoadMore(salons, JSON.stringify([search, openOnly, maxWait, maxPrice, maxDistance]));
  const ownerSalonList = useLoadMore(ownerSalons, user?.id || '');
  const queueList = useLoadMore(queue, ownerSalonId);
  const blockedCustomerList = useLoadMore(blockedCustomers, ownerSalonId);
  const ownerHistoryList = useLoadMore(ownerBookingHistory, ownerSalonId);
  const pendingSalonList = useLoadMore(pendingSalons, 'admin-pending-salons');
  const reportServiceList = useLoadMore(report?.services || [], JSON.stringify([reportSalon, reportCustomer, serviceCategory, period]));
  const bookingServiceList = useLoadMore(selectedSalon?.services || [], selectedSalon?.id || '');
  const reportSalons = user?.role === 'admin' ? adminSalons : ownerSalons;
  const qrSalon = ownerSalons.find((salon) => salon.id === ownerSalonId) || ownerSalons[0] || null;
  const closeSalonQr = useCallback(() => setSalonQr(null), []);
  const closeOwnerCalendar = useCallback(() => setOwnerCalendarOpen(false), []);
  const reportCategories = [...new Set([
    'Haircut',
    'Beard',
    'Color',
    'Spa',
    'Skin Care',
    ...(user?.role === 'admin' ? adminSalons : ownerSalons).flatMap((salon) =>
      salon.services.map((service) => service.category)
    ),
  ])].sort();
  const visibleWait = selectedSalon?.waitMinutes || 0;
  const salonCallHref = getTelHref(selectedSalon?.phone);
  const selectSalon = (salon, event) => {
    bookingTriggerRef.current = event.currentTarget;
    setSelectedSalon(salon);
    setSelectedServices([]);
    setBookingPanelOpen(window.matchMedia('(max-width: 900px)').matches);
  };

  return (
    <div className={`app-shell ${bootLoaderVisible ? 'is-boot-loading' : ''} ${bookingPanelOpen ? 'booking-dialog-open' : ''}`} aria-busy={bootLoaderVisible}>
      <header className="topbar topbar-no-search">
        <a className="brand" href="#home" onClick={openHome} aria-label="SalonFlow home"><img className="brand-mark" src="/icons/salonflow-logo.svg" alt="" aria-hidden="true" />SalonFlow</a>
        <nav className="nav">
          {user?.isActive === false ? <>
            <a className={page === 'home' ? 'active' : ''} href="#home" onClick={openHome}><svg className="nav-item-icon nav-icon-home" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v16H4z" /><path d="M8 9h8M8 13h5" /></svg><span>Access</span></a>
            <a className={page === 'messages' ? 'active' : ''} href="#messages" onClick={(event) => { event.preventDefault(); openProtectedPage('messages'); }}><MessagesNavIcon active={page === 'messages'} className="nav-item-icon nav-icon-messages" /><span>Messages</span>{unreadMessages > 0 && <span className="nav-unread-badge">{unreadMessages > 99 ? '99+' : unreadMessages}</span>}</a>
            <button className={`nav-bell-button ${page === 'notifications' ? 'active' : ''} ${upiReturnAttention ? 'attention' : ''}`} type="button" aria-label={`Notifications${unreadNotifications ? `, ${unreadNotifications} unread` : ''}`} title="Notifications" onClick={() => openProtectedPage('notifications')}>
              <span className="nav-bell-emoji" aria-hidden="true"><span className="nav-bell-glyph">🔔</span></span>
              {unreadNotifications > 0 && <span className="nav-unread-badge">{unreadNotifications > 99 ? '99+' : unreadNotifications}</span>}
            </button>
            <button className="nav-signout-button signout-button" type="button" onClick={signOut}><svg className="nav-item-icon nav-icon-signout" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 4H5v16h5M14 8l4 4-4 4M8 12h10" /></svg><span>Sign out</span></button>
          </> : <>
          <a className={page === 'home' && !salonSearchOpen ? 'active' : ''} aria-current={page === 'home' && !salonSearchOpen ? 'page' : undefined} href="#home" onClick={openHome}><svg className="nav-item-icon nav-icon-home" viewBox="0 0 24 24" aria-hidden="true"><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z" /></svg><span>Home</span></a>
          <button className={`nav-search-button ${salonSearchOpen ? 'active' : ''}`} type="button" onClick={focusSalonSearch} aria-label="Search salons"><svg className="nav-item-icon nav-icon-search" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.5 4.5" /></svg><span>Search</span></button>
          <a className={page === 'messages' ? 'active' : ''} aria-current={page === 'messages' ? 'page' : undefined} href="#messages" onClick={(event) => { event.preventDefault(); openProtectedPage('messages'); }}><MessagesNavIcon active={page === 'messages'} className="nav-item-icon nav-icon-messages" /><span>Messages</span>{unreadMessages > 0 && <span className="nav-unread-badge">{unreadMessages > 99 ? '99+' : unreadMessages}</span>}</a>
          <a className={page === 'orders' ? 'active' : ''} aria-current={page === 'orders' ? 'page' : undefined} href="#orders" onClick={(event) => { event.preventDefault(); openProtectedPage('orders'); }}><svg className="nav-item-icon nav-icon-history" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3.5 2" /></svg><span>History</span></a>
          <button
            className={`profile-avatar ${user?.profileImage ? 'has-photo' : ''} ${page === 'profile' ? 'is-active' : ''}`}
            onClick={() => {
              if (user) setPage('profile');
              else {
                setAuthOpen(true);
              }
            }}
            aria-label={user ? `Open ${user.name}'s account` : 'Sign in to your account'}
            title={user ? 'Your account' : 'Sign in'}
            data-nav-label="account"
          >
            {user?.profileImage
              ? <img src={user.profileImage} alt="" />
              : <span>{getInitials(user?.name || '')}</span>}
          </button>
          {user?.role === 'admin' && <a className={page === 'admin' ? 'active' : ''} aria-current={page === 'admin' ? 'page' : undefined} href="#dashboard" onClick={() => setPage('admin')}><svg className="nav-item-icon nav-icon-admin" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3h8v8H3zM13 3h8v5h-8zM13 10h8v11h-8zM3 13h8v8H3z" /></svg><span>Admin</span></a>}
          {user?.role === 'owner' && <a className={page === 'salon' ? 'active' : ''} aria-current={page === 'salon' ? 'page' : undefined} href="#owner" onClick={() => setPage('salon')}><svg className="nav-item-icon nav-icon-salon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10h18v10H3zM2 10l2-6h16l2 6M8 20v-6h8v6M7 8v2M12 8v2M17 8v2" /></svg><span>My salon</span></a>}
          <button className={`nav-bell-button ${page === 'notifications' ? 'active' : ''} ${upiReturnAttention ? 'attention' : ''}`} type="button" aria-label={`Notifications${unreadNotifications ? `, ${unreadNotifications} unread` : ''}`} title={upiReturnAttention ? 'Tap to submit your UPI reference' : 'Notifications'} onClick={() => openProtectedPage('notifications')}>
            <span className="nav-bell-emoji" aria-hidden="true"><span className="nav-bell-glyph">🔔</span></span>
            {unreadNotifications > 0 && <span className="nav-unread-badge">{unreadNotifications > 99 ? '99+' : unreadNotifications}</span>}
          </button>
          </>}
        </nav>
      </header>
      {(!isOnline || usingOfflineSession) && <div className="offline-session-banner" role="status">
        {usingOfflineSession
          ? 'Offline account view — saved chats, booking history, and salon listings are shown when available. Reconnect to verify your account and sync changes.'
          : 'You are offline — saved content is available; bookings, payments, and other server actions need an internet connection.'}
      </div>}
      {user?.isActive !== false && announcementLoadError && sessionReady && <div className="announcement-load-error" role="alert">Could not load the admin announcement. {announcementLoadError}</div>}
      {user?.isActive !== false && announcementInfo.announcement && sessionReady && <aside className="admin-announcement-banner" aria-live="polite">
        <span className="announcement-alert-symbol" aria-hidden="true">⚠</span>
        <div><strong>Important message from admin</strong><p>{announcementInfo.announcement.message}</p></div>
      </aside>}
      {!user && announcementInfo.hasActiveAnnouncement && sessionReady && <button className="admin-announcement-teaser" type="button" onClick={() => {
        setAuthOpen(true);
      }}>
        <span className="announcement-alert-symbol" aria-hidden="true">⚠</span>
        <span><strong>Important message from admin</strong><small>Sign in or create an account to view it.</small></span>
        <span className="announcement-teaser-arrow" aria-hidden="true">→</span>
      </button>}

      <main id="home">
        {page === 'settings' && user ? (
          <SettingsPage
            settings={appSettings}
            storageError={appSettingsState.error}
            onChange={changeAppSetting}
            onReset={resetAppSettings}
            onBack={() => setPage('profile')}
          />
        ) : page === 'messages' && user ? (
          <MessagesPage
            key={user.id}
            user={user}
            usingOfflineSession={usingOfflineSession}
            initialConversationId={activeConversationId}
            onConversationChange={setActiveConversationId}
            onConfirm={requestConfirmation}
            onOpenAdminChat={startAdminConversation}
            openingAdminChat={openingAdminChat}
            openingAdminChatLoader={openingAdminChatLoader}
            ownerSalons={ownerSalons}
            onOwnerBlock={setCustomerBlocked}
            onAdminBlock={setAccountBlocked}
          />
        ) : page === 'notifications' && user ? (
          <NotificationsPage
            userId={user.id}
            usingOfflineSession={usingOfflineSession}
            onUnreadChange={setUnreadNotifications}
            isAdmin={user.role === 'admin'}
            isCustomer={['user', 'customer'].includes(user.role)}
            onOpenBooking={user.role === 'admin' ? openAdminBooking : undefined}
            onSubmitUpiReference={submitUpiReference}
            onCancelBooking={cancelBooking}
          />
        ) : user?.isActive === false ? (
          <RestrictedAccountPage
            onOpenAdminChat={() => startAdminConversation().catch((requestError) => setError(requestError.message))}
            onOpenNotifications={() => openProtectedPage('notifications')}
            onSignOut={signOut}
            openingAdminChat={openingAdminChat}
            openingAdminChatLoader={openingAdminChatLoader}
          />
        ) : page === 'orders' && user ? (
          <OrdersHistoryPage key={`${user.id}-${user.role}`} user={user} serverClockOffsetMs={serverClockOffsetMs} onClockSync={setServerClockOffsetMs} onBack={openHome} onCancelBooking={cancelBooking} usingOfflineSession={usingOfflineSession} />
        ) : page === 'profile' && user ? (
          user.role === 'owner' ? (
            <SalonProfilePage
              key={user.id}
              user={user}
              salons={ownerSalons}
              loaded={ownerSalonsLoaded}
              onRefresh={loadOwnerSalons}
              onSalonChanged={loadSalons}
              onUserUpdated={setUser}
              onBack={openHome}
              onSignOut={signOut}
              onOpenSettings={() => setPage('settings')}
            />
          ) : (
            <ProfilePage
              key={user.id}
              user={user}
              onUserUpdated={setUser}
              onBack={openHome}
              onSignOut={signOut}
              onAnnouncementChanged={refreshAnnouncement}
              onOpenSettings={() => setPage('settings')}
            />
          )
        ) : (
          <>
        {/* <section className="hero">
          <div className="hero-copy">
            <span className="eyebrow">Your time, beautifully booked</span>
            <h1>Good hair days.<br /><span>Without the wait.</span></h1>
            <p>Find a nearby barber, see the live wait estimate, and save your place before you arrive.</p>
            <div className="hero-trust"><span>Real-time queue estimates</span><span>Book in a few taps</span></div>
          </div>
          <div className="hero-art" aria-label="Salon booking illustration">
            <div className="art-glow" />
            <div className="art-circle"><span className="art-scissors">✂</span></div>
            <div className="floating-card floating-top"><span className="live-dot" /> LIVE QUEUE <strong>{salons.reduce((sum, salon) => sum + salon.queueCount, 0)} waiting</strong></div>
            <div className="floating-card floating-bottom"><div><small>QUICKEST NEAR YOU</small><strong>{fastest?.name || 'Find your favourite'}</strong><small>{fastest ? `${formatWaitDuration(fastest.waitMinutes)} estimated wait` : 'Turn on location to get started'}</small></div></div>
            <div className="art-caption">Look sharp.<br />Feel like you.</div>
          </div>
        </section> */}

        {page !== 'salon' && page !== 'admin' && <section className="filter-section" id="discover">
          {page === 'home' && salonSearchOpen && <div className="home-search" id="salon-search">
            <div className="search-box">
              <input ref={searchInputRef} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Salon name, street, or area" aria-label="Search salons" />
              {search && <button className="search-clear-button close-control" type="button" onClick={() => setSearch('')} aria-label="Clear salon search" title="Clear search">×</button>}
              <button className="search-submit-button" type="button" onClick={loadSalons} aria-label="Search salons" title="Search salons">
                <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.5 4.5" /></svg>
              </button>
            </div>
            <button className="location-button" onClick={locateMe}>
              <svg className="location-map-icon" viewBox="0 0 24 24" aria-hidden="true">
                <defs>
                  <clipPath id="location-pin-clip">
                    <path d="M12 2.25a7 7 0 0 0-7 7c0 5.2 7 12.5 7 12.5s7-7.3 7-12.5a7 7 0 0 0-7-7Z" />
                  </clipPath>
                </defs>
                <g clipPath="url(#location-pin-clip)">
                  <path fill="#4285f4" d="M4 2h16v20H4z" />
                  <path fill="#ea4335" d="M4 2h8v8H4z" />
                  <path fill="#fbbc04" d="M12 2h8v8h-8z" />
                  <path fill="#34a853" d="M4 10h8v12H4z" />
                </g>
                <circle cx="12" cy="9.25" r="3" fill="#fff" />
              </svg>
              {location ? 'Update my location' : 'Use my current location'}
            </button>
          </div>}
          {/* <div className="section-heading">
            <div><span className="eyebrow">Made for your neighbourhood</span><h2>Find your next favourite Salon</h2></div>
            <span className="result-count">{salons.length} salon{salons.length === 1 ? '' : 's'} nearby</span>
          </div> */}
          <div className="filter-bar">
            <label className="check-filter"><input type="checkbox" checked={openOnly} onChange={(event) => setOpenOnly(event.target.checked)} /><span>Open now</span></label>
            <SearchableSelect className="salon-filter-select" triggerClassName="filter-select wait-filter" label="Waiting time" showLabel={false} aria-label="Wait time filter" value={maxWait} onChange={(event) => setMaxWait(event.target.value)}><option value="">Waiting time</option><option value="10">Up to 10 min</option><option value="15">Up to 15 min</option><option value="20">Up to 20 min</option><option value="30">Up to 30 min</option><option value="45">Up to 45 min</option><option value="60">Up to 60 min</option><option value="90">Up to 90 min</option><option value="120">Up to 2 hours</option></SearchableSelect>
            <SearchableSelect className="salon-filter-select" triggerClassName="filter-select" label="Service price" showLabel={false} aria-label="Service price filter" value={maxPrice} onChange={(event) => setMaxPrice(event.target.value)}><option value="">Any price</option><option value="100">Up to ₹100</option><option value="150">Up to ₹150</option><option value="200">Up to ₹200</option><option value="250">Up to ₹250</option><option value="300">Up to ₹300</option><option value="350">Up to ₹350</option><option value="400">Up to ₹400</option><option value="500">Up to ₹500</option><option value="1000">Up to ₹1,000</option></SearchableSelect>
            <SearchableSelect className="salon-filter-select" triggerClassName="filter-select" label="Distance" showLabel={false} aria-label="Distance filter" value={maxDistance} onChange={(event) => { setMaxDistance(event.target.value); if (event.target.value && !location) locateMe(); }}><option value="">Any distance</option><option value="2">2 km</option><option value="5">5 km</option><option value="10">10 km</option><option value="25">25 km</option></SearchableSelect>
          </div>
          {!location && <p className="fine-print">{locationStatus === 'detecting' ? 'Detecting your location automatically. Allow the browser location prompt to calculate nearby distances and directions.' : locationStatus === 'imprecise' ? 'Getting a usable location fix. Distances will appear when the device provides one.' : 'Location is unavailable. Allow location access in your browser to calculate distances and directions; you can still search by area.'}{maxDistance ? ' The distance filter will apply when location is available.' : ''}</p>}
          {error && <div className="alert" role="alert"><span>{error}</span><button className="icon-button close-control" onClick={() => setError('')} aria-label="Dismiss error">×</button></div>}
          <div className={`discover-grid ${bookingPanelOpen ? 'booking-open' : ''}`}>
            <div className="salon-list">
              {!salons.length && !error && <div className="empty-state"><h3>No salons match just yet</h3><p>Try a wider search or remove one of your filters.</p></div>}
              {salonList.visibleItems.map((salon) => {
                const index = salons.findIndex((item) => item.id === salon.id);
                const salonImages = [salon.image, ...(salon.images || [])].filter(Boolean);
                const imageIndex = salonImageIndexes[salon.id] || 0;
                const displayedImage = salonImages[imageIndex] || salonImages[0];
                return (
                <article
                  className={`salon-card ${selectedSalon?.id === salon.id ? 'selected' : ''}`}
                  key={salon.id}
                  role="button"
                  tabIndex={0}
                  onClick={(event) => selectSalon(salon, event)}
                  onKeyDown={(event) => {
                    if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                      event.preventDefault();
                      selectSalon(salon, event);
                    }
                  }}
                >
                  <div className={`salon-cover cover-${index % 3}`} style={displayedImage ? { backgroundImage: `linear-gradient(180deg, transparent, rgba(33,24,24,.34)), url("${displayedImage}")` } : undefined}>
                    <span className={`open-pill ${salon.isOpen ? 'is-open' : 'is-closed'}`}><i />{salon.isOpen ? 'Open now' : 'Closed'}</span>
                    {salonImages.length > 1 && <>
                      <button className="salon-image-nav salon-image-prev" type="button" aria-label={`Previous photo of ${salon.name}`} onClick={(event) => {
                        event.stopPropagation();
                        setSalonImageIndexes((current) => ({ ...current, [salon.id]: (imageIndex - 1 + salonImages.length) % salonImages.length }));
                      }}>‹</button>
                      <button className="salon-image-nav salon-image-next" type="button" aria-label={`Next photo of ${salon.name}`} onClick={(event) => {
                        event.stopPropagation();
                        setSalonImageIndexes((current) => ({ ...current, [salon.id]: (imageIndex + 1) % salonImages.length }));
                      }}>›</button>
                    </>}
                  </div>
                  <div className="salon-card-body">
                    <div className="salon-card-info">
                      <div className="title-row"><h3>{salon.name}</h3><span className="rating">{salon.ratingCount ? `★ ${salon.rating.toFixed(1)} (${salon.ratingCount})` : 'New'}</span></div>
                      <div className="salon-rating-row">
                        <span>{mySalonRatings[salon.id] ? `Your rating: ${mySalonRatings[salon.id]}/5` : 'Rate this salon'}</span>
                        <div className="salon-rating-stars" role="group" aria-label={`Rate ${salon.name}`}>
                          {[1, 2, 3, 4, 5].map((star) => (
                            <button
                              key={star}
                              type="button"
                              className={star <= (mySalonRatings[salon.id] || 0) ? 'is-selected' : ''}
                              aria-label={`Rate ${salon.name} ${star} out of 5 stars`}
                              aria-pressed={mySalonRatings[salon.id] === star}
                              disabled={ratingSavingFor === salon.id}
                              onClick={(event) => {
                                event.stopPropagation();
                                submitSalonRating(salon.id, star);
                              }}
                            >★</button>
                          ))}
                        </div>
                      </div>
                      <p className="salon-address">{salon.address}, {salon.city}</p>
                      <div className="salon-metrics">
                        <span><span aria-hidden="true">⏰</span> {formatWaitDuration(salon.waitMinutes)} wait</span>
                        <span title={locationFixRef.current ? `Straight-line distance; location accuracy is about ±${Math.round(locationFixRef.current.accuracy)} m. Google Maps provides the road route distance.` : 'Straight-line distance; Google Maps provides the road route distance'}><span aria-hidden="true">📍</span> {formatSalonDistance(salon.distanceKm, locationFixRef.current?.accuracy)}</span>
                        <span><span aria-hidden="true">👤</span> {salon.queueCount} waiting</span>
                      </div>
                    </div>
                    {!!salon.services.length && <div className="service-tags">{salon.services.map((service) => <span key={service._id}>{service.name} · {money(service.price)}</span>)}</div>}
                    <div className="salon-card-quick-actions">
                      <MapsLocateLink salon={salon} location={location} stopPropagation />
                      <SalonVisitingCardButton salon={salon} />
                    </div>
                  </div>
                </article>
                );
              })}
              <LoadMoreButton shown={salonList.visibleItems.length} total={salons.length} onClick={salonList.loadMore} label="salons" />
            </div>

            {bookingPanelOpen && <button className="booking-modal-backdrop" type="button" onClick={closeBookingPanel} aria-label="Close booking details" />}
            <aside className={`booking-panel ${bookingPanelOpen ? 'is-mobile-open' : ''}`} id="booking" role={bookingPanelOpen ? 'dialog' : undefined} aria-modal={bookingPanelOpen ? 'true' : undefined} aria-labelledby="booking-panel-title">
              <div className="booking-panel-head"><span className="eyebrow">Book Your Slot</span><button ref={bookingCloseRef} className="icon-button booking-mobile-close close-control" type="button" onClick={closeBookingPanel} aria-label="Close booking details">×</button><h2 id="booking-panel-title">{selectedSalon?.name || 'Choose a salon'}</h2><p>{selectedSalon ? `${selectedSalon.address}, ${selectedSalon.city}` : 'Select a salon to see its services and queue.'}</p></div>
              {selectedSalon && (
                <>
                  <div className="booking-salon-status" role="status"><span className="booking-status-label">Status</span><strong className={`booking-status-badge ${selectedSalon.isOpen ? 'is-open' : 'is-closed'}`}>{selectedSalon.isOpen ? 'OPEN' : 'CLOSED'}</strong></div>
                  <div className="salon-contact">
                    {salonCallHref
                      ? <a className="booking-call-action" href={salonCallHref} aria-label={`Call ${selectedSalon.name}`} title={`Call ${selectedSalon.name}`}><PhoneIcon className="booking-phone-icon" /><span>Call</span></a>
                      : <button className="booking-call-action" type="button" aria-label="Salon phone number unavailable" title="Salon phone number unavailable" disabled><PhoneIcon className="booking-phone-icon" /><span>Call</span></button>}
                    <button className="booking-message-action" type="button" onClick={() => {
                      if (user) setMessageSalonId((current) => current === selectedSalon.id ? '' : selectedSalon.id);
                      else {
                        setAuthOpen(true);
                      }
                    }}><svg className="booking-message-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5h16a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-8l-5 3v-3H4A1.5 1.5 0 0 1 2.5 16v-9A1.5 1.5 0 0 1 4 5.5Z" /><path d="M8 10h8M8 13.5h5" /></svg><span>Message</span></button>
                    <MapsLocateLink salon={selectedSalon} location={location} className="booking-map-link" />
                  </div>
                  {messageSalonId === selectedSalon.id && <MessageComposer recipient={`the owner of ${selectedSalon.name}`} onClose={() => setMessageSalonId('')} onSend={(message) => sendMessage(`/api/salons/${selectedSalon.id}/message`, message)} />}
                  <div className="queue-spotlight"><span className="queue-icon">◷</span><div><small>ESTIMATED WAIT</small><strong>{formatWaitDuration(visibleWait)}</strong></div><span className="queue-live"><i /> Live</span></div>
                  <label className="appointment-date-field">Appointment date<input type="date" value={appointmentDate} min={getLocalDateString()} onChange={(event) => setAppointmentDate(event.target.value)} required /><small>Choose today, tomorrow, or another available day.</small></label>
                  <div className="service-picker"><h3>Choose your services</h3>{bookingServiceList.visibleItems.map((service) => (
                    <label className="service-option" key={service._id}>
                      <input type="checkbox" checked={selectedServices.includes(service._id)} onChange={() => toggleService(service._id)} />
                      <span className="service-check" />
                      <span className="service-info"><strong>{service.name}</strong><small>{service.durationMinutes} min · {service.category}</small></span>
                      <strong className="service-price">{money(service.price)}</strong>
                    </label>
                  ))}<LoadMoreButton shown={bookingServiceList.visibleItems.length} total={selectedSalon.services.length} onClick={bookingServiceList.loadMore} label="services" /></div>
                  <div className="option-group"><span>Choose your booking type</span><div className="segmented"><button type="button" className={priority === 'standard' ? 'active' : ''} onClick={() => setPriority('standard')}>Standard · Pay ₹1</button><button type="button" className={priority === 'express' ? 'active' : ''} onClick={() => setPriority('express')}>Express · Pay ₹25</button></div></div>
                  <div className="upi-price-breakdown">
                    <div><span>Selected services (pay at salon)</span><strong>{money(selectedTotal)}</strong></div>
                    <div><span>{priority === 'express' ? 'Express advance (pay now)' : 'Reservation advance (pay now)'}</span><strong>{money(advanceAmount)}</strong></div>
                    <div className="upi-payment-total"><span>Total booking cost</span><strong>{money(bookingTotal)}</strong></div>
                  </div>
                  {priority === 'express' && <p className="fine-print">Express bookings are placed ahead of waiting standard bookings; customers already in service are not interrupted.</p>}
                  <p className="fine-print">The advance is paid to the platform account. Pay the selected service charges directly to the salon after your visit. Your queue place is confirmed only after the advance is verified.</p>
                  <button className="button button-primary full-width book-button" disabled={busy || !selectedSalon.isOpen || !selectedServices.length} onClick={requestBooking}>{busy ? 'Preparing UPI payment…' : selectedSalon.isOpen ? `Continue · Pay ${money(advanceAmount)}` : 'Salon currently closed'}</button>
                  <p className="secure-note">UPI intent and a locally generated QR are provided. The booking stays pending until payment is verified.</p>
                </>
              )}
            </aside>
          </div>
        </section>}

        {user?.role === 'owner' && page === 'salon' && (
          <section className="dashboard-section" id="owner">
            <div className="owner-studio-heading">
              <BackArrowButton onClick={openHome} className="section-back-navigation" />
              <strong className="owner-studio-title">Owner studio</strong>
              <div className="owner-studio-actions">
                <button
                  className="salon-qr-top-button"
                  type="button"
                  onClick={() => qrSalon && setSalonQr(qrSalon)}
                  disabled={!qrSalon?.isApproved}
                  title={qrSalon?.isApproved ? `Create and download a QR code for ${qrSalon.name}` : 'A QR code is available after a salon is approved'}
                  aria-label={qrSalon ? `Show QR code for ${qrSalon.name}` : 'Add a salon to create a QR code'}
                >
                  <svg className="salon-qr-top-icon" viewBox="0 0 32 32" aria-hidden="true">
                    <path d="M3 3h10v10H3zM19 3h10v10H19zM3 19h10v10H3zM19 19h4v4h-4zM26 19h3v3h-3zM26 26h3v3h-3zM19 26h4v3h-4z" />
                    <path d="M6 6h4v4H6zM22 6h4v4h-4zM6 22h4v4H6z" className="salon-qr-icon-cutout" />
                  </svg>
                  <span className="salon-qr-top-copy"><strong>Show QR</strong></span>
                </button>
                {ownerSalonId && <button
                  className={`salon-qr-top-button owner-calendar-top-button ${ownerHasFutureBookings ? 'has-upcoming-bookings' : ''}`}
                  type="button"
                  disabled={!isOnline}
                  onClick={() => setOwnerCalendarOpen(true)}
                  aria-label={`Open booking calendar for ${ownerSalons.find((salon) => salon.id === ownerSalonId)?.name || 'selected salon'}`}
                  title={!isOnline ? 'Connect to the internet to open the salon calendar' : ownerHasFutureBookings ? 'View calendar and confirmed future bookings' : 'Open this salon’s calendar'}
                >
                  <svg className="salon-qr-top-icon owner-calendar-top-icon" viewBox="0 0 32 32" aria-hidden="true">
                    <rect x="4" y="7" width="24" height="21" rx="3" />
                    <path d="M10 4v6M22 4v6M4 13h24M9 18h4M17 18h5M9 23h4" />
                  </svg>
                  <span className="salon-qr-top-copy"><strong>Calendar</strong></span>
                  {ownerHasFutureBookings && <span className="owner-calendar-upcoming-dot" aria-label="Has future bookings" />}
                </button>}
                <button className="button button-soft" onClick={() => setShowSalonForm((visible) => !visible)}>{showSalonForm ? 'Close form' : '+ Add a salon'}</button>
              </div>
            </div>
            {showSalonForm && (
              <form className="salon-setup panel-box" onSubmit={createSalon}>
                <h3>Submit a salon for approval</h3>
                <div className="form-grid">
                  {[
                    ['name', 'Salon name'], ['city', 'City'], ['address', 'Street address'], ['phone', 'Phone'],
                    ['serviceName', 'First service'], ['serviceCategory', 'Service category'],
                    ['servicePrice', 'Price in ₹'], ['serviceDuration', 'Duration in minutes'],
                  ].map(([key, label]) => <label key={key}>{label}<input required value={newSalon[key]} onChange={(event) => setNewSalon((current) => ({ ...current, [key]: event.target.value }))} /></label>)}
                  <CoordinateFields latitude={newSalon.lat} longitude={newSalon.lng} pinCode={newSalon.pinCode} onChange={(field, value) => setNewSalon((current) => ({ ...current, [field]: value }))} onError={setError} currentLocationLabel="◎ Use my current location for the salon" />
                </div>
                <button className="button button-primary" type="submit">Submit for review</button>
              </form>
            )}
            <div className="owner-grid">
              <div className="panel-box">
                <div className="panel-title-row"><h3>Salon operations</h3></div>
                {!ownerSalons.length && <p className="muted">Add a salon to start managing its queue. New salons need admin approval before customers can book.</p>}
                {ownerSalonList.visibleItems.map((salon) => <div className="owner-salon-row" key={salon.id}>
                  <div><strong>{salon.name}</strong><small>{salon.city} · {salon.isApproved ? 'Approved' : 'Awaiting approval'}</small></div>
                  <label className={`salon-status-toggle ${salon.isOpen ? 'is-open' : 'is-closed'} ${salonOpenUpdates[salon.id] ? 'is-updating' : ''}`} title={salon.isApproved ? 'Toggle salon open status' : 'Salon must be approved before opening'} aria-busy={Boolean(salonOpenUpdates[salon.id])}>
                    <input type="checkbox" role="switch" aria-label={`${salon.name} open status`} disabled={!salon.isApproved || Boolean(salonOpenUpdates[salon.id])} checked={salon.isOpen} onChange={(event) => setSalonOpen(salon, event.target.checked)} />
                    <span className="salon-status-track" aria-hidden="true"><span /></span>
                    <strong>{salonOpenUpdates[salon.id] ? <><span className="salon-status-spinner" aria-hidden="true" />Updating…</> : salon.isOpen ? 'Open' : 'Closed'}</strong>
                  </label>
                </div>)}
                <LoadMoreButton shown={ownerSalonList.visibleItems.length} total={ownerSalons.length} onClick={ownerSalonList.loadMore} label="salons" />
              </div>
              <div className="panel-box queue-panel">
                <div className="panel-title-row"><h3>Live queue</h3><SearchableSelect className="owner-queue-salon-select" label="Choose salon" showLabel={false} value={ownerSalonId} onChange={(event) => { setOwnerHasFutureBookings(false); setOwnerSalonId(event.target.value); }} aria-label="Choose salon"><option value="">Choose salon</option>{ownerSalons.map((salon) => <option key={salon.id} value={salon.id}>{salon.name}</option>)}</SearchableSelect></div>
                {!queue.length && <p className="muted">No customers are waiting right now.</p>}
                {blockedCustomers.length > 0 && <section className="blocked-customers">
                  <h4>Blocked customers ({blockedCustomers.length})</h4>
                  {blockedCustomerList.visibleItems.map((customer) => <div className="blocked-customer-row" key={customer.id}>
                    <span><strong>{customer.name}</strong><small>{customer.email || customer.contactPhone || 'Customer'}</small></span>
                    <button className="button button-soft button-small" onClick={() => setCustomerBlocked(ownerSalonId, customer.id, false)}>Unblock</button>
                  </div>)}
                  <LoadMoreButton shown={blockedCustomerList.visibleItems.length} total={blockedCustomers.length} onClick={blockedCustomerList.loadMore} label="customers" />
                </section>}
                {queueList.visibleItems.map((booking) => <div className="queue-row" key={booking.id}>
                  <span className="queue-number">{booking.status === 'in_service' ? '✂' : `#${booking.queuePosition}`}</span>
                  <div className="queue-customer"><strong>{booking.user?.name || 'Customer'}</strong><small>{booking.services.map((service) => service.name).join(' + ')} · {booking.priority}</small>{booking.status === 'in_service' && <ServiceCountdown booking={booking} serverClockOffsetMs={serverClockOffsetMs} />}</div>
                  <button className="button button-soft button-small" onClick={() => setMessageBookingId((current) => current === booking.id ? '' : booking.id)}>Message</button>
                  {booking.status === 'waiting' && <>
                    <button className="button button-primary button-small" onClick={() => setQueueStatus(booking.id, 'in_service')}>Start</button>
                    <button className="button button-soft button-small reject-queue-button" onClick={() => { setRejectingBookingId((current) => current === booking.id ? '' : booking.id); setRejectionDetails(''); }}>Reject</button>
                  </>}
                  {booking.status === 'in_service' && <button className="button button-soft button-small" onClick={() => setQueueStatus(booking.id, 'completed')}>Complete</button>}
                  {booking.user?._id && <button className="button button-soft button-small" onClick={() => setCustomerBlocked(ownerSalonId, booking.user._id, !booking.customerBlocked)}>{booking.customerBlocked ? 'Unblock customer' : 'Block customer'}</button>}
                  {rejectingBookingId === booking.id && <form className="queue-rejection-form" onSubmit={(event) => {
                    event.preventDefault();
                    setQueueStatus(booking.id, 'rejected', { rejectionReasonCode, rejectionDetails });
                  }}>
                    <SearchableSelect label="Reason for rejection" value={rejectionReasonCode} onChange={(event) => setRejectionReasonCode(event.target.value)} required>
                      <option value="no_show">Customer did not arrive</option>
                      <option value="late_arrival">Customer arrived after their queue slot</option>
                      <option value="declined_service">Customer declined the service</option>
                      <option value="payment_issue">Customer could not complete payment</option>
                      <option value="other">Other</option>
                    </SearchableSelect>
                    <label>Additional details{rejectionReasonCode === 'other' ? ' (required)' : ' (optional)'}<textarea value={rejectionDetails} onChange={(event) => setRejectionDetails(event.target.value)} maxLength={500} rows={2} placeholder="Add a brief, factual explanation." required={rejectionReasonCode === 'other'} /></label>
                    <p className="fine-print">This removes the booking from the queue and emails the reason to the customer. Payment records are not changed.</p>
                    <div className="queue-rejection-actions"><button className="button button-primary button-small" type="submit" disabled={rejectionReasonCode === 'other' && !rejectionDetails.trim()}>Confirm rejection</button><button className="button button-soft button-small" type="button" onClick={() => setRejectingBookingId('')}>Keep in queue</button></div>
                  </form>}
                  {messageBookingId === booking.id && <MessageComposer recipient={booking.user?.name || 'customer'} onClose={() => setMessageBookingId('')} onSend={(message) => sendMessage(`/api/bookings/${booking.id}/message`, message)} />}
                </div>)}
                <LoadMoreButton shown={queueList.visibleItems.length} total={queue.length} onClick={queueList.loadMore} label="bookings" />
              </div>
            </div>
            <section className="panel-box owner-booking-history">
              <div className="panel-title-row"><div><h3>Booking history</h3></div></div>
              {!ownerBookingHistory.length && <p className="muted">No booking history for this salon yet.</p>}
              {ownerHistoryList.visibleItems.map((booking) => <article className="owner-booking-history-row" key={booking._id}>
                <div><strong>{booking.userId?.name || 'Customer'} · {booking.services.map((service) => service.name).join(', ')}</strong><small>{booking.appointmentDate ? `Appointment: ${formatAppointmentDate(booking.appointmentDate)} · ` : ''}Booked: {new Date(booking.createdAt).toLocaleString()}</small><ServiceTimeSummary booking={booking} />{booking.status === 'rejected' && booking.rejectionReason && <small>Rejection reason: {booking.rejectionReason}</small>}{booking.rejectionFeedback && <small>Customer feedback: {booking.rejectionFeedback}</small>}{booking.status === 'rejected' && !booking.rejectionEmailSentAt && booking.userId?.email && <button className="button button-soft button-small" onClick={() => retryRejectionEmail(booking._id)}>Retry rejection email</button>}{booking.userId?._id && <button className="button button-soft button-small owner-history-block-button" onClick={() => setCustomerBlocked(ownerSalonId, booking.userId._id, !booking.customerBlocked)}>{booking.customerBlocked ? 'Unblock customer' : 'Block customer'}</button>}</div>
                <span className={`status-pill status-${booking.status}`}>{bookingStatusLabel(booking.status)}</span>
              </article>)}
              <LoadMoreButton shown={ownerHistoryList.visibleItems.length} total={ownerBookingHistory.length} onClick={ownerHistoryList.loadMore} label="bookings" />
            </section>
          </section>
        )}

        {user?.role === 'admin' && page === 'admin' && (
          <section className="dashboard-section" id="dashboard">
            <div className="admin-dashboard-heading">
              <BackArrowButton onClick={openHome} className="section-back-navigation" />
              <strong className="owner-studio-title">{adminDashboardTab === 'dashboard' ? 'Admin dashboard' : 'Management dashboard'}</strong>
              <span aria-hidden="true" />
            </div>
            <div className="segmented admin-dashboard-tabs" role="tablist" aria-label="Admin dashboards">
              <button id="admin-dashboard-tab" type="button" role="tab" aria-selected={adminDashboardTab === 'dashboard'} aria-controls="admin-dashboard-panel" className={adminDashboardTab === 'dashboard' ? 'active' : ''} onClick={() => setAdminDashboardTab('dashboard')}>Admin dashboard</button>
              <button id="management-dashboard-tab" type="button" role="tab" aria-selected={adminDashboardTab === 'management'} aria-controls="management-dashboard-panel" className={adminDashboardTab === 'management' ? 'active' : ''} onClick={() => setAdminDashboardTab('management')}>Management dashboard</button>
            </div>
            <div id="admin-dashboard-panel" role="tabpanel" aria-labelledby="admin-dashboard-tab" hidden={adminDashboardTab !== 'dashboard'}>
            <div className="report-controls admin-dashboard-controls"><SearchableSelect className="report-period-select" label="Period" showLabel={false} value={period} onChange={(event) => setPeriod(event.target.value)}><option value="day">Today</option><option value="week">This week</option><option value="month">This month</option><option value="year">This year</option></SearchableSelect><SearchableSelect label="Salon" showLabel={false} value={reportSalon} placeholder="All salons" options={[{ value: '', label: 'All salons' }, ...reportSalons.map((salon) => ({ value: salon.id, label: `${salon.name || 'Salon'}${salon.ownerName ? ` · ${salon.ownerName}` : ''}${salon.ownerEmail ? ` · ${salon.ownerEmail}` : ''}${salon.ownerUid ? ` · ${salon.ownerUid}` : ''}` }))]} onChange={(event) => setReportSalon(event.target.value)} /><SearchableSelect label="Customer" showLabel={false} value={reportCustomer} placeholder="All customers" options={[{ value: '', label: 'All customers' }, ...adminCustomers.filter((customer) => customer.role === 'user').map((customer) => ({ value: customer.id, label: `${customer.name || 'Customer'}${customer.email ? ` · ${customer.email}` : ''}${customer.uid ? ` · ${customer.uid}` : ''}` }))]} onChange={(event) => setReportCustomer(event.target.value)} /><SearchableSelect label="Service" showLabel={false} value={serviceCategory} onChange={(event) => setServiceCategory(event.target.value)}><option value="">All services</option>{reportCategories.map((category) => <option value={category} key={category}>{category}</option>)}</SearchableSelect><button className="button button-soft" onClick={clearReportFilters} disabled={!reportSalon && !reportCustomer && !serviceCategory}>Clear filters</button><button className="button button-soft" onClick={downloadReport}>↓ Export CSV</button></div>
            <ReportCards report={report} />
            <div className="panel-box report-breakdown"><h3>Service performance</h3>{report?.services?.length ? reportServiceList.visibleItems.map((service) => <div className="report-row" key={service.category}><span>{service.category}<small>{service.orders} services booked</small></span><strong>{money(service.revenue)}</strong></div>) : <p className="muted">No paid bookings in this period yet.</p>}<LoadMoreButton shown={reportServiceList.visibleItems.length} total={(report?.services || []).length} onClick={reportServiceList.loadMore} label="service categories" /></div>
            <div className="panel-box approvals"><div className="panel-title-row"><h3>Salon applications</h3><span className="result-count">{pendingSalons.length} pending</span></div>{!pendingSalons.length && <p className="muted">All caught up.</p>}{pendingSalonList.visibleItems.map((salon) => <div className="owner-salon-row" key={salon.id}><div><strong>{salon.name}</strong><small>{salon.address}, {salon.city} · {salon.ownerId?.name || 'Owner'}{salon.ownerId?.uid ? ` · UID: ${salon.ownerId.uid}` : ''}</small></div><div className="approval-actions"><button className="button button-primary button-small" onClick={() => setSalonApproval(salon.id, true)}>Approve</button><button className="button button-soft button-small" onClick={() => setSalonApproval(salon.id, false)}>Keep pending</button></div></div>)}<LoadMoreButton shown={pendingSalonList.visibleItems.length} total={pendingSalons.length} onClick={pendingSalonList.loadMore} label="salon applications" /></div>
            </div>
            <div id="management-dashboard-panel" className="admin-dashboard-management" role="tabpanel" aria-labelledby="management-dashboard-tab" hidden={adminDashboardTab !== 'management'}>
            <AdminManagement
              key={adminDashboardTab}
              userId={user.id}
              customers={adminCustomers}
              salons={adminSalons}
              bookingFocus={adminBookingFocus}
              onBookingFocusConsumed={consumeAdminBookingFocus}
              onConfirm={requestConfirmation}
              onChanged={() => {
                loadSalons();
                loadReport();
                api('/api/admin/management/customer-options')
                  .then((result) => setAdminCustomers(result.customers))
                  .catch((requestError) => setError(requestError.message));
                api('/api/admin/management/salon-options')
                  .then((result) => setAdminSalons(result.salons))
                  .catch((requestError) => setError(requestError.message));
              }}
            />
            </div>
          </section>
        )}

        {reportPathForOwner && page === 'salon' && <section className="dashboard-section owner-report"><div className="section-heading"><div><span className="eyebrow">Your ledger</span><h2>Sales &amp; activity</h2></div><div className="report-controls"><SearchableSelect label="Period" showLabel={false} value={period} onChange={(event) => setPeriod(event.target.value)}><option value="day">Today</option><option value="week">This week</option><option value="month">This month</option><option value="year">This year</option></SearchableSelect><SearchableSelect label="Salon" showLabel={false} value={reportSalon} onChange={(event) => setReportSalon(event.target.value)}><option value="">All my salons</option>{reportSalons.map((salon) => <option value={salon.id} key={salon.id}>{salon.name}</option>)}</SearchableSelect><SearchableSelect label="Service" showLabel={false} value={serviceCategory} onChange={(event) => setServiceCategory(event.target.value)}><option value="">All services</option>{reportCategories.map((category) => <option value={category} key={category}>{category}</option>)}</SearchableSelect><button className="button button-soft" onClick={clearReportFilters} disabled={!reportSalon && !serviceCategory}>Clear filters</button><button className="button button-soft" onClick={downloadReport}>↓ Export CSV</button></div></div><ReportCards report={report} /><div className="panel-box report-breakdown"><h3>Service performance</h3>{reportServiceList.visibleItems.map((service) => <div className="report-row" key={service.category}><span>{service.category}<small>{service.orders} services booked</small></span><strong>{money(service.revenue)}</strong></div>)}<LoadMoreButton shown={reportServiceList.visibleItems.length} total={(report?.services || []).length} onClick={reportServiceList.loadMore} label="service categories" /></div></section>}
          </>
        )}
      </main>

      {user && user.isActive !== false && <DevicePushPrompt
        key={user.id}
        userId={user.id}
        isOnline={isOnline}
        isReady={sessionReady && !bootLoaderVisible && !authOpen}
        usingOfflineSession={usingOfflineSession}
      />}

      {user?.isActive !== false && <footer className="footer">
        <div className="footer-brand-group">
          <a className="brand" href="#home" onClick={openHome}><img className="brand-mark" src="/icons/salonflow-logo.svg" alt="" aria-hidden="true" />SalonFlow</a>
          <p>A little more time for the things you love.</p>
        </div>
        <InstallAppButton />
        <div className="footer-actions">
          <ShareAppButton />
          <button className="footer-contact" type="button" onClick={openAdminContact} disabled={openingAdminChat} aria-busy={openingAdminChat}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5.5" width="17" height="13" rx="2.5" /><path d="m5 7 7 5.5L19 7" /></svg>
            {openingAdminChat && openingAdminChatLoader && <span className="inline-loading-spinner button-loading-spinner" aria-hidden="true" />}
            <span>{openingAdminChat ? 'Opening chat…' : 'Contact admin'}</span>
          </button>
          <span className="footer-copyright">© {new Date().getFullYear()} SalonFlow</span>
        </div>
      </footer>}
      <nav className={`mobile-bottom-nav ${user?.isActive === false ? 'restricted-mobile-nav' : ''}`} aria-label="Main navigation">
        {user?.isActive === false ? <>
          <button type="button" className={page === 'home' ? 'active' : ''} onClick={openHome}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v16H4z" /><path d="M8 9h8M8 13h5" /></svg><span>Access</span>
          </button>
          <button type="button" className={page === 'messages' ? 'active' : ''} onClick={() => openProtectedPage('messages')}>
            <MessagesNavIcon active={page === 'messages'} className="mobile-messages-icon" /><span>Messages</span>{unreadMessages > 0 && <b>{unreadMessages > 99 ? '99+' : unreadMessages}</b>}
          </button>
          <button type="button" className={`${page === 'notifications' ? 'active' : ''} ${upiReturnAttention ? 'attention' : ''}`} onClick={() => openProtectedPage('notifications')}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></svg><span>Alerts</span>{unreadNotifications > 0 && <b>{unreadNotifications > 99 ? '99+' : unreadNotifications}</b>}
          </button>
          <button type="button" className="signout-button" onClick={signOut}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 4H5v16h5M14 8l4 4-4 4M8 12h10" /></svg><span>Sign out</span></button>
        </> : <>
        <button type="button" className={page === 'home' && !salonSearchOpen ? 'active' : ''} aria-current={page === 'home' && !salonSearchOpen ? 'page' : undefined} onClick={openHome}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z" /></svg><span>Home</span>
        </button>
        <button type="button" className={salonSearchOpen ? 'search-active' : ''} aria-current={salonSearchOpen ? 'page' : undefined} onClick={focusSalonSearch}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.5 4.5" /></svg><span>Search</span>
        </button>
        <button type="button" className={page === 'messages' ? 'active' : ''} aria-current={page === 'messages' ? 'page' : undefined} onClick={() => openProtectedPage('messages')}>
          <MessagesNavIcon active={page === 'messages'} className="mobile-messages-icon" /><span>Messages</span>{unreadMessages > 0 && <b>{unreadMessages > 99 ? '99+' : unreadMessages}</b>}
        </button>
        <button type="button" className={page === 'orders' ? 'active' : ''} aria-current={page === 'orders' ? 'page' : undefined} onClick={() => openProtectedPage('orders')}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3.5 2" /></svg><span>History</span>
        </button>
        <button type="button" className={page === 'profile' ? 'active' : ''} aria-current={page === 'profile' ? 'page' : undefined} onClick={() => openProtectedPage('profile')}>
          <span className={`mobile-account-avatar ${user?.profileImage ? 'has-photo' : ''}`}>{user?.profileImage ? <img src={user.profileImage} alt="" /> : getInitials(user?.name || '')}</span><span>Account</span>
        </button>
        </>}
      </nav>
      {toast && <div className="toast" role="status">{toast}</div>}
      {activeBookingsPromptOpen && <ActiveBookingsPrompt
        count={Math.max(activeBookingsPromptCount, bookings.filter((booking) => ['pending_payment', 'waiting', 'in_service'].includes(booking.status)).length)}
        cancelableCount={bookings.filter(canCustomerCancelBooking).length}
        onCancelAll={cancelAllEligibleBookings}
        onDismiss={() => {
          activeBookingsPromptDismissedRef.current = true;
          setActiveBookingsPromptOpen(false);
        }}
        onViewBookings={() => {
          activeBookingsPromptDismissedRef.current = true;
          setActiveBookingsPromptOpen(false);
          setPage('orders');
        }}
      />}
      <ConfirmationDialog confirmation={confirmation} onResolve={resolveConfirmation} />
      {salonQr && <SalonQrDialog salon={salonQr} onClose={closeSalonQr} />}
      {ownerCalendarOpen && ownerSalonId && <OwnerCalendarDialog
        salonId={ownerSalonId}
        salonName={ownerSalons.find((salon) => salon.id === ownerSalonId)?.name || 'Salon'}
        onClose={closeOwnerCalendar}
      />}
      {busy && !upiPayment && <div className="payment-preparing-backdrop" role="status" aria-live="polite">
        <div className="payment-preparing-card">
          <span className="payment-loader-spinner" aria-hidden="true" />
          <strong>Preparing your payment</strong>
          <span>Creating your UPI payment QR code…</span>
        </div>
      </div>}
      {nonRefundableNoticeOpen && <div className="dialog-backdrop booking-payment-notice-backdrop" role="presentation" onMouseDown={(event) => {
        if (event.target === event.currentTarget) setNonRefundableNoticeOpen(false);
      }}>
        <section className="auth-dialog booking-payment-notice" role="alertdialog" aria-modal="true" aria-labelledby="non-refundable-title" aria-describedby="non-refundable-description">
          <h2 id="non-refundable-title">Before you pay</h2>
          <p id="non-refundable-description">The {money(advanceAmount)} booking advance is non-refundable.</p>
          <div className="booking-payment-notice-actions">
            <button className="button button-soft" type="button" onClick={() => setNonRefundableNoticeOpen(false)}>Go back</button>
            <button className="button button-primary" type="button" onClick={() => {
              setNonRefundableNoticeOpen(false);
              bookNow();
            }}>Continue to payment</button>
          </div>
        </section>
      </div>}
      {upiPayment && <UpiPaymentDialog booking={upiPayment.booking} payment={upiPayment.payment} onClose={() => setUpiPayment(null)} onSubmitReference={submitUpiReference} />}
      {authOpen && <AuthDialog onClose={closeAuth} onSignedIn={handleSignedIn} notify={notify} />}
      {bootLoaderVisible && <div className="global-loader" role="status" aria-label="Loading SalonFlow" />}
    </div>
  );
}

function ReportCards({ report }) {
  return (
    <div className="stats-grid">
      <div className="stat-card stat-highlight"><span>Service value</span><strong>{money(report?.totalRevenue)}</strong><small>Paid bookings in selected period</small></div>
      <div className="stat-card"><span>Online collected</span><strong>{money(report?.onlineCollected)}</strong><small>Verified online payments and advances</small></div>
      <div className="stat-card"><span>Paid bookings</span><strong>{Number(report?.paidOrders || 0).toLocaleString('en-IN')}</strong><small>{report?.from ? `${new Date(report.from).toLocaleDateString()} — ${new Date(report.to).toLocaleDateString()}` : 'Selected period'}</small></div>
      <div className="stat-card"><span>Salons with sales</span><strong>{Number(report?.salons?.length || 0).toLocaleString('en-IN')}</strong><small>Based on successful payments</small></div>
    </div>
  );
}

export default App;
