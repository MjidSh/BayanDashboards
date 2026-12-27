// بيان: إرسال ملخص كل تقرير جديد مرة واحدة فقط (ملف واحد).
// يشغّله GitHub Actions كل 5 دقائق تقريباً. الدليل الكامل في رسالة الإعداد.
import { initializeApp, cert } from 'firebase-admin/app';
import { getDatabase } from 'firebase-admin/database';
import nodemailer from 'nodemailer';
import { pathToFileURL } from 'node:url';

// ===================== الملخص =====================
// يحوّل بيانات تقرير محفوظ في منصة بيان إلى رسالة نصية مختصرة جاهزة لواتساب.
// المعادلات منقولة من صفحات المنصة نفسها (index.html) حتى تطابق الأرقام ما يظهر في اللوحة.

const M = 1e6;
const sum = (a) => a.reduce((x, y) => x + (Number(y) || 0), 0);
const mil = (x) => (x / M).toLocaleString('en-US', { maximumFractionDigits: 1 });
const mil0 = (x) => Number(x).toLocaleString('en-US', { maximumFractionDigits: 1 }); // قيم بالمليون أصلاً
const pc = (x) => (Number.isFinite(x) ? (x * 100).toFixed(1) + '٪' : '—');
const signed = (x) => (x >= 0 ? '+' : '−') + mil0(Math.abs(x));
const dot = (p) => (!Number.isFinite(p) ? '⚪' : p >= 1 ? '🟢' : p >= 0.9 ? '🟡' : '🔴');
const fmtDate = (k) => {
  const q = String(k).split('-');
  return q.length === 3 ? `${q[2]}/${q[1]}/${q[0]}` : String(k);
};

const TITLES = { collection: 'التحصيل', revenue: 'الإيراد', debt: 'المديونية' };
const HASH = { collection: '#collection', revenue: '#revenue', debt: '#debt' };

function collection(d) {
  const days = Number(d.days) || 0, k = days / 365;
  const R = (d.R || []).map((r) => {
    const tot = sum(r.c || []), ann = (Number(r.pAT) || 0) * M || 1;
    return { n: r.n, tot, ann, td: ann * k, y25: Number(r.y25) || 0 };
  });
  const tot = sum(R.map((r) => r.tot)), ann = sum(R.map((r) => r.ann)), td = ann * k;
  const y25 = sum(R.map((r) => r.y25)), p = tot / td, gap = tot - td;
  const lines = [
    `الإجمالي: *${mil(tot)} م* ${dot(p)} ${pc(p)} من مستهدف اليوم`,
    `${gap >= 0 ? 'أعلى' : 'أقل'} من مستهدف اليوم بـ ${mil(Math.abs(gap))} م`,
    `المتحقق من المستهدف السنوي: ${pc(tot / ann)} (السنوي ${mil(ann)} م)`,
  ];
  if (y25) lines.push(`النمو عن 2025: ${pc(tot / y25 - 1)}`);
  lines.push('', '*المناطق (من مستهدف اليوم):*');
  R.forEach((r) => lines.push(`${dot(r.tot / r.td)} ${r.n}: ${pc(r.tot / r.td)} · ${mil(r.tot)} م`));
  return { lines, days };
}

function revenue(d) {
  const days = Number(d.days) || 0, k = days / 365;
  const RG = d.RG || [];
  const tot = sum(RG.map((r) => r.v)), A = sum(RG.map((r) => r.at)), td = A * k;
  const p = tot / td, gap = tot - td;
  const lines = [
    `الإجمالي: *${mil(tot)} م* ${dot(p)} ${pc(p)} من مستهدف اليوم`,
    `${gap >= 0 ? 'أعلى' : 'أقل'} من مستهدف اليوم بـ ${mil(Math.abs(gap))} م`,
    `المتحقق من المستهدف السنوي: ${pc(tot / A)} (السنوي ${mil(A)} م)`,
  ];
  if (days) lines.push(`المتوقع بنهاية السنة: ${mil((tot / days) * 365)} م`);
  lines.push('', '*المناطق (من مستهدف اليوم):*');
  RG.forEach((r) => {
    const q = r.v / (r.at * k);
    lines.push(`${dot(q)} ${r.n}: ${pc(q)} · ${mil(r.v)} م`);
  });
  return { lines, days };
}

