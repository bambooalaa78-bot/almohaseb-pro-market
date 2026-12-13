/* ==================== المحاسب برو — ماركت (v1) ==================== */
'use strict';

// ==================== ISOLATION & LICENSING CONSTANTS ====================
const MARKET_STORAGE_KEY = 'mohaseb_market_state_v1';
const LICENSE_STORAGE_KEY = 'mohaseb_market_license_v1';
const DEVICE_ID_STORAGE_KEY = 'mohaseb_market_device_id';
const TRIAL_DAYS_LIMIT = 14;
const MASTER_ACTIVATION_CODES = ['MOHASEB-2026-PRO', 'ALAA-78-VIP'];

const GOOGLE_DRIVE_CLIENT_ID = '1045880942691-v3rqc8lt8ea9t8t8vmpcvpv89l7t59mk.apps.googleusercontent.com';
const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const GOOGLE_BACKUP_FILENAME = 'market_backup.json';
const PUBLIC_GEMINI_PROXY = 'https://almohaseb-whatsapp-agent.bambooalaa78.workers.dev/api/public/gemini';

const DEFAULT_CATEGORIES = [
  'ألبان وأجبان', 'معلبات', 'مشروبات وعصائر', 'منظفات',
  'مخبوزات', 'سناكس وحلويات', 'خضار وفواكه', 'أخرى'
];

// ==================== STATE ====================
let state = {
  settings: {
    shopName: 'المحاسب برو — ماركت',
    exchangeRate: 15000,
    defaultCurrency: 'SYP',
    categories: [...DEFAULT_CATEGORIES],
    printerWidth: '80mm',
    receiptFooter: 'شكراً لزيارتكم — أهلاً وسهلاً'
  },
  cashbox: { USD: 0, SYP: 0 },
  items: [],       // { id, name, category, unit, barcodes:[], costPrice, costCurrency, sellPrice, sellCurrency, stock, minStock }
  parties: [],     // { id, name, phone, role:'customer'|'supplier', balanceUsd, balanceSyp }
  invoices: [],    // { id, date, docType, payMode, currency, rate, partyId, partyName, lines:[], subtotal, discountMode, discountValue, discount, finalTotal, cogsUsd, note }
  expenses: [],    // { id, date, category, amount, currency, rate, note }
  receipts: [],    // { id, date, type:'in'|'out', partyId, partyName, amount, currency, rate, note }
  openingEntries: [], // { id, date, target:'party'|'cashbox', partyId, partyName, direction:'receivable'|'payable', amount, currency, note }
  movements: [],   // { id, date, itemId, itemName, kind, qtyDelta, afterStock, note }
  drawerAudits: [] // { id, date, expectedUsd, expectedSyp, actualUsd, actualSyp, diffUsd, diffSyp, note }
};

let customerCarts = [
  { id: 'c1', label: 'زبون 1', docType: 'sale', payMode: 'cash', currency: 'SYP', partyId: '', lines: [], discountMode: 'amount', discountValue: 0, note: '' }
];
let activeCartId = 'c1';
let posSelectedCategory = '';
let financeSubTab = 'parties';
let modalBarcodesBuffer = [];

// ==================== HELPERS ====================
function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}
function toEnDigits(str) {
  return String(str ?? '').replace(/[٠-٩]/g, d => '0123456789'['٠١٢٣٤٥٦٧٨٩'.indexOf(d)]);
}
function num(v, fallback = 0) {
  const n = parseFloat(toEnDigits(v));
  return Number.isFinite(n) ? n : fallback;
}
function round2(v) { return Math.round((Number(v) || 0) * 100) / 100; }
function roundSyp(v) { return Math.round(Number(v) || 0); }
function fmtMoney(v, cur) {
  const n = Number(v) || 0;
  if (cur === 'USD') return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return Math.round(n).toLocaleString('en-US') + ' ل.س';
}
function todayISO() { return new Date().toISOString().slice(0, 10); }
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function toUsd(amount, cur, rateOverride) {
  const r = num(rateOverride, state.settings.exchangeRate) || 15000;
  return cur === 'USD' ? num(amount) : num(amount) / r;
}
function convertPrice(amount, fromCur, toCur, rateOverride) {
  const r = num(rateOverride, state.settings.exchangeRate) || 15000;
  const a = num(amount);
  if (fromCur === toCur) return a;
  return fromCur === 'USD' ? roundSyp(a * r) : round2(a / r);
}
function toast(msg, isErr = false) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = `fixed top-16 left-1/2 -translate-x-1/2 z-[80] px-4 py-2.5 rounded-2xl text-white text-sm font-extrabold shadow-xl ${isErr ? 'bg-rose-700' : 'bg-slate-900'}`;
  el.classList.remove('hidden');
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}

// ==================== AUDIO BEEP (POS LASER FEEDBACK) ====================
let _audioCtx = null;
function playPosBeep(ok = true) {
  try {
    if (!_audioCtx) _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (_audioCtx.state === 'suspended') _audioCtx.resume();
    const osc = _audioCtx.createOscillator();
    const gain = _audioCtx.createGain();
    osc.type = ok ? 'sine' : 'sawtooth';
    osc.frequency.setValueAtTime(ok ? 1850 : 320, _audioCtx.currentTime);
    gain.gain.setValueAtTime(0.18, _audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, _audioCtx.currentTime + (ok ? 0.09 : 0.25));
    osc.connect(gain);
    gain.connect(_audioCtx.destination);
    osc.start();
    osc.stop(_audioCtx.currentTime + (ok ? 0.09 : 0.25));
    if (navigator.vibrate) navigator.vibrate(ok ? 45 : [70, 50, 70]);
  } catch (_) {}
}

// ==================== PERSISTENCE ====================
function saveState() {
  try { localStorage.setItem(MARKET_STORAGE_KEY, JSON.stringify(state)); } catch (e) { console.error(e); }
  refreshDashboardTop();
}
function loadState() {
  try {
    const raw = localStorage.getItem(MARKET_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      state = {
        ...state,
        ...parsed,
        settings: { ...state.settings, ...(parsed.settings || {}) },
        cashbox: { USD: num(parsed.cashbox?.USD), SYP: num(parsed.cashbox?.SYP) }
      };
    }
  } catch (e) { console.error(e); }
}

// ==================== LICENSING (IDENTICAL TO AL-MOHASEB PRO) ====================
function getOrCreateDeviceId() {
  let devId = '';
  try { devId = localStorage.getItem(DEVICE_ID_STORAGE_KEY) || ''; } catch (_) {}
  if (!devId) {
    const rand = Math.random().toString(36).substring(2, 8).toUpperCase();
    const ts = Date.now().toString(36).slice(-4).toUpperCase();
    devId = 'MP-' + ts + rand;
    try { localStorage.setItem(DEVICE_ID_STORAGE_KEY, devId); } catch (_) {}
  }
  return devId;
}
function computeDeviceActivationCode(deviceId) {
  const clean = String(deviceId || '').trim().toUpperCase();
  let hash = 5381;
  const secret = clean + '#MOHASEB_PRO_2026';
  for (let i = 0; i < secret.length; i++) {
    hash = ((hash << 5) + hash) + secret.charCodeAt(i);
    hash = hash & 0x7fffffff;
  }
  const part1 = hash.toString(36).toUpperCase().padStart(6, '0').slice(0, 6);
  const part2 = ((hash * 31) & 0x7fffffff).toString(36).toUpperCase().padStart(4, '0').slice(0, 4);
  return `ACT-${part1}-${part2}`;
}
function getLicenseState() {
  const deviceId = getOrCreateDeviceId();
  let lic = null;
  try { lic = JSON.parse(localStorage.getItem(LICENSE_STORAGE_KEY) || 'null'); } catch (_) {}
  if (!lic || typeof lic !== 'object') {
    lic = { deviceId, firstRunAt: Date.now(), activated: false, activationCode: '' };
    try { localStorage.setItem(LICENSE_STORAGE_KEY, JSON.stringify(lic)); } catch (_) {}
  }
  if (!lic.deviceId) lic.deviceId = deviceId;
  if (!lic.firstRunAt) lic.firstRunAt = Date.now();
  return lic;
}
function checkTrialAndLicense() {
  const lic = getLicenseState();
  const devEl1 = document.getElementById('settingsDeviceCode');
  const devEl2 = document.getElementById('deviceHardwareCode');
  if (devEl1) devEl1.textContent = lic.deviceId;
  if (devEl2) devEl2.textContent = lic.deviceId;

  const badge = document.getElementById('hdrTrialBadge');
  if (lic.activated) {
    if (badge) badge.textContent = 'مرخصة ✅';
    document.getElementById('activationLockModal')?.classList.add('hidden');
    return true;
  }
  const daysPassed = Math.floor((Date.now() - lic.firstRunAt) / (1000 * 60 * 60 * 24));
  const remaining = Math.max(0, TRIAL_DAYS_LIMIT - daysPassed);
  if (badge) badge.textContent = `تجريبي: ${remaining} يوم`;
  if (daysPassed >= TRIAL_DAYS_LIMIT) {
    document.getElementById('activationLockModal')?.classList.remove('hidden');
    return false;
  }
  return true;
}
function copyDeviceIdToClipboard() {
  const idText = getLicenseState().deviceId;
  navigator.clipboard?.writeText(idText).then(() => toast('تم نسخ المعرف: ' + idText)).catch(() => toast(idText));
}
function activateWithCode(rawCode) {
  const code = toEnDigits(rawCode || '').trim().toUpperCase();
  const lic = getLicenseState();
  if (MASTER_ACTIVATION_CODES.includes(code) || code === computeDeviceActivationCode(lic.deviceId)) {
    lic.activated = true;
    lic.activationCode = code;
    localStorage.setItem(LICENSE_STORAGE_KEY, JSON.stringify(lic));
    checkTrialAndLicense();
    toast('تم تفعيل النسخة بنجاح 🎉');
    return true;
  }
  return false;
}
function submitSettingsActivationCode() {
  const inp = document.getElementById('settingsActivationInput');
  const msg = document.getElementById('settingsActivationMsg');
  if (activateWithCode(inp?.value)) {
    if (msg) {
      msg.textContent = '✅ النسخة مفعلة بالكامل!';
      msg.className = 'text-center text-sm font-extrabold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl p-2';
      msg.classList.remove('hidden');
    }
  } else if (msg) {
    msg.textContent = '❌ كود التفعيل غير صحيح.';
    msg.className = 'text-center text-sm font-extrabold text-rose-700 bg-rose-50 border border-rose-200 rounded-xl p-2';
    msg.classList.remove('hidden');
  }
}
function submitLockActivationCode() {
  const inp = document.getElementById('lockActivationInput');
  if (!activateWithCode(inp?.value)) toast('كود التفعيل غير صحيح', true);
}

// ==================== NAVIGATION (CASHIER-FIRST ARCHITECTURE) ====================
function openCashierScreen() {
  const posEl = document.getElementById('tab-pos');
  const hdrEl = document.getElementById('mgmtHeader');
  const mgmtEl = document.getElementById('mgmtContainer');
  const navEl = document.getElementById('mgmtNav');
  if (posEl) { posEl.classList.remove('hidden'); posEl.style.display = 'flex'; }
  if (hdrEl) { hdrEl.classList.add('hidden'); hdrEl.style.display = 'none'; }
  if (mgmtEl) { mgmtEl.classList.add('hidden'); mgmtEl.style.display = 'none'; }
  if (navEl) { navEl.classList.add('hidden'); navEl.style.display = 'none'; }
  document.body.style.paddingBottom = '0px';
  renderPosAll();
  window.scrollTo(0, 0);
  setTimeout(() => document.getElementById('posBarcodeInput')?.focus(), 60);
}

function exitCashierToMgmt(tab = 'items') {
  switchTab(tab || 'items');
}

function switchTab(tab) {
  if (tab === 'pos') {
    openCashierScreen();
    return;
  }
  const posEl = document.getElementById('tab-pos');
  const hdrEl = document.getElementById('mgmtHeader');
  const mgmtEl = document.getElementById('mgmtContainer');
  const navEl = document.getElementById('mgmtNav');
  if (posEl) { posEl.classList.add('hidden'); posEl.style.display = 'none'; }
  if (hdrEl) { hdrEl.classList.remove('hidden'); hdrEl.style.display = 'block'; }
  if (mgmtEl) { mgmtEl.classList.remove('hidden'); mgmtEl.style.display = 'block'; }
  if (navEl) { navEl.classList.remove('hidden'); navEl.style.display = 'block'; }
  document.body.style.paddingBottom = '86px';

  ['items', 'finance', 'reports', 'settings'].forEach(t => {
    const sec = document.getElementById(`tab-${t}`);
    if (sec) {
      sec.classList.toggle('hidden', t !== tab);
      sec.style.display = (t === tab) ? 'block' : 'none';
    }
    document.getElementById(`nav-${t}`)?.classList.toggle('active', t === tab);
  });
  const strip = document.getElementById('dashSummaryStrip');
  if (strip) strip.classList.toggle('hidden', tab === 'settings');
  refreshDashboardTop();
  if (tab === 'items') renderItemsList();
  if (tab === 'finance') renderFinanceTab();
  if (tab === 'reports') renderReports();
  if (tab === 'settings') renderSettingsTab();
  window.scrollTo(0, 0);
}

function refreshDashboardTop() {
  document.getElementById('headerShopName').textContent = state.settings.shopName || 'المحاسب برو — ماركت';
  document.getElementById('hdrRate').textContent = Number(state.settings.exchangeRate).toLocaleString('en-US');
  document.getElementById('dashCashUsd').textContent = fmtMoney(state.cashbox.USD, 'USD');
  document.getElementById('dashCashSyp').textContent = fmtMoney(state.cashbox.SYP, 'SYP');

  const today = todayISO();
  let todaySalesUsd = 0, todayCostUsd = 0, todayExpUsd = 0;
  state.invoices.filter(i => i.date === today).forEach(inv => {
    const netUsd = toUsd(inv.finalTotal, inv.currency, inv.rate);
    if (inv.docType === 'sale') { todaySalesUsd += netUsd; todayCostUsd += num(inv.cogsUsd); }
    if (inv.docType === 'sale_return') { todaySalesUsd -= netUsd; todayCostUsd -= num(inv.cogsUsd); }
  });
  state.expenses.filter(e => e.date === today).forEach(e => {
    todayExpUsd += toUsd(e.amount, e.currency, e.rate);
  });
  document.getElementById('dashTodaySales').textContent = fmtMoney(todaySalesUsd, 'USD');
  document.getElementById('dashTodayProfit').textContent = fmtMoney(todaySalesUsd - todayCostUsd - todayExpUsd, 'USD');
}

// ==================== HARDWARE HID LASER SCANNER + LIVE CAMERA SCANNER ====================
let _hidBuffer = '';
let _hidLastTime = 0;
document.addEventListener('keydown', (e) => {
  const tag = (document.activeElement?.tagName || '').toUpperCase();
  const activeId = document.activeElement?.id || '';
  if (tag === 'TEXTAREA' || (tag === 'INPUT' && !['posBarcodeInput', 'itemBarcodeAddInput', ''].includes(activeId))) {
    return;
  }
  const now = performance.now();
  if (now - _hidLastTime > 85) _hidBuffer = '';
  _hidLastTime = now;

  if (e.key === 'Enter' && _hidBuffer.length >= 4 && activeId !== 'posBarcodeInput' && activeId !== 'itemBarcodeAddInput') {
    e.preventDefault();
    const code = _hidBuffer.trim();
    _hidBuffer = '';
    onBarcodeScanned(code, 'pos');
    return;
  }
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    _hidBuffer += e.key;
  }
});

function handlePosBarcodeKeydown(e) {
  if (e.key === 'Enter') {
    e.preventDefault();
    const inp = document.getElementById('posBarcodeInput');
    const q = toEnDigits(inp.value).trim();
    if (!q) return;
    const matched = findItemByBarcodeOrExactName(q);
    if (matched) {
      addItemToActiveCart(matched);
      playPosBeep(true);
      inp.value = '';
      document.getElementById('posSuggestions')?.classList.add('hidden');
      inp.classList.add('scan-flash');
      setTimeout(() => inp.classList.remove('scan-flash'), 350);
    } else {
      playPosBeep(false);
      promptUnknownBarcode(q);
    }
  }
}

