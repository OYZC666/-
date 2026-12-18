(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const isMobile = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|MicroMessenger/i.test(navigator.userAgent);
  const isWeChat = /MicroMessenger/i.test(navigator.userAgent);
  const MAX_RELAY_BYTES = 1024 * 1024 * 1024;
  const CHUNK_SIZE = 32 * 1024;
  // 网关对单次请求体限制约 10MB，中转采用 4MB 分片规避
  const RELAY_CHUNK = 4 * 1024 * 1024;
  const RELAY_SINGLE_MAX = 6 * 1024 * 1024;

  const els = {
    statusDot: $('statusDot'),
    statusText: $('statusText'),
    qrBox: $('qrBox'),
    qrCode: $('qrcode'),
    roomCode: $('roomCode'),
    copyCode: $('copyCode'),
    joinLine: $('joinLine'),
    joinInput: $('joinInput'),
    joinBtn: $('joinBtn'),
    selfDevice: $('selfDevice'),
    selfLabel: $('selfLabel'),
    peerDevice: $('peerDevice'),
    peerLabel: $('peerLabel'),
    connectTitle: document.querySelector('.connect-title'),
    hint: document.querySelector('.hint'),
    messages: $('messages'),
    emptyState: $('emptyState'),
    dropzone: $('dropzone'),
    fileInput: $('fileInput'),
    pickBtn: $('pickBtn'),
    textInput: $('textInput'),
    sendTextBtn: $('sendTextBtn'),
    attachBtn: $('attachBtn'),
    clearBtn: $('clearBtn'),
    linkPill: $('linkPill'),
    dropOverlay: $('dropOverlay'),
    toast: $('toast'),
    transferCard: $('transferCard'),
    themeToggle: $('themeToggle'),
    wechatTip: $('wechatTip'),
  };

  const ICON_FILE =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/>' +
    '<path d="M14 3v5h5"/></svg>';
  const ICON_LINK =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M12 3v12m0 0 4-4m-4 4-4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>';

  let roomCode = '';
  let peerId = '';
  let myRole = 'host';
  let peerOnline = false;
  let peerDevice = '';
  const peerDevices = new Map(); // 同一房间内的其他在线设备 peerId -> device
  let eventSource = null;
  let esFailures = 0;
  let reconnectTimer = null;
  let aliveTimer = null;

  let pc = null;
  let dc = null;
  let makingOffer = false;
  let lastOfferAt = 0;
  let pendingCandidates = [];
  let incoming = null;
  let incomingChunks = [];

  const transfers = new Map();
  const sendQueue = [];
  let sending = false;
  let toastTimer = null;
  let relayCounter = 0;

  /* ---------------- 工具 ---------------- */

  function uid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'x' + Date.now().toString(36) + Math.random().toString(16).slice(2, 10);
  }

  function fmtSize(n) {
    if (typeof n !== 'number' || Number.isNaN(n)) return '';
    if (n < 1024) return n + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = n / 1024;
    let i = 0;
    while (value >= 1024 && i < units.length - 1) {
      value /= 1024;
      i += 1;
    }
    return (value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, '')) + ' ' + units[i];
  }

  function fmtTime(ts) {
    const d = new Date(ts || Date.now());
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return hh + ':' + mm;
  }

  function toast(message) {
    els.toast.textContent = message;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2400);
  }

  function setStatus(text, mode) {
    els.statusText.textContent = text;
    els.statusDot.className = 'dot' + (mode === 'on' ? ' on' : mode === 'wait' ? ' wait' : '');
  }

  function postJson(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    })
      .then(async (res) => {
        let data = {};
        try {
          data = await res.json();
        } catch {
          /* ignore */
        }
        return { ok: res.ok && data.ok !== false, status: res.status, data };
      })
      .catch(() => ({ ok: false, status: 0, data: {} }));
  }

  /* ---------------- 本地持久化 ---------------- */

  const SESSION_KEY = 'fa:session';
  const HISTORY_LIMIT = 300;

  function readStore(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeStore(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* 隐私模式下可能不可写 */
    }
  }

  function removeStore(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  }

  function peerStoreKey(code) {
    return 'fa:peer:' + code;
  }

  function loadSession() {
    const raw = readStore(SESSION_KEY);
    if (!raw) return null;
    try {
      const data = JSON.parse(raw);
      if (data && /^[A-Z0-9]{6}$/.test(data.code || '') && data.peerId) return data;
    } catch {
      /* ignore */
    }
    return null;
  }

  function saveSession() {
    if (!roomCode || !peerId) return;
    writeStore(SESSION_KEY, JSON.stringify({ code: roomCode, peerId, role: myRole }));
  }

  function historyKey() {
    return 'fa:history:' + roomCode;
  }

  function loadHistoryItems() {
    const raw = readStore(historyKey());
    if (!raw) return [];
    try {
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function pushHistory(item) {
    if (!roomCode) return;
    const list = loadHistoryItems();
    list.push(item);
    while (list.length > HISTORY_LIMIT) list.shift();
    writeStore(historyKey(), JSON.stringify(list));
  }

  function relayUrlFor(id, inline) {
    const base = '/api/relay/' + encodeURIComponent(roomCode) + '/' + encodeURIComponent(id);
    return inline ? base + '?inline=1' : base;
  }

  function isImageMime(mime, name) {
    if (/^image\//i.test(mime || '')) return true;
    if (!mime || mime === 'application/octet-stream') {
      return /\.(png|jpe?g|gif|webp|bmp|svg|heic)$/i.test(name || '');
    }
    return false;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const input = document.createElement('input');
      input.value = text;
      document.body.appendChild(input);
      input.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      document.body.removeChild(input);
      return ok;
    }
  }

  async function downloadRelay(url, name) {
    try {
      const res = await fetch(url, { method: 'HEAD' });
      if (!res.ok) {
        toast('文件已过期（中转文件保留 30 分钟），请让对方重新发送');
        return;
      }
    } catch {
      toast('网络错误，请稍后重试');
      return;
    }
    const link = document.createElement('a');
    link.href = url;
    link.download = name || 'file';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  /* ---------------- 房间与身份 ---------------- */

  function initTheme() {
    const root = document.documentElement;
    const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const meta = document.querySelector('meta[name="theme-color"]');

    const stored = () => {
      try {
        return localStorage.getItem('fa:theme');
      } catch {
        return null;
      }
    };

    const apply = (theme) => {
      root.setAttribute('data-theme', theme);
      if (meta) meta.setAttribute('content', theme === 'dark' ? '#202124' : '#ffffff');
      if (els.themeToggle) {
        const label = theme === 'dark' ? '切换为浅色模式' : '切换为深色模式';
        els.themeToggle.setAttribute('aria-label', label);
        els.themeToggle.setAttribute('title', label);
      }
    };

    apply(stored() || (media && media.matches ? 'dark' : 'light'));

    if (media && typeof media.addEventListener === 'function') {
      media.addEventListener('change', (event) => {
        if (!stored()) apply(event.matches ? 'dark' : 'light');
      });
    }

    if (els.themeToggle) {
      els.themeToggle.addEventListener('click', () => {
        const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        apply(next);
        try {
          localStorage.setItem('fa:theme', next);
        } catch {
          /* ignore */
        }
      });
    }
  }

  async function init() {
    initTheme();
    if (els.selfLabel) {
      els.selfLabel.textContent = (isMobile ? '手机' : '电脑') + ' · 在线';
    }
    if (els.selfDevice) els.selfDevice.classList.add('online');
    if (isWeChat && els.wechatTip) els.wechatTip.classList.remove('hidden');
    bindEvents();

    const params = new URLSearchParams(location.search);
    const code = (params.get('room') || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 6);

    if (code.length === 6) {
      const result = await joinExisting(code);
      if (result === 'joined') return;
      if (result === 'full') {
        setStatus('该房间已连接两台设备', '');
        els.hint.textContent = '请让电脑端刷新页面，生成新的房间二维码';
        return;
      }
    }

    // 优先回到上次的房间，避免刷新/重开页面后断联、记录丢失
    const session = loadSession();
    if (session && session.code !== code) {
      const result = await joinExisting(session.code, true);
      if (result === 'joined') {
        if (code.length === 6) history.replaceState(null, '', location.pathname);
        return;
      }
    }

    await createRoom();
    if (code.length === 6) {
      history.replaceState(null, '', location.pathname);
    }
  }

  function applyIdentity(code, id, role) {
    roomCode = code;
    peerId = id;
    myRole = role === 'guest' ? 'guest' : 'host';
    els.roomCode.textContent = roomCode;
    writeStore(peerStoreKey(roomCode), peerId);
    saveSession();
    updateRoleUI();
    updateConnectionUI();
  }

  async function createRoom() {
    setStatus('正在创建房间…', 'wait');
    const { ok, data } = await postJson('/api/rooms', {});
    if (!ok) {
      setStatus('创建房间失败，请刷新重试', '');
      toast('创建房间失败，请稍后重试');
      return;
    }
    applyIdentity(data.code, data.peerId, data.role);
    renderQR();
    connectSSE();
    replayHistoryOnce();
  }

  async function joinExisting(code, silent) {
    const stored = readStore(peerStoreKey(code)) || '';
    const session = loadSession();
    const wantRole = session && session.code === code ? session.role : 'guest';
    const { ok, status, data } = await postJson('/api/rooms/join', {
      code,
      peerId: stored,
      role: wantRole,
      device: isMobile ? 'mobile' : 'desktop',
    });
    if (!ok) {
      if (status === 409) {
        if (!silent) {
          setStatus('该房间人数已满', '');
          toast('房间人数已满（最多 8 台设备），请稍后再试');
        }
        return 'full';
      }
      if (!silent) {
        setStatus('房间不存在或已过期', '');
        toast('房间不存在或已过期，正在新建房间');
      }
      return 'not-found';
    }
    applyIdentity(data.code, data.peerId, data.role);
    renderQR();
    connectSSE();
    replayHistoryOnce();
    return 'joined';
  }

  function renderQR() {
    if (!roomCode || typeof window.qrcode !== 'function') return;
    const joinUrl = location.origin + location.pathname + '?room=' + roomCode;
    try {
      const qr = window.qrcode(0, 'M');
      qr.addData(joinUrl);
      qr.make();
      els.qrCode.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true });
      els.qrBox.classList.add('ready');
    } catch (err) {
      console.warn('QR render failed', err);
    }
  }

  function updateRoleUI() {
    const guest = myRole === 'guest';
    els.qrBox.classList.toggle('hidden', guest);
    els.connectTitle.textContent = guest ? '已加入传输房间' : '用手机扫码连接';
    els.hint.textContent = guest
      ? '与对方保持连接，即可双向收发文件与文字'
      : '打开微信扫一扫即可，无需安装 App';
    els.joinLine.classList.toggle('hidden', guest || peerOnline);
  }

  function updateConnectionUI() {
    peerDevices.delete(peerId);
    const count = peerDevices.size;
    peerOnline = count > 0;
    if (count === 1) peerDevice = Array.from(peerDevices.values())[0] || '';

    els.peerDevice.classList.toggle('online', peerOnline);
    els.selfDevice.classList.toggle('online', true);

    if (count === 0) {
      els.peerLabel.textContent = '等待连接';
    } else if (count === 1) {
      const one = peerDevice === 'mobile' ? '对方的手机' : peerDevice === 'desktop' ? '对方的电脑' : '对方设备';
      els.peerLabel.textContent = one + ' · 已连接';
    } else {
      els.peerLabel.textContent = '已连接 ' + count + ' 台设备';
    }

    els.linkPill.textContent = dcOpen()
      ? 'P2P 直连'
      : peerOnline
        ? count > 1
          ? '服务器中转 · ' + count + ' 台'
          : '服务器中转'
        : '未连接';
    els.linkPill.className = 'pill' + (dcOpen() ? ' p2p' : peerOnline ? ' on' : '');
    els.joinLine.classList.toggle('hidden', myRole === 'guest' || peerOnline);
  }

  /* ---------------- SSE 信令 ---------------- */

  function connectSSE() {
    if (!roomCode || !peerId) return;
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    esFailures = 0;
    const url =
      '/api/events?room=' + encodeURIComponent(roomCode) +
      '&peer=' + encodeURIComponent(peerId) +
      '&device=' + (isMobile ? 'mobile' : 'desktop');
    const es = new EventSource(url);
    eventSource = es;

    es.addEventListener('hello', (event) => {
      let data = {};
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      myRole = data.role === 'guest' ? 'guest' : 'host';
      const peers = Array.isArray(data.peers) ? data.peers : [];
      peerDevices.clear();
      for (const p of peers) {
        if (p && p.peerId && p.peerId !== peerId) peerDevices.set(p.peerId, p.device || '');
      }
      updateRoleUI();
      updateConnectionUI();
      if (peerOnline) {
        setStatus('已连接，可以开始传输', 'on');
        maybeWechatNotice();
        if (myRole === 'host' && peerDevices.size === 1 && !dcOpen()) startOffer();
      } else {
        setStatus('等待对方扫码连接…', 'wait');
      }
      els.roomCode.textContent = roomCode;
    });

    es.addEventListener('peer-joined', (event) => {
      let data = {};
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      if (data.peerId === peerId) return;
      peerDevices.set(data.peerId, data.device || '');
      updateConnectionUI();
      setStatus('已连接，可以开始传输', 'on');
      addSystemMessage(
        '已连接到' +
          (data.device === 'mobile' ? '对方的手机' : data.device === 'desktop' ? '对方的电脑' : '对方设备')
      );
      maybeWechatNotice();
      if (myRole === 'host' && peerDevices.size === 1) startOffer();
    });

    es.addEventListener('peer-left', (event) => {
      let data = {};
      try {
        data = JSON.parse(event.data);
      } catch {
        data = {};
      }
      if (data.peerId) peerDevices.delete(data.peerId);
      updateConnectionUI();
      closeP2P();
      if (peerOnline) {
        setStatus('已连接，可以开始传输', 'on');
      } else {
        setStatus('对方已断开，等待重新连接…', 'wait');
        addSystemMessage('对方已断开连接');
      }
    });

    es.addEventListener('signal', (event) => {
      let data = {};
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      handleSignal(data);
    });

    es.addEventListener('notify', (event) => {
      let data = {};
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      handleNotify(data);
    });

    es.addEventListener('relay-file', (event) => {
      let data = {};
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      handleRelayFile(data);
    });

    es.onopen = () => {
      esFailures = 0;
      if (!peerOnline) setStatus('等待对方扫码连接…', 'wait');
    };

    es.onerror = () => {
      esFailures += 1;
      setStatus('连接中断，正在重连…', 'wait');
      if (esFailures > 2) {
        es.close();
        eventSource = null;
        scheduleReconnect();
      }
    };
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (!roomCode) return;
      const { ok, data } = await postJson('/api/rooms/join', {
        code: roomCode,
        peerId,
        role: myRole,
        device: isMobile ? 'mobile' : 'desktop',
      });
      if (ok) {
        if (data.peerId && data.peerId !== peerId) {
          peerId = data.peerId;
          writeStore(peerStoreKey(roomCode), peerId);
          saveSession();
        }
        connectSSE();
      } else if (myRole === 'host') {
        await createRoom();
      } else {
        setStatus('房间已失效，请重新扫码', '');
        toast('房间已失效，请重新扫码');
      }
    }, 2000);
  }

  async function rejoinRoom() {
    if (!roomCode) return;
    const { ok, data } = await postJson('/api/rooms/join', {
      code: roomCode,
      peerId,
      role: myRole,
      device: isMobile ? 'mobile' : 'desktop',
    });
    if (!ok) {
      scheduleReconnect();
      return;
    }
    if (data.peerId && data.peerId !== peerId) {
      peerId = data.peerId;
      writeStore(peerStoreKey(roomCode), peerId);
      saveSession();
    }
    connectSSE();
  }

  // 心跳：让服务端知道本设备仍在线，同时把僵尸设备及时清出房间
  function startAlive() {
    if (aliveTimer) return;
    aliveTimer = setInterval(() => {
      if (!roomCode || !peerId) return;
      if (document.visibilityState !== 'visible') return;
      postJson('/api/alive', { room: roomCode, peer: peerId }).then(({ ok, status }) => {
        if (ok || status === 0) return;
        if (status === 404) rejoinRoom();
      });
    }, 25000);
  }

  /* ---------------- WebRTC ---------------- */

  function dcOpen() {
    return Boolean(dc && dc.readyState === 'open');
  }

  function sendSignal(data) {
    if (!roomCode) return Promise.resolve();
    return postJson('/api/signal', { room: roomCode, from: peerId, data });
  }

  function createPeerConnection() {
    closeP2P(true);
    const config = {
      iceServers: [
        {
          urls: [
            'stun:stun.l.google.com:19302',
            'stun:stun1.l.google.com:19302',
            'stun:stun.cloudflare.com:3478',
            'stun:stun.qq.com:3478',
          ],
        },
      ],
      iceCandidatePoolSize: 2,
    };
    pc = new RTCPeerConnection(config);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendSignal({ t: 'ice', candidate: event.candidate.toJSON ? event.candidate.toJSON() : event.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      const state = pc.connectionState;
      if (state === 'failed' || state === 'closed' || state === 'disconnected') {
        if (dcOpen()) return;
        updateConnectionUI();
      }
    };

    if (myRole === 'host') {
      const channel = pc.createDataChannel('transfer', { ordered: true });
      setupDataChannel(channel);
    } else {
      pc.ondatachannel = (event) => {
        setupDataChannel(event.channel);
      };
    }
  }

  async function startOffer() {
    if (isWeChat || peerDevices.size !== 1) return;
    if (myRole !== 'host' || !peerOnline || makingOffer) return;
    if (dcOpen()) return;
    if (Date.now() - lastOfferAt < 3000) return;
    lastOfferAt = Date.now();
    try {
      makingOffer = true;
      if (!pc) createPeerConnection();
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await sendSignal({ t: 'offer', sdp: pc.localDescription });
    } catch (err) {
      console.warn('offer failed', err);
    } finally {
      makingOffer = false;
    }
  }

  async function handleSignal(message) {
    if (isWeChat || peerDevices.size !== 1) return;
    const data = message && message.data ? message.data : message;
    if (!data || typeof data !== 'object') return;
    try {
      if (data.t === 'offer') {
        if (myRole !== 'guest') return;
        closeP2P(true);
        createPeerConnection();
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        await flushCandidates();
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await sendSignal({ t: 'answer', sdp: pc.localDescription });
      } else if (data.t === 'answer') {
        if (!pc) return;
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        await flushCandidates();
      } else if (data.t === 'ice') {
        if (!data.candidate) return;
        if (pc && pc.remoteDescription && pc.remoteDescription.type) {
          await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
        } else {
          pendingCandidates.push(data.candidate);
        }
      }
    } catch (err) {
      console.warn('signal error', err && err.message);
    }
  }

  async function flushCandidates() {
    if (!pc) return;
    const list = pendingCandidates;
    pendingCandidates = [];
    for (const candidate of list) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        /* ignore */
      }
    }
  }

  function setupDataChannel(channel) {
    dc = channel;
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => {
      updateConnectionUI();
      setStatus('点对点直连已建立', 'on');
      addSystemMessage('已建立点对点直连，文件将不经过服务器');
    };
    channel.onclose = () => {
      if (dc === channel) dc = null;
      updateConnectionUI();
    };
    channel.onerror = () => {
      /* 静默，连接失败时自动走服务器中转 */
    };
    channel.onmessage = (event) => {
      if (typeof event.data === 'string') {
        let data = null;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        handleChannelControl(data);
      } else {
        handleChannelChunk(event.data);
      }
    };
  }

  function closeP2P(silent) {
    if (dc) {
      try {
        dc.close();
      } catch {
        /* ignore */
      }
      dc = null;
    }
    if (pc) {
      try {
        pc.close();
      } catch {
        /* ignore */
      }
      pc = null;
    }
    pendingCandidates = [];
    incoming = null;
    incomingChunks = [];
    updateConnectionUI();
    if (!silent && peerOnline) {
      setStatus('点对点连接已断开，将使用服务器中转', 'on');
    }
  }

  function handleChannelControl(data) {
    if (!data || !data.t) return;
    if (data.t === 'file-start') {
      incoming = {
        id: data.id,
        name: data.name,
        size: data.size,
        mime: data.mime || '',
        received: 0,
      };
      incomingChunks = [];
      createIncomingEntry(incoming);
    } else if (data.t === 'file-end') {
      if (!incoming || (data.id && data.id !== incoming.id)) return;
      const done = incoming;
      const chunks = incomingChunks;
      incoming = null;
      incomingChunks = [];
      const blob = new Blob(chunks, { type: done.mime || 'application/octet-stream' });
      finishIncomingEntry(done, blob);
    } else if (data.t === 'file-cancel') {
      if (incoming && (!data.id || data.id === incoming.id)) {
        failTransferById(incoming.id, '传输已取消');
        incoming = null;
        incomingChunks = [];
      }
    }
  }

  function handleChannelChunk(buffer) {
    if (!incoming) return;
    incomingChunks.push(buffer);
    incoming.received += buffer.byteLength || 0;
    if (incoming.size > 0) {
      updateTransferProgress(incoming.id, incoming.received / incoming.size, '接收中');
    }
  }

  /* ---------------- 消息渲染 ---------------- */

  function hideEmpty() {
    if (els.emptyState && els.emptyState.parentNode) {
      els.emptyState.parentNode.removeChild(els.emptyState);
    }
  }

  function scrollBottom() {
    els.messages.scrollTop = els.messages.scrollHeight;
  }

  function addSystemMessage(text) {
    hideEmpty();
    const wrap = document.createElement('div');
    wrap.className = 'msg system';
    const span = document.createElement('span');
    span.textContent = text;
    wrap.appendChild(span);
    els.messages.appendChild(wrap);
    scrollBottom();
  }

  let wechatNoticeShown = false;

  function maybeWechatNotice() {
    if (!isWeChat || wechatNoticeShown) return;
    wechatNoticeShown = true;
    addSystemMessage('微信内已自动使用服务器中转，图片可长按保存');
  }

  function appendChat(text, direction, ts) {
    hideEmpty();
    const wrap = document.createElement('div');
    wrap.className = 'msg ' + (direction === 'out' ? 'out' : 'in');
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text;
    const time = document.createElement('div');
    time.className = 'time';
    time.textContent = fmtTime(ts);
    wrap.appendChild(bubble);
    wrap.appendChild(time);
    els.messages.appendChild(wrap);
    scrollBottom();
  }

  function createFileElement(direction) {
    const wrap = document.createElement('div');
    wrap.className = 'msg file ' + (direction === 'out' ? 'out' : 'in');

    const card = document.createElement('div');
    card.className = 'file-card';

    const icon = document.createElement('div');
    icon.className = 'file-icon';
    icon.innerHTML = ICON_FILE;

    const body = document.createElement('div');
    body.className = 'file-body';
    const nameEl = document.createElement('div');
    nameEl.className = 'file-name';
    const metaEl = document.createElement('div');
    metaEl.className = 'file-meta';
    body.appendChild(nameEl);
    body.appendChild(metaEl);

    const progress = document.createElement('div');
    progress.className = 'progress';
    const bar = document.createElement('i');
    progress.appendChild(bar);
    body.appendChild(progress);

    const action = document.createElement('div');
    action.className = 'file-action';

    card.appendChild(icon);
    card.appendChild(body);
    card.appendChild(action);
    wrap.appendChild(card);
    els.messages.appendChild(wrap);

    return { wrap, card, icon, body, nameEl, metaEl, progress, bar, action };
  }

  function setProgressRefs(refs, fraction) {
    const pct = Math.max(0, Math.min(1, fraction || 0));
    refs.bar.style.width = (pct * 100).toFixed(1) + '%';
  }

  function updateTransferProgress(id, fraction, label) {
    const t = transfers.get(id);
    if (!t || !t.refs) return;
    t.fraction = fraction;
    setProgressRefs(t.refs, fraction);
    const pct = Math.round((fraction || 0) * 100);
    t.refs.metaEl.textContent = fmtSize(t.size) + ' · ' + label + ' ' + pct + '%';
  }

  function addDownloadAction(refs, url, name, mime, isBlob) {
    refs.action.innerHTML = '';
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.textContent = '保存';
    refs.action.appendChild(link);
    if (mime && /^image\//.test(mime)) {
      const img = document.createElement('img');
      img.className = 'file-thumb';
      img.alt = name;
      img.src = url;
      refs.body.appendChild(img);
    }
    return link;
  }

  // 服务端中转文件：图片直接内联展示（微信内可长按保存），其他文件按环境给出保存方式
  function addRelayAction(refs, id, name, mime) {
    const url = relayUrlFor(id, false);
    refs.action.innerHTML = '';

    if (isImageMime(mime, name)) {
      const img = document.createElement('img');
      img.className = 'file-thumb';
      img.alt = name;
      img.loading = 'lazy';
      img.src = relayUrlFor(id, true);
      refs.body.appendChild(img);

      if (isWeChat) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = '保存图片';
        btn.addEventListener('click', () => toast('长按上方图片即可保存到相册'));
        refs.action.appendChild(btn);
        return;
      }
    }

    const link = document.createElement('a');
    link.href = url;
    link.download = name || 'file';
    link.textContent = isWeChat ? '浏览器打开' : '保存';
    link.addEventListener('click', async (event) => {
      event.preventDefault();
      if (isWeChat) {
        const ok = await copyText(url);
        toast(ok ? '已复制下载链接，请点右上角 ⋯ → 在浏览器打开' : '请点右上角 ⋯ → 在浏览器打开本页后下载');
        return;
      }
      downloadRelay(url, name);
    });
    refs.action.appendChild(link);
  }

  function createOutgoingEntry(file) {
    hideEmpty();
    const transfer = {
      id: uid(),
      name: file.name || '未命名文件',
      size: file.size,
      mime: file.type || '',
      direction: 'out',
      state: 'pending',
    };
    const refs = createFileElement('out');
    transfer.refs = refs;
    refs.nameEl.textContent = transfer.name;
    refs.metaEl.textContent = fmtSize(file.size) + ' · 等待发送';
    refs.progress.style.display = 'none';
    transfers.set(transfer.id, transfer);
    scrollBottom();
    return transfer;
  }

  function createIncomingEntry(meta) {
    hideEmpty();
    const transfer = {
      id: meta.id,
      name: meta.name,
      size: meta.size,
      mime: meta.mime,
      direction: 'in',
      state: 'active',
    };
    const refs = createFileElement('in');
    transfer.refs = refs;
    refs.nameEl.textContent = meta.name;
    refs.metaEl.textContent = fmtSize(meta.size) + ' · 接收中';
    setProgressRefs(refs, 0);
    transfers.set(transfer.id, transfer);
    scrollBottom();
  }

  function finishIncomingEntry(meta, blob) {
    const transfer = transfers.get(meta.id);
    const url = URL.createObjectURL(blob);
    if (transfer && transfer.refs) {
      transfer.state = 'done';
      transfer.objectUrl = url;
      transfer.refs.metaEl.textContent = fmtSize(blob.size) + ' · 已接收';
      setProgressRefs(transfer.refs, 1);
      transfer.refs.progress.style.display = 'none';
      addDownloadAction(transfer.refs, url, meta.name, meta.mime, true);
    } else {
      const refs = createFileElement('in');
      refs.nameEl.textContent = meta.name;
      refs.metaEl.textContent = fmtSize(blob.size) + ' · 已接收';
      refs.progress.style.display = 'none';
      addDownloadAction(refs, url, meta.name, meta.mime, true);
    }
    pushHistory({
      k: 'file',
      dir: 'in',
      id: meta.id,
      name: meta.name,
      size: blob.size,
      mime: meta.mime || '',
      ts: Date.now(),
      url: '',
      via: 'p2p',
      state: 'done',
    });
    scrollBottom();
  }

  function markTransferDone(transfer, label, via) {
    if (!transfer.refs) return;
    transfer.state = 'done';
    transfer.refs.metaEl.textContent = fmtSize(transfer.size) + ' · ' + (label || '已发送');
    setProgressRefs(transfer.refs, 1);
    transfer.refs.progress.style.display = 'none';
    transfer.refs.action.innerHTML = '';
    const tag = document.createElement('button');
    tag.type = 'button';
    tag.textContent = '已发送';
    tag.disabled = true;
    tag.style.opacity = '0.7';
    tag.style.cursor = 'default';
    transfer.refs.action.appendChild(tag);

    const viaRelay = via === 'relay';
    pushHistory({
      k: 'file',
      dir: 'out',
      id: transfer.id,
      name: transfer.name,
      size: transfer.size,
      mime: transfer.mime || '',
      ts: Date.now(),
      url: viaRelay ? relayUrlFor(transfer.id, false) : '',
      via: viaRelay ? 'relay' : 'p2p',
      state: 'done',
    });
  }

  function failTransferById(id, reason) {
    const transfer = transfers.get(id);
    if (!transfer || !transfer.refs) return;
    transfer.state = 'failed';
    transfer.refs.card.classList.add('failed');
    transfer.refs.metaEl.textContent = fmtSize(transfer.size) + ' · ' + reason;
    transfer.refs.progress.style.display = 'none';
    transfer.refs.action.innerHTML = '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '失败';
    btn.disabled = true;
    btn.style.opacity = '0.7';
    btn.style.cursor = 'default';
    transfer.refs.action.appendChild(btn);
    pushHistory({
      k: 'file',
      dir: transfer.direction === 'in' ? 'in' : 'out',
      id: transfer.id,
      name: transfer.name,
      size: transfer.size,
      mime: transfer.mime || '',
      ts: Date.now(),
      url: '',
      via: '',
      state: 'failed',
      reason,
    });
  }

  /* ---------------- 发送逻辑 ---------------- */

  function enqueueFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && f.size >= 0);
    if (!files.length) return;
    if (!peerOnline) {
      toast('对方尚未连接，连接后才能发送文件');
      return;
    }
    for (const file of files) {
      if (file.size === 0) {
        toast('已跳过空文件：' + (file.name || ''));
        continue;
      }
      const transfer = createOutgoingEntry(file);
      sendQueue.push({ file, transfer });
    }
    drainQueue();
  }

  async function drainQueue() {
    if (sending) return;
    sending = true;
    while (sendQueue.length) {
      const item = sendQueue.shift();
      if (!peerOnline) {
        failTransferById(item.transfer.id, '对方已离线');
        continue;
      }
      const useP2P = dcOpen() && peerDevices.size === 1 && !isWeChat;
      if (!useP2P && item.file.size > MAX_RELAY_BYTES) {
        failTransferById(item.transfer.id, '超过 1GB 且无法直连');
        continue;
      }
      try {
        if (useP2P) {
          item.transfer.refs.progress.style.display = '';
          try {
            await sendViaDataChannel(item.file, item.transfer);
            markTransferDone(item.transfer, '已直连发送', 'p2p');
            continue;
          } catch (err) {
            if (item.file.size > MAX_RELAY_BYTES || !peerOnline) throw err;
            item.transfer.refs.metaEl.textContent = fmtSize(item.transfer.size) + ' · 直连失败，切换中转…';
          }
        }
        item.transfer.refs.progress.style.display = '';
        await sendViaRelay(item.file, item.transfer);
        markTransferDone(item.transfer, '已中转发送', 'relay');
      } catch (err) {
        failTransferById(item.transfer.id, (err && err.message) || '发送失败');
      }
    }
    sending = false;
  }

  function waitBufferDrain(channel, threshold) {
    return new Promise((resolve) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (!channel || channel.readyState !== 'open' || channel.bufferedAmount <= threshold || Date.now() - started > 15000) {
          clearInterval(timer);
          resolve();
        }
      }, 25);
    });
  }

  async function sendViaDataChannel(file, transfer) {
    dc.send(
      JSON.stringify({
        t: 'file-start',
        id: transfer.id,
        name: transfer.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
        ts: Date.now(),
      })
    );
    let offset = 0;
    while (offset < file.size) {
      if (!dcOpen()) throw new Error('直连已断开');
      const slice = file.slice(offset, Math.min(offset + CHUNK_SIZE, file.size));
      const buffer = await slice.arrayBuffer();
      dc.send(buffer);
      offset += buffer.byteLength;
      updateTransferProgress(transfer.id, offset / file.size, '发送中');
      if (dc.bufferedAmount > 1024 * 1024) {
        await waitBufferDrain(dc, 512 * 1024);
      }
    }
    if (!dcOpen()) throw new Error('直连已断开');
    dc.send(JSON.stringify({ t: 'file-end', id: transfer.id }));
  }

  function relayErrorMessage(xhr) {
    let code = '';
    try {
      const data = JSON.parse(xhr.responseText);
      code = (data && data.error) || '';
    } catch {
      /* ignore */
    }
    if (code === 'FILE_TOO_LARGE') return '文件超过中转大小限制';
    if (code === 'PEER_OFFLINE' || xhr.status === 409) return '对方已离线';
    if (code === 'SIZE_MISMATCH') return '上传数据校验不一致，请重试';
    if (xhr.status === 413) return '分片被网关拒绝，请重试';
    if (xhr.status === 0) return '网络错误，请重试';
    return '中转失败（HTTP ' + xhr.status + '）';
  }

  function uploadRelayPart(method, url, blob, onLoaded) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, url, true);
      if (onLoaded) {
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) onLoaded(event.loaded);
        };
      }
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve();
          return;
        }
        const error = new Error(relayErrorMessage(xhr));
        error.retryable = xhr.status === 0 || xhr.status === 413 || xhr.status >= 500;
        reject(error);
      };
      xhr.onerror = () => {
        const error = new Error('网络错误，请重试');
        error.retryable = true;
        reject(error);
      };
      xhr.ontimeout = () => {
        const error = new Error('上传超时');
        error.retryable = true;
        reject(error);
      };
      xhr.send(blob);
    });
  }

  async function uploadWithRetry(method, url, blob, onLoaded) {
    try {
      await uploadRelayPart(method, url, blob, onLoaded);
    } catch (err) {
      if (!err || !err.retryable) throw err;
      await new Promise((resolve) => setTimeout(resolve, 600));
      await uploadRelayPart(method, url, blob, onLoaded);
    }
  }

  function relayBaseUrl(file, transfer) {
    return (
      '/api/relay/' + encodeURIComponent(roomCode) + '/' + encodeURIComponent(transfer.id) +
      '?from=' + encodeURIComponent(peerId) +
      '&name=' + encodeURIComponent(file.name || 'file') +
      '&mime=' + encodeURIComponent(file.type || 'application/octet-stream')
    );
  }

  async function sendViaRelay(file, transfer) {
    const base = relayBaseUrl(file, transfer);
    if (file.size <= RELAY_SINGLE_MAX) {
      await uploadWithRetry('POST', base, file, (loaded) => {
        if (file.size > 0) updateTransferProgress(transfer.id, loaded / file.size, '上传中');
      });
      return;
    }

    const totalParts = Math.ceil(file.size / RELAY_CHUNK);
    let offset = 0;
    for (let part = 0; part < totalParts; part += 1) {
      const end = Math.min(offset + RELAY_CHUNK, file.size);
      const blob = file.slice(offset, end);
      const baseOffset = offset;
      const url =
        base + '&part=' + part + '&total=' + totalParts + '&size=' + file.size;
      await uploadWithRetry('PUT', url, blob, (loaded) => {
        const sent = Math.min(baseOffset + loaded, file.size);
        updateTransferProgress(transfer.id, sent / file.size, '上传中');
      });
      offset = end;
      updateTransferProgress(transfer.id, offset / file.size, '上传中');
    }
  }

  async function sendText() {
    const text = els.textInput.value.trim();
    if (!text) return;
    if (!peerOnline) {
      toast('对方尚未连接，连接后才能发送');
      return;
    }
    const data = { kind: 'chat', id: uid(), text, ts: Date.now() };
    const result = await postJson('/api/notify', { room: roomCode, from: peerId, data });
    if (!result.ok) {
      toast('发送失败，请检查连接');
      return;
    }
    els.textInput.value = '';
    autoResize();
    appendChat(text, 'out', data.ts);
    pushHistory({ k: 'chat', dir: 'out', text, ts: data.ts });
    refreshSendState();
  }

  /* ---------------- 接收逻辑 ---------------- */

  function handleNotify(message) {
    const data = message && message.data ? message.data : null;
    if (!data || data.kind !== 'chat' || typeof data.text !== 'string') return;
    const ts = data.ts || Date.now();
    appendChat(data.text, 'in', ts);
    pushHistory({ k: 'chat', dir: 'in', text: data.text, ts });
  }

  function handleRelayFile(data) {
    if (!data || !data.url) return;
    if (data.from && data.from === peerId) return;
    if (data.id && transfers.has(data.id)) return;
    hideEmpty();
    const refs = createFileElement('in');
    refs.nameEl.textContent = data.name || '文件';
    refs.metaEl.textContent = fmtSize(data.size) + ' · 已接收（服务器中转）';
    refs.progress.style.display = 'none';
    addRelayAction(refs, data.id, data.name || 'file', data.mime);
    scrollBottom();
    pushHistory({
      k: 'file',
      dir: 'in',
      id: data.id,
      name: data.name || '文件',
      size: data.size,
      mime: data.mime || '',
      ts: Date.now(),
      url: data.url,
      via: 'relay',
      state: 'done',
    });
  }

  /* ---------------- 历史记录恢复 ---------------- */

  let historyReplayed = false;

  function replayHistoryOnce() {
    if (historyReplayed) return;
    historyReplayed = true;
    replayHistory();
  }

  function replayHistory() {
    const items = loadHistoryItems();
    if (!items.length) return;
    hideEmpty();
    for (const item of items) {
      if (item.k === 'chat' && typeof item.text === 'string') {
        appendChat(item.text, item.dir === 'out' ? 'out' : 'in', item.ts);
      } else if (item.k === 'file') {
        restoreFileItem(item);
      }
    }
    scrollBottom();
  }

  function restoreFileItem(item) {
    const refs = createFileElement(item.dir === 'out' ? 'out' : 'in');
    refs.nameEl.textContent = item.name || '文件';
    refs.progress.style.display = 'none';
    const sizeText = fmtSize(item.size);

    if (item.state === 'failed') {
      refs.card.classList.add('failed');
      refs.metaEl.textContent = sizeText + ' · ' + (item.reason || '发送失败');
      const tag = document.createElement('button');
      tag.type = 'button';
      tag.textContent = '失败';
      tag.disabled = true;
      tag.style.opacity = '0.7';
      tag.style.cursor = 'default';
      refs.action.appendChild(tag);
      return;
    }

    if (item.dir === 'out') {
      refs.metaEl.textContent = sizeText + ' · 已发送';
      const tag = document.createElement('button');
      tag.type = 'button';
      tag.textContent = '已发送';
      tag.disabled = true;
      tag.style.opacity = '0.7';
      tag.style.cursor = 'default';
      refs.action.appendChild(tag);
      return;
    }

    if (item.url) {
      refs.metaEl.textContent = sizeText + ' · 已接收（服务器中转）';
      addRelayAction(refs, item.id, item.name, item.mime);
      return;
    }

    refs.metaEl.textContent = sizeText + ' · 已接收（直连，内容不保留）';
    const tag = document.createElement('button');
    tag.type = 'button';
    tag.textContent = '已接收';
    tag.disabled = true;
    tag.style.opacity = '0.7';
    tag.style.cursor = 'default';
    refs.action.appendChild(tag);
  }

  /* ---------------- 交互绑定 ---------------- */

  function autoResize() {
    els.textInput.style.height = 'auto';
    els.textInput.style.height = Math.min(els.textInput.scrollHeight, 120) + 'px';
  }

  function refreshSendState() {
    els.sendTextBtn.disabled = els.textInput.value.trim().length === 0;
  }

  function bindEvents() {
    els.pickBtn.addEventListener('click', () => els.fileInput.click());
    els.attachBtn.addEventListener('click', () => els.fileInput.click());
    els.dropzone.addEventListener('click', (event) => {
      if (event.target === els.pickBtn) return;
      els.fileInput.click();
    });
    els.fileInput.addEventListener('change', () => {
      enqueueFiles(els.fileInput.files);
      els.fileInput.value = '';
    });

    els.sendTextBtn.addEventListener('click', sendText);
    els.textInput.addEventListener('input', () => {
      autoResize();
      refreshSendState();
    });
    els.textInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        sendText();
      }
    });

    els.copyCode.addEventListener('click', async () => {
      if (!roomCode) return;
      const link = location.origin + location.pathname + '?room=' + roomCode;
      try {
        await navigator.clipboard.writeText(link);
        toast('连接链接已复制，可发送给另一台设备');
      } catch {
        const input = document.createElement('input');
        input.value = link;
        document.body.appendChild(input);
        input.select();
        try {
          document.execCommand('copy');
          toast('连接链接已复制');
        } catch {
          toast('复制失败，请手动选择房间号');
        }
        document.body.removeChild(input);
      }
    });

    els.joinBtn.addEventListener('click', () => {
      const code = els.joinInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (code.length !== 6) {
        toast('请输入 6 位房间号');
        return;
      }
      if (code === roomCode) {
        toast('已经在该房间中');
        return;
      }
      location.href = location.pathname + '?room=' + code;
    });
    els.joinInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') els.joinBtn.click();
    });

    els.clearBtn.addEventListener('click', () => {
      els.messages.innerHTML = '';
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.id = 'emptyState';
      empty.innerHTML =
        '<div class="empty-art" aria-hidden="true"><svg viewBox="0 0 64 64" fill="none">' +
        '<rect x="6" y="12" width="34" height="24" rx="4" stroke="currentColor" stroke-width="2"/>' +
        '<rect x="38" y="28" width="20" height="26" rx="4" fill="var(--surface)" stroke="currentColor" stroke-width="2"/>' +
        '</svg></div><h3>记录已清空</h3><p>新的传输会继续显示在这里</p>';
      els.messages.appendChild(empty);
      for (const t of transfers.values()) {
        if (t.objectUrl) URL.revokeObjectURL(t.objectUrl);
      }
      transfers.clear();
      removeStore(historyKey());
      historyReplayed = true;
    });

    // 拖拽上传
    let dragDepth = 0;
    els.transferCard.addEventListener('dragenter', (event) => {
      event.preventDefault();
      dragDepth += 1;
      els.dropOverlay.classList.add('show');
    });
    els.transferCard.addEventListener('dragover', (event) => {
      event.preventDefault();
    });
    els.transferCard.addEventListener('dragleave', (event) => {
      event.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) els.dropOverlay.classList.remove('show');
    });
    els.transferCard.addEventListener('drop', (event) => {
      event.preventDefault();
      dragDepth = 0;
      els.dropOverlay.classList.remove('show');
      if (event.dataTransfer && event.dataTransfer.files) {
        enqueueFiles(event.dataTransfer.files);
      }
    });
    window.addEventListener('dragover', (event) => event.preventDefault());
    window.addEventListener('drop', (event) => event.preventDefault());

    // 粘贴图片 / 文件
    document.addEventListener('paste', (event) => {
      if (!event.clipboardData) return;
      const files = event.clipboardData.files;
      if (files && files.length) {
        event.preventDefault();
        enqueueFiles(files);
      }
    });

    // 微信内切后台再回来时，长连接常被系统断开，回到前台立即重连
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !roomCode) return;
      if (!eventSource || eventSource.readyState === 2) {
        connectSSE();
        return;
      }
      if (!peerOnline) {
        postJson('/api/rooms/join', { code: roomCode, peerId }).then(({ ok }) => {
          if (ok) connectSSE();
        });
      }
    });

    startAlive();

    window.addEventListener('beforeunload', () => {
      if (eventSource) eventSource.close();
      closeP2P(true);
    });

    autoResize();
    refreshSendState();
  }

  init();
})();