function debt(d) {
  const T = d.total || { b: 0, c: 0, o: 0 };
  const ch = T.c - T.b;
  // في المديونية: الانخفاض جيد، فالأخضر عند النقص عن بداية العام
  const ddot = (x) => (x <= 0 ? '🟢' : '🔴');
  const lines = [
    `المديونية الحالية: *${mil0(T.c)} م* ${ddot(ch)} ${signed(ch)} م (${pc(T.b ? ch / T.b : NaN)}) عن بداية العام`,
    `مديونية بداية العام: ${mil0(T.b)} م`,
    `90 يوماً فأكثر: ${mil0(T.o)} م (${pc(T.c ? T.o / T.c : NaN)})`,
    '', '*المناطق (التغير عن بداية العام):*',
  ];
  (d.regions || []).forEach((r) => {
    const x = r.c - r.b;
    lines.push(`${ddot(x)} ${r.n}: ${mil0(r.c)} م · ${signed(x)} م`);
  });
  return { lines, date: d.date };
}

const BUILDERS = { collection, revenue, debt };

/**
 * @param {'collection'|'revenue'|'debt'} ns
 * @param {{key:string,name?:string,by?:string,data:any}} entry
 * @param {{platformUrl?:string, isUpdate?:boolean}} opts
 */
function buildMessage(ns, entry, opts = {}) {
  const b = BUILDERS[ns];
  if (!b) throw new Error('نوع تقرير غير معروف: ' + ns);
  const { lines } = b(entry.data || {});
  const head = `📊 *تقرير ${TITLES[ns]}* · ${fmtDate(entry.key)}${opts.isUpdate ? ' (نسخة محدّثة)' : ''}`;
  const foot = [];
  const meta = [entry.by && `رفعه: ${entry.by}`, entry.name && `الملف: ${entry.name}`].filter(Boolean).join(' · ');
  if (meta) foot.push(meta);
  if (opts.platformUrl) foot.push(`التفاصيل: ${opts.platformUrl.replace(/\/+$/, '/')}${HASH[ns]}`);
  return [head, '', ...lines, ...(foot.length ? ['', ...foot] : [])].join('\n');
}

// ===================== الإرسال =====================
// قنوات الإرسال. القناة تُختار بالمتغير NOTIFY_CHANNEL:
//   dry-run   : تجربة بلا إرسال، ويسجّل اسم التقرير فقط دون أرقامه
//   email     : يرسل لك إيميلاً فيه الملخص وزر «إرسال لقروب واتساب» يفتح واتساب والرسالة مكتوبة
//   whatsapp-http : يرسل الرسالة مباشرة لقروب واتساب عبر بوابة HTTP خارجية (غير رسمية)

const need = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`المتغير ${name} غير موجود في أسرار GitHub`);
  return v;
};

// سجلات GitHub Actions في المستودع العام يقرؤها أي أحد، فلا نطبع أرقام التقرير فيها.
async function dryRun(text, subject) {
  console.log(`(تجربة) كانت ستُرسل رسالة «${subject}» بطول ${text.length} حرفاً. لم يُرسل شيء.`);
}