function normalizeBarcodeStr(code) {
  return toEnDigits(String(code ?? '')).replace(/[\u200B-\u200D\uFEFF\s]/g, '').trim().toLowerCase();
}
function barcodesMatch(a, b) {
  const na = normalizeBarcodeStr(a);
  const nb = normalizeBarcodeStr(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // Handle EAN-13 vs UPC-A leading zero difference
  if (na.replace(/^0+/, '') === nb.replace(/^0+/, '') && na.replace(/^0+/, '').length >= 6) return true;
  return false;
}
function findItemByBarcode(code) {
  const clean = normalizeBarcodeStr(code);
  if (!clean) return null;
  return state.items.find(it => (it.barcodes || []).some(b => barcodesMatch(b, clean))) || null;
}

function findItemByBarcodeOrExactName(q) {
  const byBc = findItemByBarcode(q);
  if (byBc) return byBc;
  const clean = q.trim().toLowerCase();
  return state.items.find(it => it.name.trim().toLowerCase() === clean) || null;
}

function promptUnknownBarcode(code) {
  openGenericModal(`
    <div class="text-center space-y-3">
      <div class="text-3xl">🏷️</div>
      <h3 class="font-black text-lg text-slate-900">باركود غير مسجل</h3>
      <div class="num font-black text-base bg-slate-100 py-2 px-3 rounded-xl inline-block">${esc(code)}</div>
      <p class="text-sm text-slate-600">هل تريد إنشاء مادة جديدة بهذا الباركود الآن؟</p>
      <div class="flex gap-2">
        <button onclick="closeGenericModal();openItemModal(null,'${esc(code)}')" class="flex-1 py-2.5 rounded-xl bg-emerald-700 text-white font-black">+ إضافة مادة جديدة</button>
        <button onclick="closeGenericModal()" class="flex-1 py-2.5 rounded-xl bg-slate-200 text-slate-800 font-bold">إغلاق</button>
      </div>
    </div>
  `);
}

function onBarcodeScanned(code, targetMode) {
  const clean = toEnDigits(code).trim();
  if (!clean) return;
  if (targetMode === 'item_modal') {
    const inp = document.getElementById('itemBarcodeAddInput');
    if (inp) inp.value = clean;
    addBarcodeToModal();
    playPosBeep(true);
    return;
  }
  if (targetMode === 'item_search') {
    const inp = document.getElementById('itemsSearchInput');
    if (inp) { inp.value = clean; renderItemsList(); }
    playPosBeep(true);
    return;
  }
  if (targetMode === 'purchase') {
    const item = findItemByBarcode(clean);
    if (item) {
      addItemToPurchaseModal(item);
      playPosBeep(true);
      toast(`✅ أضيف للشراء: ${item.name}`);
    } else {
      playPosBeep(false);
      toast(`باركود جديد (${clean}) — أضف المادة أولاً`, true);
      const bInp = document.getElementById('purBarcodeInput');
      if (bInp) bInp.value = clean;
    }
    return;
  }
  if (targetMode === 'diag') {
    playPosBeep(true);
    toast(`✅ تم فحص قراءة الباركود بنجاح: ${clean}`);
    return;
  }
  // Default: POS mode
  const item = findItemByBarcode(clean);
  if (item) {
    addItemToActiveCart(item);
    playPosBeep(true);
    toast(`✅ ${item.name}`);
  } else {
    playPosBeep(false);
    promptUnknownBarcode(clean);
  }
}

// ==================== LIVE CAMERA LASER STREAM (NO SNAPSHOT!) ====================
let _laserStream = null;
let _laserRaf = null;
let _laserZxingReader = null;
let _laserTargetMode = 'pos';
let _laserTorchOn = false;
let _laserCooldownMap = {};

async function openLaserScanner(mode = 'pos') {
  _laserTargetMode = mode;
  _laserTorchOn = false;
  const modal = document.getElementById('laserScannerModal');
  const video = document.getElementById('laserVideo');
  const badge = document.getElementById('laserEngineBadge');
  modal.classList.remove('hidden');

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    badge.textContent = '❌ الكاميرا غير مدعومة في هذا المتصفح (استخدم HTTPS)';
    return;
  }

  try {
    _laserStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        focusMode: { ideal: 'continuous' }
      },
      audio: false
    });
    video.srcObject = _laserStream;
    await video.play();

    // Primary: Hardware-accelerated BarcodeDetector API (Chrome / Android / TWA)
    if ('BarcodeDetector' in window) {
      const supported = await window.BarcodeDetector.getSupportedFormats().catch(() => []);
      const wanted = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'qr_code'].filter(f => !supported.length || supported.includes(f));
      const detector = new window.BarcodeDetector({ formats: wanted.length ? wanted : ['ean_13', 'code_128', 'qr_code'] });
      badge.textContent = '⚡ محرك ليزري فوري: BarcodeDetector (Hardware ML)';
      startNativeLaserLoop(video, detector);
    } else if (window.ZXing && window.ZXing.BrowserMultiFormatReader) {
      badge.textContent = '⚡ محرك ليزري مباشر: ZXing Live Stream';
      _laserZxingReader = new window.ZXing.BrowserMultiFormatReader();
      _laserZxingReader.decodeFromVideoElementContinuously(video, (result, err) => {
        if (result && result.getText) {
          handleLiveLaserDecode(result.getText());
        }
      });
    } else {
      badge.textContent = '⚠️ محرك الكاميرا غير متاح أوفلاين — استخدم قارئ USB/Bluetooth';
    }
  } catch (err) {
    badge.textContent = '❌ تعذر فتح بث الكاميرا: ' + (err.message || 'تأكد من إذن الكاميرا');
  }
}

function startNativeLaserLoop(video, detector) {
  let busy = false;
  const tick = async () => {
    if (!_laserStream) return;
    if (!busy && video.readyState >= 2) {
      busy = true;
      try {
        const codes = await detector.detect(video);
        if (codes && codes.length > 0 && codes[0].rawValue) {
          handleLiveLaserDecode(codes[0].rawValue);
        }
      } catch (_) {}
      busy = false;
    }
    _laserRaf = setTimeout(() => requestAnimationFrame(tick), 90);
  };
  requestAnimationFrame(tick);
}

function handleLiveLaserDecode(rawCode) {
  const code = toEnDigits(rawCode).trim();
  if (!code) return;
  const now = Date.now();
  if (_laserCooldownMap[code] && (now - _laserCooldownMap[code] < 1300)) return;
  _laserCooldownMap[code] = now;

  const banner = document.getElementById('laserLastReadBanner');
  if (banner) {
    banner.textContent = `✅ تم المسح: ${code}`;
    banner.classList.remove('hidden');
    clearTimeout(window._laserBannerTimer);
    window._laserBannerTimer = setTimeout(() => banner.classList.add('hidden'), 1400);
  }

  const continuous = document.getElementById('laserContinuousToggle')?.checked;
  onBarcodeScanned(code, _laserTargetMode);
  if (!continuous || (_laserTargetMode !== 'pos' && _laserTargetMode !== 'item_modal' && _laserTargetMode !== 'purchase')) {
    closeLaserScanner();
  }
}

async function toggleLaserTorch() {
  if (!_laserStream) return;
  const track = _laserStream.getVideoTracks()[0];
  if (!track) return;
  try {
    _laserTorchOn = !_laserTorchOn;
    await track.applyConstraints({ advanced: [{ torch: _laserTorchOn }] });
    document.getElementById('laserTorchBtn').textContent = _laserTorchOn ? '🔦 إطفاء الفلاش' : '💡 تشغيل الفلاش';
  } catch (_) {
    toast('الفلاش غير مدعوم على هذه العدسة', true);
  }
}

function closeLaserScanner() {
  clearTimeout(_laserRaf);
  if (_laserZxingReader) {
    try { _laserZxingReader.reset(); } catch (_) {}
    _laserZxingReader = null;
  }
  if (_laserStream) {
    _laserStream.getTracks().forEach(t => t.stop());
    _laserStream = null;
  }
  const video = document.getElementById('laserVideo');
  if (video) video.srcObject = null;
  document.getElementById('laserScannerModal')?.classList.add('hidden');
}

// ==================== POS & MULTI-CUSTOMER CARTS ====================
function getActiveCart() {
  return customerCarts.find(c => c.id === activeCartId) || customerCarts[0];
}
function addCustomerCartTab() {
  if (customerCarts.length >= 6) return toast('الحد الأقصى 6 زبائن مفتوحين معاً', true);
  const id = 'c' + Date.now().toString(36);
  customerCarts.push({
    id, label: `زبون ${customerCarts.length + 1}`,
    docType: 'sale', payMode: 'cash', currency: state.settings.defaultCurrency || 'SYP',
    partyId: '', lines: [], discountMode: 'amount', discountValue: 0, note: ''
  });
  activeCartId = id;
  renderPosAll();
}
function switchCustomerCart(id) {
  activeCartId = id;
  renderPosAll();
}
function closeCustomerCart(id, e) {
  e.stopPropagation();
  if (customerCarts.length <= 1) return clearActiveCart();
  customerCarts = customerCarts.filter(c => c.id !== id);
  if (activeCartId === id) activeCartId = customerCarts[0].id;
  renderPosAll();
}

function syncPosPartyControls(cart) {
  const partyIdEl = document.getElementById('posPartyId');
  const nameInp = document.getElementById('posPartyNameInput');
  const badge = document.getElementById('posPartyBadge');
  const addBtn = document.getElementById('posAddPartyBtn');
  const paySel = document.getElementById('posPayMode');
  const isCredit = cart.payMode === 'credit';

  if (paySel) {
    paySel.classList.toggle('bg-amber-400', isCredit);
    paySel.classList.toggle('text-slate-950', isCredit);
    paySel.classList.toggle('bg-emerald-900', !isCredit);
    paySel.classList.toggle('text-white', !isCredit);
  }
  if (badge) badge.classList.toggle('hidden', !isCredit);

  if (partyIdEl) partyIdEl.value = cart.partyId || '';
  if (nameInp) {
    const matched = cart.partyId ? state.parties.find(p => p.id === cart.partyId) : null;
    if (matched) {
      nameInp.value = matched.name;
    } else if (document.activeElement !== nameInp) {
      nameInp.value = cart.partyNameText || '';
    }
    nameInp.placeholder = isCredit
      ? 'اكتب اسم الزبون للبيع الآجل (أو اختره)...'
      : 'زبون نقدي / عام (أو اكتب اسم الزبون...)';
    nameInp.classList.toggle('border-amber-400', isCredit);
    nameInp.classList.toggle('bg-amber-50', isCredit);
    nameInp.classList.toggle('border-emerald-600', !isCredit);
    nameInp.classList.toggle('bg-white', !isCredit);
  }

  if (addBtn) {
    const needsParty = isCredit && !cart.partyId && !(cart.partyNameText || '').trim();
    addBtn.classList.toggle('bg-amber-400', needsParty);
    addBtn.classList.toggle('text-slate-950', needsParty);
    addBtn.classList.toggle('bg-emerald-700', !needsParty);
    addBtn.classList.toggle('text-white', !needsParty);
  }
}

function onPosPartyTextInput() {
  const cart = getActiveCart();
  const val = (document.getElementById('posPartyNameInput')?.value || '');
  cart.partyNameText = val;
  const exact = state.parties.find(p => p.name.trim().toLowerCase() === val.trim().toLowerCase());
  cart.partyId = exact ? exact.id : '';
  const hid = document.getElementById('posPartyId');
  if (hid) hid.value = cart.partyId;
  renderPosPartySuggestions();
}

function renderPosPartySuggestions() {
  const box = document.getElementById('posPartySuggest');
  const inp = document.getElementById('posPartyNameInput');
  if (!box || !inp) return;
  const q = inp.value.trim().toLowerCase();
  const sorted = [...state.parties].sort((a, b) => (a.role === 'customer' ? -1 : 1) - (b.role === 'customer' ? -1 : 1));
  const matches = sorted.filter(p => !q || p.name.toLowerCase().includes(q) || (p.phone || '').includes(q)).slice(0, 10);
  const exactExists = q && state.parties.some(p => p.name.trim().toLowerCase() === q);

  if (!matches.length && !q) { box.classList.add('hidden'); return; }
  let html = matches.map(p => `
    <button type="button" onclick="selectPosParty('${p.id}')" class="w-full px-3.5 py-2.5 flex items-center justify-between hover:bg-emerald-50 text-right">
      <div>
        <div class="font-black text-base text-slate-900">${esc(p.name)} <span class="text-xs text-slate-500">(${p.role === 'supplier' ? 'مورد' : 'زبون'})</span></div>
        <div class="text-xs text-slate-500 num">${esc(p.phone || '')}</div>
      </div>
      <div class="num text-xs font-black ${num(p.balanceUsd) > 0 || num(p.balanceSyp) > 0 ? 'text-emerald-700' : 'text-slate-500'}">
        ${fmtMoney(p.balanceUsd, 'USD')} | ${fmtMoney(p.balanceSyp, 'SYP')}
      </div>
    </button>
  `).join('');

  if (q && !exactExists) {
    html += `
      <button type="button" onclick="quickAddCustomerFromPos()" class="w-full px-3.5 py-2.5 bg-amber-50 hover:bg-amber-100 text-amber-950 font-black text-base text-right">
        ➕ إضافة زبون جديد: "${esc(inp.value.trim())}"
      </button>`;
  }
  box.innerHTML = html;
  box.classList.remove('hidden');
}

function selectPosParty(partyId) {
  const cart = getActiveCart();
  const p = state.parties.find(x => x.id === partyId);
  cart.partyId = p ? p.id : '';
  cart.partyNameText = p ? p.name : '';
  document.getElementById('posPartySuggest')?.classList.add('hidden');
  syncPosPartyControls(cart);
}

function quickAddCustomerFromPos() {
  const name = (document.getElementById('posPartyNameInput')?.value || '').trim();
  if (!name) return;
  const newParty = { id: uid('pty'), name, phone: '', role: 'customer', balanceUsd: 0, balanceSyp: 0 };
  state.parties.unshift(newParty);
  const cart = getActiveCart();
  cart.partyId = newParty.id;
  cart.partyNameText = newParty.name;
  saveState();
  document.getElementById('posPartySuggest')?.classList.add('hidden');
  syncPosPartyControls(cart);
  toast('✅ تم إضافة الزبون (' + name + ') وربطه بالفاتورة');
}

document.addEventListener('click', (e) => {
  const row = document.getElementById('posPartyRow');
  if (row && !row.contains(e.target)) {
    document.getElementById('posPartySuggest')?.classList.add('hidden');
  }
});

function renderPosAll() {
  const cart = getActiveCart();
  // Tabs
  const tabsEl = document.getElementById('posCustomerTabs');
  tabsEl.innerHTML = customerCarts.map(c => `
    <button onclick="switchCustomerCart('${c.id}')" class="px-3.5 py-2 rounded-xl border text-base font-black shrink-0 flex items-center gap-2 transition active:scale-95 ${c.id === activeCartId ? 'bg-amber-400 text-slate-950 border-amber-300 shadow' : 'bg-emerald-900 text-emerald-100 border-emerald-700 hover:bg-emerald-800'}">
      <span>${esc(c.label)} (${c.lines.length})</span>
      ${customerCarts.length > 1 ? `<span onclick="closeCustomerCart('${c.id}', event)" class="opacity-75 hover:opacity-100 font-black px-1">×</span>` : ''}
    </button>
  `).join('');

  document.getElementById('posDocType').value = cart.docType;
  document.getElementById('posPayMode').value = cart.payMode;
  document.getElementById('posCurrency').value = cart.currency;
  document.getElementById('posDiscountMode').value = cart.discountMode;
  document.getElementById('posDiscountValue').value = cart.discountValue || '';
  const _pn = document.getElementById('posNote'); if (_pn) _pn.value = cart.note || '';

  syncPosPartyControls(cart);

  renderPosCategoryChips();
  renderPosQuickGrid();
  renderPosLines();
}

function updateActiveCartMeta() {
  const cart = getActiveCart();
  const prevCur = cart.currency;
  cart.docType = document.getElementById('posDocType').value;
  cart.payMode = document.getElementById('posPayMode').value;
  cart.currency = document.getElementById('posCurrency').value;
  cart.partyId = document.getElementById('posPartyId')?.value || cart.partyId || '';
  syncPosPartyControls(cart);
  if (prevCur !== cart.currency) {
    cart.lines.forEach(l => {
      const it = state.items.find(x => x.id === l.itemId);
      if (it) {
        const isPur = cart.docType === 'purchase' || cart.docType === 'purchase_return';
        l.unitPrice = isPur
          ? convertPrice(it.costPrice, it.costCurrency, cart.currency)
          : convertPrice(it.sellPrice, it.sellCurrency, cart.currency);
      } else {
        l.unitPrice = convertPrice(l.unitPrice, prevCur, cart.currency);
      }
    });
  }
  renderPosQuickGrid();
  renderPosLines();
}

function renderPosCategoryChips() {
  const cats = ['', ...(state.settings.categories || DEFAULT_CATEGORIES)];
  document.getElementById('posCategoryChips').innerHTML = cats.map(c => `
    <button onclick="posSelectedCategory='${esc(c)}';renderPosCategoryChips();renderPosQuickGrid()"
      class="px-3 py-1 rounded-full text-sm font-extrabold border shrink-0 ${posSelectedCategory === c ? 'bg-emerald-700 text-white border-emerald-700' : 'bg-slate-100 text-slate-700 border-slate-200'}">
      ${c || 'الكل'}
    </button>
  `).join('');
}

function renderPosQuickGrid() {
  const cart = getActiveCart();
  const isPur = cart.docType === 'purchase' || cart.docType === 'purchase_return';
  const filtered = state.items.filter(it => !posSelectedCategory || it.category === posSelectedCategory).slice(0, 24);
  const grid = document.getElementById('posQuickGrid');
  if (!filtered.length) {
    grid.innerHTML = `<div class="col-span-full text-center text-sm text-slate-400 py-3">أضف أصنافاً من تبويب "الأصناف" أو استوردها من Excel لتظهر هنا</div>`;
    return;
  }
  grid.innerHTML = filtered.map(it => {
    const p = isPur ? convertPrice(it.costPrice, it.costCurrency, cart.currency) : convertPrice(it.sellPrice, it.sellCurrency, cart.currency);
    return `
      <button onclick="addItemToActiveCartById('${it.id}')" class="p-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-emerald-50 text-right transition active:scale-95">
        <div class="font-extrabold text-sm text-slate-900 truncate">${esc(it.name)}</div>
        <div class="flex items-center justify-between mt-1">
          <span class="num text-sm font-black text-emerald-700">${fmtMoney(p, cart.currency)}</span>
          <span class="num text-xs font-bold ${it.stock <= it.minStock ? 'text-rose-600' : 'text-slate-500'}">${it.stock}</span>
        </div>
      </button>
    `;
  }).join('');
}

function renderPosSearchSuggestions() {
  const q = toEnDigits(document.getElementById('posBarcodeInput').value).trim().toLowerCase();
  const box = document.getElementById('posSuggestions');
  if (!q) { box.classList.add('hidden'); return; }
  const matches = state.items.filter(it =>
    it.name.toLowerCase().includes(q) || (it.barcodes || []).some(b => b.toLowerCase().includes(q))
  ).slice(0, 12);
  if (!matches.length) { box.classList.add('hidden'); return; }
  const cart = getActiveCart();
  box.innerHTML = matches.map(it => `
    <button onclick="addItemToActiveCartById('${it.id}');document.getElementById('posBarcodeInput').value='';document.getElementById('posSuggestions').classList.add('hidden')"
      class="w-full px-3 py-2 flex items-center justify-between hover:bg-emerald-50 text-right">
      <div>
        <div class="font-extrabold text-sm text-slate-900">${esc(it.name)}</div>
        <div class="text-xs text-slate-500">${esc(it.category)} • مخزون: ${it.stock}</div>
      </div>
      <div class="num font-black text-sm text-emerald-700">${fmtMoney(convertPrice(it.sellPrice, it.sellCurrency, cart.currency), cart.currency)}</div>
    </button>
  `).join('');
  box.classList.remove('hidden');
}

function addItemToActiveCartById(id) {
  const it = state.items.find(x => x.id === id);
  if (it) addItemToActiveCart(it);
}

