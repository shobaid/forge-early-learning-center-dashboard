require('dotenv').config();
const express = require('express');
const axios = require('axios');
const { GoogleAuth, OAuth2Client } = require('google-auth-library');
const { google } = require('googleapis');

// ── Auth mode: %%AUTH_MODE%% (service_account or oauth) ───────────────────
const path = require('path');
const fs = require('fs');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const GA4_PROPERTY = process.env.GA4_PROPERTY || 'properties/362814187';
const GSC_SITE = process.env.GSC_SITE || 'https://forgeelc.com/';
const WC_PROFILE = '';
const SHEET_ID = process.env.SHEET_ID || '1i5pnJRVmMNBFQ_p84MzQAhg7HSXZIazF7Wy5PE1nWT8';
const SHEET_TAB = 'dashboard_data';
const DASH_COOKIE = 'forge-early-learning-center-dashboard';
const REVIEW_COOKIE = 'pp_reviewer';

// Sheet columns — injected by generator
const SHEET_COLUMNS = [];
const QUALIFIED_LABEL = 'Qualified Leads';

// ── Supabase ───────────────────────────────────────────────────────────────

// ── Google auth (service account) ─────────────────────────────────────────
// ── Google Auth (supports both service account and OAuth) ─────────────────
const AUTH_MODE = 'service_account'; // injected by generator: 'service_account' or 'oauth'

let _oauthClient = null;
function getOAuthClient() {
  if (!_oauthClient) {
    _oauthClient = new OAuth2Client(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      process.env.REDIRECT_URI || 'https://your-dashboard.vercel.app/auth/callback'
    );
    _oauthClient.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN });
  }
  return _oauthClient;
}

const gauth = AUTH_MODE === 'oauth' ? null : new GoogleAuth({
  credentials: (() => {
    if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
      return JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
    }
    const k = process.env.GOOGLE_PRIVATE_KEY || '';
    return {
      type: 'service_account',
      client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      private_key: k.includes('\n') ? k : k.replace(/\\n/g, '\n')
    };
  })(),
  scopes: [
    'https://www.googleapis.com/auth/analytics.readonly',
    'https://www.googleapis.com/auth/webmasters.readonly',
    'https://www.googleapis.com/auth/spreadsheets.readonly'
  ]
});

async function getGAToken() {
  if (AUTH_MODE === 'oauth') {
    const client = getOAuthClient();
    const { token } = await client.getAccessToken();
    return token;
  }
  const client = await gauth.getClient();
  const token = await client.getAccessToken();
  return token.token;
}

// ── Session helpers ────────────────────────────────────────────────────────
const COOKIE_OPTS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  maxAge: 7 * 24 * 60 * 60 * 1000
};

function signSession(data) {
  return jwt.sign(data, process.env.SESSION_SECRET || 'forge-early-learning-center-secret', { expiresIn: '7d' });
}

function readSession(req) {
  try {
    const token = req.cookies?.[REVIEW_COOKIE];
    if (!token) return null;
    return jwt.verify(token, process.env.SESSION_SECRET || 'forge-early-learning-center-secret');
  } catch { return null; }
}



// ── GA4 proxy ──────────────────────────────────────────────────────────────
app.post('/api/ga4', async (req, res) => {
  try {
    const token = await getGAToken();
    const response = await axios.post(
      `https://analyticsdata.googleapis.com/v1beta/${GA4_PROPERTY}:runReport`,
      req.body, { headers: { Authorization: `Bearer ${token}` } }
    );
    res.json(response.data);
  } catch (e) {
    res.status(e.response?.status || 500).json({ error: e.response?.data?.error?.message || e.message });
  }
});

