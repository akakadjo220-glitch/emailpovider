// API WhatsApp officielle de Meta (Cloud API).
// Le jeton et l'identifiant du numéro restent dans l'environnement (Coolify), jamais en base.
// Hors des 24 h qui suivent un message du client, Meta n'accepte que des modèles approuvés :
// chaque message mis en file indique donc son modèle (template) et ses variables (params).
const GRAPH_URL = 'https://graph.facebook.com/v23.0';
const LANG = 'fr';

function config() {
    const token = process.env.META_WA_TOKEN;
    const phoneId = process.env.META_WA_PHONE_ID;
    if (!token || !phoneId) throw new Error('META_WA_TOKEN ou META_WA_PHONE_ID manquant.');
    return { token, phoneId };
}

async function post(body) {
    const { token, phoneId } = config();
    const res = await fetch(`${GRAPH_URL}/${phoneId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Meta WhatsApp (${res.status}) : ${data?.error?.message || res.statusText}`.slice(0, 500));
    return data;
}

// Meta refuse les variables vides, les retours à la ligne et plus de 4 espaces d'affilée.
const param = v => {
    const s = String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 1000);
    return { type: 'text', text: s || '-' };
};

function templateBody(name, params = [], imageUrl = null) {
    const components = [];
    if (imageUrl) components.push({ type: 'header', parameters: [{ type: 'image', image: { link: imageUrl } }] });
    if (params.length) components.push({ type: 'body', parameters: params.map(param) });
    // Modèle d'authentification : le bouton « Copier le code » reprend le code.
    if (name === 'code_verification') components.push({ type: 'button', sub_type: 'url', index: '0', parameters: [param(params[0])] });
    return { type: 'template', template: { name, language: { code: LANG }, components } };
}

const sendText = (to, text) => post({ to, type: 'text', text: { body: String(text).slice(0, 4096), preview_url: true } });
const sendImage = (to, link, caption) => post({ to, type: 'image', image: { link, ...(caption ? { caption: String(caption).slice(0, 1024) } : {}) } });
const sendTemplate = (to, name, params, imageUrl) => post({ to, ...templateBody(name, params, imageUrl) });

/** Envoi d'un message de la file : modèle si indiqué, sinon texte libre (valable seulement 24 h après un message du client). */
function dispatch(to, job) {
    if (job.template) return sendTemplate(to, job.template, Array.isArray(job.params) ? job.params : [], job.media_url || null);
    return job.media_url ? sendImage(to, job.media_url, job.message) : sendText(to, job.message);
}

module.exports = { dispatch, sendText, sendImage, sendTemplate, templateBody };
