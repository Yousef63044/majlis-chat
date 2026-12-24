/**
 * مجلس — client.
 *
 * Flow: open a WebSocket to /ws, introduce yourself (`hello`), join a room
 * (`join`), then messages/presence/typing stream both ways. History that the
 * socket did not deliver (offline gaps) comes from the REST API.
 *
 * State is deliberately one plain object; the DOM is rendered from it.
 */

const STORAGE = {
  identity: 'majlis.identity.v1',
  room: 'majlis.room.v1',
};

const MAX_LENGTH = 2000;

const state = {
  identity: null,
  rooms: [],
  activeRoomId: null,
  messages: [],
  hasMore: false,
  presence: new Map(),
  unread: new Map(),
  typing: new Map(),
  pending: new Map(),
  socket: null,
  status: 'connecting',
  retry: 0,
  reconnectTimer: null,
  typingSentAt: 0,
};

/* ------------------------------------------------------------------ format */

const timeFormat = new Intl.DateTimeFormat('ar-EG', { hour: '2-digit', minute: '2-digit' });
const dayFormat = new Intl.DateTimeFormat('ar-EG', { weekday: 'long', day: 'numeric', month: 'long' });
const numberFormat = new Intl.NumberFormat('ar-EG');

const formatTime = (ms) => timeFormat.format(new Date(ms));
const formatNumber = (n) => numberFormat.format(n);

function dayKey(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function dayLabel(ms) {
  const date = new Date(ms);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86_400_000);
  if (dayKey(ms) === dayKey(today.getTime())) return 'اليوم';
  if (dayKey(ms) === dayKey(yesterday.getTime())) return 'أمس';
  const diff = Math.round((today.getTime() - ms) / 86_400_000);
  if (diff >= 0 && diff < 7) return dayFormat.format(date);
  return dayFormat.format(date);
}

function presenceLabel(count) {
  if (count === 0) return 'لا أحد متصل الآن';
  if (count === 1) return 'متصل واحد الآن';
  if (count === 2) return 'متصلان الآن';
  if (count <= 10) return `${formatNumber(count)} متصلون الآن`;
  return `${formatNumber(count)} متصلاً الآن`;
}

/** Room badges skip the Arabic article so «الرئيسية» and «الدراسة» differ. */
function roomGlyph(name) {
  const stripped = String(name || '').replace(/^ال\s*/u, '').trim();
  return initial(stripped || name);
}

function initial(name) {
  const trimmed = String(name || '').trim();
  return trimmed ? [...trimmed][0] : '؟';
}

/* ------------------------------------------------------------------- store */

function loadIdentity() {
  try {
    const raw = localStorage.getItem(STORAGE.identity);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.id && parsed.name ? parsed : null;
  } catch {
    return null;
  }
}

function saveIdentity(identity) {
  try {
    localStorage.setItem(STORAGE.identity, JSON.stringify(identity));
  } catch {
    /* private mode: identity just won't survive a reload */
  }
}

function loadRoomId() {
  try {
    return localStorage.getItem(STORAGE.room);
  } catch {
    return null;
  }
}