// ── GA4 events proxy — auto-discovers all key events ──────────────────────
app.get('/api/ga4/events', async (req, res) => {
  try {
    const { start_date, end_date } = req.query;
    const token = await getGAToken();

    // Step 1: Fetch all events with counts for this period
    const totalsRes = await axios.post(
      `https://analyticsdata.googleapis.com/v1beta/${GA4_PROPERTY}:runReport`,
      {
        dateRanges: [{ startDate: start_date, endDate: end_date }],
        dimensions: [{ name: 'eventName' }],
        metrics: [{ name: 'eventCount' }],
        orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }],
        limit: 50
      },
      { headers: { Authorization: `Bearer ${token}` } }
    );

    // Build event list — filter out GA4 system events + user-excluded events
    const systemEvents = new Set([
      'session_start','first_visit','page_view','user_engagement',
      'scroll','click','file_download','video_start','video_progress','video_complete',
      'view_search_results','exception','purchase','add_to_cart','begin_checkout'
    ]);

    // User-excluded events (configured in generator)
    const excludeParam = req.query.exclude || '';
    const excludeEvents = new Set(
      excludeParam ? excludeParam.split(',').map(e => e.trim()).filter(Boolean) : []
    );

    const allEvents = (totalsRes.data.rows || [])
      .map(r => ({ name: r.dimensionValues[0].value, count: parseInt(r.metricValues[0].value) || 0 }))
      .filter(e => e.count > 0 && !systemEvents.has(e.name) && !excludeEvents.has(e.name));

    if (allEvents.length === 0) {
      return res.json({ groups: [], evMap: {} });
    }

    // Step 2: Fetch time series for all discovered events
    const eventNames = allEvents.map(e => e.name);
    const tsRes = await axios.post(
      `https://analyticsdata.googleapis.com/v1beta/${GA4_PROPERTY}:runReport`,
      {
        dateRanges: [{ startDate: start_date, endDate: end_date }],
        dimensions: [{ name: 'date' }, { name: 'eventName' }],
        metrics: [{ name: 'eventCount' }],
        dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: eventNames } } },
        orderBys: [{ dimension: { dimensionName: 'date' } }],
        limit: 5000
      },
      { headers: { Authorization: `Bearer ${token}` } }
    );

    // Build time series map
    const tsMap = {};
    (tsRes.data.rows || []).forEach(r => {
      const date = r.dimensionValues[0].value;
      const event = r.dimensionValues[1].value;
      if (!tsMap[date]) tsMap[date] = {};
      tsMap[date][event] = parseInt(r.metricValues[0].value) || 0;
    });

    const dates = Object.keys(tsMap).sort();

    // Assign colors — cycle through palette
    const palette = ['#3a8fd4','#a78bfa','#f59e0b','#34d399','#f87171','#60a5fa','#fb923c','#a3e635','#e879f9','#2dd4bf'];

    // Build groups — each event is its own group
    const evMap = {};
    allEvents.forEach(e => { evMap[e.name] = e.count; });

    const groups = allEvents.map((ev, i) => ({
      key: ev.name.replace(/[^a-z0-9]/gi, '_'),
      label: formatEventLabel(ev.name),
      eventName: ev.name,
      color: palette[i % palette.length],
      total: ev.count,
      timeseries: dates.map(date => ({ date, value: tsMap[date]?.[ev.name] || 0 }))
    }));

    res.json({ groups, evMap });
  } catch (e) {
    res.status(e.response?.status || 500).json({ error: e.response?.data?.error?.message || e.message });
  }
});

function formatEventLabel(eventName) {
  // Convert snake_case event names to readable labels
  return eventName
    .replace(/_/g, ' ')
    .replace(/\w/g, l => l.toUpperCase())
    .replace(/^Ads Conversion/, 'Ads')
    .replace(/Unique$/, '(Unique)')
    .replace(/Repeat$/, '(Repeat)');
}

// ── Form submissions — counted from thank-you page views ─────────────────
// Each rule: { key, label, pattern } where pattern is a regex tested against
// the page path + query string (e.g. "^/contact/thank-you").
// Override without code via the FORM_RULES_JSON env var.
let FORM_RULES = [
  { key: 'contact_form', label: 'Contact Form', pattern: '^/contact/thank-you' },
  { key: 'enroll_form', label: 'Enrollment Form', pattern: '^/enroll/?\\?gf_protect_submission=1' }
];
try { if (process.env.FORM_RULES_JSON) FORM_RULES = JSON.parse(process.env.FORM_RULES_JSON); }
catch (e) { console.error('FORM_RULES_JSON is not valid JSON — using defaults'); }
const FORM_COLORS = ['#34d399', '#f59e0b', '#a78bfa', '#60a5fa'];