function addItemToActiveCart(item) {
  const cart = getActiveCart();
  const isPur = cart.docType === 'purchase' || cart.docType === 'purchase_return';
  const unitPrice = isPur
    ? convertPrice(item.costPrice, item.costCurrency, cart.currency)
    : convertPrice(item.sellPrice, item.sellCurrency, cart.currency);

  const existing = cart.lines.find(l => l.itemId === item.id);
  if (existing) {
    existing.qty = round2(existing.qty + 1);
  } else {
    cart.lines.push({ itemId: item.id, name: item.name, qty: 1, unitPrice });
  }
  renderPosLines();
}

function renderPosLines() {
  const cart = getActiveCart();
  document.getElementById('posLineCount').textContent = cart.lines.length;
  const container = document.getElementById('posCartLines');
  if (!cart.lines.length) {
    container.innerHTML = `
      <div class="rounded-2xl border-2 border-dashed border-slate-300 bg-white/70 text-center py-12 px-4">
        <div class="text-4xl mb-2">🛒</div>
        <div class="text-lg font-black text-slate-600">الفاتورة فارغة</div>
        <div class="text-base text-slate-400 font-bold mt-1">امسح الباركود بالليزر أو اكتب اسم المادة بالأعلى</div>
      </div>`;
  } else {
    container.innerHTML = cart.lines.map((l, idx) => {
      const it = state.items.find(x => x.id === l.itemId);
      const unitLabel = it?.unit || 'قطعة';
      const lineTotal = cart.currency === 'USD' ? round2(l.qty * l.unitPrice) : roundSyp(l.qty * l.unitPrice);
      return `
      <div class="p-3.5 sm:p-4 rounded-2xl bg-white border-2 border-slate-200 shadow-sm space-y-3">
        <div class="flex items-start justify-between gap-2">
          <div class="font-black text-xl text-slate-950 leading-snug flex-1">
            ${esc(l.name)} <span class="text-xs bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full font-bold">${esc(unitLabel)}</span>
          </div>
          <button onclick="removeCartLine(${idx})" title="حذف البند"
            class="w-10 h-10 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-600 font-black text-lg flex items-center justify-center shrink-0 active:scale-95">🗑️</button>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-center">
          <div class="flex items-center justify-between sm:justify-start gap-1.5">
            <span class="text-sm text-slate-500 font-bold">السعر:</span>
            <input type="number" step="any" value="${l.unitPrice}" onchange="updateCartLine(${idx},'unitPrice',this.value)"
              class="soft-input num w-28 py-2 px-2.5 text-lg font-black" />
          </div>
          <div class="flex items-center justify-center gap-1.5">
            <button onclick="stepCartQty(${idx}, -1)" class="w-11 h-11 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-900 font-black text-2xl active:scale-95">−</button>
            <input type="number" step="0.001" value="${l.qty}" onchange="updateCartLine(${idx},'qty',this.value)"
              title="الكمية أو الوزن (${esc(unitLabel)})"
              class="soft-input num w-20 py-2 px-1 text-center text-lg font-black" />
            <button onclick="stepCartQty(${idx}, 1)" class="w-11 h-11 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-2xl active:scale-95">+</button>
          </div>
          <div class="flex items-center justify-between sm:justify-end gap-1.5">
            <span class="text-sm text-emerald-800 font-black">المبلغ:</span>
            <input type="number" step="any" value="${lineTotal}" onchange="updateCartLineTotal(${idx}, this.value)"
              title="اكتب المبلغ لحساب الوزن/الكمية تلقائياً"
              class="soft-input num w-32 py-2 px-2.5 text-lg font-black text-emerald-700 border-emerald-400 bg-emerald-50/50" />
          </div>
        </div>
      </div>`;
    }).join('');
  }
  recalcPosTotals();
}

function stepCartQty(idx, delta) {
  const cart = getActiveCart();
  const l = cart.lines[idx];
  if (!l) return;
  l.qty = round3(l.qty + delta);
  if (l.qty <= 0) cart.lines.splice(idx, 1);
  renderPosLines();
}
function updateCartLine(idx, field, val) {
  const cart = getActiveCart();
  if (!cart.lines[idx]) return;
  cart.lines[idx][field] = field === 'qty' ? Math.max(0, round3(num(val))) : Math.max(0, num(val));
  if (field === 'qty' && cart.lines[idx].qty <= 0) cart.lines.splice(idx, 1);
  renderPosLines();
}
function updateCartLineTotal(idx, targetTotal) {
  const cart = getActiveCart();
  const l = cart.lines[idx];
  if (!l) return;
  const tot = Math.max(0, num(targetTotal));
  if (tot <= 0) {
    cart.lines.splice(idx, 1);
  } else if (num(l.unitPrice) > 0) {
    l.qty = round3(tot / num(l.unitPrice));
  } else {
    l.unitPrice = tot;
    l.qty = 1;
  }
  renderPosLines();
}
function removeCartLine(idx) {
  getActiveCart().lines.splice(idx, 1);
  renderPosLines();
}
function clearActiveCart() {
  const cart = getActiveCart();
  cart.lines = [];
  cart.discountValue = 0;
  cart.note = '';
  cart.partyId = '';
  cart.partyNameText = '';
  document.getElementById('posDiscountValue').value = '';
  const _pn2 = document.getElementById('posNote'); if (_pn2) _pn2.value = '';
  renderPosLines();
}

function computeCartTotals(cart) {
  const subtotal = cart.lines.reduce((s, l) => s + (num(l.qty) * num(l.unitPrice)), 0);
  const val = num(cart.discountValue, 0);
  let discount = 0;
  if (cart.discountMode === 'amount') {
    discount = Math.min(subtotal, Math.max(0, val));
  } else if (cart.discountMode === 'percent') {
    const pct = Math.min(100, Math.max(0, val));
    discount = subtotal * (pct / 100);
  } else if (cart.discountMode === 'final_total') {
    const target = val > 0 ? Math.min(subtotal, val) : subtotal;
    discount = Math.max(0, subtotal - target);
  }
  const finalTotal = Math.max(0, subtotal - discount);
  return {
    subtotal: cart.currency === 'USD' ? round2(subtotal) : roundSyp(subtotal),
    discount: cart.currency === 'USD' ? round2(discount) : roundSyp(discount),
    finalTotal: cart.currency === 'USD' ? round2(finalTotal) : roundSyp(finalTotal)
  };
}

function onDiscountInputChange() {
  const cart = getActiveCart();
  cart.discountMode = document.getElementById('posDiscountMode').value;
  cart.discountValue = num(document.getElementById('posDiscountValue').value, 0);
  recalcPosTotals();
}

function recalcPosTotals() {
  const cart = getActiveCart();
  const { subtotal, discount, finalTotal } = computeCartTotals(cart);
  document.getElementById('posSubtotalLabel').textContent = fmtMoney(subtotal, cart.currency);
  document.getElementById('posComputedDiscountLabel').textContent = fmtMoney(discount, cart.currency);
  document.getElementById('posFinalTotalLabel').textContent = fmtMoney(finalTotal, cart.currency);
  const otherCur = cart.currency === 'USD' ? 'SYP' : 'USD';
  document.getElementById('posFinalEquivLabel').textContent = '≈ ' + fmtMoney(convertPrice(finalTotal, cart.currency, otherCur), otherCur);
}

function savePosInvoice(andShare = false) {
  const cart = getActiveCart();
  if (!cart.lines.length) return toast('أضف مادة واحدة على الأقل', true);
  const typedPartyName = (document.getElementById('posPartyNameInput')?.value || cart.partyNameText || '').trim();
  if (!cart.partyId && typedPartyName) {
    let found = state.parties.find(p => p.name.trim().toLowerCase() === typedPartyName.toLowerCase());
    if (!found) {
      found = { id: uid('pty'), name: typedPartyName, phone: '', role: 'customer', balanceUsd: 0, balanceSyp: 0 };
      state.parties.unshift(found);
    }
    cart.partyId = found.id;
  }
  if (cart.payMode === 'credit' && !cart.partyId) {
    toast('⚠️ البيع آجل: اكتب اسم الزبون في الحقل أعلى الفاتورة', true);
    document.getElementById('posPartyNameInput')?.focus();
    return;
  }

  cart.note = (document.getElementById('posNote')?.value || '').trim();
  const { subtotal, discount, finalTotal } = computeCartTotals(cart);
  const rate = num(state.settings.exchangeRate) || 15000;
  const party = state.parties.find(p => p.id === cart.partyId);

  // Cashbox check on cash payouts
  if (cart.payMode === 'cash' && (cart.docType === 'purchase' || cart.docType === 'sale_return')) {
    if (state.cashbox[cart.currency] < finalTotal) {
      if (!confirm(`رصيد الصندوق (${fmtMoney(state.cashbox[cart.currency], cart.currency)}) أقل من المطلوب (${fmtMoney(finalTotal, cart.currency)}). هل تريد المتابعة؟`)) return;
    }
  }

  let cogsUsd = 0;
  const nowDate = todayISO();
  cart.lines.forEach(l => {
    const it = state.items.find(x => x.id === l.itemId);
    if (!it) return;
    const qty = num(l.qty);
    if (cart.docType === 'sale' || cart.docType === 'purchase_return') {
      it.stock = round2(it.stock - qty);
      if (cart.docType === 'sale') cogsUsd += qty * toUsd(it.costPrice, it.costCurrency, rate);
    } else {
      it.stock = round2(it.stock + qty);
      if (cart.docType === 'purchase') {
        it.costPrice = l.unitPrice;
        it.costCurrency = cart.currency;
      }
      if (cart.docType === 'sale_return') cogsUsd += qty * toUsd(it.costPrice, it.costCurrency, rate);
    }
    state.movements.unshift({
      id: uid('mov'), date: nowDate, itemId: it.id, itemName: it.name,
      kind: cart.docType, qtyDelta: (cart.docType === 'sale' || cart.docType === 'purchase_return') ? -qty : qty,
      afterStock: it.stock, note: party ? party.name : 'نقدي'
    });
  });

  // Accounting effect
  if (cart.payMode === 'cash') {
    const sign = (cart.docType === 'sale' || cart.docType === 'purchase_return') ? 1 : -1;
    state.cashbox[cart.currency] = cart.currency === 'USD'
      ? round2(state.cashbox.USD + sign * finalTotal)
      : roundSyp(state.cashbox.SYP + sign * finalTotal);
  } else if (party) {
    const sign = (cart.docType === 'sale' || cart.docType === 'purchase_return') ? 1 : -1;
    if (cart.currency === 'USD') party.balanceUsd = round2(num(party.balanceUsd) + sign * finalTotal);
    else party.balanceSyp = roundSyp(num(party.balanceSyp) + sign * finalTotal);
  }

  const inv = {
    id: uid('inv'),
    date: nowDate,
    docType: cart.docType,
    payMode: cart.payMode,
    currency: cart.currency,
    rate,
    partyId: cart.partyId || '',
    partyName: party ? party.name : 'زبون نقدي',
    lines: JSON.parse(JSON.stringify(cart.lines)),
    subtotal, discountMode: cart.discountMode, discountValue: cart.discountValue,
    discount, finalTotal, cogsUsd: round2(cogsUsd), note: cart.note
  };
  state.invoices.unshift(inv);
  saveState();
  clearActiveCart();
  renderPosAll();
  toast(inv.payMode === 'cash'
    ? '✅ تم حفظ الفاتورة وتحديث الصندوق والمخزون والربح'
    : `✅ تم حفظ الفاتورة الآجلة على ذمة (${inv.partyName}) وتحديث المخزون والربح`);
  if (andShare) openInvoiceShareModal(inv);
}

// ==================== ITEMS, CATEGORIES, 15 BARCODES, STOCKTAKE & MOVEMENT ====================
function renderItemsList() {
  const q = toEnDigits(document.getElementById('itemsSearchInput')?.value || '').trim().toLowerCase();
  const cat = document.getElementById('itemsCategoryFilter')?.value || '';
  const catFilterEl = document.getElementById('itemsCategoryFilter');
  if (catFilterEl) {
    const curVal = catFilterEl.value;
    catFilterEl.innerHTML = `<option value="">كل التصنيفات</option>` +
      (state.settings.categories || DEFAULT_CATEGORIES).map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
    catFilterEl.value = curVal;
  }

  let totalCostUsd = 0, lowCount = 0;
  state.items.forEach(it => {
    totalCostUsd += Math.max(0, num(it.stock)) * toUsd(it.costPrice, it.costCurrency);
    if (num(it.stock) <= num(it.minStock)) lowCount++;
  });
  document.getElementById('invTotalCount').textContent = state.items.length;
  document.getElementById('invTotalCostUsd').textContent = fmtMoney(totalCostUsd, 'USD');
  document.getElementById('invLowCount').textContent = lowCount;

  const filtered = state.items.filter(it => {
    if (cat && it.category !== cat) return false;
    if (!q) return true;
    return it.name.toLowerCase().includes(q) || (it.barcodes || []).some(b => b.toLowerCase().includes(q));
  });

  const el = document.getElementById('itemsListContainer');
  if (!filtered.length) {
    el.innerHTML = `<div class="soft-card p-6 text-center text-slate-400 font-bold">لا توجد أصناف مطابقة</div>`;
    return;
  }
  el.innerHTML = filtered.map(it => `
    <div class="soft-card p-3 flex items-center justify-between gap-2">
      <div class="min-w-0 flex-1">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="font-black text-base text-slate-900">${esc(it.name)}</span>
          <span class="text-xs bg-slate-100 text-slate-700 font-bold px-2 py-0.5 rounded-full">${esc(it.category)}</span>
          ${num(it.stock) <= num(it.minStock) ? `<span class="text-xs bg-rose-100 text-rose-700 font-bold px-2 py-0.5 rounded-full">نواقص</span>` : ''}
          ${(() => {
            if (!it.expiryDate) return '';
            const days = Math.ceil((new Date(it.expiryDate) - new Date()) / 86400000);
            if (days < 0) return `<span class="text-xs bg-rose-600 text-white font-bold px-2 py-0.5 rounded-full">⛔ منتهي الصلاحية (${it.expiryDate})</span>`;
            if (days <= 30) return `<span class="text-xs bg-amber-100 text-amber-900 font-bold px-2 py-0.5 rounded-full">⏰ ينتهي خلال ${days} يوم</span>`;
            return '';
          })()}
        </div>
        <div class="text-sm text-slate-600 mt-1 flex flex-wrap gap-x-3 gap-y-1">
          <span>شراء: <b class="num">${fmtMoney(it.costPrice, it.costCurrency)}</b></span>
          <span>مبيع: <b class="num text-emerald-700">${fmtMoney(it.sellPrice, it.sellCurrency)}</b></span>
          <span>المخزون: <b class="num">${it.stock} ${esc(it.unit)}</b></span>
          <span>باركودات: <b class="num">${(it.barcodes || []).length}/15</b></span>
        </div>
      </div>
      <div class="flex items-center gap-1.5 shrink-0">
        <button onclick="openItemMovementModal('${it.id}')" class="px-2.5 py-1.5 rounded-xl bg-slate-100 text-slate-800 text-sm font-bold">حركة</button>
        <button onclick="openItemModal('${it.id}')" class="px-2.5 py-1.5 rounded-xl bg-emerald-100 text-emerald-900 text-sm font-bold">تعديل</button>
      </div>
    </div>
  `).join('');
}

function openItemModal(itemId = null, prefillBarcode = '') {
  const catSel = document.getElementById('itemCategoryInput');
  catSel.innerHTML = (state.settings.categories || DEFAULT_CATEGORIES).map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  const it = itemId ? state.items.find(x => x.id === itemId) : null;
  document.getElementById('editItemId').value = it ? it.id : '';
  document.getElementById('itemModalTitle').textContent = it ? '✏️ تعديل مادة' : '➕ مادة جديدة';
  document.getElementById('itemNameInput').value = it ? it.name : '';
  catSel.value = it ? it.category : (state.settings.categories[0] || 'أخرى');
  document.getElementById('itemUnitInput').value = it ? it.unit : 'قطعة';
  document.getElementById('itemCostInput').value = it ? it.costPrice : '';
  document.getElementById('itemCostCurrency').value = it ? it.costCurrency : 'USD';
  document.getElementById('itemSellInput').value = it ? it.sellPrice : '';
  document.getElementById('itemSellCurrency').value = it ? it.sellCurrency : (state.settings.defaultCurrency || 'SYP');
  document.getElementById('itemStockInput').value = it ? it.stock : 0;
  document.getElementById('itemMinStockInput').value = it ? it.minStock : 5;
  const expEl = document.getElementById('itemExpiryInput'); if (expEl) expEl.value = it?.expiryDate || '';
  modalBarcodesBuffer = it ? [...(it.barcodes || [])] : (prefillBarcode ? [prefillBarcode] : []);
  renderModalBarcodes();
  document.getElementById('itemModal').classList.remove('hidden');
}
function closeItemModal() { document.getElementById('itemModal').classList.add('hidden'); }

function addBarcodeToModal() {
  const inp = document.getElementById('itemBarcodeAddInput');
  const code = toEnDigits(inp.value).trim();
  if (!code) return;
  if (modalBarcodesBuffer.length >= 15) return toast('الحد الأقصى 15 باركود للمادة الواحدة', true);
  if (modalBarcodesBuffer.includes(code)) return toast('هذا الباركود مضاف مسبقاً لهذه المادة', true);
  const editId = document.getElementById('editItemId').value;
  const dup = state.items.find(x => x.id !== editId && (x.barcodes || []).includes(code));
  if (dup) return toast(`تحذير: هذا الباركود مستخدم في مادة (${dup.name})`, true);
  modalBarcodesBuffer.push(code);
  inp.value = '';
  renderModalBarcodes();
}
function removeModalBarcode(idx) {
  modalBarcodesBuffer.splice(idx, 1);
  renderModalBarcodes();
}
function renderModalBarcodes() {
  document.getElementById('itemBarcodeCount').textContent = modalBarcodesBuffer.length;
  document.getElementById('itemBarcodesPills').innerHTML = modalBarcodesBuffer.map((b, i) => `
    <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-white border border-emerald-300 text-sm font-black num">
      ${esc(b)}
      <button type="button" onclick="removeModalBarcode(${i})" class="text-rose-600 font-black">×</button>
    </span>
  `).join('');
}