function saveRoomId(roomId) {
  try {
    localStorage.setItem(STORAGE.room, roomId);
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ socket */

function socketUrl() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/ws`;
}

function connect() {
  clearTimeout(state.reconnectTimer);
  setStatus('connecting');
  let socket;
  try {
    socket = new WebSocket(socketUrl());
  } catch {
    scheduleReconnect();
    return;
  }
  state.socket = socket;

  socket.addEventListener('open', () => {
    state.retry = 0;
    setStatus('open');
    if (state.identity) sendHello();
  });

  socket.addEventListener('message', (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    handleEvent(payload);
  });

  socket.addEventListener('close', () => {
    if (state.socket !== socket) return;
    setStatus('closed');
    scheduleReconnect();
  });

  socket.addEventListener('error', () => socket.close());
}

function scheduleReconnect() {
  clearTimeout(state.reconnectTimer);
  state.retry += 1;
  const delay = Math.min(800 * 2 ** (state.retry - 1), 10_000);
  state.reconnectTimer = setTimeout(connect, delay);
}

function send(payload) {
  const socket = state.socket;
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(payload));
  return true;
}

function sendHello() {
  const { id, name, color } = state.identity;
  send({ type: 'hello', guestId: id, name, color });
}

function joinRoom(roomId) {
  if (!roomId) return;
  state.activeRoomId = roomId;
  saveRoomId(roomId);
  state.unread.delete(roomId);
  state.messages = [];
  state.hasMore = false;
  state.typing.clear();
  renderAll();
  send({ type: 'join', roomId });
  closeSidebar();
}

/* ------------------------------------------------------------- event router */

function handleEvent(payload) {
  switch (payload.type) {
    case 'ready': {
      if (Array.isArray(payload.rooms)) applyRooms(payload.rooms);
      if (state.identity) sendHello();
      break;
    }
    case 'hello': {
      state.identity = payload.guest;
      saveIdentity(payload.guest);
      if (Array.isArray(payload.rooms)) applyRooms(payload.rooms);
      renderIdentity();
      const target = state.activeRoomId || loadRoomId() || state.rooms[0]?.id;
      if (target) joinRoom(target);
      break;
    }
    case 'rooms':
      applyRooms(payload.rooms || []);
      break;
    case 'history': {
      if (payload.roomId !== state.activeRoomId) break;
      state.messages = mergeMessages([], payload.messages || []);
      state.hasMore = Boolean(payload.hasMore);
      renderMessages({ stickToBottom: true });
      break;
    }
    case 'message': {
      receiveMessage(payload.message);
      break;
    }
    case 'presence': {
      state.presence.set(payload.roomId, { online: payload.online || [], count: payload.count || 0 });
      updateRoomCount(payload.roomId, payload.count || 0);
      if (payload.roomId === state.activeRoomId) renderPresence();
      break;
    }
    case 'presence_summary': {
      updateRoomCount(payload.roomId, payload.count || 0);
      break;
    }
    case 'typing': {
      if (payload.roomId !== state.activeRoomId) break;
      if (payload.guestId === state.identity?.id) break;
      if (payload.active) {
        state.typing.set(payload.guestId, { name: payload.name, at: Date.now() });
        setTimeout(() => {
          const entry = state.typing.get(payload.guestId);
          if (entry && Date.now() - entry.at >= 3500) {
            state.typing.delete(payload.guestId);
            renderTyping();
          }
        }, 3600);
      } else {
        state.typing.delete(payload.guestId);
      }
      renderTyping();
      break;
    }
    case 'error': {
      toast(payload.message || 'حدث خطأ.');
      break;
    }
    default:
      break;
  }
}

function applyRooms(rooms) {
  state.rooms = rooms;
  renderRooms();
}

function updateRoomCount(roomId, count) {
  const room = state.rooms.find((item) => item.id === roomId);
  if (room) room.online = count;
  const node = document.querySelector(`.room[data-room-id="${roomId}"] .room__online`);
  if (node) {
    node.textContent = count > 0 ? formatNumber(count) : '';
    node.dataset.live = String(count > 0);
  }
}

function mergeMessages(existing, incoming) {
  const byId = new Map();
  for (const message of existing) if (message.id != null) byId.set(message.id, message);
  for (const message of incoming) {
    if (message.id == null) continue;
    byId.set(message.id, { ...(byId.get(message.id) || {}), ...message });
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function receiveMessage(message) {
  if (!message) return;
  const isActive = message.roomId === state.activeRoomId;

  if (isActive) {
    if (message.clientId && state.pending.has(message.clientId)) {
      state.pending.delete(message.clientId);
      const index = state.messages.findIndex((item) => item.clientId === message.clientId);
      if (index >= 0) {
        const previous = state.messages[index - 1] || null;
        state.messages[index] = message;
        replaceMessageNode(message, previous);
        renderTyping();
        updateRoomPreview(message);
        return;
      }
    }
    if (state.messages.some((item) => item.id === message.id)) return;
    const previous = state.messages[state.messages.length - 1] || null;
    state.messages.push(message);
    appendMessageNode(message, previous);
    updateRoomPreview(message);
  } else if (message.guestId !== state.identity?.id) {
    state.unread.set(message.roomId, (state.unread.get(message.roomId) || 0) + 1);
    updateRoomPreview(message);
    renderRooms();
  } else {
    updateRoomPreview(message);
  }
}

function updateRoomPreview(message) {
  const room = state.rooms.find((item) => item.id === message.roomId);
  if (!room) return;
  room.lastMessageAt = message.createdAt;
  const node = document.querySelector(`.room[data-room-id="${message.roomId}"] .room__preview`);
  if (node) node.textContent = previewText(message);
}

function previewText(message) {
  const name = message.guest?.name || 'ضيف';
  const body = message.body.replace(/\s+/g, ' ').slice(0, 60);
  return `${name}: ${body}`;
}

/* -------------------------------------------------------------------- DOM */

const el = {
  app: document.getElementById('app'),
  sidebar: document.getElementById('sidebar'),
  scrim: document.getElementById('scrim'),
  openSidebar: document.getElementById('open-sidebar'),
  closeSidebar: document.getElementById('close-sidebar'),
  identityButton: document.getElementById('identity-button'),
  identityAvatar: document.getElementById('identity-avatar'),
  identityName: document.getElementById('identity-name'),
  identityDialog: document.getElementById('identity-dialog'),
  identityForm: document.getElementById('identity-form'),
  identityInput: document.getElementById('identity-input'),
  roomList: document.getElementById('room-list'),
  roomTemplate: document.getElementById('room-item-template'),
  roomName: document.getElementById('room-name'),
  roomTopic: document.getElementById('room-topic'),
  presenceAvatars: document.getElementById('presence-avatars'),
  presenceLabel: document.getElementById('presence-label'),
  messages: document.getElementById('messages'),
  typing: document.getElementById('typing'),
  composer: document.getElementById('composer'),
  input: document.getElementById('composer-input'),
  sendButton: document.getElementById('send-button'),
  jumpButton: document.getElementById('jump-button'),
  status: document.getElementById('connection-status'),
  connBanner: document.getElementById('conn-banner'),
  connBannerText: document.getElementById('conn-banner-text'),
  statusText: document.querySelector('#connection-status .status__text'),
  newRoomButton: document.getElementById('new-room-button'),
  roomDialog: document.getElementById('room-dialog'),
  roomForm: document.getElementById('room-form'),
  roomNameInput: document.getElementById('room-name-input'),
  roomTopicInput: document.getElementById('room-topic-input'),
  roomError: document.getElementById('room-error'),
  toast: document.getElementById('toast'),
};

const STATUS_TEXT = {
  connecting: 'جارٍ الاتصال…',
  open: 'متصل',
  closed: 'انقطع الاتصال — نعيد المحاولة',
};

function setStatus(status) {
  const firstAttempt = state.status === 'connecting' && status === 'connecting';
  state.status = status;
  el.status.dataset.state = status;
  el.statusText.textContent = STATUS_TEXT[status] || '';
  // The sidebar carries the state on desktop; on a phone the chat needs its own line.
  el.connBanner.hidden = status === 'open' || firstAttempt;
  if (status === 'connecting') el.connBannerText.textContent = 'نحاول الاتصال من جديد…';
  else if (status === 'closed') el.connBannerText.textContent = 'انقطع الاتصال — نحاول من جديد…';
}

function renderIdentity() {
  const identity = state.identity;
  if (!identity) return;
  el.identityAvatar.textContent = initial(identity.name);
  el.identityAvatar.style.setProperty('--avatar', identity.color);
  el.identityName.textContent = identity.name;
}

function renderHeader() {
  const room = state.rooms.find((item) => item.id === state.activeRoomId);
  el.roomName.textContent = room ? room.name : 'مجلس';
  el.roomTopic.textContent = room ? room.topic || '' : '';
}

function renderRooms() {
  const fragment = document.createDocumentFragment();
  for (const room of state.rooms) {
    const node = el.roomTemplate.content.firstElementChild.cloneNode(true);
    node.dataset.roomId = room.id;
    node.setAttribute('aria-current', String(room.id === state.activeRoomId));
    node.querySelector('.room__glyph').textContent = roomGlyph(room.name);
    node.querySelector('.room__name').textContent = room.name;
    node.querySelector('.room__preview').textContent = room.topic || 'غرفة جديدة';

    const badge = node.querySelector('.room__badge');
    const unread = state.unread.get(room.id) || 0;
    if (unread > 0 && room.id !== state.activeRoomId) {
      badge.hidden = false;
      badge.textContent = unread > 99 ? '٩٩+' : formatNumber(unread);
    }

    const online = node.querySelector('.room__online');
    const count = state.presence.get(room.id)?.count ?? room.online ?? 0;
    online.textContent = count > 0 ? formatNumber(count) : '';
    online.dataset.live = String(count > 0);

    node.addEventListener('click', () => {
      if (room.id === state.activeRoomId) {
        closeSidebar();
        return;
      }
      joinRoom(room.id);
    });

    fragment.append(node);
  }
  el.roomList.replaceChildren(fragment);
}

function renderPresence() {
  const entry = state.presence.get(state.activeRoomId) || { online: [], count: 0 };
  const online = entry.online.slice(0, 4);
  const fragment = document.createDocumentFragment();
  for (const person of online) {
    const avatar = document.createElement('span');
    avatar.className = 'avatar avatar--stack';
    avatar.style.setProperty('--avatar', person.color);
    avatar.textContent = initial(person.name);
    avatar.title = person.name;
    fragment.append(avatar);
  }
  if (entry.count > 4) {
    const more = document.createElement('span');
    more.className = 'avatar avatar--stack';
    more.style.setProperty('--avatar', 'var(--line-strong)');
    more.textContent = `+${formatNumber(entry.count - 4)}`;
    fragment.append(more);
  }
  el.presenceAvatars.replaceChildren(fragment);
  el.presenceLabel.textContent = presenceLabel(entry.count);
}

function createDaySeparator(ms) {
  const node = document.createElement('div');
  node.className = 'day';
  node.textContent = dayLabel(ms);
  return node;
}

function createMessageNode(message, previous) {
  const own = message.guestId === state.identity?.id;
  const grouped =
    previous &&
    previous.guestId === message.guestId &&
    dayKey(previous.createdAt) === dayKey(message.createdAt) &&
    message.createdAt - previous.createdAt < 5 * 60 * 1000;

  const article = document.createElement('article');
  article.className = 'msg' + (own ? ' msg--own' : '') + (grouped ? ' msg--grouped' : '');
  article.dataset.guestId = message.guestId;
  if (message.id != null) article.dataset.messageId = String(message.id);
  if (message.clientId) article.dataset.clientId = message.clientId;
  if (message.pending) article.classList.add('msg--pending');
  if (message.failed) article.classList.add('msg--failed');

  if (!grouped) {
    const avatar = document.createElement('span');
    avatar.className = 'avatar avatar--sm';
    avatar.style.setProperty('--avatar', message.guest?.color || '#6b7280');
    avatar.textContent = initial(message.guest?.name);
    avatar.setAttribute('aria-hidden', 'true');
    article.append(avatar);
  } else {
    const spacer = document.createElement('span');
    spacer.className = 'avatar avatar--sm';
    spacer.style.visibility = 'hidden';
    spacer.setAttribute('aria-hidden', 'true');
    article.append(spacer);
  }

  const column = document.createElement('div');
  column.className = 'msg__col';

  if (!grouped) {
    const meta = document.createElement('div');
    meta.className = 'msg__meta';
    const author = document.createElement('span');
    author.className = 'msg__author';
    author.textContent = own ? 'أنت' : message.guest?.name || 'ضيف';
    const time = document.createElement('time');
    time.dateTime = new Date(message.createdAt).toISOString();
    time.textContent = formatTime(message.createdAt);
    meta.append(author, time);
    column.append(meta);
  }

  const bubble = document.createElement('div');
  bubble.className = 'msg__bubble';
  bubble.textContent = message.body;
  column.append(bubble);

  if (message.pending || message.failed) {
    const status = document.createElement('span');
    status.className = 'msg__status';
    if (message.failed) {
      status.textContent = 'لم تُرسل · ';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'msg__retry';
      retry.textContent = 'إعادة المحاولة';
      retry.addEventListener('click', () => retryMessage(message.clientId));
      status.append(retry);
    } else {
      status.textContent = 'جارٍ الإرسال…';
    }
    column.append(status);
  }

  article.append(column);
  return article;
}

function renderMessages({ stickToBottom = false } = {}) {
  const fragment = document.createDocumentFragment();

  if (state.hasMore && state.messages.length > 0) {
    const loadMore = document.createElement('button');
    loadMore.type = 'button';
    loadMore.className = 'load-older';
    loadMore.textContent = 'تحميل رسائل أقدم';
    loadMore.addEventListener('click', () => loadOlder(loadMore));
    fragment.append(loadMore);
  }

  if (state.messages.length === 0) {
    fragment.append(createEmptyState());
  } else {
    let previous = null;
    for (const message of state.messages) {
      if (!previous || dayKey(previous.createdAt) !== dayKey(message.createdAt)) {
        fragment.append(createDaySeparator(message.createdAt));
      }
      fragment.append(createMessageNode(message, previous));
      previous = message;
    }
  }

  el.messages.replaceChildren(fragment);
  if (stickToBottom) scrollToBottom(false);
}

function renderAll() {
  renderHeader();
  renderRooms();
  renderPresence();
  renderMessages();
}

function createEmptyState() {
  const wrap = document.createElement('div');
  wrap.className = 'empty';
  wrap.innerHTML = `
    <span class="empty__mark" aria-hidden="true">
      <svg viewBox="0 0 40 40"><path d="M20 5.5c8.1 0 14.5 5.8 14.5 12.6S28.1 30.7 20 30.7c-1.4 0-2.8-.2-4.1-.5l-.6-.1-4.6 2 1.1-4.4-.4-.4C8.9 25.2 7.5 22 7.5 18.1 7.5 11.3 11.9 5.5 20 5.5Z" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/><path d="M14 18.5h12M14 13.5h12M14 23.5h7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
    </span>`;
  const title = document.createElement('p');
  title.className = 'empty__title';
  title.textContent = 'لا رسائل بعد';
  const text = document.createElement('p');
  text.className = 'empty__text';
  text.textContent = 'اكتب أول رسالة في هذه الغرفة. كل من فيها سيراها فور إرسالها.';
  wrap.append(title, text);
  return wrap;
}

function appendMessageNode(message, previous) {
  if (el.messages.querySelector('.empty')) el.messages.replaceChildren();
  const wasNearBottom = isNearBottom();
  if (!previous || dayKey(previous.createdAt) !== dayKey(message.createdAt)) {
    el.messages.append(createDaySeparator(message.createdAt));
  }
  el.messages.append(createMessageNode(message, previous));
  if (wasNearBottom || message.guestId === state.identity?.id) {
    scrollToBottom(message.guestId === state.identity?.id);
    el.jumpButton.hidden = true;
  } else {
    el.jumpButton.hidden = false;
  }
}

function replaceMessageNode(message, previous) {
  const node = el.messages.querySelector(`[data-client-id="${message.clientId}"]`);
  if (!node) return;
  node.replaceWith(createMessageNode(message, previous));
}

function renderTyping() {
  const others = [...state.typing.values()].filter((entry) => Date.now() - entry.at < 4000);
  if (others.length === 0) {
    el.typing.replaceChildren();
    return;
  }
  const names = others.map((entry) => entry.name);
  let label;
  if (names.length === 1) label = `${names[0]} يكتب`;
  else if (names.length === 2) label = `${names[0]} و${names[1]} يكتبان`;
  else label = 'عدة أشخاص يكتبون';

  const dots = document.createElement('span');
  dots.className = 'typing__dots';
  dots.innerHTML = '<span></span><span></span><span></span>';
  const text = document.createElement('span');
  text.textContent = `${label}…`;
  el.typing.replaceChildren(text, dots);
}

/* ------------------------------------------------------------------ scroll */

function isNearBottom() {
  const node = el.messages;
  return node.scrollHeight - node.scrollTop - node.clientHeight < 140;
}

function scrollToBottom(smooth) {
  el.messages.scrollTo({ top: el.messages.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  el.jumpButton.hidden = true;
}

async function loadOlder(button) {
  const first = state.messages.find((message) => message.id != null);
  if (!first || !state.activeRoomId) return;
  button.disabled = true;
  button.textContent = 'جارٍ التحميل…';
  const before = el.messages.scrollHeight;
  try {
    const response = await fetch(
      `/api/rooms/${encodeURIComponent(state.activeRoomId)}/messages?before=${first.id}&limit=50`,
    );
    const data = await response.json();
    if (data.messages?.length) {
      state.messages = mergeMessages(data.messages, state.messages);
      state.hasMore = Boolean(data.hasMore);
      renderMessages();
      el.messages.scrollTop = el.messages.scrollHeight - before;
    } else {
      state.hasMore = false;
      renderMessages();
    }
  } catch {
    button.disabled = false;
    button.textContent = 'تحميل رسائل أقدم';
    toast('تعذّر تحميل الرسائل القديمة.');
  }
}

/* ------------------------------------------------------------------ typing */

function sendTyping(active) {
  if (!state.activeRoomId) return;
  const now = Date.now();
  if (active && now - state.typingSentAt < 1500) return;
  if (active) state.typingSentAt = now;
  send({ type: 'typing', roomId: state.activeRoomId, active });
}

/* ------------------------------------------------------------------ send */

function autoGrow() {
  el.input.style.height = 'auto';
  el.input.style.height = `${Math.min(el.input.scrollHeight, 140)}px`;
}

function submitMessage() {
  const body = el.input.value.replace(/\s+$/u, '').trim();
  if (!body || !state.activeRoomId) return;
  if (!state.identity) {
    openIdentityDialog();
    return;
  }

  const clientId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  const optimistic = {
    id: null,
    roomId: state.activeRoomId,
    guestId: state.identity.id,
    guest: state.identity,
    clientId,
    body: body.slice(0, MAX_LENGTH),
    createdAt: Date.now(),
    pending: true,
  };

  el.input.value = '';
  autoGrow();
  sendTyping(false);

  const previous = state.messages[state.messages.length - 1] || null;
  state.messages.push(optimistic);
  state.pending.set(clientId, optimistic);
  appendMessageNode(optimistic, previous);

  const delivered = send({ type: 'message', roomId: state.activeRoomId, clientId, body: optimistic.body });
  if (!delivered) postMessage(optimistic);
}

async function postMessage(message) {
  try {
    const response = await fetch(`/api/rooms/${encodeURIComponent(message.roomId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guestId: message.guestId,
        name: message.guest?.name,
        color: message.guest?.color,
        clientId: message.clientId,
        body: message.body,
      }),
    });
    if (!response.ok) throw new Error('failed');
    const data = await response.json();
    if (data.message) receiveMessage(data.message);
  } catch {
    markFailed(message.clientId);
  }
}

