// ═══════════════════════════════════════════════════════════════════════════
// ─── CATALOGUE PUBLIC (lectures massives, cacheables) ─────────────────────
// ═══════════════════════════════════════════════════════════════════════════
// Le catalogue et les pages événement sont les pages les plus lues, surtout
// pendant un pic de ventes. Plutôt que chaque visiteur interroge la base :
//   * filtres et pagination faits en base (le navigateur ne télécharge plus
//     tous les événements) ;
//   * cache mémoire très court par instance (absorbe les rafales) ;
//   * en-têtes Cache-Control pour qu'un CDN serve l'essentiel du trafic.
// Le stock affiché peut avoir quelques secondes de retard : sans risque, la
// réservation des places est toujours vérifiée en base au moment de l'achat.
// ═══════════════════════════════════════════════════════════════════════════

const MAX_CACHE_ENTRIES = 1000;
const LIST_TTL_MS = 30 * 1000;
const EVENT_TTL_MS = 10 * 1000;
const MAX_PAGE_SIZE = 50;
// Page d'un événement : un événement annulé reste visible (bandeau « annulé », achat impossible : create_order exige « published »).
const PUBLIC_STATUSES = ['published', 'completed', 'cancelled'];
// Tout l'événement sauf les taux négociés et le contexte IA de l'organisateur (même liste que le site, constants.ts).
const PUBLIC_EVENT_COLUMNS = 'id, created_at, organizer_id, organizer_name, title, description, date, end_date, location, city, country, coordinates, price, currency, image, banner_image, gallery, category, sold, capacity, program, status, video, practical_infos, support_phone, views, video_url, slug, cancellation_status, cancellation_reason, ambassador_enabled, ambassador_commission_type, ambassador_commission_value, sales_close_before_minutes, installments_enabled, thanks_email_sent, average_rating, total_reviews, sport_type, home_team, away_team, competition, tournament_id, home_score, away_score, match_status, archived_at, transfer_enabled, max_transfers, conditions_text, is_free, free_max_per_person';

function createMicroCache() {
    const entries = new Map();
    const inflight = new Map();
    return {
        /** Valeur en cache, ou calculée une seule fois même si 1000 requêtes arrivent ensemble. */
        async get(key, ttlMs, compute) {
            const hit = entries.get(key);
            if (hit && hit.expires > Date.now()) return hit.value;
            if (inflight.has(key)) return inflight.get(key);

            const promise = (async () => {
                try {
                    const value = await compute();
                    if (entries.size >= MAX_CACHE_ENTRIES) entries.delete(entries.keys().next().value);
                    entries.set(key, { value, expires: Date.now() + ttlMs });
                    return value;
                } finally {
                    inflight.delete(key);
                }
            })();
            inflight.set(key, promise);
            return promise;
        },
    };
}