function saveItemFromModal() {
  const pendingBc = document.getElementById('itemBarcodeAddInput')?.value?.trim();
  if (pendingBc) addBarcodeToModal();
  const name = document.getElementById('itemNameInput').value.trim();
  if (!name) return toast('أدخل اسم المادة', true);
  const editId = document.getElementById('editItemId').value;
  const payload = {
    id: editId || uid('itm'),
    name,
    category: document.getElementById('itemCategoryInput').value,
    unit: document.getElementById('itemUnitInput').value,
    costPrice: num(document.getElementById('itemCostInput').value, 0),
    costCurrency: document.getElementById('itemCostCurrency').value,
    sellPrice: num(document.getElementById('itemSellInput').value, 0),
    sellCurrency: document.getElementById('itemSellCurrency').value,
    stock: num(document.getElementById('itemStockInput').value, 0),
    minStock: num(document.getElementById('itemMinStockInput').value, 5),
    expiryDate: document.getElementById('itemExpiryInput')?.value || '',
    barcodes: [...modalBarcodesBuffer]
  };
  if (editId) {
    const idx = state.items.findIndex(x => x.id === editId);
    if (idx >= 0) state.items[idx] = payload;
  } else {
    state.items.unshift(payload);
    if (payload.stock !== 0) {
      state.movements.unshift({ id: uid('mov'), date: todayISO(), itemId: payload.id, itemName: payload.name, kind: 'opening_stock', qtyDelta: payload.stock, afterStock: payload.stock, note: 'رصيد تأسيس' });
    }
  }
  saveState();
  closeItemModal();
  renderItemsList();
  renderPosQuickGrid();
  toast('✅ تم حفظ المادة بنجاح');
}

function openItemMovementModal(itemId) {
  const it = state.items.find(x => x.id === itemId);
  if (!it) return;
  const movs = state.movements.filter(m => m.itemId === itemId).slice(0, 60);
  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-black text-base text-slate-900">📜 حركة مادة: ${esc(it.name)}</h3>
        <div class="flex items-center gap-1.5">
          <button onclick="sharePartyStatement('${p.id}')" class="px-2.5 py-1.5 rounded-xl bg-emerald-700 text-white font-bold text-xs">📲 مشاركة</button>
          <button onclick="closeGenericModal()" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
        </div>
      </div>
      <div class="text-sm font-bold text-emerald-800 bg-emerald-50 p-2.5 rounded-xl">الرصيد الحالي: ${it.stock} ${esc(it.unit)}</div>
      <div class="max-h-72 overflow-y-auto divide-y text-sm">
        ${movs.length ? movs.map(m => `
          <div class="py-2 flex items-center justify-between">
            <div><b>${esc(m.kind)}</b> • <span class="num">${m.date}</span><div class="text-slate-500">${esc(m.note)}</div></div>
            <div class="text-left num">
              <div class="font-black ${m.qtyDelta >= 0 ? 'text-emerald-700' : 'text-rose-700'}">${m.qtyDelta >= 0 ? '+' : ''}${m.qtyDelta}</div>
              <div class="text-slate-500">بعد: ${m.afterStock}</div>
            </div>
          </div>
        `).join('') : '<div class="py-6 text-center text-slate-400">لا توجد حركات مسجلة</div>'}
      </div>
    </div>
  `);
}

// ==================== OPENING STOCK & PHYSICAL STOCKTAKE ====================
function openOpeningStockModal() {
  if (!state.items.length) return toast('أضف أو استورد الأصناف أولاً', true);
  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-black text-lg text-slate-900">📋 إدخال بضاعة أول المدة</h3>
        <button onclick="closeGenericModal()" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
      </div>
      <p class="text-sm text-slate-600 font-bold">يضبط كمية وتكلفة المادة الافتتاحية بدون التأثير على الصندوق أو الديون.</p>
      <select id="opStockItemId" class="soft-input w-full text-sm">
        ${state.items.map(i => `<option value="${i.id}">${esc(i.name)} (حالي: ${i.stock})</option>`).join('')}
      </select>
      <div class="grid grid-cols-2 gap-2">
        <input id="opStockQty" type="number" step="any" placeholder="الكمية الافتتاحية" class="soft-input num" />
        <input id="opStockCost" type="number" step="any" placeholder="سعر التكلفة" class="soft-input num" />
      </div>
      <button onclick="commitOpeningStock()" class="w-full py-3 rounded-xl bg-amber-500 text-slate-950 font-black">✅ تثبيت بضاعة أول المدة</button>
    </div>
  `);
}
function commitOpeningStock() {
  const id = document.getElementById('opStockItemId').value;
  const qty = num(document.getElementById('opStockQty').value, 0);
  const cost = num(document.getElementById('opStockCost').value, -1);
  const it = state.items.find(x => x.id === id);
  if (!it) return;
  const delta = round2(qty - it.stock);
  it.stock = qty;
  if (cost >= 0) it.costPrice = cost;
  state.movements.unshift({ id: uid('mov'), date: todayISO(), itemId: it.id, itemName: it.name, kind: 'opening_stock', qtyDelta: delta, afterStock: it.stock, note: 'بضاعة أول المدة' });
  saveState();
  closeGenericModal();
  renderItemsList();
  toast('✅ تم تسجيل بضاعة أول المدة');
}

function openStocktakeModal() {
  if (!state.items.length) return toast('لا توجد أصناف للجرد', true);
  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-black text-lg text-slate-900">🔍 جرد مستودع فعلي</h3>
        <button onclick="closeGenericModal()" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
      </div>
      <div class="max-h-72 overflow-y-auto space-y-2">
        ${state.items.slice(0, 50).map(it => `
          <div class="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-50 border">
            <div class="text-sm font-bold flex-1">${esc(it.name)}<div class="text-slate-500 num">دفتري: ${it.stock}</div></div>
            <input type="number" step="any" data-st-id="${it.id}" value="${it.stock}" class="soft-input num w-24 py-1 text-sm stocktake-inp" />
          </div>
        `).join('')}
      </div>
      <button onclick="commitStocktake()" class="w-full py-3 rounded-xl bg-slate-900 text-white font-black">✅ اعتماد تسوية الجرد</button>
    </div>
  `);
}
function commitStocktake() {
  let changed = 0;
  document.querySelectorAll('.stocktake-inp').forEach(inp => {
    const id = inp.getAttribute('data-st-id');
    const actual = num(inp.value, 0);
    const it = state.items.find(x => x.id === id);
    if (it && actual !== it.stock) {
      const delta = round3(actual - it.stock);
      const valueDeltaUsd = round2(delta * toUsd(it.costPrice, it.costCurrency));
      it.stock = actual;
      state.movements.unshift({ id: uid('mov'), date: todayISO(), itemId: it.id, itemName: it.name, kind: 'stocktake', qtyDelta: delta, valueDeltaUsd, afterStock: actual, note: 'تسوية جرد مستودع' });
      changed++;
    }
  });
  saveState();
  closeGenericModal();
  renderItemsList();
  toast(`✅ تم اعتماد الجرد (${changed} صنف معدل)`);
}

// ==================== SMART EXCEL / CSV IMPORTER ====================
let _importRows = [];
let _importHeaders = [];

function openSmartImportModal() {
  document.getElementById('smartImportMappingArea').classList.add('hidden');
  document.getElementById('smartImportFileInput').value = '';
  document.getElementById('smartImportModal').classList.remove('hidden');
}
function closeSmartImportModal() { document.getElementById('smartImportModal').classList.add('hidden'); }

function downloadSampleExcelTemplate() {
  if (!window.XLSX) return toast('مكتبة Excel قيد التحميل، حاول ثانية', true);
  const ws = XLSX.utils.aoa_to_sheet([
    ['اسم المادة', 'التصنيف', 'الوحدة', 'سعر الشراء', 'عملة الشراء', 'سعر المبيع', 'عملة المبيع', 'الكمية', 'باركود 1', 'باركود 2'],
    ['حليب نيدو 400غ', 'ألبان وأجبان', 'علبة', 3.5, 'USD', 60000, 'SYP', 24, '622100000001', '622100000002'],
    ['زيت دوار الشمس 1لتر', 'معلبات', 'علبة', 1.8, 'USD', 32000, 'SYP', 40, '628100000005', '']
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'المواد');
  XLSX.writeFile(wb, 'قالب_استيراد_الماركت.xlsx');
}

function handleSmartImportFile(e) {
  const file = e.target.files?.[0];
  if (!file || !window.XLSX) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    const wb = XLSX.read(new Uint8Array(ev.target.result), { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
    if (rows.length < 2) return toast('الملف فارغ أو لا يحتوي صفوف بيانات', true);
    _importHeaders = rows[0].map(h => String(h).trim());
    _importRows = rows.slice(1).filter(r => r.some(c => String(c).trim() !== ''));
    buildSmartMappingUI();
  };
  reader.readAsArrayBuffer(file);
}

function guessCol(patterns) {
  const idx = _importHeaders.findIndex(h => patterns.some(p => h.toLowerCase().includes(p)));
  return idx >= 0 ? String(idx) : '';
}

function buildSmartMappingUI() {
  const fields = [
    { key: 'name', label: 'اسم المادة *', guess: guessCol(['اسم', 'مادة', 'صنف', 'name', 'item', 'product']) },
    { key: 'category', label: 'التصنيف', guess: guessCol(['تصنيف', 'فئة', 'قسم', 'cat']) },
    { key: 'cost', label: 'سعر الشراء', guess: guessCol(['شراء', 'تكلفة', 'cost']) },
    { key: 'sell', label: 'سعر المبيع', guess: guessCol(['مبيع', 'بيع', 'مستهلك', 'سعر', 'price', 'sell']) },
    { key: 'stock', label: 'الكمية/الرصيد', guess: guessCol(['كمية', 'رصيد', 'مخزون', 'qty', 'stock']) },
    { key: 'unit', label: 'الوحدة', guess: guessCol(['وحدة', 'unit']) },
    { key: 'currency', label: 'العملة', guess: guessCol(['عملة', 'currency']) },
    { key: 'barcode', label: 'الباركود الرئيسي', guess: guessCol(['باركود', 'barcode', 'code', 'ean']) }
  ];
  const opts = `<option value="">-- تجاهل --</option>` + _importHeaders.map((h, i) => `<option value="${i}">${esc(h || 'عمود ' + (i + 1))}</option>`).join('');
  document.getElementById('smartImportColumnSelectors').innerHTML = fields.map(f => `
    <div>
      <label class="text-xs font-bold text-slate-600">${f.label}</label>
      <select id="mapCol_${f.key}" class="soft-input w-full text-sm py-1.5 mt-0.5">${opts}</select>
    </div>
  `).join('');
  fields.forEach(f => { if (f.guess !== '') document.getElementById(`mapCol_${f.key}`).value = f.guess; });

  // Preview first 6 rows
  document.getElementById('smartImportPreviewTable').innerHTML = `
    <table class="w-full text-right">
      <thead class="bg-slate-100"><tr>${_importHeaders.map(h => `<th class="p-1.5 border">${esc(h)}</th>`).join('')}</tr></thead>
      <tbody>${_importRows.slice(0, 6).map(r => `<tr>${_importHeaders.map((_, i) => `<td class="p-1.5 border">${esc(r[i])}</td>`).join('')}</tr>`).join('')}</tbody>
    </table>
  `;
  document.getElementById('smartImportMappingArea').classList.remove('hidden');
}

function executeSmartImport() {
  const idxOf = k => {
    const v = document.getElementById(`mapCol_${k}`)?.value;
    return v === '' || v == null ? -1 : parseInt(v, 10);
  };
  const iName = idxOf('name');
  if (iName < 0) return toast('يجب تحديد عمود اسم المادة أولاً', true);
  const iCat = idxOf('category'), iCost = idxOf('cost'), iSell = idxOf('sell'), iStock = idxOf('stock'), iUnit = idxOf('unit'), iCur = idxOf('currency'), iBc = idxOf('barcode');
  // Detect any extra barcode columns automatically
  const extraBcIndices = _importHeaders.map((h, i) => (i !== iBc && /باركود|barcode|ean|code/i.test(h)) ? i : -1).filter(i => i >= 0);
  const dupMode = document.getElementById('smartImportDupMode').value;

  let added = 0, updated = 0;
  _importRows.forEach(r => {
    const name = String(r[iName] || '').trim();
    if (!name) return;
    const rawCur = iCur >= 0 ? String(r[iCur] || '').toUpperCase() : '';
    const cur = rawCur.includes('USD') || rawCur.includes('$') || rawCur.includes('دولار') ? 'USD' : (state.settings.defaultCurrency || 'SYP');
    const bcs = [];
    [iBc, ...extraBcIndices].forEach(bi => {
      if (bi >= 0) {
        String(r[bi] || '').split(/[,;|]/).forEach(part => {
          const clean = toEnDigits(part).trim();
          if (clean && !bcs.includes(clean) && bcs.length < 15) bcs.push(clean);
        });
      }
    });
    const cat = iCat >= 0 && r[iCat] ? String(r[iCat]).trim() : 'أخرى';
    if (cat && !state.settings.categories.includes(cat)) state.settings.categories.push(cat);

    const existing = state.items.find(x => x.name.trim().toLowerCase() === name.toLowerCase());
    if (existing) {
      if (dupMode === 'skip') return;
      if (iCost >= 0 && r[iCost] !== '') { existing.costPrice = num(r[iCost], existing.costPrice); existing.costCurrency = cur; }
      if (iSell >= 0 && r[iSell] !== '') { existing.sellPrice = num(r[iSell], existing.sellPrice); existing.sellCurrency = cur; }
      if (iStock >= 0 && r[iStock] !== '') existing.stock = num(r[iStock], existing.stock);
      bcs.forEach(b => { if (!existing.barcodes.includes(b) && existing.barcodes.length < 15) existing.barcodes.push(b); });
      updated++;
    } else {
      state.items.push({
        id: uid('itm'), name, category: cat,
        unit: iUnit >= 0 && r[iUnit] ? String(r[iUnit]).trim() : 'قطعة',
        costPrice: iCost >= 0 ? num(r[iCost], 0) : 0, costCurrency: cur,
        sellPrice: iSell >= 0 ? num(r[iSell], 0) : 0, sellCurrency: cur,
        stock: iStock >= 0 ? num(r[iStock], 0) : 0, minStock: 5,
        barcodes: bcs
      });
      added++;
    }
  });
  saveState();
  closeSmartImportModal();
  renderItemsList();
  renderPosQuickGrid();
  toast(`✅ تم استيراد ${added} مادة جديدة وتحديث ${updated} مادة`);
}

// ==================== FINANCE: PARTIES, RECEIPTS, EXPENSES, OPENING ENTRIES ====================
function setFinanceSubTab(sub) {
  financeSubTab = sub;
  ['parties', 'purchases', 'expenses', 'receipts'].forEach(s => {
    document.getElementById(`finTab${s[0].toUpperCase() + s.slice(1)}`)?.classList.toggle('active', s === sub);
  });
  renderFinanceTab();
}

function renderFinanceTab() {
  const el = document.getElementById('financeListContainer');
  if (financeSubTab === 'parties') {
    if (!state.parties.length) { el.innerHTML = `<div class="text-center text-slate-400 py-6 font-bold">لا يوجد زبائن أو موردين بعد</div>`; return; }
    el.innerHTML = state.parties.map(p => `
      <div class="p-3 rounded-2xl bg-slate-50 border space-y-2">
        <div class="flex items-center justify-between gap-2">
          <div>
            <div class="font-black text-base">${esc(p.name)} <span class="text-sm font-bold text-slate-500">(${p.role === 'supplier' ? 'مورد' : 'زبون'})</span></div>
            <div class="text-sm text-slate-500 num">${esc(p.phone || '')}</div>
          </div>
          <div class="text-left num text-sm font-black">
            <div class="${p.balanceUsd >= 0 ? 'text-emerald-700' : 'text-rose-700'}">${fmtMoney(p.balanceUsd, 'USD')} ${p.balanceUsd > 0 ? '(لنا)' : p.balanceUsd < 0 ? '(علينا)' : ''}</div>
            <div class="${p.balanceSyp >= 0 ? 'text-emerald-700' : 'text-rose-700'}">${fmtMoney(p.balanceSyp, 'SYP')} ${p.balanceSyp > 0 ? '(لنا)' : p.balanceSyp < 0 ? '(علينا)' : ''}</div>
          </div>
        </div>
        <div class="flex items-center gap-2 pt-1 border-t border-slate-200">
          <button onclick="openPartyStatement('${p.id}')" class="flex-1 py-1.5 rounded-xl bg-white border border-slate-300 font-bold text-sm text-slate-800">📑 كشف حساب</button>
          <button onclick="openReceiptModalForParty('${p.id}','${p.role === 'supplier' ? 'out' : 'in'}')" class="flex-1 py-1.5 rounded-xl bg-emerald-700 text-white font-bold text-sm">${p.role === 'supplier' ? '➖ دفع لمورد' : '➕ قبض من زبون'}</button>
        </div>
      </div>
    `).join('');
  } else if (financeSubTab === 'expenses') {
    if (!state.expenses.length) { el.innerHTML = `<div class="text-center text-slate-400 py-6 font-bold">لا توجد مصاريف مسجلة</div>`; return; }
    el.innerHTML = state.expenses.map(ex => `
      <div class="p-3 rounded-2xl bg-rose-50/50 border border-rose-200 flex items-center justify-between">
        <div>
          <div class="font-black text-sm text-rose-950">${esc(ex.category)} • <span class="num text-sm">${ex.date}</span></div>
          <div class="text-sm text-slate-600">${esc(ex.note || '')}</div>
        </div>
        <div class="flex items-center gap-2">
          <span class="num font-black text-rose-700">${fmtMoney(ex.amount, ex.currency)}</span>
          <button onclick="deleteExpense('${ex.id}')" class="text-sm text-rose-600 font-bold">حذف</button>
        </div>
      </div>
    `).join('');
  } else if (financeSubTab === 'purchases') {
    const purList = state.invoices.filter(i => i.docType === 'purchase' || i.docType === 'purchase_return');
    if (!purList.length) {
      el.innerHTML = `
        <div class="text-center py-8 space-y-2">
          <div class="text-slate-400 font-bold">لا توجد فواتير شراء مسجلة بعد</div>
          <button onclick="openPurchaseInvoiceModal()" class="px-4 py-2 rounded-xl bg-teal-800 text-white font-black text-base">+ إنشاء أول فاتورة شراء</button>
        </div>`;
      return;
    }
    el.innerHTML = purList.map(inv => `
      <div class="p-3 rounded-2xl bg-teal-50/50 border border-teal-200 flex items-center justify-between gap-2 text-sm">
        <div>
          <div class="font-black text-teal-950">${inv.docType === 'purchase' ? '📦 فاتورة شراء' : '↩️ مرتجع شراء'} — ${esc(inv.partyName || 'مورد نقدي')}</div>
          <div class="text-slate-500 num">${inv.date} • ${inv.payMode === 'cash' ? '💵 نقدي' : '📒 آجل (ذمم)'} • ${inv.lines.length} أصناف</div>
        </div>
        <div class="flex items-center gap-2">
          <span class="num font-black text-teal-800">${fmtMoney(inv.finalTotal, inv.currency)}</span>
          <button onclick='openInvoiceShareModal(${JSON.stringify(inv).replace(/'/g, "&#39;")})' class="px-2.5 py-1 rounded-lg bg-white border font-bold">عرض</button>
        </div>
      </div>
    `).join('');
  } else {
    const all = [
      ...state.receipts.map(r => ({ ...r, _kind: 'receipt' })),
      ...state.openingEntries.map(o => ({ ...o, _kind: 'opening' }))
    ].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    if (!all.length) { el.innerHTML = `<div class="text-center text-slate-400 py-6 font-bold">لا توجد إيصالات أو قيود</div>`; return; }
    el.innerHTML = all.map(x => `
      <div class="p-3 rounded-2xl bg-slate-50 border flex items-center justify-between text-sm">
        <div>
          <div class="font-black">${x._kind === 'opening' ? '📑 قيد افتتاحي' : (x.type === 'in' ? '➕ إيصال قبض' : '➖ إيصال دفع')} — ${esc(x.partyName || 'الصندوق')}</div>
          <div class="text-sm text-slate-500 num">${x.date} ${x.note ? '• ' + esc(x.note) : ''}</div>
        </div>
        <div class="num font-black text-emerald-800">${fmtMoney(x.amount, x.currency)}</div>
      </div>
    `).join('');
  }
}

function openExpenseModal() {
  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-black text-lg text-rose-900">💸 تسجيل مصروف يومي</h3>
        <button onclick="closeGenericModal()" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
      </div>
      <select id="expCat" class="soft-input w-full">
        <option value="كهرباء ومولد">كهرباء ومولد</option>
        <option value="إيجار محل">إيجار محل</option>
        <option value="رواتب عمال">رواتب عمال</option>
        <option value="نقل ومواصلات">نقل ومواصلات</option>
        <option value="صيانة ومستلزمات">صيانة ومستلزمات</option>
        <option value="ضيافة ومصاريف عامة">ضيافة ومصاريف عامة</option>
      </select>
      <div class="flex gap-2">
        <input id="expAmt" type="number" step="any" placeholder="المبلغ" class="soft-input num flex-1" />
        <select id="expCur" class="soft-input"><option value="SYP">ل.س</option><option value="USD">$</option></select>
      </div>
      <input id="expDate" type="date" value="${todayISO()}" class="soft-input w-full" />
      <input id="expNote" type="text" placeholder="ملاحظة (اختياري)" class="soft-input w-full" />
      <button onclick="saveExpense()" class="w-full py-3 rounded-xl bg-rose-600 text-white font-black">✅ خصم من الصندوق والربح</button>
    </div>
  `);
}
function saveExpense() {
  const amt = num(document.getElementById('expAmt').value, 0);
  const cur = document.getElementById('expCur').value;
  if (amt <= 0) return toast('أدخل مبلغاً صحيحاً', true);
  state.cashbox[cur] = cur === 'USD' ? round2(state.cashbox.USD - amt) : roundSyp(state.cashbox.SYP - amt);
  state.expenses.unshift({
    id: uid('exp'),
    date: document.getElementById('expDate').value || todayISO(),
    category: document.getElementById('expCat').value,
    amount: amt, currency: cur, rate: num(state.settings.exchangeRate) || 15000,
    note: document.getElementById('expNote').value.trim()
  });
  saveState();
  closeGenericModal();
  renderFinanceTab();
  toast('✅ تم تسجيل المصروف وخصمه من الصندوق وصافي الربح');
}
function deleteExpense(id) {
  const idx = state.expenses.findIndex(e => e.id === id);
  if (idx < 0) return;
  const ex = state.expenses[idx];
  state.cashbox[ex.currency] = ex.currency === 'USD' ? round2(state.cashbox.USD + ex.amount) : roundSyp(state.cashbox.SYP + ex.amount);
  state.expenses.splice(idx, 1);
  saveState();
  renderFinanceTab();
  toast('تم حذف المصروف وإعادة المبلغ للصندوق');
}


