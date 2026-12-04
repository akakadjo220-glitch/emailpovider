/**
 * E-mail « billet » Babipass (achat et transfert) : une seule mise en page.
 * Tableaux et styles en ligne (Gmail, Outlook), QR centré sur fond blanc.
 */
const SITE_URL = 'https://babipass.com';

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const row = (label, value) => value ? `
  <tr>
    <td style="padding:6px 0;color:#64748b;font-size:13px;width:110px;vertical-align:top">${label}</td>
    <td style="padding:6px 0;color:#0f172a;font-size:14px;font-weight:600">${esc(value)}</td>
  </tr>` : '';

// Au-delà, l'e-mail renvoie vers « Mes billets » (un e-mail de 50 QR serait trop lourd).
const MAX_QR_PER_EMAIL = 10;

const qrBlock = (t, i, total) => `
   <tr><td align="center" style="padding:24px 28px 8px${i > 0 ? ';border-top:1px dashed #e2e8f0' : ''}">
     ${total > 1 ? `<p style="margin:0 0 10px;font-size:14px;font-weight:800;color:#ea580c;text-align:center">Billet ${i + 1} sur ${total}</p>` : ''}
     <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px">
       <tr><td align="center" style="padding:16px">
         <img src="${esc(t.qrUrl)}" width="240" height="240" alt="QR code du billet" style="display:block;width:240px;height:240px;border:0;margin:0 auto">
       </td></tr>
     </table>
     <p style="margin:10px 0 0;font-size:14px;color:#0f172a;font-weight:700;text-align:center">${esc([t.ticketType, t.holder].filter(Boolean).join(' · '))}</p>
     <p style="margin:4px 0 0;font-family:'Courier New',monospace;font-size:12px;color:#64748b;text-align:center">Réf. ${esc(t.ticketRef)}</p>
   </td></tr>`;

/**
 * @param {object} p
 * @param {string} p.greetingName  prénom affiché après « Bonjour »
 * @param {string} p.intro         phrase d'introduction (texte brut)
 * @param {string} p.eventTitle
 * @param {string} p.eventDate     date déjà formatée
 * @param {string} [p.location]
 * @param {{ticketType?: string, holder?: string, ticketRef: string, qrUrl: string}[]} p.tickets
 */
function ticketEmailHtml(p) {
    const total = p.tickets.length;
    const shown = p.tickets.slice(0, MAX_QR_PER_EMAIL);
    return `<!DOCTYPE html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Vos billets Babipass</title></head>
<body style="margin:0;padding:0;background:#f1f5f9">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 12px">
 <tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;font-family:Arial,Helvetica,sans-serif">
   <tr><td align="center" style="background:#ea580c;background-image:linear-gradient(135deg,#ea580c,#f59e0b);padding:24px 20px">
     <div style="color:#ffffff;font-size:22px;font-weight:800;letter-spacing:.5px">Babipass</div>
     <div style="color:#ffedd5;font-size:13px;margin-top:4px">Votre billet électronique</div>
   </td></tr>
   <tr><td style="padding:28px 28px 8px">
     <p style="margin:0 0 8px;font-size:17px;color:#0f172a;font-weight:700">Bonjour ${esc(p.greetingName || '')} 👋</p>
     <p style="margin:0;font-size:15px;line-height:1.5;color:#334155">${esc(p.intro)}</p>
   </td></tr>
   <tr><td style="padding:16px 28px 0">
     <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px">
       <tr><td colspan="2" style="padding:0 0 8px;font-size:18px;font-weight:800;color:#0f172a">${esc(p.eventTitle)}</td></tr>
       ${row('Date', p.eventDate)}
       ${row('Lieu', p.location)}
       ${row('Billets', total > 1 ? `${total} billets` : '')}
     </table>
   </td></tr>
   ${shown.map((t, i) => qrBlock(t, i, total)).join('')}
   ${total > shown.length ? `<tr><td align="center" style="padding:16px 28px 0"><p style="margin:0;font-size:14px;color:#0f172a;font-weight:700;text-align:center">+ ${total - shown.length} autre(s) billet(s) à retrouver dans « Mes billets ».</p></td></tr>` : ''}
   <tr><td align="center" style="padding:16px 28px 4px">
     <p style="margin:0;font-size:14px;color:#334155;text-align:center">Présentez ${total > 1 ? 'chaque QR code' : 'ce QR code'} à l'entrée, sur votre téléphone ou imprimé.<br>Un QR n'est valable qu'une seule fois : ne le partagez pas.</p>
   </td></tr>
   <tr><td align="center" style="padding:20px 28px 28px">
     <a href="${SITE_URL}/tickets" style="display:inline-block;background:#ea580c;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 26px;border-radius:10px">Voir mes billets</a>
     <p style="margin:12px 0 0;font-size:12px;color:#94a3b8;text-align:center">Dans « Mes billets », retrouvez vos billets hors connexion, en PDF, et transférez-les à un proche.</p>
   </td></tr>
   <tr><td align="center" style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:16px 20px">
     <p style="margin:0;font-size:12px;color:#94a3b8;text-align:center">Babipass · billetterie en ligne · <a href="${SITE_URL}" style="color:#ea580c;text-decoration:none">babipass.com</a></p>
   </td></tr>
  </table>
 </td></tr>
</table>
</body></html>`;
}

const firstName = name => String(name || '').trim().split(/\s+/)[0] || '';

module.exports = { ticketEmailHtml, firstName };