/** Texte de recherche sûr pour un filtre PostgREST .or() (pas de , ( ) ni jokers). */
function sanitizeSearch(value) {
    return String(value || '').replace(/[,()*%\\_:"']/g, ' ').trim().slice(0, 60);
}

// Suggestions : même catégorie (4), ville de l'acheteur (3), même ville que l'événement (2),
// même organisateur (1) ; à égalité, la date la plus proche (la liste arrive triée par date).
function rankSimilar(base, events, near = '') {
    const same = (a, b) => !!a && !!b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
    return events
        .map((e, i) => ({ e, i, score: (same(e.category, base.category) ? 4 : 0) + (same(e.city, near) ? 3 : 0)
            + (same(e.city, base.city) ? 2 : 0) + (e.organizer_id && e.organizer_id === base.organizer_id ? 1 : 0) }))
        .sort((a, b) => b.score - a.score || a.i - b.i)
        .slice(0, 4)
        .map(x => x.e);
}

{
    const base = { category: 'Concert', city: 'Abidjan', organizer_id: 'o1' };
    const r = rankSimilar(base, [
        { id: 'a', category: 'Sport', city: 'Bouaké' },
        { id: 'b', category: 'Concert', city: 'Bouaké' },
        { id: 'c', category: 'Sport', city: 'Abidjan', organizer_id: 'o1' },
        { id: 'd', category: 'concert', city: 'abidjan' },
        { id: 'e', category: 'Sport', city: 'Yamoussoukro' },
    ], 'Yamoussoukro');
    console.assert(r.map(x => x.id).join() === 'd,b,c,e', 'rankSimilar', r.map(x => x.id));
}

function setPublicCache(res, sMaxAge, swr) {
    res.set('Cache-Control', `public, max-age=${Math.min(sMaxAge, 30)}, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`);
}

function registerCatalogRoutes(app, { supabase }) {
    const cache = createMicroCache();

    /**
     * GET /api/public/events?country=&category=&city=&q=&page=1&limit=20
     * → { events, total, page, pages, cities }
     */
    app.get('/api/public/events', async (req, res) => {
        try {
            const country = String(req.query.country || 'Global').slice(0, 60);
            const category = String(req.query.category || 'Tous').slice(0, 60);
            const city = String(req.query.city || 'Tous').slice(0, 80);
            const q = sanitizeSearch(req.query.q);
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), MAX_PAGE_SIZE);
            const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 500);
            const key = `list:${country}|${category}|${city}|${q}|${page}|${limit}`;

            const body = await cache.get(key, LIST_TTL_MS, async () => {
                let query = supabase
                    .from('events')
                    .select(`${PUBLIC_EVENT_COLUMNS}, ticket_types(*), tournaments(slug)`, { count: 'exact' })
                    .eq('status', 'published');
                if (country !== 'Global') query = query.eq('country', country);
                if (category !== 'Tous') query = query.eq('category', category);
                if (city !== 'Tous') query = query.eq('city', city);
                if (q) query = query.or(`title.ilike.%${q}%,city.ilike.%${q}%`);

                const from = (page - 1) * limit;
                const { data, count, error } = await query.order('date', { ascending: true }).range(from, from + limit - 1);
                if (error) throw error;

                const cities = await cache.get(`cities:${country}`, LIST_TTL_MS, async () => {
                    let cq = supabase.from('events').select('city').eq('status', 'published').limit(5000);
                    if (country !== 'Global') cq = cq.eq('country', country);
                    const { data: rows, error: cErr } = await cq;
                    if (cErr) throw cErr;
                    return [...new Set((rows || []).map(r => r.city).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'fr'));
                });

                return {
                    success: true,
                    events: data || [],
                    total: count || 0,
                    page,
                    pages: Math.max(1, Math.ceil((count || 0) / limit)),
                    cities,
                };
            });

            setPublicCache(res, 60, 300);
            return res.json(body);
        } catch (err) {
            console.error('[Catalog] Liste échouée:', err.message);
            return res.status(500).json({ success: false, error: 'Catalogue indisponible.' });
        }
    });

    /**
     * GET /api/public/events-map?country= — repères légers pour la carte (max 500).
     */
    app.get('/api/public/events-map', async (req, res) => {
        try {
            const country = String(req.query.country || 'Global').slice(0, 60);
            const body = await cache.get(`map:${country}`, LIST_TTL_MS, async () => {
                let query = supabase
                    .from('events')
                    .select('id, slug, title, date, image, price, currency, category, city, coordinates, ticket_types(price, promo_price, promo_until)')
                    .eq('status', 'published')
                    .not('coordinates', 'is', null)
                    .order('date', { ascending: true })
                    .limit(500);
                if (country !== 'Global') query = query.eq('country', country);
                const { data, error } = await query;
                if (error) throw error;
                return { success: true, events: data || [] };
            });
            setPublicCache(res, 60, 300);
            return res.json(body);
        } catch (err) {
            console.error('[Catalog] Carte échouée:', err.message);
            return res.status(500).json({ success: false, error: 'Carte indisponible.' });
        }
    });

    /**
     * GET /api/public/events/:slug — page événement (par slug ou identifiant).
     * Seuls les événements publiés ou terminés sont servis ici ; un brouillon
     * reste visible par son organisateur via l'accès direct à la base.
     */
    app.get('/api/public/events/:slug', async (req, res) => {
        try {
            const slug = String(req.params.slug || '').slice(0, 200);
            const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(slug);
            const event = await cache.get(`event:${slug}`, EVENT_TTL_MS, async () => {
                const { data, error } = await supabase
                    .from('events')
                    .select(`${PUBLIC_EVENT_COLUMNS}, ticket_types(*), profiles(name, company, avatar)`)
                    .eq(isUuid ? 'id' : 'slug', slug)
                    .in('status', PUBLIC_STATUSES)
                    .maybeSingle();
                if (error) throw error;
                return data;
            });
            if (!event) {
                res.set('Cache-Control', 'public, max-age=10, s-maxage=10');
                return res.status(404).json({ success: false, error: 'Événement introuvable.' });
            }
            setPublicCache(res, 10, 60);
            return res.json({ success: true, event });
        } catch (err) {
            console.error('[Catalog] Événement échoué:', err.message);
            return res.status(500).json({ success: false, error: 'Événement indisponible.' });
        }
    });

    /**
     * GET /api/public/events/:id/similar?near=Ville — jusqu'à 4 événements à venir et en vente
     * du même pays, classés par règles simples (rankSimilar). « near » : ville de la commune
     * choisie par l'acheteur, gardée sur son téléphone (rien n'est enregistré ici).
     */
    app.get('/api/public/events/:id/similar', async (req, res) => {
        try {
            const id = String(req.params.id || '');
            if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
                return res.status(400).json({ success: false, error: 'Événement invalide.' });
            }
            const near = String(req.query.near || '').slice(0, 80);
            const events = await cache.get(`similar:${id}|${near}`, LIST_TTL_MS, async () => {
                const { data: base, error: e1 } = await supabase.from('events')
                    .select('id, category, city, country, organizer_id').eq('id', id).maybeSingle();
                if (e1) throw e1;
                if (!base) return [];
                let query = supabase.from('events')
                    .select('id, slug, title, date, image, price, currency, category, city, country, organizer_id, ticket_types(price, promo_price, promo_until)')
                    .eq('status', 'published').neq('id', id).gt('date', new Date().toISOString())
                    .order('date', { ascending: true }).limit(60);
                if (base.country) query = query.eq('country', base.country);
                const { data, error } = await query;
                if (error) throw error;
                return rankSimilar(base, data || [], near).map(({ organizer_id, ...e }) => e);
            });
            setPublicCache(res, 300, 600);
            return res.json({ success: true, events });
        } catch (err) {
            console.error('[Catalog] Suggestions échouées:', err.message);
            return res.status(500).json({ success: false, error: 'Indisponible.' });
        }
    });

    /**
     * GET /api/public/highlights?country=…  — derniers événements terminés, pour
     * que l'accueil ne soit jamais vide quand rien n'est à venir. Ceux du pays
     * choisi seulement (tous les pays pour « Global »).
     */
    app.get('/api/public/highlights', async (req, res) => {
        try {
            const country = String(req.query.country || 'Global').slice(0, 60);
            const events = await cache.get(`highlights:${country}`, 5 * 60 * 1000, async () => {
                const run = async (withCountry) => {
                    let query = supabase
                        .from('events')
                        .select('id, slug, title, date, image, price, currency, category, city, country, location, status, sold, capacity, ticket_types(price)')
                        .eq('status', 'completed')
                        .order('date', { ascending: false })
                        .limit(8);
                    if (withCountry) query = query.eq('country', country);
                    const { data, error } = await query;
                    if (error) throw error;
                    return data || [];
                };
                // Uniquement le pays choisi : montrer ceux d'un autre pays faisait croire qu'ils se passaient ici.
                return run(country !== 'Global');
            });
            setPublicCache(res, 300, 600);
            return res.json({ success: true, events });
        } catch (err) {
            console.error('[Catalog] Moments forts échoués:', err.message);
            return res.status(500).json({ success: false, error: 'Indisponible.' });
        }
    });

    /** GET /api/public/stats — chiffres publics (billets émis), mis en cache 1 h. */
    app.get('/api/public/stats', async (req, res) => {
        try {
            const stats = await cache.get('stats', 60 * 60 * 1000, async () => {
                const { count, error } = await supabase.from('tickets').select('id', { count: 'estimated', head: true });
                if (error) throw error;
                return { tickets_issued: count || 0 };
            });
            setPublicCache(res, 3600, 3600);
            return res.json({ success: true, ...stats });
        } catch (err) {
            console.error('[Catalog] Statistiques échouées:', err.message);
            return res.status(500).json({ success: false, error: 'Indisponible.' });
        }
    });
}

module.exports = { registerCatalogRoutes, createMicroCache, sanitizeSearch };