function markFailed(clientId) {
  const message = state.pending.get(clientId);
  if (!message) return;
  message.pending = false;
  message.failed = true;
  const previous = state.messages[state.messages.indexOf(message) - 1] || null;
  const node = el.messages.querySelector(`[data-client-id="${clientId}"]`);
  if (node) node.replaceWith(createMessageNode(message, previous));
}

function retryMessage(clientId) {
  const message = state.pending.get(clientId);
  if (!message) return;
  message.failed = false;
  message.pending = true;
  const previous = state.messages[state.messages.indexOf(message) - 1] || null;
  const node = el.messages.querySelector(`[data-client-id="${clientId}"]`);
  if (node) node.replaceWith(createMessageNode(message, previous));
  if (!send({ type: 'message', roomId: message.roomId, clientId, body: message.body })) postMessage(message);
}

/* ---------------------------------------------------------------- dialogs */

function openIdentityDialog() {
  el.identityInput.value = state.identity?.name || '';
  if (!el.identityDialog.open) el.identityDialog.showModal();
  setTimeout(() => el.identityInput.focus(), 60);
}

el.identityForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const name = el.identityInput.value.trim().slice(0, 40);
  if (!name) return;
  const identity = state.identity
    ? { ...state.identity, name }
    : { id: crypto.randomUUID ? crypto.randomUUID() : `g-${Date.now()}`, name, color: '' };
  state.identity = identity;
  saveIdentity(identity);
  renderIdentity();
  el.identityDialog.close();
  sendHello();
});