function eachDate(startStr, endStr) {
  const out = [];
  const d = new Date(startStr + 'T00:00:00Z'), end = new Date(endStr + 'T00:00:00Z');
  for (let n = 0; d <= end && n < 800; n++, d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10).replace(/-/g, ''));
  return out;
}

app.get('/api/forms', async (req, res) => {
  try {
    const { start_date, end_date } = req.query;
    const rules = (FORM_RULES || []).filter(r => r && r.pattern);
    if (!rules.length) return res.json({ forms: [] });
    const token = await getGAToken();
    const r = await axios.post(
      `https://analyticsdata.googleapis.com/v1beta/${GA4_PROPERTY}:runReport`,
      {
        dateRanges: [{ startDate: start_date, endDate: end_date }],
        dimensions: [{ name: 'date' }, { name: 'pagePathPlusQueryString' }],
        metrics: [{ name: 'screenPageViews' }],
        dimensionFilter: { orGroup: { expressions: rules.map(rl => ({
          filter: { fieldName: 'pagePathPlusQueryString', stringFilter: { matchType: 'PARTIAL_REGEXP', value: rl.pattern } }
        })) } },
        limit: 10000
      },
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const dates = eachDate(start_date, end_date);
    const forms = rules.map((rl, i) => {
      const re = new RegExp(rl.pattern);
      const byDate = {};
      (r.data.rows || []).forEach(row => {
        if (re.test(row.dimensionValues[1].value)) {
          const d = row.dimensionValues[0].value;
          byDate[d] = (byDate[d] || 0) + (parseInt(row.metricValues[0].value) || 0);
        }
      });
      const timeseries = dates.map(date => ({ date, value: byDate[date] || 0 }));
      return { key: rl.key || ('form' + i), label: rl.label || ('Form ' + (i + 1)), color: rl.color || FORM_COLORS[i % FORM_COLORS.length],
               total: timeseries.reduce((a, t) => a + t.value, 0), timeseries };
    });
    res.json({ forms });
  } catch (e) {
    res.status(e.response?.status || 500).json({ error: e.response?.data?.error?.message || e.message, forms: [] });
  }
});

// Helper for setting up form rules: lists real page addresses (with query strings)
// seen in GA4, e.g.  /api/paths?prefix=/enroll&days=90
app.get('/api/paths', async (req, res) => {
  try {
    const prefix = req.query.prefix || '/';
    const days = Math.min(parseInt(req.query.days) || 90, 365);
    const token = await getGAToken();
    const r = await axios.post(
      `https://analyticsdata.googleapis.com/v1beta/${GA4_PROPERTY}:runReport`,
      {
        dateRanges: [{ startDate: `${days}daysAgo`, endDate: 'today' }],
        dimensions: [{ name: 'pagePathPlusQueryString' }],
        metrics: [{ name: 'screenPageViews' }],
        dimensionFilter: { filter: { fieldName: 'pagePathPlusQueryString', stringFilter: { matchType: 'BEGINS_WITH', value: prefix } } },
        orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }],
        limit: 100
      },
      { headers: { Authorization: `Bearer ${token}` } }
    );
    res.json((r.data.rows || []).map(x => ({ path: x.dimensionValues[0].value, views: parseInt(x.metricValues[0].value) || 0 })));
  } catch (e) {
    res.status(e.response?.status || 500).json({ error: e.response?.data?.error?.message || e.message });
  }
});