function openReceiptModalForParty(partyId, type) {
  openReceiptModal(type);
  const sel = document.getElementById('recPartyId');
  if (sel) sel.value = partyId;
}

function openPartyStatement(partyId) {
  const p = state.parties.find(x => x.id === partyId);
  if (!p) return;
  const docLabels = { sale: '🛒 مبيع آجل', sale_return: '↩️ مرتجع مبيع', purchase: '📦 شراء آجل', purchase_return: '↩️ مرتجع شراء' };
  const rows = [
    ...state.invoices.filter(i => i.partyId === partyId).map(i => ({
      date: i.date,
      label: `${docLabels[i.docType] || i.docType} (${i.payMode === 'cash' ? 'نقدي' : 'آجل'})`,
      amount: fmtMoney(i.finalTotal, i.currency),
      note: i.note || ''
    })),
    ...state.receipts.filter(r => r.partyId === partyId).map(r => ({
      date: r.date,
      label: r.type === 'in' ? '➕ إيصال قبض' : '➖ إيصال دفع',
      amount: fmtMoney(r.amount, r.currency),
      note: r.note || ''
    })),
    ...state.openingEntries.filter(o => o.partyId === partyId).map(o => ({
      date: o.date,
      label: o.direction === 'receivable' ? '📑 رصيد افتتاحي (لنا)' : '📑 رصيد افتتاحي (علينا)',
      amount: fmtMoney(o.amount, o.currency),
      note: o.note || ''
    }))
  ].sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <div>
          <h3 class="font-black text-lg">📑 كشف حساب: ${esc(p.name)}</h3>
          <div class="text-sm font-bold text-slate-600 num">
            الرصيد: ${fmtMoney(p.balanceUsd, 'USD')} | ${fmtMoney(p.balanceSyp, 'SYP')}
          </div>
        </div>
        <button onclick="closeGenericModal()" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
      </div>
      <div class="max-h-72 overflow-y-auto space-y-1.5">
        ${rows.length ? rows.map(r => `
          <div class="p-2.5 rounded-xl bg-slate-50 border flex items-center justify-between text-sm">
            <div>
              <div class="font-black">${esc(r.label)}</div>
              <div class="text-xs text-slate-500 num">${r.date} ${r.note ? '• ' + esc(r.note) : ''}</div>
            </div>
            <div class="num font-black text-emerald-800">${r.amount}</div>
          </div>
        `).join('') : '<div class="text-center text-slate-400 py-6 font-bold">لا توجد حركات مسجلة لهذا الطرف</div>'}
      </div>
    </div>
  `);
}

function openPartyModal() {
  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-black text-lg">👤 إضافة زبون أو مورد</h3>
        <button onclick="closeGenericModal()" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
      </div>
      <input id="ptyName" type="text" placeholder="الاسم الكامل *" class="soft-input w-full" />
      <input id="ptyPhone" type="text" placeholder="رقم الهاتف (اختياري)" class="soft-input num w-full" />
      <select id="ptyRole" class="soft-input w-full"><option value="customer">زبون</option><option value="supplier">مورد</option></select>
      <button onclick="saveParty()" class="w-full py-3 rounded-xl bg-emerald-700 text-white font-black">✅ حفظ</button>
    </div>
  `);
}
function saveParty() {
  const name = document.getElementById('ptyName').value.trim();
  if (!name) return toast('أدخل الاسم', true);
  const newParty = {
    id: uid('pty'),
    name,
    phone: document.getElementById('ptyPhone').value.trim(),
    role: document.getElementById('ptyRole').value,
    balanceUsd: 0,
    balanceSyp: 0
  };
  state.parties.unshift(newParty);
  const cart = getActiveCart();
  if (cart) cart.partyId = newParty.id;
  saveState();
  closeGenericModal();
  renderFinanceTab();
  renderPosAll();
  toast(`✅ تم إضافة (${name}) وربطه بالفاتورة`);
}

function openReceiptModal(type) {
  if (!state.parties.length) return toast('أضف زبوناً أو مورداً أولاً', true);
  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-black text-lg">${type === 'in' ? '➕ إيصال قبض (يدخل الصندوق)' : '➖ إيصال دفع (يخرج من الصندوق)'}</h3>
        <button onclick="closeGenericModal()" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
      </div>
      <select id="recPartyId" class="soft-input w-full">${state.parties.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>
      <div class="flex gap-2">
        <input id="recAmt" type="number" step="any" placeholder="المبلغ" class="soft-input num flex-1" />
        <select id="recCur" class="soft-input"><option value="SYP">ل.س</option><option value="USD">$</option></select>
      </div>
      <label class="flex items-center gap-2 p-2 rounded-xl bg-amber-50 border border-amber-200 text-xs sm:text-sm font-bold text-amber-950 cursor-pointer">
        <input id="recCrossCurrency" type="checkbox" class="w-4 h-4 accent-emerald-700" />
        <span>تسديد من رصيد العملة الأخرى تلقائياً بسعر الصرف (${Number(state.settings.exchangeRate || 15000).toLocaleString('en-US')})</span>
      </label>
      <input id="recNote" type="text" placeholder="بيان / ملاحظة" class="soft-input w-full" />
      <button onclick="saveReceipt('${type}')" class="w-full py-3 rounded-xl bg-emerald-700 text-white font-black">✅ تثبيت الإيصال</button>
    </div>
  `);
}
function saveReceipt(type) {
  const party = state.parties.find(p => p.id === document.getElementById('recPartyId').value);
  const amt = num(document.getElementById('recAmt').value, 0);
  const cur = document.getElementById('recCur').value;
  if (!party || amt <= 0) return toast('تحقق من البيانات', true);
  const cashSign = type === 'in' ? 1 : -1;
  state.cashbox[cur] = cur === 'USD' ? round2(state.cashbox.USD + cashSign * amt) : roundSyp(state.cashbox.SYP + cashSign * amt);
  const balSign = type === 'in' ? -1 : 1;
  const cross = document.getElementById('recCrossCurrency')?.checked;
  const rate = num(state.settings.exchangeRate) || 15000;
  if (cross) {
    const otherCur = cur === 'USD' ? 'SYP' : 'USD';
    const eqAmt = cur === 'USD' ? roundSyp(amt * rate) : round2(amt / rate);
    if (otherCur === 'USD') party.balanceUsd = round2(num(party.balanceUsd) + balSign * eqAmt);
    else party.balanceSyp = roundSyp(num(party.balanceSyp) + balSign * eqAmt);
  } else {
    if (cur === 'USD') party.balanceUsd = round2(num(party.balanceUsd) + balSign * amt);
    else party.balanceSyp = roundSyp(num(party.balanceSyp) + balSign * amt);
  }
  state.receipts.unshift({ id: uid('rec'), date: todayISO(), type, partyId: party.id, partyName: party.name, amount: amt, currency: cur, rate: state.settings.exchangeRate, note: document.getElementById('recNote').value.trim() });
  saveState();
  closeGenericModal();
  renderFinanceTab();
  toast('✅ تم تثبيت الإيصال');
}

function openOpeningEntryModal() {
  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-black text-lg">📑 سند قيد افتتاحي</h3>
        <button onclick="closeGenericModal()" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
      </div>
      <select id="opTarget" onchange="document.getElementById('opPartyWrap').classList.toggle('hidden', this.value==='cashbox')" class="soft-input w-full">
        <option value="cashbox">رصيد افتتاحي للصندوق (الدرج)</option>
        <option value="party">رصيد افتتاحي لزبون / مورد</option>
      </select>
      <div id="opPartyWrap" class="hidden space-y-2">
        <select id="opPartyId" class="soft-input w-full">${state.parties.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>
        <select id="opDir" class="soft-input w-full"><option value="receivable">لنا عليه (+)</option><option value="payable">علينا له (-)</option></select>
      </div>
      <div class="flex gap-2">
        <input id="opAmt" type="number" step="any" placeholder="المبلغ" class="soft-input num flex-1" />
        <select id="opCur" class="soft-input"><option value="SYP">ل.س</option><option value="USD">$</option></select>
      </div>
      <input id="opNote" type="text" placeholder="ملاحظة" class="soft-input w-full" />
      <button onclick="saveOpeningEntry()" class="w-full py-3 rounded-xl bg-slate-800 text-white font-black">✅ تثبيت القيد الافتتاحي</button>
    </div>
  `);
}
function saveOpeningEntry() {
  const target = document.getElementById('opTarget').value;
  const amt = num(document.getElementById('opAmt').value, 0);
  const cur = document.getElementById('opCur').value;
  if (amt <= 0) return toast('أدخل مبلغاً صحيحاً', true);
  let partyName = 'الصندوق';
  let partyId = '';
  let direction = 'receivable';
  if (target === 'cashbox') {
    state.cashbox[cur] = cur === 'USD' ? round2(state.cashbox.USD + amt) : roundSyp(state.cashbox.SYP + amt);
  } else {
    const p = state.parties.find(x => x.id === document.getElementById('opPartyId').value);
    if (!p) return toast('اختر الطرف', true);
    partyId = p.id; partyName = p.name;
    direction = document.getElementById('opDir').value;
    const sign = direction === 'receivable' ? 1 : -1;
    if (cur === 'USD') p.balanceUsd = round2(num(p.balanceUsd) + sign * amt);
    else p.balanceSyp = roundSyp(num(p.balanceSyp) + sign * amt);
  }
  state.openingEntries.unshift({ id: uid('opn'), date: todayISO(), target, partyId, partyName, direction, amount: amt, currency: cur, note: document.getElementById('opNote').value.trim() });
  saveState();
  closeGenericModal();
  renderFinanceTab();
  toast('✅ تم تسجيل القيد الافتتاحي');
}

// ==================== CASH DRAWER RECONCILIATION (صندوق صافي) ====================
function openDrawerModal() {
  document.getElementById('drwExpectedUsd').textContent = fmtMoney(state.cashbox.USD, 'USD');
  document.getElementById('drwExpectedSyp').textContent = fmtMoney(state.cashbox.SYP, 'SYP');
  document.getElementById('drwActualUsd').value = '';
  document.getElementById('drwActualSyp').value = '';
  calcDrawerDiff();
  renderDrawerHistory();
  document.getElementById('drawerModal').classList.remove('hidden');
}
function closeDrawerModal() { document.getElementById('drawerModal').classList.add('hidden'); }
function calcDrawerDiff() {
  const actUsd = num(document.getElementById('drwActualUsd').value, 0);
  const actSyp = num(document.getElementById('drwActualSyp').value, 0);
  const diffUsd = round2(actUsd - state.cashbox.USD);
  const diffSyp = roundSyp(actSyp - state.cashbox.SYP);
  const badge = (d, cur) => d === 0 ? `<span class="text-emerald-700">متطابق ✅</span>` : (d > 0 ? `<span class="text-indigo-700">زيادة ${fmtMoney(d, cur)} ➕</span>` : `<span class="text-rose-700">عجز ${fmtMoney(Math.abs(d), cur)} ➖</span>`);
  document.getElementById('drwDiffResult').innerHTML = `
    <div class="flex justify-between"><span>فرق الدولار:</span><span class="num">${badge(diffUsd, 'USD')}</span></div>
    <div class="flex justify-between"><span>فرق الليرة:</span><span class="num">${badge(diffSyp, 'SYP')}</span></div>
  `;
}
function saveDrawerAudit() {
  const actUsd = num(document.getElementById('drwActualUsd').value, 0);
  const actSyp = num(document.getElementById('drwActualSyp').value, 0);
  const syncBox = document.getElementById('drwSyncCashbox')?.checked;
  state.drawerAudits.unshift({
    id: uid('drw'), date: new Date().toLocaleString('ar-SY'),
    expectedUsd: state.cashbox.USD, expectedSyp: state.cashbox.SYP,
    actualUsd: actUsd, actualSyp: actSyp,
    diffUsd: round2(actUsd - state.cashbox.USD), diffSyp: roundSyp(actSyp - state.cashbox.SYP),
    synced: !!syncBox
  });
  if (syncBox) {
    state.cashbox.USD = round2(actUsd);
    state.cashbox.SYP = roundSyp(actSyp);
  }
  saveState();
  renderDrawerHistory();
  toast('✅ تم حفظ مطابقة الدرج');
}
function renderDrawerHistory() {
  document.getElementById('drwHistoryList').innerHTML = state.drawerAudits.slice(0, 6).map(a => `
    <div class="p-2 rounded-xl bg-slate-50 border flex justify-between">
      <span>${esc(a.date)}</span>
      <span class="num font-bold">فرق: ${fmtMoney(a.diffUsd, 'USD')} | ${fmtMoney(a.diffSyp, 'SYP')}</span>
    </div>
  `).join('');
}