el.identityButton.addEventListener('click', openIdentityDialog);

el.newRoomButton.addEventListener('click', () => {
  el.roomForm.reset();
  el.roomError.hidden = true;
  el.roomDialog.showModal();
  setTimeout(() => el.roomNameInput.focus(), 60);
});

el.roomForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = el.roomNameInput.value.trim();
  const topic = el.roomTopicInput.value.trim();
  if (!name) return;
  const submit = el.roomForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const response = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, topic }),
    });
    const data = await response.json();
    if (!response.ok) {
      el.roomError.hidden = false;
      el.roomError.textContent = data.message || 'تعذّر إنشاء الغرفة.';
      return;
    }
    el.roomDialog.close();
    applyRooms([...state.rooms, { ...data.room, online: 0 }]);
    joinRoom(data.room.id);
  } catch {
    el.roomError.hidden = false;
    el.roomError.textContent = 'تعذّر الاتصال بالخادم.';
  } finally {
    submit.disabled = false;
  }
});

document.querySelectorAll('[data-close-dialog]').forEach((button) => {
  button.addEventListener('click', () => button.closest('dialog')?.close());
});

/* ------------------------------------------------------------------- shell */

function openSidebar() {
  el.sidebar.dataset.open = 'true';
  el.scrim.hidden = false;
}

function closeSidebar() {
  el.sidebar.dataset.open = 'false';
  el.scrim.hidden = true;
}

el.openSidebar.addEventListener('click', openSidebar);
el.closeSidebar.addEventListener('click', closeSidebar);
el.scrim.addEventListener('click', closeSidebar);

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeSidebar();
});

el.jumpButton.addEventListener('click', () => scrollToBottom(true));

el.messages.addEventListener('scroll', () => {
  if (isNearBottom()) el.jumpButton.hidden = true;
});

el.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  submitMessage();
});

el.input.addEventListener('input', () => {
  autoGrow();
  sendTyping(el.input.value.trim().length > 0);
});

el.input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitMessage();
  }
});

el.input.addEventListener('blur', () => sendTyping(false));

let toastTimer;
function toast(message) {
  el.toast.textContent = message;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 3200);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.status === 'closed') connect();
});

/* -------------------------------------------------------------------- init */

state.identity = loadIdentity();
state.activeRoomId = loadRoomId();
renderIdentity();
connect();
if (!state.identity) {
  setTimeout(openIdentityDialog, 250);
}