// ── GSC proxy ──────────────────────────────────────────────────────────────
app.post('/api/gsc', async (req, res) => {
  try {
    const token = await getGAToken();
    const response = await axios.post(
      `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(GSC_SITE)}/searchAnalytics/query`,
      req.body, { headers: { Authorization: `Bearer ${token}` } }
    );
    res.json(response.data);
  } catch (e) {
    res.status(e.response?.status || 500).json({ error: e.response?.data?.error?.message || e.message });
  }
});

// ── Google Business Profile (Sheets or GA4) ───────────────────────────────
const GMB_SOURCE = 'sheets'; // 'sheets' or 'ga4'
const GMB_SHEET_TAB = process.env.GMB_SHEET_TAB || ''; // optional tab name; blank = first tab

// Accept dates typed as 2026-11-01, 11/1/2026 or Nov 1, 2026
function normDate(v) {
  const s = String(v || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[1].padStart(2,'0')}-${m[2].padStart(2,'0')}`;
  const t = Date.parse(s + ' UTC');
  return isNaN(t) ? s : new Date(t).toISOString().slice(0, 10);
}

app.get('/api/gmb', async (req, res) => {
  const { start_date, end_date } = req.query;

  // ── GA4 mode ───────────────────────────────────────────────────────────
  if (GMB_SOURCE === 'ga4') {
    try {
      const token = await getGAToken();
      const gbpEvents = [
        'business_impressions_desktop_maps',
        'business_impressions_desktop_search',
        'business_impressions_mobile_maps',
        'business_impressions_mobile_search',
        'business_direction_requests',
        'business_phone_calls',
        'business_website_clicks',
        'business_impressions_maps',
        'business_impressions_search'
      ];

      // Fetch totals
      const totalsRes = await axios.post(
        `https://analyticsdata.googleapis.com/v1beta/${GA4_PROPERTY}:runReport`,
        {
          dateRanges: [{ startDate: start_date, endDate: end_date }],
          dimensions: [{ name: 'eventName' }],
          metrics: [{ name: 'eventCount' }],
          dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: gbpEvents } } }
        },
        { headers: { Authorization: `Bearer ${token}` } }
      );

      // Fetch time series
      const tsRes = await axios.post(
        `https://analyticsdata.googleapis.com/v1beta/${GA4_PROPERTY}:runReport`,
        {
          dateRanges: [{ startDate: start_date, endDate: end_date }],
          dimensions: [{ name: 'date' }, { name: 'eventName' }],
          metrics: [{ name: 'eventCount' }],
          dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: gbpEvents } } },
          orderBys: [{ dimension: { dimensionName: 'date' } }]
        },
        { headers: { Authorization: `Bearer ${token}` } }
      );

      // Build event map
      const evMap = {};
      (totalsRes.data.rows || []).forEach(r => {
        evMap[r.dimensionValues[0].value] = parseInt(r.metricValues[0].value) || 0;
      });

      // Build daily rows from time series
      const dateMap = {};
      (tsRes.data.rows || []).forEach(r => {
        const date = r.dimensionValues[0].value;
        const ev = r.dimensionValues[1].value;
        if (!dateMap[date]) dateMap[date] = {};
        dateMap[date][ev] = parseInt(r.metricValues[0].value) || 0;
      });

      const rows = Object.keys(dateMap).sort().map(date => {
        const d = dateMap[date];
        const impressions_desktop_maps = d['business_impressions_desktop_maps'] || 0;
        const impressions_desktop_search = d['business_impressions_desktop_search'] || 0;
        const impressions_mobile_maps = d['business_impressions_mobile_maps'] || 0;
        const impressions_mobile_search = d['business_impressions_mobile_search'] || 0;
        return {
          date: `${date.slice(0,4)}-${date.slice(4,6)}-${date.slice(6,8)}`,
          impressions: impressions_desktop_maps + impressions_desktop_search + impressions_mobile_maps + impressions_mobile_search + (d['business_impressions_maps']||0) + (d['business_impressions_search']||0),
          interactions: (d['business_direction_requests']||0) + (d['business_phone_calls']||0) + (d['business_website_clicks']||0),
          calls: d['business_phone_calls'] || 0,
          directions: d['business_direction_requests'] || 0,
          website_clicks: d['business_website_clicks'] || 0,
          impressions_desktop_maps,
          impressions_desktop_search,
          impressions_mobile_maps,
          impressions_mobile_search
        };
      });

      const totals = rows.reduce((acc, r) => {
        acc.impressions += r.impressions;
        acc.interactions += r.interactions;
        acc.calls += r.calls;
        acc.directions += r.directions;
        acc.website_clicks += r.website_clicks;
        acc.desktop_maps += r.impressions_desktop_maps;
        acc.desktop_search += r.impressions_desktop_search;
        acc.mobile_maps += r.impressions_mobile_maps;
        acc.mobile_search += r.impressions_mobile_search;
        return acc;
      }, { impressions:0, interactions:0, calls:0, directions:0, website_clicks:0, desktop_maps:0, desktop_search:0, mobile_maps:0, mobile_search:0 });

      return res.json({ rows, totals, source: 'ga4' });
    } catch(e) {
      return res.json({ error: e.message, rows: [], totals: {}, source: 'ga4' });
    }
  }

  // ── Sheets mode ───────────────────────────────────────────────────────
  try {
    const authClient = await gauth.getClient();
    const sheets = google.sheets({ version: 'v4', auth: authClient });
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: GMB_SHEET_TAB ? `${GMB_SHEET_TAB}!A:J` : 'A:J'
    });
    const rows = response.data.values || [];
    if (rows.length < 2) return res.json({ rows: [], totals: {} });

    const data = rows.slice(1).map(row => ({
      date: normDate(row[0]),
      impressions: parseInt((row[1] || '0').replace(/[^0-9]/g, '')) || 0,
      interactions: parseInt((row[2] || '0').replace(/[^0-9]/g, '')) || 0,
      website_clicks: parseInt((row[3] || '0').replace(/[^0-9]/g, '')) || 0,
      calls: parseInt((row[4] || '0').replace(/[^0-9]/g, '')) || 0,
      directions: parseInt((row[5] || '0').replace(/[^0-9]/g, '')) || 0,
      impressions_desktop_maps: parseInt((row[6] || '0').replace(/[^0-9]/g, '')) || 0,
      impressions_desktop_search: parseInt((row[7] || '0').replace(/[^0-9]/g, '')) || 0,
      impressions_mobile_maps: parseInt((row[8] || '0').replace(/[^0-9]/g, '')) || 0,
      impressions_mobile_search: parseInt((row[9] || '0').replace(/[^0-9]/g, '')) || 0
    })).filter(r => {
      if (!r.date || r.date === 'Date') return false;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date)) return false;
      if (r.impressions === 0 && r.interactions === 0 && r.calls === 0) return false;
      return true;
    });

    const filtered = (start_date && end_date)
      ? data.filter(r => r.date >= start_date && r.date <= end_date)
      : data;

    const totals = filtered.reduce((acc, row) => {
      acc.impressions += row.impressions; acc.interactions += row.interactions;
      acc.website_clicks += row.website_clicks; acc.calls += row.calls;
      acc.directions += row.directions; acc.desktop_search += row.impressions_desktop_search;
      acc.mobile_search += row.impressions_mobile_search;
      acc.desktop_maps += row.impressions_desktop_maps;
      acc.mobile_maps += row.impressions_mobile_maps;
      return acc;
    }, { impressions:0, interactions:0, website_clicks:0, calls:0, directions:0, desktop_search:0, mobile_search:0, desktop_maps:0, mobile_maps:0 });

    res.json({ rows: filtered, totals });
  } catch (e) {
    res.json({ error: e.message, rows: [], totals: { impressions:0, interactions:0, website_clicks:0, calls:0, directions:0, desktop_search:0, mobile_search:0, desktop_maps:0, mobile_maps:0 } });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`\n✅ Forge Early Learning Center Dashboard running at http://localhost:${PORT}\n`));
module.exports = app;