// ==================== ACCURATE P&L REPORTS & IMAGE / PDF SHARE ====================
function renderReports() {
  const period = document.getElementById('repPeriod').value;
  const now = new Date();
  let fromDate = '1970-01-01', toDate = '2999-12-31';
  if (period === 'today') { fromDate = toDate = todayISO(); }
  else if (period === 'week') { const d = new Date(now - 6 * 86400000); fromDate = d.toISOString().slice(0, 10); toDate = todayISO(); }
  else if (period === 'month') { fromDate = todayISO().slice(0, 8) + '01'; toDate = todayISO(); }
  if (document.getElementById('repFrom').value) fromDate = document.getElementById('repFrom').value;
  if (document.getElementById('repTo').value) toDate = document.getElementById('repTo').value;

  let grossSalesUsd = 0, discountsUsd = 0, returnsUsd = 0, cogsUsd = 0, expensesUsd = 0, purchasesUsd = 0;
  state.invoices.filter(i => i.date >= fromDate && i.date <= toDate).forEach(inv => {
    if (inv.docType === 'sale') {
      grossSalesUsd += toUsd(inv.subtotal, inv.currency, inv.rate);
      discountsUsd += toUsd(inv.discount, inv.currency, inv.rate);
      cogsUsd += num(inv.cogsUsd);
    } else if (inv.docType === 'sale_return') {
      returnsUsd += toUsd(inv.finalTotal, inv.currency, inv.rate);
      cogsUsd -= num(inv.cogsUsd);
    } else if (inv.docType === 'purchase') {
      purchasesUsd += toUsd(inv.finalTotal, inv.currency, inv.rate);
    } else if (inv.docType === 'purchase_return') {
      purchasesUsd -= toUsd(inv.finalTotal, inv.currency, inv.rate);
    }
  });
  let receivablesUsd = 0, payablesUsd = 0;
  state.parties.forEach(p => {
    const balUsd = num(p.balanceUsd) + toUsd(p.balanceSyp, 'SYP');
    if (balUsd > 0) receivablesUsd += balUsd;
    else if (balUsd < 0) payablesUsd += Math.abs(balUsd);
  });
  let invCostValUsd = 0;
  state.items.forEach(it => { invCostValUsd += Math.max(0, num(it.stock)) * toUsd(it.costPrice, it.costCurrency); });
  state.expenses.filter(e => e.date >= fromDate && e.date <= toDate).forEach(e => {
    expensesUsd += toUsd(e.amount, e.currency, e.rate);
  });

  let stocktakeVarUsd = 0, spoilageLossUsd = 0;
  state.movements.filter(m => (m.kind === 'stocktake' || m.kind === 'spoilage') && m.date >= fromDate && m.date <= toDate).forEach(m => {
    if (m.kind === 'stocktake') stocktakeVarUsd += num(m.valueDeltaUsd);
    if (m.kind === 'spoilage') spoilageLossUsd += Math.abs(num(m.valueDeltaUsd));
  });
  const netSalesUsd = grossSalesUsd - discountsUsd - returnsUsd;
  const grossProfitUsd = netSalesUsd - cogsUsd;
  const netProfitUsd = grossProfitUsd - expensesUsd + stocktakeVarUsd - spoilageLossUsd;
  const rate = num(state.settings.exchangeRate) || 15000;

  document.getElementById('pnlReportBox').innerHTML = `
    <div class="text-center border-b pb-2">
      <div class="font-black text-lg text-emerald-950">${esc(state.settings.shopName)}</div>
      <div class="text-sm font-bold text-slate-500">تقرير الأرباح والخسائر (${fromDate} ← ${toDate})</div>
    </div>
    <div class="space-y-2 text-sm font-bold">
      <div class="flex justify-between"><span>إجمالي المبيعات (قبل الحسم):</span><span class="num">${fmtMoney(grossSalesUsd, 'USD')}</span></div>
      <div class="flex justify-between text-rose-700"><span>(-) إجمالي الحسميات الممنوحة:</span><span class="num">${fmtMoney(discountsUsd, 'USD')}</span></div>
      <div class="flex justify-between text-rose-700"><span>(-) مرتجعات المبيعات:</span><span class="num">${fmtMoney(returnsUsd, 'USD')}</span></div>
      <div class="flex justify-between border-t pt-1.5 text-slate-900"><span>(=) صافي المبيعات:</span><span class="num font-black">${fmtMoney(netSalesUsd, 'USD')}</span></div>
      <div class="flex justify-between text-slate-600"><span>(-) تكلفة البضاعة المباعة (COGS):</span><span class="num">${fmtMoney(cogsUsd, 'USD')}</span></div>
      <div class="flex justify-between border-t pt-1.5 text-emerald-800"><span>(=) مجمل الربح:</span><span class="num font-black">${fmtMoney(grossProfitUsd, 'USD')}</span></div>
      <div class="flex justify-between text-rose-700"><span>(-) المصاريف اليومية:</span><span class="num">${fmtMoney(expensesUsd, 'USD')}</span></div>
      ${stocktakeVarUsd !== 0 ? `<div class="flex justify-between ${stocktakeVarUsd >= 0 ? 'text-emerald-700' : 'text-rose-700'}"><span>(${stocktakeVarUsd >= 0 ? '+' : '-'}) فروقات جرد المستودع:</span><span class="num">${fmtMoney(Math.abs(stocktakeVarUsd), 'USD')}</span></div>` : ''}
      <div class="flex justify-between border-t-2 border-emerald-700 pt-2 text-base font-black ${netProfitUsd >= 0 ? 'text-emerald-700' : 'text-rose-700'}">
        <span>(=) صافي الربح الحقيقي:</span>
        <span class="num">${fmtMoney(netProfitUsd, 'USD')} (${fmtMoney(netProfitUsd * rate, 'SYP')})</span>
      </div>
      ${spoilageLossUsd > 0 ? `<div class="flex justify-between text-rose-700"><span>(-) خسائر إتلاف وهدر:</span><span class="num">${fmtMoney(spoilageLossUsd, 'USD')}</span></div>` : ''}
      <div class="border-t pt-2 mt-2 space-y-1 text-sm text-slate-700">
        <div class="flex justify-between"><span>📦 صافي المشتريات (بالفترة):</span><span class="num">${fmtMoney(purchasesUsd, 'USD')}</span></div>
        <div class="flex justify-between text-emerald-800"><span>📒 ذمم الزبائن (لنا):</span><span class="num">${fmtMoney(receivablesUsd, 'USD')}</span></div>
        <div class="flex justify-between text-rose-700"><span>📒 ذمم الموردين (علينا):</span><span class="num">${fmtMoney(payablesUsd, 'USD')}</span></div>
        <div class="flex justify-between"><span>🏪 قيمة المخزون الحالي (تكلفة):</span><span class="num">${fmtMoney(invCostValUsd, 'USD')}</span></div>
        <div class="flex justify-between font-black text-slate-900"><span>💵 الصندوق الحالي:</span><span class="num">${fmtMoney(state.cashbox.USD, 'USD')} | ${fmtMoney(state.cashbox.SYP, 'SYP')}</span></div>
        <div class="flex justify-between border-t pt-1.5 font-black text-indigo-900">
          <span>🏛️ صافي المركز المالي (الأصول - الالتزامات):</span>
          <span class="num">${fmtMoney(state.cashbox.USD + toUsd(state.cashbox.SYP, 'SYP') + invCostValUsd + receivablesUsd - payablesUsd, 'USD')}</span>
        </div>
      </div>
    </div>
  `;

  const docTypeAr = { sale: '🛒 مبيع', sale_return: '↩️ مرتجع مبيع', purchase: '📦 شراء', purchase_return: '↩️ مرتجع شراء' };
  document.getElementById('recentInvoicesContainer').innerHTML = state.invoices.slice(0, 20).map(inv => `
    <div class="p-2.5 rounded-xl bg-slate-50 border flex items-center justify-between text-sm">
      <div>
        <div class="font-black">${docTypeAr[inv.docType] || inv.docType} • ${esc(inv.partyName)}</div>
        <div class="text-slate-500 num">${inv.date} • ${inv.payMode === 'cash' ? 'نقدي' : 'ذمم'}</div>
      </div>
      <div class="flex items-center gap-2">
        <span class="num font-black text-emerald-800">${fmtMoney(inv.finalTotal, inv.currency)}</span>
        <button onclick='openInvoiceShareModal(${JSON.stringify(inv).replace(/'/g, "&#39;")})' class="px-2 py-1 rounded-lg bg-slate-200 font-bold">مشاركة</button>
        <button onclick="reverseInvoice('${inv.id}')" class="px-2 py-1 rounded-lg bg-rose-100 text-rose-700 font-bold" title="إلغاء وعكس الأثر المحاسبي">عكس</button>
      </div>
    </div>
  `).join('');
}

async function shareReportAsImage(elId, filename) {
  const el = document.getElementById(elId);
  if (!el || !window.html2canvas) return toast('ميزة الصورة غير جاهزة', true);
  toast('جاري تجهيز الصورة...');
  const canvas = await html2canvas(el, { scale: 2, backgroundColor: '#ffffff' });
  canvas.toBlob(async (blob) => {
    const file = new File([blob], `${filename}.png`, { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: filename }).catch(() => {});
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${filename}.png`;
      a.click();
    }
  });
}

function printReportBox() { window.print(); }

function openInvoiceShareModal(inv) {
  openGenericModal(`
    <div class="space-y-3">
      <div id="invPrintableBox" class="bg-white p-3 rounded-2xl border space-y-2 text-sm">
        <div class="text-center border-b pb-2">
          <div class="font-black text-base">${esc(state.settings.shopName)}</div>
          <div class="text-sm text-slate-500 num">${inv.date} • ${esc(inv.partyName)}</div>
        </div>
        <div class="space-y-1 text-sm">
          ${inv.lines.map(l => `<div class="flex justify-between"><span>${esc(l.name)} × ${l.qty}</span><span class="num font-bold">${fmtMoney(l.qty * l.unitPrice, inv.currency)}</span></div>`).join('')}
        </div>
        <div class="border-t pt-2 space-y-1 text-sm font-bold">
          ${inv.discount > 0 ? `<div class="flex justify-between text-rose-700"><span>الحسم:</span><span class="num">${fmtMoney(inv.discount, inv.currency)}</span></div>` : ''}
          <div class="flex justify-between text-base font-black text-emerald-800"><span>الصافي:</span><span class="num">${fmtMoney(inv.finalTotal, inv.currency)}</span></div>
        </div>
      </div>
      <div class="flex gap-2">
        <button onclick="shareReportAsImage('invPrintableBox','فاتورة_${inv.id}')" class="flex-1 py-2.5 rounded-xl bg-indigo-600 text-white font-bold text-sm">🖼️ صورة</button>
        <button onclick='printThermalReceipt(${JSON.stringify(inv).replace(/'/g, "&#39;")})' class="flex-1 py-2.5 rounded-xl bg-emerald-700 text-white font-bold text-sm">🖨️ طباعة حرارية</button>
        <button onclick="closeGenericModal()" class="px-4 py-2.5 rounded-xl bg-slate-200 font-bold text-sm">إغلاق</button>
      </div>
    </div>
  `);
}

// ==================== AI INVOICE EXTRACTION (/api/public/gemini) ====================
function openAiInvoiceModal() {
  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-black text-lg text-indigo-950">🤖 تفريغ فاتورة بالذكاء الاصطناعي</h3>
        <button onclick="closeGenericModal()" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
      </div>
      <p class="text-sm text-slate-600 font-bold">التقط صورة أو ارفع PDF لفاتورة المورد وسنقرأ الأصناف والكميات والأسعار مباشرة إلى السلة.</p>
      <label class="block p-4 rounded-2xl bg-indigo-50 border-2 border-dashed border-indigo-300 text-center cursor-pointer font-black text-indigo-800">
        📷 اختيار صورة الفاتورة أو PDF
        <input type="file" accept="image/*,application/pdf" onchange="handleAiInvoiceFile(event)" class="hidden" />
      </label>
      <div id="aiInvoiceStatus" class="text-sm font-bold text-center text-indigo-700 hidden"></div>
    </div>
  `);
}

async function handleAiInvoiceFile(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const st = document.getElementById('aiInvoiceStatus');
  st.textContent = '⏳ جاري قراءة الفاتورة وتحليل البنود...';
  st.classList.remove('hidden');

  try {
    const b64 = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result).split(',')[1]);
      r.onerror = rej;
      r.readAsDataURL(file);
    });
    const body = {
      model: 'gemini-3.5-flash-lite',
      contents: [{
        parts: [
          { text: 'استخرج بنود هذه الفاتورة بصيغة JSON فقط بهذا الشكل: {"items":[{"name":"اسم المادة","qty":1,"unitPrice":0}]} بدون أي نص إضافي.' },
          { inlineData: { mimeType: file.type || 'image/jpeg', data: b64 } }
        ]
      }]
    };
    const resp = await fetch(PUBLIC_GEMINI_PROXY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await resp.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('لم يتم العثور على بنود واضحة');
    const parsed = JSON.parse(jsonMatch[0]);
    const cart = getActiveCart();
    (parsed.items || []).forEach(it => {
      const existing = state.items.find(x => x.name.trim().toLowerCase() === String(it.name || '').trim().toLowerCase());
      cart.lines.push({
        itemId: existing ? existing.id : '',
        name: String(it.name || 'صنف').trim(),
        qty: num(it.qty, 1),
        unitPrice: num(it.unitPrice, 0)
      });
    });
    closeGenericModal();
    renderPosLines();
    toast(`✅ تم تفريغ ${(parsed.items || []).length} بنود إلى الفاتورة`);
  } catch (err) {
    st.textContent = '❌ تعذر التفريغ: ' + (err.message || 'خطأ في الاتصال');
  }
}

// ==================== SETTINGS, LOCAL & GOOGLE DRIVE BACKUP ====================
function renderSettingsTab() {
  document.getElementById('setShopName').value = state.settings.shopName || '';
  document.getElementById('setExchangeRate').value = state.settings.exchangeRate || 15000;
  document.getElementById('setDefaultCurrency').value = state.settings.defaultCurrency || 'SYP';
  document.getElementById('setCategories').value = (state.settings.categories || DEFAULT_CATEGORIES).join(', ');
  if (document.getElementById('setPrinterWidth')) document.getElementById('setPrinterWidth').value = state.settings.printerWidth || '80mm';
  if (document.getElementById('setReceiptFooter')) document.getElementById('setReceiptFooter').value = state.settings.receiptFooter || '';

  const hasNative = 'BarcodeDetector' in window;
  const hasZxing = !!(window.ZXing && window.ZXing.BrowserMultiFormatReader);
  document.getElementById('barcodeDiagInfo').innerHTML = `
    • محرك Chrome/Android الليزري (<code>BarcodeDetector</code>): <b>${hasNative ? 'متاح ومدعوم ✅' : 'غير متاح (سيعمل ZXing)'}</b><br>
    • محرك <code>ZXing</code> المباشر: <b>${hasZxing ? 'متاح ✅' : 'غير محمل'}</b><br>
    • قارئ USB / Bluetooth الليزري: <b>مفعل دائماً ✅</b>
  `;
}

function saveSettings() {
  state.settings.shopName = document.getElementById('setShopName').value.trim() || 'المحاسب برو — ماركت';
  state.settings.exchangeRate = num(document.getElementById('setExchangeRate').value, 15000) || 15000;
  state.settings.defaultCurrency = document.getElementById('setDefaultCurrency').value;
  const cats = document.getElementById('setCategories').value.split(/[،,]/).map(s => s.trim()).filter(Boolean);
  if (cats.length) state.settings.categories = cats;
  state.settings.printerWidth = document.getElementById('setPrinterWidth')?.value || '80mm';
  state.settings.receiptFooter = document.getElementById('setReceiptFooter')?.value?.trim() || '';
  saveState();
  toast('✅ تم حفظ الإعدادات');
}

function exportLocalBackup() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `almohaseb_market_backup_${todayISO()}.json`;
  a.click();
  toast('✅ تم تنزيل النسخة الاحتياطية');
}

function importLocalBackup(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const r = new FileReader();
  r.onload = () => {
    try {
      const parsed = JSON.parse(r.result);
      if (!parsed.cashbox || !Array.isArray(parsed.items)) throw new Error('ملف غير صالح');
      state = parsed;
      saveState();
      renderPosAll();
      toast('✅ تمت استعادة البيانات بنجاح');
    } catch (err) { toast('❌ ملف النسخة غير صالح', true); }
  };
  r.readAsText(file);
}

function getDriveAccessToken(callback) {
  if (!window.google?.accounts?.oauth2) return toast('خدمة Google غير محملة — تحقق من الإنترنت', true);
  const client = google.accounts.oauth2.initTokenClient({
    client_id: GOOGLE_DRIVE_CLIENT_ID,
    scope: GOOGLE_DRIVE_SCOPE,
    callback: (res) => { if (res.access_token) callback(res.access_token); }
  });
  client.requestAccessToken();
}

function backupToGoogleDrive() {
  getDriveAccessToken(async (token) => {
    const st = document.getElementById('driveBackupStatus');
    st.textContent = '⏳ جاري الرفع إلى Google Drive...';
    try {
      const search = await fetch(`https://www.googleapis.com/drive/v3/files?q=name='${GOOGLE_BACKUP_FILENAME}' and trashed=false&fields=files(id)`, { headers: { Authorization: `Bearer ${token}` } }).then(r => r.json());
      const existingId = search.files?.[0]?.id;
      const meta = { name: GOOGLE_BACKUP_FILENAME, mimeType: 'application/json' };
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }));
      form.append('file', new Blob([JSON.stringify(state)], { type: 'application/json' }));
      const url = existingId
        ? `https://www.googleapis.com/upload/drive/v3/files/${existingId}?uploadType=multipart`
        : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';
      const resp = await fetch(url, { method: existingId ? 'PATCH' : 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
      if (!resp.ok) throw new Error('فشل الرفع');
      st.textContent = `✅ تم الحفظ على Drive (${GOOGLE_BACKUP_FILENAME}) بنجاح`;
      toast('✅ تم النسخ الاحتياطي على Drive');
    } catch (e) { st.textContent = '❌ تعذر الحفظ على Drive'; }
  });
}

function restoreFromGoogleDrive() {
  getDriveAccessToken(async (token) => {
    const st = document.getElementById('driveBackupStatus');
    st.textContent = '⏳ جاري البحث عن النسخة...';
    try {
      const search = await fetch(`https://www.googleapis.com/drive/v3/files?q=name='${GOOGLE_BACKUP_FILENAME}' and trashed=false&fields=files(id)`, { headers: { Authorization: `Bearer ${token}` } }).then(r => r.json());
      const fileId = search.files?.[0]?.id;
      if (!fileId) { st.textContent = 'لم يتم العثور على نسخة ماركت على Drive'; return; }
      const data = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, { headers: { Authorization: `Bearer ${token}` } }).then(r => r.json());
      if (!data.cashbox || !Array.isArray(data.items)) throw new Error('نسخة غير صالحة');
      state = data;
      saveState();
      renderPosAll();
      st.textContent = '✅ تمت الاستعادة من Google Drive بنجاح';
      toast('✅ تمت الاستعادة من Drive');
    } catch (e) { st.textContent = '❌ تعذر الاستعادة من Drive'; }
  });
}

// ==================== GENERIC MODAL ====================
function openGenericModal(html) {
  document.getElementById('genericModalBody').innerHTML = html;
  document.getElementById('genericModal').classList.remove('hidden');
}
function closeGenericModal() { document.getElementById('genericModal').classList.add('hidden'); }

