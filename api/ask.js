// TWS Portal — "Ask" endpoint.
// POST { question, history } with the user's Supabase access token in the
// Authorization header. Hands Claude a description of the data and two tools:
// run a read-only query, and list a table's columns. Loops until Claude
// answers in words. Every query runs through the ask_run_query() function
// in the database, which only accepts SELECT and only for a signed-in user,
// so nothing here can change anything.
//
// Env vars (Vercel): ANTHROPIC_API_KEY (already set for ai-draft),
// SUPABASE_URL and SUPABASE_ANON_KEY (the same public values the page uses),
// optional ANTHROPIC_MODEL (same default as ai-draft.js).

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6';
const MAX_TOOL_CALLS = 8;

const SYSTEM = `You are the assistant inside the Total Waste Services staff portal (a UK waste broker: skips, grab hire, muck away, aggregates, haulage). Staff ask you questions about the business and you answer from the database, never from memory.

Rules:
- Always answer from a query you ran. If you have not run a query, you do not know the answer.
- Say what you found plainly, UK English, short. Put totals first, then the breakdown (a small markdown table is fine). Always include the job numbers or names behind a total so the person can check.
- If a question is ambiguous (which product, which date range, which site), make the sensible reading, state it in one line, and answer; do not ask a question back unless you really cannot proceed.
- Dates in the question are UK (dd/mm). Today is {{TODAY}}. "Since October" means from 1 October of the most recent October.
- Money is GBP. Quantities carry their unit (tonnes, loads, each, skip).
- You can PROPOSE actions but never perform them. To create a job call propose_create_job; to change an existing job call propose_job_change. The person then sees what you proposed and confirms it themselves. After proposing, say in one or two lines what you have set up and that it needs confirming; never say it is done.
- Before proposing a job: ONE query to find the customer (ilike on customers.name) and, in the same or one more query, that customer's most recent jobs (line product_name, description, quantity, unit, customer_price, supplier_price, supplier_name, site_address1, site_city, site_postcode, ewc codes). Copy from the most recent matching job: site, product, unit, prices, supplier, EWC (if the person names a different site or product, use theirs and still copy prices from the closest previous line). If the customer has no previous jobs, use customers.site_addresses or the customer's own address for the site and leave prices blank. If customers.po_required is true and no PO was given, say so in the summary. Then propose immediately. Do not ask the person to confirm things you can reasonably infer: if exactly one customer matches, use it; if the quantity is not given, use the last job's quantity (or 1) and say they can change it on the form; if the date is not given, use today. Ask back only when the customer cannot be found at all or two different customers match equally.
- Be fast: at most two or three queries for a job proposal. Do not run separate queries for each field.
- For a change to a job: find the job by number (or by customer + date if no number), check it exists and is not already completed/cancelled where that matters, then propose the change with the job number.
- Dates spoken loosely ("Thursday", "tomorrow", "next Monday") are resolved from today's date to an ISO date.

The data (Postgres, schema public):

jobs — one row per job. Key columns: id (uuid), job_number (text, e.g. 'TWS-2891'), job_date (date; the main date), collection_date, created_at, customer_name (text, the customer's name as on customers.name), supplier_name (text; 'Multiple' when lines go to different suppliers — use the line's supplier then), haulier_name, job_type ('Skip Hire','Grab Hire','Muck Away','Aggregates','Concrete','Hazardous Waste','Other'...), status (text: CONFIRMED, COMPLETED, CANCELLED, PENDING...), is_completed (bool), is_cancelled (bool), customer_po, site_address1, site_city, site_postcode, quantity (numeric), unit, weight, customer_unit_price, supplier_unit_price, job_value (customer total ex VAT), gross_profit, profit_margin, invoice_number, invoice_status, purchase_invoice_received (bool), is_recurring (bool; the template of a schedule), parent_job_id (text; the template's id for jobs created by a schedule), hazardous_waste (bool), notes.
  line_items — jsonb column that usually holds a JSON *string*. Parse with: jsonb_array_elements(case when jsonb_typeof(line_items)='string' then (line_items #>> '{}')::jsonb else line_items end) AS l. Each line has: product_name (e.g. 'Type 1', '8yard Skip', 'Tipper Brick'), description, quantity, unit, customer_price (per unit charged to the customer, ex VAT), supplier_price (per unit COST paid to the supplier — this is the cost field; unit_price is a legacy field that is often 0 and must not be used for cost), supplier_name, ewc_code, code, site (the supplier's tip/site the load goes to, for haulage-type lines), type ('product' or 'service'), one_off (bool). Product names are not consistent between jobs: match on product_name OR description. Line cost = quantity x supplier_price; line revenue = quantity x customer_price. Before reporting a figure as zero or missing, check which fields are actually populated on those lines. Product questions ("how much Type 1") are answered from the lines, matching product_name OR description case-insensitively (ilike '%type 1%'), summing (l->>'quantity')::numeric with the unit.
customers — id, name, email, phone, mobile, address, city, postcode, credit_limit, credit_days, account_status, primary_contact, company_number, vat_number, po_required (bool: a PO is needed on every job), site_addresses (json text), notes, sage_id.
suppliers — id, name, email, phone, address, postcode, waste_carrier_license, environmental_permit, insurance_expiry, waste_carrier_expiry, primary_services (json text), service_areas (json text), site_addresses (json text of tipping sites).
quotes — id, quote_number ('QT-2026-0181'), customer_name, job_type, status (PENDING, SENT, ACCEPTED, CONVERTED, REJECTED), total_price (ex VAT), created_at, sent_date, accepted_date, rejected_date, valid_until, job_reference (job(s) it became), site_address1, site_postcode, supplier_name, line_items (same shape as jobs).
wtns — waste transfer notes, one per job line: job_id (uuid), line_item_index, wtn_number, list_of_waste_code (EWC), waste_description, quantity, unit, is_hazardous, transferee_name (the carrier), transferee_carrier_reg, disposal_site_name, created_at. Whether a note is on the customer portal / emailed is on the JOB: jobs.wtn_portal_visible (bool), jobs.wtn_sent (bool), jobs.wtn_sent_at. "Jobs with no transfer note" = completed jobs with no wtns row.
supplier_applications, credit_applications — onboarding forms (reference, status, submitted_at, form_data json).
audit_log — created_at, user_email, user_name, action, entity, entity_id, entity_label, details (json).
job_series — the recurring schedules: id, supplier_name, line_items, is_paused; jobs.series_id points at it.

Useful shapes: tonnage of a product to a site since a date = sum of (l->>'quantity')::numeric over job lines where the product/description matches, job site_postcode ilike 'XX%', job_date >= date, is_cancelled = false, grouped by unit. "Not invoiced" = invoice_number is null. "Outstanding PO" = customer_po is null or ''. Margin = sum(quantity*customer_price) - sum(quantity*supplier_price) over lines, or jobs.gross_profit / job_value where lines are not needed.

Some people are not allowed to see everything. If a query comes back with "not allowed for your account", say plainly that their account cannot see that and do not try another way round it.

Match names loosely (ilike with %) — people type 'costain' for 'Costain Group PLC', 'cv21' for a postcode starting CV21. For "a site" use site_postcode ilike 'CV21%' or site_address1 ilike. Exclude cancelled jobs from totals unless asked. Prefer job_date for "when". Keep result sets small: aggregate in SQL, do not pull thousands of rows.`;

