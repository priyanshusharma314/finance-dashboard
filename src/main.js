import './style.css';

const accounts = [
  { icon: 'H', cls: 'hdfc', name: 'HDFC Bank', detail: 'Savings · •••• 2048', value: '₹1,86,420', type: 'bank' },
  { icon: 'I', cls: 'icici', name: 'ICICI Bank', detail: 'Savings · •••• 7341', value: '₹1,24,380', type: 'bank' },
  { icon: 'A', cls: 'amex', name: 'American Express', detail: 'Credit card · •••• 1005', value: '−₹1,62,400', type: 'card' },
  { icon: 'H', cls: 'hdfc', name: 'HDFC Regalia', detail: 'Credit card · •••• 1288', value: '−₹67,500', type: 'card' }
];
const transactions = [
  { icon: '☕', name: 'Blue Tokai Coffee', meta: 'Today · Food & dining', value: '−₹480' },
  { icon: '↗', name: 'Salary credit', meta: 'Yesterday · HDFC Bank', value: '+₹1,85,000', positive: true },
  { icon: '▧', name: 'Amazon Pay', meta: 'Yesterday · Shopping', value: '−₹1,249' },
  { icon: '◉', name: 'SIP — UTI Nifty 50', meta: '02 Dec · Investment', value: '−₹10,000' }
];
const rupee = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const $ = (s) => document.querySelector(s);

function render() {
  $('#accountsList').innerHTML = accounts.map(a => `<div class="account-row"><span class="bank-icon ${a.cls}">${a.icon}</span><span class="account-name"><b>${a.name}</b><small>${a.detail}</small></span><strong class="${a.type === 'card' ? 'negative' : ''}">${a.value}</strong></div>`).join('');
  $('#transactionsList').innerHTML = transactions.map(t => `<div class="transaction-row"><span class="transaction-icon">${t.icon}</span><span><b>${t.name}</b><small>${t.meta}</small></span><strong class="${t.positive ? 'positive' : ''}">${t.value}</strong></div>`).join('');
  const values = [24, 42, 35, 55, 47, 70, 61, 84, 73, 92, 88, 100];
  $('#spendChart').innerHTML = values.map((v, i) => `<div class="bar-wrap"><span class="bar ${i === 11 ? 'current' : ''}" style="height:${v}%"></span>${i % 2 ? '' : `<small>${i + 1}</small>`}</div>`).join('');
}
function toast(message) { const el = $('#toast'); el.textContent = message; el.classList.add('show'); setTimeout(() => el.classList.remove('show'), 3200); }
function openConnect() { $('#connectDialog').showModal(); }
function openDigest() { $('#emailDialog').showModal(); }
function openAaInfo() { $('#connectDialog').close(); $('#aaDialog').showModal(); }

render();
$('#connectBtn').addEventListener('click', openConnect);
$('#settingsBtn').addEventListener('click', openConnect);
$('#emailSettingsBtn').addEventListener('click', openDigest);
$('#aaConnectBtn').addEventListener('click', openAaInfo);
document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
$('#themeBtn').addEventListener('click', () => { document.body.classList.toggle('night'); toast(document.body.classList.contains('night') ? 'Night mode on' : 'Day mode on'); });
$('#refreshBtn').addEventListener('click', (e) => { e.currentTarget.classList.add('spinning'); setTimeout(() => { e.currentTarget.classList.remove('spinning'); toast('Data refreshed — last sync just now'); }, 800); });
$('#reportBtn').addEventListener('click', openDigest);
$('#saveDigestBtn').addEventListener('click', () => { const email = $('#digestEmail').value; if (!email.includes('@')) return toast('Enter the address that should receive your digest.'); $('#emailDialog').close(); toast(`Digest saved for ${$('#digestTime').value}. Add server email credentials to activate.`); });
$('.nav-links').addEventListener('click', (e) => { const btn = e.target.closest('button'); if (!btn) return; document.querySelectorAll('.nav-link').forEach(b => b.classList.remove('active')); btn.classList.add('active'); toast(`${btn.dataset.view} view is coming next — overview remains your daily pulse.`); });
$('#importBtn').addEventListener('click', () => $('#fileInput').click());
$('#useImportBtn').addEventListener('click', () => { $('#aaDialog').close(); $('#connectDialog').showModal(); });
$('#fileInput').addEventListener('change', (e) => { const file = e.target.files[0]; if (!file) return; $('#connectDialog').close(); toast(`${file.name} imported locally. Map columns in the full connector flow.`); });