// ==================== INIT ====================
window.addEventListener('DOMContentLoaded', () => {
  loadState();
  checkTrialAndLicense();
  refreshDashboardTop();
  openCashierScreen();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./service-worker.js').catch(() => {});
  }
});


// ==================== CASHIER FOCUS MODE & THERMAL PRINTER ====================
let _cashierFocus = false;
function toggleCashierFocusMode() {
  _cashierFocus = !_cashierFocus;
  const hdr = document.querySelector('header');
  const nav = document.querySelector('nav');
  const exitBar = document.getElementById('cashierExitBar');
  if (hdr) hdr.classList.toggle('hidden', _cashierFocus);
  if (nav) nav.classList.toggle('hidden', _cashierFocus);
  if (exitBar) exitBar.classList.toggle('hidden', !_cashierFocus);
  document.body.style.paddingBottom = _cashierFocus ? '18px' : '86px';
  try {
    if (_cashierFocus && document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else if (!_cashierFocus && document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  } catch (_) {}
  document.getElementById('posBarcodeInput')?.focus();
}

let _btPrinterChar = null;
async function connectBluetoothPrinter() {
  if (!navigator.bluetooth) {
    return toast('متصفحك لا يدعم البلوتوث المباشر — استخدم طباعة النظام أو RawBT', true);
  }
  try {
    const dev = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: ['000018f0-0000-1000-8000-00805f9b34fb', '49535343-fe7d-4ae5-8fa9-9fafd205e455']
    });
    const server = await dev.gatt.connect();
    const services = await server.getPrimaryServices();
    for (const svc of services) {
      const chars = await svc.getCharacteristics();
      const writable = chars.find(c => c.properties.write || c.properties.writeWithoutResponse);
      if (writable) { _btPrinterChar = writable; break; }
    }
    const st = document.getElementById('btPrinterStatus');
    if (_btPrinterChar) {
      if (st) st.textContent = `✅ متصل بالطابعة: ${dev.name || 'Bluetooth Printer'}`;
      toast('✅ تم ربط الطابعة الحرارية');
    } else {
      toast('تم الاتصال لكن لم يتم العثور على منفذ طباعة متوافق', true);
    }
  } catch (e) {
    if (e.name !== 'NotFoundError') toast('تعذر الربط: ' + e.message, true);
  }
}

async function printThermalReceipt(inv) {
  const width = state.settings.printerWidth || '80mm';
  document.documentElement.style.setProperty('--print-width', width === 'A4' ? '190mm' : width);
  const footer = state.settings.receiptFooter || 'شكراً لزيارتكم';
  const box = document.getElementById('thermalPrintArea');
  if (box) {
    box.innerHTML = `
      <div style="text-align:center;border-bottom:1px dashed #000;padding-bottom:6px;margin-bottom:6px;">
        <div style="font-size:17px;font-weight:900;">${esc(state.settings.shopName)}</div>
        <div style="font-size:12px;">${esc(inv.date)} • ${esc(inv.partyName || 'زبون نقدي')}</div>
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:12px;">
        <thead><tr style="border-bottom:1px solid #000;"><th style="text-align:right;">المادة</th><th>ك</th><th style="text-align:left;">الإجمالي</th></tr></thead>
        <tbody>
          ${(inv.lines || []).map(l => `<tr><td>${esc(l.name)}</td><td style="text-align:center;">${l.qty}</td><td style="text-align:left;">${fmtMoney(l.qty * l.unitPrice, inv.currency)}</td></tr>`).join('')}
        </tbody>
      </table>
      <div style="border-top:1px dashed #000;margin-top:6px;padding-top:6px;font-size:13px;font-weight:900;">
        ${inv.discount > 0 ? `<div style="display:flex;justify-content:space-between;"><span>الحسم:</span><span>${fmtMoney(inv.discount, inv.currency)}</span></div>` : ''}
        <div style="display:flex;justify-content:space-between;font-size:15px;"><span>الصافي:</span><span>${fmtMoney(inv.finalTotal, inv.currency)}</span></div>
      </div>
      <div style="text-align:center;margin-top:8px;font-size:11px;border-top:1px dashed #000;padding-top:6px;">${esc(footer)}</div>
    `;
  }
  if (_btPrinterChar) {
    try {
      const lines = [
        '\x1B\x40',
        (state.settings.shopName || 'Al-Mohaseb Market') + '\n',
        `${inv.date} | ${inv.partyName || 'Cash'}\n`,
        '--------------------------------\n',
        ...(inv.lines || []).map(l => `${l.name} x${l.qty} = ${l.qty * l.unitPrice}\n`),
        '--------------------------------\n',
        `TOTAL: ${inv.finalTotal} ${inv.currency}\n`,
        footer + '\n\n\n\x1D\x56\x00'
      ].join('');
      const bytes = new TextEncoder().encode(lines);
      for (let i = 0; i < bytes.length; i += 100) {
        await _btPrinterChar.writeValue(bytes.slice(i, i + 100));
      }
      toast('🖨️ تم إرسال الفاتورة للطابعة الحرارية');
      return;
    } catch (_) {}
  }
  window.print();
}

function testThermalPrint() {
  printThermalReceipt({
    id: 'TEST', date: todayISO(), partyName: 'فاتورة تجريبية', currency: state.settings.defaultCurrency || 'SYP',
    lines: [{ name: 'مادة تجريبية 1', qty: 2, unitPrice: 15000 }],
    discount: 0, finalTotal: 30000
  });
}


// ==================== DEDICATED PURCHASE INVOICE MODAL (FULL BARCODE, LASER, DISCOUNT & WEIGHTED AVG COST) ====================
let _purLines = [];
function openPurchaseInvoiceModal() {
  _purLines = [];
  const suppliers = state.parties.filter(p => p.role === 'supplier');
  const allParties = suppliers.length ? suppliers : state.parties;
  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-black text-lg text-teal-950">📦 فاتورة شراء / مرتجع شراء</h3>
        <button onclick="closeGenericModal()" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
      </div>
      <div class="grid grid-cols-3 gap-2">
        <select id="purDocType" class="soft-input text-sm"><option value="purchase">شراء</option><option value="purchase_return">مرتجع شراء</option></select>
        <select id="purPayMode" class="soft-input text-sm"><option value="cash">نقدي</option><option value="credit">دين (ذمم)</option></select>
        <select id="purCur" onchange="onPurCurrencyChange()" class="soft-input text-sm"><option value="USD">دولار ($)</option><option value="SYP">ل.س</option></select>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <select id="purPartyId" class="soft-input w-full text-sm">
          <option value="">مورد نقدي / عام</option>
          ${allParties.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}
        </select>
        <input id="purNewSupplierName" type="text" placeholder="أو اكتب اسم مورد جديد..." class="soft-input w-full text-sm" />
      </div>

      <!-- Barcode Scanner + Search + Quick New Item -->
      <div class="relative space-y-1.5">
        <div class="flex items-center gap-1.5">
          <input id="purBarcodeInput" type="text" autocomplete="off"
            placeholder="🔫 امسح الباركود أو ابحث باسم المادة..."
            onkeydown="if(event.key==='Enter'){event.preventDefault();handlePurchaseBarcodeEnter();}"
            oninput="renderPurchaseSuggestions()"
            class="soft-input flex-1 text-base border-2 border-teal-600" />
          <button type="button" onclick="openLaserScanner('purchase')" class="px-3 py-2.5 rounded-xl bg-teal-700 text-white font-black text-sm shrink-0">📷 ليزر</button>
          <button type="button" onclick="openQuickNewItemFromPurchase()" class="px-3 py-2.5 rounded-xl bg-emerald-100 text-emerald-950 font-black text-sm shrink-0">+ مادة</button>
        </div>
        <div id="purSuggestions" class="hidden max-h-44 overflow-y-auto bg-white border-2 border-teal-500 rounded-xl shadow-lg divide-y"></div>
      </div>

      <div id="purLinesBox" class="space-y-2 max-h-60 overflow-y-auto"></div>

      <div class="grid grid-cols-2 gap-2 items-center bg-slate-50 p-2.5 rounded-xl border">
        <div class="flex items-center gap-1.5">
          <select id="purDiscountMode" onchange="renderPurchaseModalLines()" class="soft-input text-xs py-1.5">
            <option value="amount">حسم مبلغ</option>
            <option value="percent">حسم %</option>
          </select>
          <input id="purDiscountVal" type="number" step="any" min="0" placeholder="0" oninput="renderPurchaseModalLines()" class="soft-input num w-20 text-sm py-1.5" />
        </div>
        <div class="text-left font-black text-base">
          <span>الصافي: </span><span id="purTotalLbl" class="num text-teal-800">0</span>
        </div>
      </div>

      <button onclick="savePurchaseModalInvoice()" class="w-full py-3 rounded-xl bg-teal-800 text-white font-black text-base">✅ تثبيت فاتورة الشراء</button>
    </div>
  `);
  renderPurchaseModalLines();
  setTimeout(() => document.getElementById('purBarcodeInput')?.focus(), 80);
}

function handlePurchaseBarcodeEnter() {
  const inp = document.getElementById('purBarcodeInput');
  const q = toEnDigits(inp?.value || '').trim();
  if (!q) return;
  const byBc = findItemByBarcode(q);
  if (byBc) {
    addItemToPurchaseModal(byBc);
    inp.value = '';
    document.getElementById('purSuggestions')?.classList.add('hidden');
    return;
  }
  const byName = state.items.find(x => x.name.toLowerCase().includes(q.toLowerCase()));
  if (byName) {
    addItemToPurchaseModal(byName);
    inp.value = '';
    document.getElementById('purSuggestions')?.classList.add('hidden');
  } else {
    toast('مادة غير موجودة — اضغط (+ مادة) لإضافتها', true);
  }
}

function renderPurchaseSuggestions() {
  const q = toEnDigits(document.getElementById('purBarcodeInput')?.value || '').trim().toLowerCase();
  const box = document.getElementById('purSuggestions');
  if (!box) return;
  if (!q) { box.classList.add('hidden'); return; }
  const matches = state.items.filter(it =>
    it.name.toLowerCase().includes(q) || (it.barcodes || []).some(b => b.toLowerCase().includes(q))
  ).slice(0, 10);
  if (!matches.length) { box.classList.add('hidden'); return; }
  box.innerHTML = matches.map(it => `
    <button type="button" onclick="addItemToPurchaseModalById('${it.id}');document.getElementById('purBarcodeInput').value='';document.getElementById('purSuggestions').classList.add('hidden')"
      class="w-full px-3 py-2 flex items-center justify-between hover:bg-teal-50 text-right text-sm">
      <span class="font-black">${esc(it.name)} <span class="text-xs text-slate-500">(${it.stock} ${esc(it.unit)})</span></span>
      <span class="num font-bold text-teal-800">${fmtMoney(it.costPrice, it.costCurrency)}</span>
    </button>
  `).join('');
  box.classList.remove('hidden');
}

function addItemToPurchaseModalById(id) {
  const it = state.items.find(x => x.id === id);
  if (it) addItemToPurchaseModal(it);
}

function addItemToPurchaseModal(it) {
  const cur = document.getElementById('purCur')?.value || 'USD';
  const cost = convertPrice(it.costPrice, it.costCurrency, cur);
  const sell = convertPrice(it.sellPrice, it.sellCurrency, cur);
  const ex = _purLines.find(l => l.itemId === it.id);
  if (ex) ex.qty = round3(ex.qty + 1);
  else _purLines.push({ itemId: it.id, name: it.name, qty: 1, unitPrice: cost, sellPrice: sell, expiryDate: it.expiryDate || '' });
  renderPurchaseModalLines();
}

function onPurCurrencyChange() {
  const cur = document.getElementById('purCur')?.value || 'USD';
  _purLines.forEach(l => {
    const it = state.items.find(x => x.id === l.itemId);
    if (it) {
      l.unitPrice = convertPrice(it.costPrice, it.costCurrency, cur);
      l.sellPrice = convertPrice(it.sellPrice, it.sellCurrency, cur);
    }
  });
  renderPurchaseModalLines();
}

function openQuickNewItemFromPurchase() {
  const bc = toEnDigits(document.getElementById('purBarcodeInput')?.value || '').trim();
  const nameGuess = (bc && !/^\d{4,}$/.test(bc)) ? bc : '';
  const bcGuess = (bc && /^\d{4,}$/.test(bc)) ? bc : '';
  const name = prompt('اسم المادة الجديدة:', nameGuess);
  if (!name || !name.trim()) return;
  const cost = num(prompt('سعر الشراء:', '1'), 0);
  const sell = num(prompt('سعر المبيع:', String(round2(cost * 1.2))), 0);
  const cur = document.getElementById('purCur')?.value || 'USD';
  const newItem = {
    id: uid('itm'), name: name.trim(), category: state.settings.categories[0] || 'أخرى', unit: 'قطعة',
    costPrice: cost, costCurrency: cur, sellPrice: sell, sellCurrency: cur,
    stock: 0, minStock: 5, barcodes: bcGuess ? [bcGuess] : [], expiryDate: ''
  };
  state.items.unshift(newItem);
  saveState();
  addItemToPurchaseModal(newItem);
  const inp = document.getElementById('purBarcodeInput');
  if (inp) inp.value = '';
  toast('✅ تم إضافة المادة وإدراجها بفاتورة الشراء');
}

function renderPurchaseModalLines() {
  const cur = document.getElementById('purCur')?.value || 'USD';
  const box = document.getElementById('purLinesBox');
  if (!box) return;
  if (!_purLines.length) {
    box.innerHTML = `<div class="text-center text-sm text-slate-400 py-4 font-bold">امسح باركود المادة أو ابحث عنها بالأعلى لإضافتها</div>`;
  } else {
    box.innerHTML = _purLines.map((l, i) => `
      <div class="p-2.5 rounded-xl bg-slate-50 border space-y-2 text-sm">
        <div class="flex items-center justify-between gap-2">
          <span class="font-black text-slate-900 flex-1 truncate">${esc(l.name)}</span>
          <button type="button" onclick="_purLines.splice(${i},1);renderPurchaseModalLines()" class="text-rose-600 font-black px-2">🗑️</button>
        </div>
        <div class="grid grid-cols-3 gap-1.5">
          <div>
            <label class="text-xs text-slate-500 font-bold">الكمية</label>
            <input type="number" step="0.001" value="${l.qty}" onchange="_purLines[${i}].qty=Math.max(0,round3(this.value));renderPurchaseModalLines()" class="soft-input num w-full py-1 text-center text-sm" />
          </div>
          <div>
            <label class="text-xs text-slate-500 font-bold">سعر الشراء</label>
            <input type="number" step="any" value="${l.unitPrice}" onchange="_purLines[${i}].unitPrice=Math.max(0,num(this.value));renderPurchaseModalLines()" class="soft-input num w-full py-1 text-center text-sm" />
          </div>
          <div>
            <label class="text-xs text-emerald-700 font-bold">سعر المبيع</label>
            <input type="number" step="any" value="${l.sellPrice}" onchange="_purLines[${i}].sellPrice=Math.max(0,num(this.value))" class="soft-input num w-full py-1 text-center text-sm border-emerald-300" />
          </div>
        </div>
      </div>
    `).join('');
  }
  const sub = _purLines.reduce((s, l) => s + num(l.qty) * num(l.unitPrice), 0);
  const dMode = document.getElementById('purDiscountMode')?.value || 'amount';
  const dVal = num(document.getElementById('purDiscountVal')?.value, 0);
  const disc = dMode === 'percent' ? sub * Math.min(100, dVal) / 100 : Math.min(sub, dVal);
  const finalTot = cur === 'USD' ? round2(sub - disc) : roundSyp(sub - disc);
  const lbl = document.getElementById('purTotalLbl');
  if (lbl) lbl.textContent = fmtMoney(finalTot, cur);
}

function savePurchaseModalInvoice() {
  if (!_purLines.length) return toast('أضف مادة واحدة على الأقل', true);
  const docType = document.getElementById('purDocType').value;
  const payMode = document.getElementById('purPayMode').value;
  const cur = document.getElementById('purCur').value;
  let partyId = document.getElementById('purPartyId').value;
  const newSupName = (document.getElementById('purNewSupplierName')?.value || '').trim();
  if (!partyId && newSupName) {
    let found = state.parties.find(p => p.name.trim().toLowerCase() === newSupName.toLowerCase());
    if (!found) {
      found = { id: uid('pty'), name: newSupName, phone: '', role: 'supplier', balanceUsd: 0, balanceSyp: 0 };
      state.parties.unshift(found);
    }
    partyId = found.id;
  }
  if (payMode === 'credit' && !partyId) return toast('اختر المورد أو اكتب اسمه للفاتورة الآجلة', true);
  const party = state.parties.find(p => p.id === partyId);

  const sub = _purLines.reduce((s, l) => s + num(l.qty) * num(l.unitPrice), 0);
  const dMode = document.getElementById('purDiscountMode')?.value || 'amount';
  const dVal = num(document.getElementById('purDiscountVal')?.value, 0);
  const discount = dMode === 'percent' ? sub * Math.min(100, dVal) / 100 : Math.min(sub, dVal);
  const total = cur === 'USD' ? round2(sub - discount) : roundSyp(sub - discount);
  const discRatio = sub > 0 ? (sub - discount) / sub : 1;
  const rate = num(state.settings.exchangeRate) || 15000;
  const nowDate = todayISO();

  _purLines.forEach(l => {
    const it = state.items.find(x => x.id === l.itemId);
    if (!it) return;
    if (docType === 'purchase') {
      const oldQty = Math.max(0, num(it.stock));
      const newQty = num(l.qty);
      const effectiveUnitCostUsd = toUsd(num(l.unitPrice) * discRatio, cur, rate);
      if (oldQty > 0 && newQty > 0) {
        const oldCostUsd = toUsd(it.costPrice, it.costCurrency, rate);
        const avgUsd = ((oldQty * oldCostUsd) + (newQty * effectiveUnitCostUsd)) / (oldQty + newQty);
        it.costPrice = convertPrice(avgUsd, 'USD', cur);
      } else {
        it.costPrice = round2(num(l.unitPrice) * discRatio);
      }
      it.costCurrency = cur;
      if (num(l.sellPrice) > 0) {
        it.sellPrice = num(l.sellPrice);
        it.sellCurrency = cur;
      }
      if (l.expiryDate) it.expiryDate = l.expiryDate;
      it.stock = round3(it.stock + newQty);
    } else {
      it.stock = round3(it.stock - num(l.qty));
    }
    state.movements.unshift({ id: uid('mov'), date: nowDate, itemId: it.id, itemName: it.name, kind: docType, qtyDelta: docType === 'purchase' ? num(l.qty) : -num(l.qty), afterStock: it.stock, note: party ? party.name : 'شراء' });
  });

  if (payMode === 'cash') {
    const sign = docType === 'purchase' ? -1 : 1;
    state.cashbox[cur] = cur === 'USD' ? round2(state.cashbox.USD + sign * total) : roundSyp(state.cashbox.SYP + sign * total);
  } else if (party) {
    const sign = docType === 'purchase' ? -1 : 1;
    if (cur === 'USD') party.balanceUsd = round2(num(party.balanceUsd) + sign * total);
    else party.balanceSyp = roundSyp(num(party.balanceSyp) + sign * total);
  }

  state.invoices.unshift({ id: uid('inv'), date: nowDate, docType, payMode, currency: cur, rate, partyId, partyName: party ? party.name : 'مورد نقدي', lines: JSON.parse(JSON.stringify(_purLines)), subtotal: sub, discountMode: dMode, discountValue: dVal, discount, finalTotal: total, cogsUsd: 0, note: '' });
  saveState();
  closeGenericModal();
  renderItemsList();
  renderFinanceTab();
  toast('✅ تم تسجيل فاتورة الشراء وتحديث المخزون والتكلفة وحساب المورد');
}

// ==================== REVERSE / CANCEL INVOICE (FULL ACCOUNTING REVERSAL) ====================
function reverseInvoice(invId) {
  const idx = state.invoices.findIndex(i => i.id === invId);
  if (idx < 0) return;
  const inv = state.invoices[idx];
  if (!confirm(`هل تريد إلغاء هذه الفاتورة وعكس أثرها من المخزون والصندوق والذمم؟`)) return;

  inv.lines.forEach(l => {
    const it = state.items.find(x => x.id === l.itemId);
    if (!it) return;
    const qty = num(l.qty);
    const delta = (inv.docType === 'sale' || inv.docType === 'purchase_return') ? qty : -qty;
    it.stock = round3(it.stock + delta);
    state.movements.unshift({
      id: uid('mov'), date: todayISO(), itemId: it.id, itemName: it.name,
      kind: 'reversal', qtyDelta: delta, afterStock: it.stock,
      note: `عكس فاتورة (${inv.partyName || 'نقدي'})`
    });
  });

  if (inv.payMode === 'cash') {
    const sign = (inv.docType === 'sale' || inv.docType === 'purchase_return') ? -1 : 1;
    state.cashbox[inv.currency] = inv.currency === 'USD'
      ? round2(state.cashbox.USD + sign * num(inv.finalTotal))
      : roundSyp(state.cashbox.SYP + sign * num(inv.finalTotal));
  } else if (inv.partyId) {
    const party = state.parties.find(p => p.id === inv.partyId);
    if (party) {
      const sign = (inv.docType === 'sale' || inv.docType === 'purchase_return') ? -1 : 1;
      if (inv.currency === 'USD') party.balanceUsd = round2(num(party.balanceUsd) + sign * num(inv.finalTotal));
      else party.balanceSyp = roundSyp(num(party.balanceSyp) + sign * num(inv.finalTotal));
    }
  }

  state.invoices.splice(idx, 1);
  saveState();
  renderReports();
  renderFinanceTab();
  renderItemsList();
  toast('✅ تم إلغاء الفاتورة وعكس الأثر المحاسبي بالكامل');
}

// ==================== SMART VOICE SALE (NOISE REDUCTION + ITEM NAME FOCUS) ====================
let _voiceCtx = null;
let _voiceStream = null;
let _voiceRecorder = null;
let _voiceChunks = [];
let _voiceRecognition = null;
let _voiceTranscript = '';
let _voiceAnimId = null;

function normalizeArabicForVoice(s) {
  return toEnDigits(String(s || ''))
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[^a-zA-Z0-9\u0600-\u06FF\s.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function parseSpokenQtyOrPrice(phrase) {
  let text = normalizeArabicForVoice(phrase);
  const wordNums = {
    'واحد': 1, 'واحدة': 1, 'حبه': 1, 'قطعه': 1, 'علبه': 1, 'كيس': 1,
    'اتنين': 2, 'اثنين': 2, 'ثنين': 2, 'حبتين': 2, 'كيلوين': 2,
    'تلاته': 3, 'ثلاثه': 3, 'تلات': 3, 'ثلاث': 3,
    'اربعه': 4, 'اربع': 4, 'خمسه': 5, 'خمس': 5,
    'سته': 6, 'ست': 6, 'سبعه': 7, 'سبع': 7,
    'تمانيه': 8, 'ثمانيه': 8, 'تسعه': 9, 'تسع': 9, 'عشره': 10, 'عشر': 10,
    'نص': 0.5, 'نصف': 0.5, 'ربع': 0.25, 'تلت': 0.333, 'ثلث': 0.333
  };

  // Detect price-based request: e.g., "ب 10000" or "بـ 15000"
  let targetPrice = null;
  const priceMatch = text.match(/(?:^|\s)ب(?:\s*)(\d+(?:\.\d+)?)/);
  if (priceMatch) {
    targetPrice = parseFloat(priceMatch[1]);
    text = text.replace(priceMatch[0], ' ');
  }

  let qty = null;
  const numMatch = text.match(/\b(\d+(?:\.\d+)?)\b/);
  if (numMatch) {
    qty = parseFloat(numMatch[1]);
    text = text.replace(numMatch[0], ' ');
  } else {
    for (const [w, v] of Object.entries(wordNums)) {
      const re = new RegExp(`(?:^|\\s)${w}(?:\\s|$)`);
      if (re.test(text)) {
        qty = v;
        text = text.replace(re, ' ');
        break;
      }
    }
  }

  const stopWords = ['اعطيني', 'عطيني', 'بدي', 'حطلي', 'سجل', 'ضيف', 'اضف', 'كيلو', 'غرام', 'جرام', 'ليره', 'سوري', 'دولار', 'لو', 'سمحت', 'كمان', 'من', 'على', 'في'];
  const cleanTokens = text.split(' ').filter(t => t && !stopWords.includes(t));
  return { qty: qty || 1, targetPrice, itemQuery: cleanTokens.join(' ') };
}

function matchVoiceTranscriptToItems(transcript) {
  const parts = String(transcript || '')
    .split(/[,،\n]+|\s+و\s+|\s+كمان\s+/)
    .map(p => p.trim())
    .filter(Boolean);

  const added = [];
  const cart = getActiveCart();

  parts.forEach(part => {
    const { qty, targetPrice, itemQuery } = parseSpokenQtyOrPrice(part);
    if (!itemQuery) return;
    const qTokens = itemQuery.split(' ').filter(Boolean);

    let bestItem = null;
    let bestScore = 0;
    state.items.forEach(it => {
      const normName = normalizeArabicForVoice(it.name);
      if (normName === itemQuery) { bestItem = it; bestScore = 100; return; }
      let score = 0;
      if (normName.includes(itemQuery)) score += 60;
      qTokens.forEach(tk => {
        if (tk.length >= 2 && normName.includes(tk)) score += 25;
      });
      if (score > bestScore) { bestScore = score; bestItem = it; }
    });

    if (bestItem && bestScore >= 25) {
      const unitPrice = convertPrice(bestItem.sellPrice, bestItem.sellCurrency, cart.currency);
      let finalQty = qty;
      if (targetPrice && unitPrice > 0) {
        finalQty = round3(targetPrice / unitPrice);
      }
      const existing = cart.lines.find(l => l.itemId === bestItem.id);
      if (existing) existing.qty = round3(existing.qty + finalQty);
      else cart.lines.push({ itemId: bestItem.id, name: bestItem.name, qty: finalQty, unitPrice });
      added.push(`${bestItem.name} (${finalQty})`);
    }
  });

  if (added.length) {
    renderPosLines();
    toast('🎤 تم إضافة: ' + added.join(' • '));
  }
  return added;
}

function openVoiceSaleModal() {
  _voiceTranscript = '';
  _voiceChunks = [];
  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-black text-lg text-indigo-950">🎤 بيع بالصوت الذكي (عزل الضجيج)</h3>
        <button onclick="stopSmartVoiceSale(true)" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
      </div>
      <div class="p-3 rounded-2xl bg-indigo-50 border border-indigo-200 text-sm font-bold text-indigo-950 space-y-1">
        <div>🎙️ تكلّم بوضوح بأسماء المواد والكميات أو المبالغ، مثلاً:</div>
        <div class="text-indigo-700">"٢ كيلو سكر، علبة زيت، بـ ١٠ آلاف جبنة"</div>
        <div class="text-xs text-slate-600">يتم تطبيق فلتر عزل الضجيج (120Hz–3800Hz) والتركيز على أسماء المواد تلقائياً.</div>
      </div>
      <div class="w-full h-3 bg-slate-200 rounded-full overflow-hidden">
        <div id="voiceMeterBar" class="h-full bg-emerald-500 transition-all duration-75" style="width:0%"></div>
      </div>
      <textarea id="voiceTranscriptBox" rows="3" placeholder="سيظهر النص الملتقط هنا... أو يمكنك تعديله يدوياً" class="soft-input w-full text-base"></textarea>
      <div class="grid grid-cols-2 gap-2">
        <button id="voiceStopBtn" onclick="stopSmartVoiceSale(false)" class="py-3 rounded-xl bg-rose-600 text-white font-black text-base">⏹️ إيقاف ومعالجة</button>
        <button onclick="applyVoiceTextManual()" class="py-3 rounded-xl bg-emerald-700 text-white font-black text-base">✅ إضافة للفاتورة</button>
      </div>
    </div>
  `);
  startSmartVoiceCapture();
}