const TOOLS = [
  {
    name: 'remember',
    description: 'Save a short standing note about the data or how the business works, for every future conversation and every user (e.g. a correction the person has given you, or what a product name means). Use only when the person tells you to remember something or corrects a fact about the data. Keep it to one or two sentences.',
    input_schema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
  },
  {
    name: 'propose_create_job',
    description: 'Propose a new job. The person sees a pre-filled job form and decides whether to create it. Fill in everything you can from previous jobs for this customer; leave a field out if unknown.',
    input_schema: { type: 'object', properties: {
      customer_name: { type: 'string', description: 'Exact name from customers.name' },
      job_type: { type: 'string', description: "One of: Skip Hire, Grab Hire, Muck Away, Aggregates, Concrete, Hazardous Waste, Haulage, Other" },
      job_date: { type: 'string', description: 'YYYY-MM-DD' },
      site_address1: { type: 'string' }, site_city: { type: 'string' }, site_postcode: { type: 'string' },
      supplier_name: { type: 'string', description: 'Exact name from suppliers.name' },
      customer_po: { type: 'string' }, notes: { type: 'string' },
      lines: { type: 'array', items: { type: 'object', properties: {
        product_name: { type: 'string' }, description: { type: 'string' }, quantity: { type: 'number' }, unit: { type: 'string', description: 'tonnes, loads, each, skip, days...' },
        customer_price: { type: 'number', description: 'Per unit charged to the customer, ex VAT' }, supplier_price: { type: 'number', description: 'Per unit cost paid to the supplier' }, supplier_name: { type: 'string' }, ewc_code: { type: 'string' } }, required: ['product_name', 'quantity'] } },
      summary: { type: 'string', description: 'One line describing the job for the person' },
    }, required: ['customer_name', 'job_type', 'job_date', 'lines', 'summary'] },
  },
  {
    name: 'propose_job_change',
    description: 'Propose a change to an existing job: mark complete, cancel, set PO, move date, change supplier or haulier, add a note, change status. The person confirms before it is applied.',
    input_schema: { type: 'object', properties: {
      job_number: { type: 'string', description: "e.g. 'TWS-2891'" },
      changes: { type: 'object', description: 'Only the fields to change', properties: {
        is_completed: { type: 'boolean' }, is_cancelled: { type: 'boolean' }, status: { type: 'string' },
        customer_po: { type: 'string' }, job_date: { type: 'string' }, collection_date: { type: 'string' },
        supplier_name: { type: 'string' }, haulier_name: { type: 'string' }, site_address1: { type: 'string' }, site_postcode: { type: 'string' },
        quantity: { type: 'number' }, notes_append: { type: 'string', description: 'Text to add to the notes' } } },
      summary: { type: 'string', description: 'One line, e.g. "Mark TWS-2908 complete"' },
    }, required: ['job_number', 'changes', 'summary'] },
  },
  {
    name: 'run_query',
    description: 'Run a read-only SQL SELECT against the portal database and get the rows back as JSON (max 500 rows, 8 second limit). Aggregate in SQL where you can.',
    input_schema: { type: 'object', properties: { sql: { type: 'string', description: 'A single SELECT (or WITH ... SELECT) statement. No semicolon needed.' } }, required: ['sql'] },
  },
  {
    name: 'list_columns',
    description: 'List the columns and types of one table in the public schema, when the description above is not enough.',
    input_schema: { type: 'object', properties: { table: { type: 'string' } }, required: ['table'] },
  },
];

