// Multi-project platform: upload, real Docker deploy, per-project monitoring + self-healing.
// Mounted by server.js; shares its SQLite connection. No shell is ever used: docker is invoked via execFile with fixed argument arrays.
const express = require('express'), multer = require('multer'), AdmZip = require('adm-zip');
const fs = require('fs'), path = require('path'), net = require('net'), http = require('http'), crypto = require('crypto');
const { execFile } = require('child_process');

module.exports = function (app, db) {
  db.pragma('foreign_keys = ON');
  const DATA = path.resolve(process.env.PROJECTS_DIR || 'projects');
  fs.mkdirSync(DATA, { recursive: true });
  db.exec(`
  CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,name TEXT,description TEXT,type TEXT,app_port INT,host_port INT UNIQUE,status TEXT DEFAULT 'created',desired TEXT DEFAULT 'stopped',container TEXT,current_image TEXT,previous_image TEXT,version INT DEFAULT 0,src_dir TEXT,created TEXT,last_deploy TEXT);
  CREATE TABLE IF NOT EXISTS project_deployments(id INTEGER PRIMARY KEY AUTOINCREMENT,project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,version INT,image TEXT,status TEXT,trigger_by TEXT,started TEXT,finished TEXT);
  CREATE TABLE IF NOT EXISTS build_history(deployment_id INTEGER PRIMARY KEY REFERENCES project_deployments(id) ON DELETE CASCADE,log TEXT DEFAULT '',error_log TEXT DEFAULT '');
  CREATE TABLE IF NOT EXISTS build_stages(id INTEGER PRIMARY KEY AUTOINCREMENT,deployment_id INT REFERENCES project_deployments(id) ON DELETE CASCADE,name TEXT,status TEXT,detail TEXT,ms INT DEFAULT 0);
  CREATE TABLE IF NOT EXISTS project_containers(id INTEGER PRIMARY KEY AUTOINCREMENT,project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,name TEXT,image TEXT,host_port INT,created TEXT);
  CREATE TABLE IF NOT EXISTS project_health(id INTEGER PRIMARY KEY AUTOINCREMENT,project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,ts TEXT,status TEXT,latency INT,detail TEXT);
  CREATE TABLE IF NOT EXISTS project_incidents(id INTEGER PRIMARY KEY AUTOINCREMENT,project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,type TEXT,detected TEXT,recovered TEXT,status TEXT,mttr_s REAL);
  CREATE TABLE IF NOT EXISTS recovery_history(id INTEGER PRIMARY KEY AUTOINCREMENT,incident_id INT REFERENCES project_incidents(id) ON DELETE CASCADE,project_id TEXT,attempt INT,action TEXT,result TEXT,duration_s REAL,ts TEXT);`);

  const now = () => new Date().toISOString(), sleep = ms => new Promise(r => setTimeout(r, ms));
  const q = (s, ...a) => db.prepare(s).run(...a), get = (s, ...a) => db.prepare(s).get(...a), all = (s, ...a) => db.prepare(s).all(...a);
  const dk = (args, t = 180000) => new Promise(res => execFile('docker', args, { timeout: t, maxBuffer: 32e6, windowsHide: true },
    (e, so, se) => res({ ok: !e, out: String(so || '') + String(se || ''), e })));
  const probe = port => new Promise(res => {
    const t = Date.now();
    const rq = http.get({ host: '127.0.0.1', port, path: '/', timeout: 3000 }, r => { r.resume(); res({ ok: r.statusCode < 500, ms: Date.now() - t, detail: 'HTTP ' + r.statusCode }); });
    rq.on('timeout', () => { rq.destroy(); res({ ok: false, ms: 0, detail: 'timeout' }); });
    rq.on('error', e => res({ ok: false, ms: 0, detail: e.code || e.message }));
  });

  // Protect state-changing operations with an admin token (never hard-coded)
  const TOKEN = process.env.ADMIN_TOKEN || crypto.randomBytes(8).toString('hex');
  if (!process.env.ADMIN_TOKEN) console.log('Admin token (set ADMIN_TOKEN to choose your own):', TOKEN);
  const auth = (req, res, next) => {
    const a = Buffer.from(req.get('x-admin-token') || ''), b = Buffer.from(TOKEN);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
    res.status(401).json({ error: 'Admin token required. Enter it in Settings.' });
  };
  const router = express.Router();
  router.param('id', (req, res, next, id) => /^p[0-9a-f]{8}$/.test(id) && get('SELECT 1 x FROM projects WHERE id=?', id) ? next() : res.status(404).json({ error: 'Project not found' }));
  const P = id => get('SELECT * FROM projects WHERE id=?', id);
  const busy = new Set(), healing = new Set();

  // ---------- Upload ----------
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 },
    fileFilter: (r, f, cb) => /\.zip$/i.test(f.originalname) ? cb(null, true) : cb(new Error('Only .zip files are supported')) });
  const fail = (status, message) => Object.assign(new Error(message), { status });

  function extractZip(buf, dest) {
    let zip; try { zip = new AdmZip(buf); } catch { throw fail(400, 'The file is not a valid ZIP archive'); }
    const entries = zip.getEntries().filter(e => !/^__MACOSX\//.test(e.entryName) && !/(^|\/)node_modules\//.test(e.entryName));
    if (!entries.length) throw fail(400, 'The ZIP archive is empty');
    if (entries.length > 5000) throw fail(400, 'Too many files in archive (limit 5000)');
    let total = 0;
    for (const e of entries) {
      const n = (e.rawEntryName ? e.rawEntryName.toString() : e.entryName).replace(/\\/g, '/');
      total += e.header.size;
      if (n.startsWith('/') || /^[a-zA-Z]:/.test(n) || n.split('/').includes('..')) throw fail(400, `Unsafe path in archive: ${n}`);
      if (((e.header.attr >>> 16) & 0xF000) === 0xA000) throw fail(400, `Symbolic links are not allowed: ${n}`);
      e.safe = n;
    }
    if (total > 200 * 1024 * 1024) throw fail(400, 'Archive expands to more than 200 MB');
    const tops = new Set(entries.map(e => e.safe.split('/')[0]));
    const strip = tops.size === 1 && entries.every(e => e.safe.includes('/')) ? [...tops][0] + '/' : '';
    fs.mkdirSync(dest, { recursive: true });
    for (const e of entries) {
      if (e.isDirectory) continue;
      const out = path.resolve(dest, e.safe.slice(strip.length));
      if (!out.startsWith(dest + path.sep)) throw fail(400, `Unsafe path in archive: ${e.safe}`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, e.getData());
    }
  }
  async function freePort() {
    const used = new Set(all('SELECT host_port p FROM projects').map(r => r.p));
    for (let p = 9001; p < 10000; p++) {
      if (used.has(p)) continue;
      const ok = await new Promise(r => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(p, () => s.close(() => r(true))); });
      if (ok) return p;
    }
    throw fail(507, 'No free ports available (9001-9999)');
  }
  const gen = {
    static: () => 'FROM nginxinc/nginx-unprivileged:alpine\nCOPY . /usr/share/nginx/html\nEXPOSE 8080\n',
    node: port => `FROM node:20-slim\nWORKDIR /app\nRUN chown node:node /app\nCOPY --chown=node:node package*.json ./\nUSER node\nRUN npm install --omit=dev\nCOPY --chown=node:node . .\nENV PORT=${port}\nEXPOSE ${port}\nCMD ["npm","start"]\n`,
  };

  router.post('/projects', auth, (req, res, next) => upload.single('zip')(req, res, e => e ? res.status(400).json({ error: e.message }) : next()), async (req, res) => {
    let dir;
    try {
      const { name = '', description = '', type = '', dockerfile = '' } = req.body;
      if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{1,39}$/.test(name)) throw fail(400, 'Project name must be 2-40 characters: letters, numbers, spaces, . _ -');
      if (!['static', 'node', 'docker'].includes(type)) throw fail(400, 'Unsupported project type. Choose static, node or docker.');
      if (!req.file) throw fail(400, 'Select a ZIP file to upload');
      if (dockerfile.length > 20000) throw fail(400, 'Dockerfile is too large');
      const appPort = type === 'static' ? 8080 : parseInt(req.body.port || (type === 'node' ? 3000 : ''), 10);
      if (!(appPort >= 1 && appPort <= 65535)) throw fail(400, 'Enter the port your application listens on (1-65535)');
      const id = 'p' + crypto.randomBytes(4).toString('hex');
      dir = path.join(DATA, id, 'src');
      extractZip(req.file.buffer, dir);
      const has = f => fs.existsSync(path.join(dir, f));
      if (type === 'static' && !has('index.html')) throw fail(422, 'Static site needs an index.html at the top level of the ZIP');
      if (type === 'node') {
        if (!has('package.json')) throw fail(422, 'Node.js project needs a package.json at the top level of the ZIP');
        let pk; try { pk = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { throw fail(422, 'package.json is not valid JSON'); }
        if (!pk.scripts || !pk.scripts.start) throw fail(422, 'package.json must define a "start" script');
        fs.writeFileSync(path.join(dir, '.dockerignore'), 'node_modules\n');
      }
      if (dockerfile.trim()) fs.writeFileSync(path.join(dir, 'Dockerfile'), dockerfile);
      else if (!has('Dockerfile')) {
        if (type === 'docker') throw fail(422, 'Custom Docker projects need a Dockerfile in the ZIP or in the Dockerfile field');
        fs.writeFileSync(path.join(dir, 'Dockerfile'), gen[type](appPort));
      }
      const hostPort = await freePort();
      q('INSERT INTO projects(id,name,description,type,app_port,host_port,container,src_dir,created) VALUES(?,?,?,?,?,?,?,?,?)',
        id, name, description.slice(0, 500), type, appPort, hostPort, 'shp-' + id, dir, now());
      res.status(201).json(view(P(id)));
    } catch (e) {
      if (dir) fs.rmSync(path.dirname(dir), { recursive: true, force: true });
      res.status(e.status || 500).json({ error: e.message });
    }
  });

  // ---------- Deployment ----------
  async function runC(p, image) {
    await dk(['rm', '-f', p.container]);
    const r = await dk(['run', '-d', '--name', p.container, '--memory', '256m', '--cpus', '0.5', '--pids-limit', '200', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--label', 'shp.project=' + p.id, '-e', 'PORT=' + p.app_port, '-p', `${p.host_port}:${p.app_port}`, image]);
    if (r.ok) q('INSERT INTO project_containers(project_id,name,image,host_port,created) VALUES(?,?,?,?,?)', p.id, p.container, image, p.host_port, now());
    return r;
  }
  async function waitHealthy(p, tries = 12) {
    let h = { ok: false, detail: 'not checked' };
    for (let i = 0; i < tries; i++) {
      const s = await dk(['inspect', '-f', '{{.State.Running}}', p.container], 10000);
      h = s.ok && s.out.trim() === 'true' ? await probe(p.host_port) : { ok: false, detail: 'container is not running' };
      if (h.ok) return h;
      await sleep(2000);
    }
    return h;
  }
  async function deploy(p, trigger) {
    busy.add(p.id);
    const version = p.version + 1, image = `shp-${p.id}:${version}`;
    const dep = q('INSERT INTO project_deployments(project_id,version,image,status,trigger_by,started) VALUES(?,?,?,?,?,?)', p.id, version, image, 'running', trigger, now()).lastInsertRowid;
    q('INSERT INTO build_history(deployment_id) VALUES(?)', dep);
    q("UPDATE projects SET status='deploying',desired='running' WHERE id=?", p.id);
    const L = s => q('UPDATE build_history SET log=substr(log||?,-200000) WHERE deployment_id=?', `[${now()}] ${s}\n`, dep);
    const stage = async (name, fn) => {
      const sid = q('INSERT INTO build_stages(deployment_id,name,status,detail) VALUES(?,?,?,?)', dep, name, 'running', '').lastInsertRowid, t = Date.now();
      L(`== ${name}`);
      try { const d = (await fn()) || {}; q('UPDATE build_stages SET status=?,detail=?,ms=? WHERE id=?', d.skip ? 'skipped' : 'success', d.detail || '', Date.now() - t, sid); }
      catch (e) { q('UPDATE build_stages SET status=?,detail=?,ms=? WHERE id=?', 'failed', e.message, Date.now() - t, sid); L('ERROR: ' + e.message); throw e; }
    };
    const out = (r, n = 100000) => { L(r.out.slice(-n)); if (!r.ok) throw new Error(r.out.trim().split('\n').slice(-3).join(' | ').slice(0, 400) || 'command failed'); };
    let ok = false;
    try {
      await stage('Source Validation', async () => {
        const d = await dk(['version', '--format', '{{.Server.Version}}'], 10000);
        if (!d.ok) throw new Error('Docker is not available. Start Docker Desktop and retry.');
        if (!fs.existsSync(path.join(p.src_dir, 'Dockerfile'))) throw new Error('Dockerfile missing from project source');
        return { detail: 'Source and Dockerfile present, Docker ' + d.out.trim() };
      });
      await stage('Dependency Installation', async () => ({ skip: true, detail: p.type === 'node' ? 'npm install runs inside the image build (see Docker Image Build log)' : 'No dependencies to install' }));
      await stage('Docker Image Build', async () => { out(await dk(['build', '-t', image, '--label', 'shp.project=' + p.id, p.src_dir], 600000)); return { detail: image }; });
      await stage('Automated Testing', async () => {
        let t = null; try { t = JSON.parse(fs.readFileSync(path.join(p.src_dir, 'package.json'), 'utf8')).scripts?.test; } catch {}
        if (p.type !== 'node' || !t || /no test specified/.test(t)) return { skip: true, detail: 'No test script configured' };
        out(await dk(['run', '--rm', '--network', 'none', '--memory', '256m', image, 'npm', 'test'], 300000)); return { detail: 'npm test passed' };
      });
      await stage('Container Deployment', async () => { out(await runC(p, image)); return { detail: `${p.container} on port ${p.host_port}` }; });
      await stage('Application Health Verification', async () => {
        const h = await waitHealthy(p);
        if (!h.ok) { const lg = await dk(['logs', '--tail', '40', p.container], 15000); L(lg.out); q('UPDATE build_history SET error_log=? WHERE deployment_id=?', lg.out.slice(-4000), dep); throw new Error('Health check failed: ' + h.detail); }
        return { detail: h.detail + `, ${h.ms} ms` };
      });
      ok = true;
      q("UPDATE projects SET previous_image=current_image,current_image=?,version=?,status='running',last_deploy=? WHERE id=?", image, version, now(), p.id);
    } catch (e) { try {
      q("UPDATE build_history SET error_log=CASE WHEN error_log='' THEN ? ELSE error_log END WHERE deployment_id=?", e.message, dep);
      const prev = P(p.id);   // deployment failed: roll back to the last successful image if there is one
      if (prev.current_image) {
        L('Rolling back to ' + prev.current_image);
        const r = await runC(prev, prev.current_image); const h = r.ok ? await waitHealthy(prev, 6) : { ok: false };
        q('UPDATE projects SET status=? WHERE id=?', h.ok ? 'running' : 'failed', p.id); L(h.ok ? 'Rollback succeeded' : 'Rollback failed');
      } else { await dk(['rm', '-f', p.container]); q("UPDATE projects SET status='failed' WHERE id=?", p.id); }
    } catch (e2) { q("UPDATE projects SET status='failed' WHERE id=?", p.id); } }
    q('UPDATE project_deployments SET status=?,finished=? WHERE id=?', ok ? 'success' : 'failed', now(), dep);
    busy.delete(p.id);
  }

  // ---------- Self-healing (per project, independent) ----------
  async function heal(p, reason) {
    healing.add(p.id);
    const t0 = Date.now(), inc = q("INSERT INTO project_incidents(project_id,type,detected,status) VALUES(?,?,?,'recovering')", p.id, reason, now()).lastInsertRowid;
    q("UPDATE projects SET status='recovering' WHERE id=?", p.id);
    const plans = [['Restart container', async () => (await dk(['restart', p.container])).ok || (await runC(p, p.current_image)).ok],
      p.previous_image ? ['Roll back to previous image ' + p.previous_image, async () => (await runC(p, p.previous_image)).ok]
        : ['Recreate container from current image', async () => (await runC(p, p.current_image)).ok]];
    let healed = false;
    for (let i = 0; i < plans.length && !healed; i++) {
      const t = Date.now(); let done = false, detail = '';
      try { done = await plans[i][1](); const h = done ? await waitHealthy(p, 8) : { ok: false, detail: 'action failed' }; healed = h.ok; detail = h.detail; } catch (e) { detail = e.message; }
      q('INSERT INTO recovery_history(incident_id,project_id,attempt,action,result,duration_s,ts) VALUES(?,?,?,?,?,?,?)', inc, p.id, i + 1, plans[i][0], healed ? 'success' : 'failed: ' + detail, (Date.now() - t) / 1000, now());
      if (healed && i === 1 && p.previous_image) q('UPDATE projects SET current_image=?,previous_image=NULL WHERE id=?', p.previous_image, p.id);
    }
    q('UPDATE project_incidents SET status=?,recovered=?,mttr_s=? WHERE id=?', healed ? 'recovered' : 'escalated', healed ? now() : null, healed ? (Date.now() - t0) / 1000 : null, inc);
    q('UPDATE projects SET status=? WHERE id=?', healed ? 'running' : 'failed', p.id);
    healing.delete(p.id);
  }
  async function check(p) {
    const s = await dk(['inspect', '-f', '{{.State.Running}}', p.container], 10000);
    const h = s.ok && s.out.trim() === 'true' ? await probe(p.host_port) : { ok: false, ms: 0, detail: s.ok ? 'container stopped' : 'container missing' };
    q('INSERT INTO project_health(project_id,ts,status,latency,detail) VALUES(?,?,?,?,?)', p.id, now(), h.ok ? 'up' : 'down', h.ms, h.detail);
    q('DELETE FROM project_health WHERE project_id=? AND id<(SELECT MAX(id)-500 FROM project_health WHERE project_id=?)', p.id, p.id);
    if (!h.ok) await heal(p, /stopped|missing/.test(h.detail) ? 'container-stopped' : 'health-check-failed');
  }
  const mon = setInterval(() => {
    all("SELECT * FROM projects WHERE desired='running' AND status='running'").filter(p => !busy.has(p.id) && !healing.has(p.id))
      .forEach(p => check(p).catch(e => console.error('monitor', p.id, e.message)));   // each project checked/healed independently
  }, 5000);
  mon.unref();

  // ---------- Actions ----------
  const guard = (fn) => async (req, res) => {
    try { const p = P(req.params.id); if (busy.has(p.id) || healing.has(p.id)) throw fail(409, 'Project is busy (deploying or recovering)'); res.status(202).json(await fn(p)); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  };
  router.post('/projects/:id/deploy', auth, guard(async p => { deploy(p, 'manual').catch(console.error); return { started: true }; }));
  router.post('/projects/:id/start', auth, guard(async p => {
    if (!p.current_image) throw fail(422, 'Deploy this project first');
    q("UPDATE projects SET desired='running' WHERE id=?", p.id);
    const r = await dk(['start', p.container]); if (!r.ok) await runC(p, p.current_image);
    const h = await waitHealthy(p, 8); q('UPDATE projects SET status=? WHERE id=?', h.ok ? 'running' : 'failed', p.id); return { healthy: h.ok };
  }));
  router.post('/projects/:id/restart', auth, guard(async p => {
    if (!p.current_image) throw fail(422, 'Deploy this project first');
    q("UPDATE projects SET desired='running' WHERE id=?", p.id);
    const r = await dk(['restart', p.container]); if (!r.ok) await runC(p, p.current_image);
    const h = await waitHealthy(p, 8); q('UPDATE projects SET status=? WHERE id=?', h.ok ? 'running' : 'failed', p.id); return { healthy: h.ok };
  }));
  router.post('/projects/:id/stop', auth, guard(async p => { q("UPDATE projects SET desired='stopped',status='stopped' WHERE id=?", p.id); await dk(['stop', p.container]); return { stopped: true }; }));
  // Real failure injection for demonstrations: kills the actual container so the monitor must detect and heal it
  router.post('/projects/:id/kill', auth, guard(async p => { const r = await dk(['kill', p.container]); if (!r.ok) throw fail(422, 'Container is not running'); return { killed: true, note: 'Real docker kill' }; }));
  router.delete('/projects/:id', auth, async (req, res) => {
    const p = P(req.params.id);
    if (busy.has(p.id) || healing.has(p.id)) return res.status(409).json({ error: 'Project is busy' });
    await dk(['rm', '-f', p.container]);
    for (const i of all('SELECT DISTINCT image FROM project_deployments WHERE project_id=?', p.id)) await dk(['rmi', '-f', i.image]);
    q('DELETE FROM projects WHERE id=?', p.id);
    fs.rmSync(path.join(DATA, p.id), { recursive: true, force: true });
    res.json({ deleted: true });
  });

  // ---------- Read APIs ----------
  const view = p => {
    const h = get('SELECT status,latency,ts FROM project_health WHERE project_id=? ORDER BY id DESC LIMIT 1', p.id);
    return { ...p, src_dir: undefined, url: `http://localhost:${p.host_port}`, health: p.status === 'running' ? (h ? h.status : 'unknown') : 'n/a',
      busy: busy.has(p.id), last_deployment: get('SELECT status,version,finished FROM project_deployments WHERE project_id=? ORDER BY id DESC LIMIT 1', p.id) || null };
  };
  router.get('/docker', async (_, res) => { const d = await dk(['version', '--format', '{{.Server.Version}}'], 8000); res.json({ available: d.ok, version: d.ok ? d.out.trim() : null, message: d.ok ? 'Docker is running' : 'Docker is not available: real deployments will fail until it is started' }); });
  router.get('/projects', (_, res) => res.json(all('SELECT * FROM projects ORDER BY created DESC').map(view)));
  router.get('/overview', (_, res) => {
    const ps = all('SELECT * FROM projects').map(view);
    res.json({ total: ps.length, running: ps.filter(p => p.status === 'running').length, healthy: ps.filter(p => p.health === 'up').length,
      failed: ps.filter(p => p.status === 'failed').length, deployments: get('SELECT COUNT(*) n FROM project_deployments').n,
      incidents: get("SELECT COUNT(*) n FROM project_incidents WHERE status='recovering'").n, projects: ps });
  });
  router.get('/projects/:id', (req, res) => {
    const p = P(req.params.id), id = p.id;
    const inc = all('SELECT * FROM project_incidents WHERE project_id=? ORDER BY id DESC LIMIT 20', id);
    inc.forEach(i => i.attempts = all('SELECT attempt,action,result,duration_s,ts FROM recovery_history WHERE incident_id=? ORDER BY attempt', i.id));
    const h = all('SELECT status FROM project_health WHERE project_id=? ORDER BY id DESC LIMIT 200', id);
    res.json({ ...view(p), deployments: all('SELECT * FROM project_deployments WHERE project_id=? ORDER BY id DESC LIMIT 20', id), incidents: inc,
      health_history: all('SELECT ts,status,latency,detail FROM project_health WHERE project_id=? ORDER BY id DESC LIMIT 40', id).reverse(),
      uptime_pct: h.length ? +(100 * h.filter(x => x.status === 'up').length / h.length).toFixed(1) : null,
      mttr: get("SELECT AVG(mttr_s) v FROM project_incidents WHERE project_id=? AND status='recovered'", id).v });
  });
  router.get('/projects/:id/stats', async (req, res) => {
    const p = P(req.params.id), i = await dk(['inspect', '-f', '{{.State.Status}}|{{.State.StartedAt}}', p.container], 10000);
    if (!i.ok) return res.json({ state: 'no container' });
    const [state, started] = i.out.trim().split('|'); const out = { state, started };
    if (state === 'running') { const s = await dk(['stats', '--no-stream', '--format', '{{.CPUPerc}}|{{.MemUsage}}', p.container], 15000); if (s.ok) [out.cpu, out.memory] = s.out.trim().split('|'); out.uptime_s = Math.round((Date.now() - Date.parse(started)) / 1000); }
    res.json(out);
  });
  router.get('/projects/:id/logs', async (req, res) => { const r = await dk(['logs', '--tail', '200', P(req.params.id).container], 15000); res.json({ ok: r.ok, logs: r.ok ? r.out : 'No container logs available: ' + r.out.trim() }); });
  router.get('/deployments', (req, res) => {
    const d = all('SELECT d.*,p.name project_name FROM project_deployments d JOIN projects p ON p.id=d.project_id ORDER BY d.id DESC LIMIT ?', Math.min(+req.query.limit || 30, 200));
    d.forEach(x => x.stages = all('SELECT name,status,detail,ms FROM build_stages WHERE deployment_id=? ORDER BY id', x.id)); res.json(d);
  });
  router.get('/deployments/:n', (req, res) => { const b = get('SELECT * FROM build_history WHERE deployment_id=?', +req.params.n); b ? res.json(b) : res.status(404).json({ error: 'Not found' }); });
  router.get('/incidents', (_, res) => {
    const i = all('SELECT i.*,p.name project_name FROM project_incidents i JOIN projects p ON p.id=i.project_id ORDER BY i.id DESC LIMIT 50');
    i.forEach(x => x.attempts = all('SELECT attempt,action,result,duration_s FROM recovery_history WHERE incident_id=? ORDER BY attempt', x.id)); res.json(i);
  });
  router.get('/monitoring', (_, res) => res.json(all('SELECT * FROM projects').map(p => ({ ...view(p), history: all('SELECT status,latency FROM project_health WHERE project_id=? ORDER BY id DESC LIMIT 30', p.id).reverse() }))));
  app.use('/api/platform', router);
};