async function startSmartVoiceCapture() {
  try {
    _voiceStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
    });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    _voiceCtx = new AudioCtx();
    const src = _voiceCtx.createMediaStreamSource(_voiceStream);

    // Bandpass noise reduction for human voice (120Hz - 3800Hz) + Compressor
    const hp = _voiceCtx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 120;
    const lp = _voiceCtx.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 3800;
    const comp = _voiceCtx.createDynamicsCompressor();
    const analyser = _voiceCtx.createAnalyser();
    analyser.fftSize = 256;
    const dest = _voiceCtx.createMediaStreamDestination();

    src.connect(hp);
    hp.connect(lp);
    lp.connect(comp);
    comp.connect(analyser);
    comp.connect(dest);

    const buf = new Uint8Array(analyser.frequencyBinCount);
    const tick = () => {
      if (!_voiceCtx) return;
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      const rms = Math.min(100, Math.round(Math.sqrt(sum / buf.length) * 320));
      const bar = document.getElementById('voiceMeterBar');
      if (bar) bar.style.width = rms + '%';
      _voiceAnimId = requestAnimationFrame(tick);
    };
    tick();

    if (window.MediaRecorder) {
      _voiceRecorder = new MediaRecorder(dest.stream);
      _voiceRecorder.ondataavailable = e => { if (e.data && e.data.size > 0) _voiceChunks.push(e.data); };
      _voiceRecorder.start();
    }

    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR) {
      _voiceRecognition = new SR();
      _voiceRecognition.lang = 'ar-SY';
      _voiceRecognition.continuous = true;
      _voiceRecognition.interimResults = true;
      _voiceRecognition.onresult = (e) => {
        let full = '';
        for (let i = 0; i < e.results.length; i++) full += e.results[i][0].transcript + ' ';
        _voiceTranscript = full.trim();
        const box = document.getElementById('voiceTranscriptBox');
        if (box) box.value = _voiceTranscript;
      };
      _voiceRecognition.onerror = () => {};
      _voiceRecognition.start();
    }
  } catch (err) {
    toast('تعذر فتح الميكروفون — يمكنك كتابة المواد في المربع', true);
  }
}

async function stopSmartVoiceSale(cancelOnly) {
  if (_voiceAnimId) { cancelAnimationFrame(_voiceAnimId); _voiceAnimId = null; }
  try { if (_voiceRecognition) _voiceRecognition.stop(); } catch (_) {}
  try {
    if (_voiceRecorder && _voiceRecorder.state !== 'inactive') {
      await new Promise(res => { _voiceRecorder.onstop = res; _voiceRecorder.stop(); });
    }
  } catch (_) {}
  try { if (_voiceStream) _voiceStream.getTracks().forEach(t => t.stop()); } catch (_) {}
  try { if (_voiceCtx) _voiceCtx.close(); } catch (_) {}
  _voiceStream = null; _voiceCtx = null; _voiceRecognition = null;

  if (cancelOnly) { closeGenericModal(); return; }

  const box = document.getElementById('voiceTranscriptBox');
  const txt = (box?.value || _voiceTranscript || '').trim();
  if (txt) {
    const added = matchVoiceTranscriptToItems(txt);
    if (added.length) { closeGenericModal(); return; }
  }

  // Fallback to Gemini Audio AI if audio recorded and local speech didn't match
  if (_voiceChunks.length) {
    toast('🤖 جاري عزل الضجيج واستخراج المواد بالذكاء الاصطناعي...');
    const blob = new Blob(_voiceChunks, { type: _voiceChunks[0].type || 'audio/webm' });
    const b64 = await new Promise(res => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result).split(',')[1] || '');
      fr.readAsDataURL(blob);
    });
    const itemNames = state.items.slice(0, 120).map(i => i.name).join('، ');
    try {
      const resp = await fetch(`${WORKER_URL}/api/public/gemini`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-3.5-flash-lite',
          contents: [{
            parts: [
              { text: `استخرج من الصوت فقط أسماء المواد والكميات أو المبالغ (مثل: 2 سكر، بـ 10000 جبنة) وتجاهل الضجيج. قائمة المواد المتوفرة: ${itemNames}. أعد سطراً واحداً مفصولاً بفاصلة.` },
              { inlineData: { mimeType: blob.type || 'audio/webm', data: b64 } }
            ]
          }]
        })
      });
      const data = await resp.json();
      const aiText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      if (aiText && box) box.value = aiText;
      if (aiText) {
        const added = matchVoiceTranscriptToItems(aiText);
        if (added.length) { closeGenericModal(); return; }
      }
    } catch (_) {}
  }
  toast('لم يتم التعرف على مادة مطابقة — عدّل النص يدوياً واضغط إضافة', true);
}

function applyVoiceTextManual() {
  const txt = (document.getElementById('voiceTranscriptBox')?.value || '').trim();
  if (!txt) return toast('أدخل أو سجّل أسماء المواد أولاً', true);
  const added = matchVoiceTranscriptToItems(txt);
  if (added.length) closeGenericModal();
  else toast('لم تطابق أي مادة في المستودع — تأكد من الأسماء', true);
}


// ==================== SPOILAGE / PERSONAL WITHDRAWAL ====================
function openSpoilageModal() {
  if (!state.items.length) return toast('لا توجد أصناف مسجلة', true);
  openGenericModal(`
    <div class="space-y-3">
      <div class="flex items-center justify-between border-b pb-2">
        <h3 class="font-black text-lg text-rose-900">🗑️ تسجيل إتلاف / هدر / مسحوبات</h3>
        <button onclick="closeGenericModal()" class="w-8 h-8 rounded-full bg-slate-100 font-bold">✕</button>
      </div>
      <select id="spItemId" class="soft-input w-full text-base">
        ${state.items.map(it => `<option value="${it.id}">${esc(it.name)} (المتوفر: ${it.stock} ${esc(it.unit)})</option>`).join('')}
      </select>
      <div class="grid grid-cols-2 gap-2">
        <input id="spQty" type="number" step="0.001" placeholder="الكمية / الوزن" class="soft-input num w-full" />
        <select id="spKind" class="soft-input w-full">
          <option value="spoilage">تالف / منتهي الصلاحية</option>
          <option value="withdrawal">مسحوبات شخصية</option>
        </select>
      </div>
      <input id="spNote" type="text" placeholder="السبب / ملاحظة" class="soft-input w-full" />
      <button onclick="saveSpoilage()" class="w-full py-3 rounded-xl bg-rose-700 text-white font-black">✅ خصم من المخزون وتسجيل الخسارة</button>
    </div>
  `);
}

function saveSpoilage() {
  const it = state.items.find(x => x.id === document.getElementById('spItemId')?.value);
  const qty = num(document.getElementById('spQty')?.value, 0);
  const kind = document.getElementById('spKind')?.value || 'spoilage';
  if (!it || qty <= 0) return toast('أدخل كمية صحيحة', true);
  it.stock = round3(it.stock - qty);
  const lossUsd = round2(qty * toUsd(it.costPrice, it.costCurrency));
  state.movements.unshift({
    id: uid('mov'), date: todayISO(), itemId: it.id, itemName: it.name,
    kind: 'spoilage', qtyDelta: -qty, valueDeltaUsd: -lossUsd, afterStock: it.stock,
    note: `${kind === 'withdrawal' ? 'مسحوبات شخصية' : 'تالف/هدر'} ${document.getElementById('spNote')?.value || ''}`.trim()
  });
  saveState();
  closeGenericModal();
  renderItemsList();
  toast('✅ تم خصم الكمية من المخزون وتسجيلها محاسبياً');
}

// ==================== SHARE PARTY STATEMENT (WHATSAPP / TEXT) ====================
async function sharePartyStatement(partyId) {
  const p = state.parties.find(x => x.id === partyId);
  if (!p) return;
  const txt = [
    `📑 كشف حساب: ${p.name}`,
    `🏪 ${state.settings.shopName || 'المحاسب برو — ماركت'}`,
    `📅 التاريخ: ${todayISO()}`,
    `💵 الرصيد بالدولار: ${fmtMoney(p.balanceUsd, 'USD')} ${p.balanceUsd > 0 ? '(لنا)' : p.balanceUsd < 0 ? '(علينا)' : ''}`,
    `💷 الرصيد بالليرة: ${fmtMoney(p.balanceSyp, 'SYP')} ${p.balanceSyp > 0 ? '(لنا)' : p.balanceSyp < 0 ? '(علينا)' : ''}`,
  ].join('\n');

  if (navigator.share) {
    await navigator.share({ title: `كشف حساب ${p.name}`, text: txt }).catch(() => {});
  } else {
    window.open(`https://wa.me/?text=${encodeURIComponent(txt)}`, '_blank');
  }
}