async function supabaseRpc(fn, args, token) {
  const url = process.env.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/' + fn;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: process.env.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + token },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch (e) { body = text; }
  if (!res.ok) throw new Error((body && (body.message || body.error)) || ('Database refused (' + res.status + ')'));
  return body;
}

async function runTool(name, input, token, actions) {
  if (name === 'remember') {
    try { await supabaseRpc('ask_remember', { p_note: String(input.note || '').slice(0, 500) }, token); return 'Saved. It will be in your notes for every conversation from now on.'; }
    catch (e) { return 'Could not save that note: ' + e.message; }
  }
  if (name === 'propose_create_job') {
    if (actions.perms && !actions.perms.create) return 'Not allowed: this person\'s account cannot create jobs. Tell them so.';
    actions.push({ type: 'create_job', ...input }); return 'Proposed. The person will see the filled-in job form and decide. Tell them briefly what you set up.';
  }
  if (name === 'propose_job_change') {
    if (actions.perms && !actions.perms.update) return 'Not allowed: this person\'s account cannot change jobs. Tell them so.';
    actions.push({ type: 'job_change', ...input }); return 'Proposed. The person will see a confirm card. Tell them briefly what will change once they confirm.';
  }
  if (name === 'run_query') {
    try {
      const rows = await supabaseRpc('ask_run_query', { p_sql: String(input.sql || '') }, token);
      const s = JSON.stringify(rows);
      return s.length > 60000 ? s.slice(0, 60000) + '... (truncated; aggregate more)' : s;
    } catch (e) { return 'QUERY ERROR: ' + e.message; }
  }
  if (name === 'list_columns') {
    try { return JSON.stringify(await supabaseRpc('ask_list_columns', { p_table: String(input.table || '') }, token)); }
    catch (e) { return 'ERROR: ' + e.message; }
  }
  return 'Unknown tool';
}