let mailer = null;
async function email(text, subject) {
  if (!mailer) {
    mailer = nodemailer.createTransport({
      host: need('SMTP_HOST'),
      port: Number(process.env.SMTP_PORT || 465),
      secure: String(process.env.SMTP_PORT || 465) === '465',
      auth: { user: need('SMTP_USER'), pass: need('SMTP_PASS') },
    });
  }
  const share = 'https://wa.me/?text=' + encodeURIComponent(text);
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;font-size:15px;line-height:1.8">
<p><a href="${share}" style="display:inline-block;background:#1fa855;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px">إرسال لقروب واتساب</a></p>
<p style="color:#666;font-size:13px">افتح الإيميل من جوالك واضغط الزر، يفتح واتساب والرسالة مكتوبة، اختر القروب وأرسل.</p>
<pre style="white-space:pre-wrap;font-family:inherit;background:#f4f8fb;border-radius:10px;padding:12px">${esc(text)}</pre>
</div>`;
  const body = `${text}\n\nلإرسالها لقروب واتساب: افتح الرابط التالي من جوالك واختر القروب\n${share}\n`;
  await mailer.sendMail({ from: need('SMTP_USER'), to: need('NOTIFY_EMAIL_TO'), subject, text: body, html });
}

// بوابة HTTP عامة: ترسل POST بصيغة {chatId, message}، وهي الصيغة الشائعة في بوابات الواتساب.
// غيّر body أدناه إن كانت بوابتك تطلب أسماء حقول أخرى.
async function whatsappHttp(text) {
  const res = await fetch(need('WHATSAPP_API_URL'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(process.env.WHATSAPP_API_TOKEN ? { Authorization: 'Bearer ' + process.env.WHATSAPP_API_TOKEN } : {}),
    },
    body: JSON.stringify({ chatId: need('WHATSAPP_GROUP_ID'), message: text }),
  });
  if (!res.ok) throw new Error(`بوابة واتساب ردّت بالرمز ${res.status}`);
}

// بدون اختيار صريح: إذا أضفت كلمة مرور الإيميل يرسل بالإيميل، وإلا تجربة فقط
const channel = () => process.env.NOTIFY_CHANNEL || (process.env.SMTP_PASS ? 'email' : 'dry-run');
const CHANNELS = { 'dry-run': dryRun, email, 'whatsapp-http': whatsappHttp };
const REQUIRED = {
  'dry-run': [],
  email: ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'NOTIFY_EMAIL_TO'],
  'whatsapp-http': ['WHATSAPP_API_URL', 'WHATSAPP_GROUP_ID'],
};

// يتحقق من الإعداد قبل أي حجز، حتى لا يُعلَّم تقرير كفاشل بسبب سر ناقص
function checkConfig() {
  const ch = channel();
  if (!CHANNELS[ch]) throw new Error('قناة غير معروفة: ' + ch);
  const missing = REQUIRED[ch].filter((n) => !process.env[n]);
  if (missing.length) throw new Error(`القناة ${ch} تحتاج هذه الأسرار: ${missing.join('، ')}`);
  return ch;
}

async function send(text, subject) {
  const ch = channel();
  const fn = CHANNELS[ch];
  if (!fn) throw new Error('قناة غير معروفة: ' + ch);
  await fn(text, subject);
  return ch;
}

// ===================== المراقبة ومنع التكرار =====================
// منطق المراقبة والإرسال، منفصل عن Firebase حتى يمكن اختباره.
//
// منع التكرار:
//  - قبل الإرسال يحجز السكربت التقرير بعملية transaction في المسار
//    /bayan/<رمز الفريق>/_notify/<النوع>/<التاريخ>، فلا يرسله تشغيلان معاً.
//  - الإرسال «مرة واحدة على الأكثر»: إذا فشل الإرسال لا يعيد المحاولة تلقائياً
//    (حتى لا تتكرر رسالة ربما وصلت)، بل يسجّل الفشل ويُفشل التشغيل فيصلك تنبيه من GitHub.
//  - أول تشغيل يعلّم كل التقارير الموجودة كمرسلة دون إرسالها، حتى لا يمتلئ القروب بالقديم.

const NS = ['collection', 'revenue', 'debt'];

/**
 * @param root  مرجع /bayan/<رمز الفريق> (firebase-admin Reference أو بديل للاختبار)
 * @param opts  {send, platformUrl, only, resendOnUpdate, sendExisting, log}
 */
async function run(root, opts) {
  const { send, platformUrl, only = NS, resendOnUpdate = true, sendExisting = false, log = console } = opts;
  const marks = root.child('_notify');
  const init = (await marks.child('_init').get()).val();
  const baseline = !init && !sendExisting;
  let sent = 0, skipped = 0, marked = 0;
  const failures = [];

  for (const ns of NS.filter((n) => only.includes(n))) {
    const all = (await root.child(ns).get()).val() || {};
    const entries = Object.values(all).filter((e) => e && e.key && e.data).sort((a, b) => (a.key < b.key ? -1 : 1));

    for (const e of entries) {
      const saved = Number(e.saved) || 0;
      const ref = marks.child(ns).child(e.key);
      let prev = null;
      const tx = await ref.transaction((cur) => {
        prev = null;
        if (cur && Number(cur.saved) >= saved) return; // أُرسل أو حُجز من قبل
        if (cur && !resendOnUpdate) return;
        prev = cur || null;
        return { saved, status: baseline ? 'baseline' : 'sending', at: Date.now() };
      });
      if (!tx.committed) { skipped++; continue; }
      if (baseline) { marked++; continue; }

      const text = buildMessage(ns, e, { platformUrl, isUpdate: !!prev });
      try {
        const ch = await send(text, `بيان · تقرير ${TITLES[ns]} · ${e.key}`);
        await ref.update({ status: 'sent', channel: ch, sentAt: Date.now() });
        sent++;
        log.log(`✓ أُرسل ${ns} ${e.key}`);
      } catch (err) {
        await ref.update({ status: 'failed', error: String(err.message || err).slice(0, 300) });
        failures.push(`${ns} ${e.key}: ${err.message || err}`);
      }
    }
  }

  if (!init) await marks.child('_init').set({ at: Date.now(), baseline });
  log.log(baseline
    ? `أول تشغيل: عُلّم ${marked} تقريراً موجوداً كمرسل دون إرساله. أي تقرير يُرفع بعد الآن يُرسل.`
    : `انتهى: أُرسل ${sent}، وتُخطّي ${skipped} سبق إرسالها.`);
  if (failures.length) {
    log.error('تعذّر إرسال:\n' + failures.join('\n') +
      '\nلن يُعاد إرسالها تلقائياً. لإعادة تقرير: احذف علامته من _notify في Firebase ثم شغّل يدوياً.');
  }
  return { baseline, sent, skipped, marked, failures };
}

export { run, buildMessage, checkConfig };

// ===================== التشغيل =====================
async function main() {
  const env = (n, d) => process.env[n] || d;
  const bool = (n, d) => String(env(n, d)).toLowerCase() === 'true';
  const DB_URL = env('FIREBASE_DB_URL'), CODE = env('BAYAN_TEAM_CODE');
  // قبل إضافة الأسرار ينتهي التشغيل بهدوء، حتى لا تصلك تنبيهات فشل كل 5 دقائق
  if (!DB_URL || !CODE || !process.env.FIREBASE_SERVICE_ACCOUNT) {
    console.log('لم يكتمل الإعداد بعد: أضف السرين FIREBASE_SERVICE_ACCOUNT و BAYAN_TEAM_CODE. لم يُفعل شيء.');
    return 0;
  }
  console.log('قناة الإرسال: ' + checkConfig());
  initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)), databaseURL: DB_URL });
  const root = getDatabase().ref('bayan').child(CODE);
  const r = await run(root, {
    send,
    platformUrl: env('PLATFORM_URL', 'https://mjidsh.github.io/BayanDashboards/'),
    only: env('NOTIFY_REPORTS', 'collection,revenue,debt').split(',').map((s) => s.trim()).filter(Boolean),
    resendOnUpdate: bool('RESEND_ON_UPDATE', 'true'),
    sendExisting: bool('SEND_EXISTING_ON_FIRST_RUN', 'false'),
  });
  return r.failures.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().then((c) => process.exit(c)).catch((e) => { console.error(e.message || e); process.exit(1); });
}