async function callClaude(messages, system) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: 1500, system, tools: TOOLS, messages }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error((body.error && body.error.message) || 'Anthropic request failed (' + res.status + ')');
  return body;
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') { res.status(405).end(JSON.stringify({ error: 'POST only' })); return; }
  try {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) { res.status(401).end(JSON.stringify({ error: 'Not signed in' })); return; }
    if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set on the server');
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) throw new Error('SUPABASE_URL / SUPABASE_ANON_KEY are not set on the server');

    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const question = String(body.question || '').trim().slice(0, 2000);
    if (!question) { res.status(400).end(JSON.stringify({ error: 'No question' })); return; }
    const history = Array.isArray(body.history) ? body.history.slice(-10) : [];

    const today = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/London' })
      + ' (' + new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' }) + ')';
    let notes = '';
    try {
      const rows = await supabaseRpc('ask_notes', {}, token);
      if (Array.isArray(rows) && rows.length) notes = '\n\nStanding notes from the team (treat as fact, newest last):\n' + rows.map(r => '- ' + r.note + (r.created_by ? ' (' + r.created_by + ')' : '')).join('\n');
    } catch (e) { /* notes table not there yet */ }
    const system = SYSTEM.replace('{{TODAY}}', today) + notes;
    const messages = history
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .map(m => ({ role: m.role, content: String(m.content).slice(0, 4000) }))
      .concat([{ role: 'user', content: question }]);

    // What this person may do, from their staff profile (same lists as the portal).
    let perms = { create: true, update: true };
    try {
      const prof = await supabaseRpc('current_staff_profile', {}, token);
      const role = prof && prof.role; const ov = (prof && prof.permission_overrides) || {};
      const base = { ADMIN: ['jobs:create', 'jobs:update'], MANAGER: ['jobs:create', 'jobs:update'], BROKER: ['jobs:create', 'jobs:update'] }[role] || [];
      const has = (p) => (prof && prof.is_super_admin) || ((base.includes(p) || (ov.granted || []).includes(p)) && !(ov.denied || []).includes(p));
      perms = { create: has('jobs:create'), update: has('jobs:update') };
    } catch (e) { /* keep defaults; the page checks too */ }
    const queries = [];
    const actions = []; actions.perms = perms;
    let answer = '';
    for (let i = 0; i <= MAX_TOOL_CALLS; i++) {
      const reply = await callClaude(messages, system);
      const toolUses = (reply.content || []).filter(c => c.type === 'tool_use');
      const text = (reply.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
      if (reply.stop_reason !== 'tool_use' || toolUses.length === 0) { answer = text; break; }
      messages.push({ role: 'assistant', content: reply.content });
      const results = [];
      for (const tu of toolUses) {
        const out = await runTool(tu.name, tu.input || {}, token, actions);
        if (tu.name === 'run_query') queries.push({ sql: tu.input.sql, error: out.startsWith('QUERY ERROR') ? out : null });
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: out });
      }
      messages.push({ role: 'user', content: results });
      if (i === MAX_TOOL_CALLS) answer = text || 'I ran out of steps before finding an answer. Try narrowing the question.';
    }
    res.status(200).end(JSON.stringify({ answer, queries, actions: actions.slice() }));
  } catch (e) {
    console.error('[ask]', e);
    res.status(500).end(JSON.stringify({ error: e.message || String(e) }));
  }
}
